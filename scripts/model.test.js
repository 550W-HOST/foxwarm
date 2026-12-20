#!/usr/bin/env node
'use strict';
require('./test/test-process-env.cjs').initializeTestEnvironment();

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('./foxwarm.js');

function capture() {
  let value = '';
  const stream = new PassThrough();
  stream.on('data', chunk => { value += chunk; });
  return { stream, value: () => value };
}

test('public model help needs no configured backend', async () => {
  const stdout = capture();
  assert.equal(await run(['model', '--help'], { stdout: stdout.stream }), 0);
  assert.match(stdout.value(), /foxwarm model --model/);
});

function invoke(args, env, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'foxwarm.js'), ...args], {
      env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input);
  });
}

test('agent convert forwards paths and exit codes to the standalone reader', async t => {
  const assembly = path.join(__dirname, '../runtime/current/Foxwarm.dll');
  if (!fs.existsSync(assembly)) { t.skip('requires npm run build'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-convert-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { FOXWARM_DATA_DIR: path.join(root, 'unused') };
  const input = path.join(__dirname, '../dotnet/Foxwarm.Tests/Transfer/Fixtures/export-v1.fwagent');
  const target = path.join(root, 'new installation');
  const args = ['agent', 'convert', '--input', input, '--out', path.relative(process.cwd(), target)];
  assert.equal((await invoke(['agent', 'convert'], env)).code, 2);
  const result = await invoke(args, env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(target + '.report.json', 'utf8')).agent, 'previous');
  assert.equal((await invoke(args, env)).code, 1);
  assert.equal(fs.existsSync(env.FOXWARM_DATA_DIR), false);
});

function completed(response, text) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text },
    { type: 'response.completed', response: { id: 'resp_cli', output: [], usage: { input_tokens: 3, output_tokens: 2 } } },
  ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end('data: [DONE]\n\n');
}

