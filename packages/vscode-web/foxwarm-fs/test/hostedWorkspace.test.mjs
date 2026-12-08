import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundle only this provider in memory: no extension activation or running host.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/provider.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['vscode'],
});

class FileSystemError extends Error {
  constructor(message) {
    super(String(message));
    this.code = 'Unknown';
  }
}
for (const code of ['FileNotFound', 'FileExists', 'FileNotADirectory', 'FileIsADirectory', 'NoPermissions', 'Unavailable']) {
  FileSystemError[code] = (detail) => Object.assign(new FileSystemError(detail), { code });
}

let response;
const requests = [];
const module = { exports: {} };
vm.runInNewContext(bundle.outputFiles[0].text, {
  module,
  exports: module.exports,
  URLSearchParams,
  setTimeout,
  require: (name) => {
    assert.equal(name, 'vscode');
    return {
      FileSystemError,
      EventEmitter: class { event = () => {}; },
    };
  },
  fetch: async (url, init) => {
    requests.push({ url, init });
    return typeof response === 'function' ? response(url, init) : response;
  },
});
const { FoxwarmFileSystemProvider } = module.exports;
const provider = new FoxwarmFileSystemProvider('https://example.test/proxy/api/vscode-web/fs');
const uri = {
  scheme: 'foxwarm',
  authority: 'node+master',
  path: '/Users/test/SOUL.md',
  toString: () => 'foxwarm://node+master/Users/test/SOUL.md',
};

test('a persisted workspace without master is stat, read and written by name only', async () => {
  const workspace = {
    scheme: 'foxwarm',
    authority: 'workspace',
    path: '/node-sandbox%252Fbox.code-workspace',
    toString: () => 'foxwarm://workspace/node-sandbox%252Fbox.code-workspace',
  };
  requests.length = 0;
  response = new Response(JSON.stringify({ type: 1, ctime: 1, mtime: 2, size: 3 }), { status: 200 });
  await provider.stat(workspace);
  response = new Response('{}', { status: 200 });
  await provider.readFile(workspace);
  for (const request of requests) {
    const url = new URL(request.url);
    assert.equal(url.searchParams.get('codeWorkspace'), 'node-sandbox%2Fbox.code-workspace');
    assert.equal(url.searchParams.has('nodeId'), false);
    assert.equal(url.searchParams.has('path'), false);
  }
  requests.length = 0;
  for (const operation of [
    () => provider.readDirectory(workspace),
    () => provider.createDirectory(workspace),
    () => provider.delete(workspace, { recursive: false }),
    () => provider.rename(workspace, uri, { overwrite: true }),
    () => provider.rename(uri, workspace, { overwrite: true }),
  ]) await assert.rejects(operation, (error) => error.code === 'NoPermissions');
  assert.equal(requests.length, 0);
});

test('parallel file reads respect tenant admission backoff without replaying writes', async () => {
  const reads = new Map();
  const first = { ...uri, authority: 'agent-files', path: '/main/memory/MEMORY.md' };
  const second = { ...first, path: '/00_SYSTEM.local.md' };
  const refusal = () => new Response(JSON.stringify({ error: 'Tenant rate exceeded' }), { status: 429, headers: { 'Retry-After': '1' } });
  let writes = 0;
  response = (url, init) => {
    if (init.method === 'PUT') { writes++; return refusal(); }
    const path = new URL(url).searchParams.get('agentFiles');
    const firstAttempt = reads.get(path);
    if (firstAttempt === undefined) {
      reads.set(path, performance.now());
      return refusal();
    }
    assert(performance.now() - firstAttempt >= 990, 'waited for Retry-After before reading again');
    return new Response(path);
  };
  const files = await Promise.all([provider.readFile(first), provider.readFile(second)]);
  assert.deepEqual(files.map(bytes => new TextDecoder().decode(bytes)), [first.path, second.path]);
  await assert.rejects(() => provider.writeFile(first, new Uint8Array(), { create: true, overwrite: true }), /Tenant rate exceeded/);
  assert.equal(writes, 1);
  requests.length = 0;
  response = new Response(JSON.stringify({ error: 'Still busy' }), { status: 429, headers: { 'Retry-After': '60' } });
  await assert.rejects(() => provider.readFile(first), /Still busy/);
  assert.equal(requests.length, 1, 'surface long-lived pressure without retrying early');
});
