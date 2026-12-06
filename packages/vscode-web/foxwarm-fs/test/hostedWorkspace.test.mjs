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
  require: (name) => {
    assert.equal(name, 'vscode');
    return {
      FileSystemError,
      EventEmitter: class { event = () => {}; },
    };
  },
  fetch: async (url, init) => {
    requests.push({ url, init });
    return response;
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