test('real public model caller uses only Core, captured settings, one-shot requests and clean exits', async t => {
  const assembly = path.join(__dirname, '../runtime/current/Foxwarm.dll');
  if (!fs.existsSync(assembly)) { t.skip('requires npm run build'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-cli-'));
  const temporary = path.join(root, 'temporary directory '.repeat(6));
  fs.mkdirSync(temporary);
  const data = path.join(root, 'selected data');
  fs.mkdirSync(path.join(data, 'state'), { recursive: true });
  fs.writeFileSync(path.join(data, 'state/config.yaml'), 'llm:\n  maxOutput: 17\n');
  const preload = path.join(root, 'no-ts-backend.cjs');
  fs.writeFileSync(preload, `const Module=require('node:module'); const load=Module._load; Module._load=function(id,...args){ if(typeof id==='string' && id.includes(${JSON.stringify(path.resolve(__dirname, '../lib') + path.sep)})) throw Error('TypeScript backend loaded'); return load.call(this,id,...args); };`);
  const env = {
    FOXWARM_DATA_DIR: data,
    TMPDIR: temporary,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${preload}`,
  };
  const requests = [];
  const timeoutAttempts = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8'); request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ url: request.url, body });
      if (!Array.isArray(body.input)) { response.writeHead(400); response.end('{"error":"unexpected fixture request"}'); return; }
      const prompt = JSON.stringify(body.input);
      if (prompt.includes('timeout-probe')) {
        const attempt = { started: performance.now(), disconnected: false };
        timeoutAttempts.push(attempt);
        if (timeoutAttempts.length === 1) {
          response.once('close', () => { attempt.disconnected = true; });
          return; // Never complete: the caller must abort this attempt before retrying.
        }
        attempt.previousDisconnected = timeoutAttempts[0].disconnected;
      }
      completed(response, 'route-ok');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(data, 'state/models.yaml'), `default: sticky\nproviders:\n  sticky: test/model\n  test:\n    providerType: openai\n    baseUrl: http://127.0.0.1:${server.address().port}\n    models: [model]\n`);
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });

  const listed = await invoke(['model', '--list-models'], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /sticky \(default\) -> test\/model/);
  assert.match(listed.stdout, /context:\s+200K \(maxOutput: 17\)/);
  assert.match(listed.stdout, /effort:\s+none\.\.max \(default: high\)/);
  assert.equal(requests.length, 0);

  // Known model resolves display name and built-in effective context/effort in --list.
  const knownTable = JSON.parse(fs.readFileSync(path.join(__dirname, '../dotnet/Foxwarm/Models/KnownModels/known-models.json'), 'utf8'));
  const sampleKnown = knownTable.models.find(row => row.settings?.effort?.allowed?.length > 0 && row.settings?.contextLimit);
  assert.ok(sampleKnown);
  const knownData = path.join(root, 'known-list-data');
  fs.mkdirSync(path.join(knownData, 'state'), { recursive: true });
  fs.writeFileSync(path.join(knownData, 'state/models.yaml'), `providers:\n  svc:\n    service: ${sampleKnown.service}\n    apiKey: synthetic-key\n    models: [${sampleKnown.id}]\n`);
  const knownListed = await invoke(['model', '--list'], { ...env, FOXWARM_DATA_DIR: knownData });
  assert.equal(knownListed.code, 0, knownListed.stderr);
  assert.ok(knownListed.stdout.includes(`name:     ${sampleKnown.name}`), knownListed.stdout);
  assert.match(knownListed.stdout, /context:\s+\d+[KM]? \(maxOutput: \d+[KM]?\)/);
  assert.match(knownListed.stdout, /effort:\s+.+\(default: [a-z]+\)/);
  const json = await invoke(['model', '-p', 'hello', '-s', 'only supplied system', '-j'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.stderr, '');
  const result = JSON.parse(json.stdout);
  assert.equal(result.text, 'route-ok');
  assert.equal(result.modelId, 'test/model');
  assert.equal(result.usage.outputTokens, 2);
  assert.equal(requests[0].url, '/responses');
  assert.equal(Object.hasOwn(requests[0].body, 'instructions'), false);
  assert.deepEqual(requests[0].body.input[0], { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'only supplied system' }] });
  assert.equal(requests[0].body.max_output_tokens, 17);
  assert.deepEqual(requests[0].body.tools || [], []);
  assert.equal(JSON.stringify(requests[0].body.input).includes('hello'), true);
  const beforeTimeout = requests.length;
  // The bound tests a deliberately held request, not sub-100ms cold transport/JIT speed.
  const timed = await invoke(['model', '-p', 'timeout-probe', '-t', '1'], env);
  assert.equal(timed.code, 0, timed.stderr);
  assert.equal(timed.stdout, 'route-ok\n');
  assert.equal(requests.length, beforeTimeout + 2); // One cancelled attempt, one successful retry.
  assert.equal(timeoutAttempts.length, 2);
  assert.equal(timeoutAttempts[0].disconnected, true);
  assert.equal(timeoutAttempts[1].previousDisconnected, true, 'Retry follows cancellation of the held attempt.');
  t.diagnostic(`Timeout probe: retry reached the peer after ${Math.round(timeoutAttempts[1].started - timeoutAttempts[0].started)} ms.`);
  assert.equal(fs.existsSync(path.join(data, 'agents')), false);
  assert.equal(fs.existsSync(path.join(data, 'state/token')), false);
  assert.equal(fs.existsSync(path.join(data, 'state/sessions')), false);
  assert.equal(fs.existsSync(path.join(data, 'state/db')), false);
  // A real journal export is parseable, tool-free purpose:cli and has no Session identity.
  const output = path.join(root, 'exported');
  const exported = await invoke(['archive', 'export-jsonl', '-o', output], env);
  assert.equal(exported.code, 0, exported.stderr);
  const summary = JSON.parse(exported.stdout);
  assert.equal(summary.sessions.records, 0);
  const records = fs.readFileSync(path.join(output, 'llm-request-journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(summary.llm.records, records.length);
  const manifests = records.filter(row => row.kind === 'request');
  assert.equal(manifests.length, 2);
  for (const row of manifests) { assert.equal(row.purpose, 'cli'); assert.equal(row.iteration, 0); assert.equal(row.sessionId, undefined); }
});

test('terminating the public frontend stops the one-shot provider process after prompt EOF', { timeout: 20000 }, async t => {
  const assembly = path.join(__dirname, '../runtime/current/Foxwarm.dll');
  if (!fs.existsSync(assembly)) { t.skip('requires npm run build'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-cli-lifetime-'));
  const temporary = path.join(root, 'temporary directory '.repeat(6));
  fs.mkdirSync(temporary);
  fs.mkdirSync(path.join(root, 'state'));
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(root, 'state/models.yaml'), `default: peer\nproviders:\n  peer:\n    providerType: openai\n    baseUrl: http://127.0.0.1:${server.address().port}\n    models: [wire]\n`);
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  for (const signal of ['SIGKILL', 'SIGTERM']) {
    let requests = 0;
    let disconnected;
    const first = new Promise(resolve => server.on('request', (request, response) => {
      request.resume();
      requests++;
      disconnected = new Promise(resolveClose => response.once('close', resolveClose));
      resolve(); // Leave this real provider attempt pending until frontend termination.
    }));
    const child = spawn(process.execPath, [path.join(__dirname, 'foxwarm.js'), 'model', '-p', signal, '-t', '1'], {
      env: { ...process.env, FOXWARM_DATA_DIR: root,
        TMPDIR: temporary },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = new Promise(resolve => child.once('close', resolve));
    child.stdin.end(); // Normal prompt EOF must not stop the request.
    try {
      await first;
      child.kill(signal);
      await Promise.race([disconnected, new Promise((_, reject) => setTimeout(() => reject(Error('orphan provider connection')), 2000))]);
      await closed; // Child inherited stdout/stderr must close too.
      await new Promise(resolve => setTimeout(resolve, 3300)); // Beyond the first retry boundary.
      assert.equal(requests, 1);
    } finally {
      child.kill('SIGKILL');
      server.removeAllListeners('request');
    }
  }
});

test('db and hosted verbs pass their command line to the managed binary unchanged', async () => {
  const { EventEmitter } = require('node:events');
  const calls = [];
  const fake = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => { child.stdout.end('out'); child.emit('close', 78, null); });
    return child;
  };
  const stdout = capture();
  const stderr = capture();
  const streams = {
    stdout: stdout.stream, stderr: stderr.stream, spawn: fake,
    coreExecutable: () => ({ command: 'core', args: ['--installation-root', '/install'] }),
  };
  assert.equal(await run(['hosted', 'import', '--data-root', '/data', '--dry-run'], streams), 78);
  assert.equal(await run(['db', 'status'], streams), 78);
  assert.deepEqual(calls.map(call => [call.command, ...call.args]), [
    ['core', '--installation-root', '/install', 'hosted', 'import', '--data-root', '/data', '--dry-run'],
    ['core', '--installation-root', '/install', 'db', 'status'],
  ]);
  assert.equal(stdout.value(), 'outout');
});
