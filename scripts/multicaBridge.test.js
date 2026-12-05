#!/usr/bin/env node
'use strict';
require('./test/test-process-env.cjs').initializeTestEnvironment();

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { spawn } = require('node:child_process');

const { runBridge } = require('./multicaBridge.js');

function captureStream() {
  let value = '';
  const stream = new Writable({ write(chunk, _encoding, callback) { value += chunk.toString(); callback(); } });
  return { stream, value: () => value };
}

function jsonLines(value) {
  return value.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function readBody(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) : {};
}

async function createFakeFoxwarm(options = {}) {
  const state = {
    agent: 'multica-agent',
    created: 0,
    streamOpened: false,
    streamBeforeMessage: false,
    cwd: '',
    model: 'default/model',
    prompt: '',
    stops: 0,
    authHeaders: [],
    messages: [],
    nextSeq: 1,
    rootQueueLength: 0,
    sse: null,
  };
  const sessionId = 'multica-agent/run-1';

  const sessionPayload = (runtimeState = { state: 'idle', busy: false, queueLength: 0 }) => ({
    id: sessionId,
    agent: state.agent,
    busy: runtimeState.busy,
    queueLength: state.rootQueueLength,
    runtimeState,
    cwd: state.cwd || null,
    modelKey: state.model,
  });
  const sendEvent = event => state.sse?.write(`data: ${JSON.stringify(event)}\n\n`);
  const append = message => {
    message.__meta = { ...(message.__meta || {}), seq: state.nextSeq++ };
    state.messages.push(message);
    sendEvent({ type: 'message', message });
  };
  const complete = () => {
    state.rootQueueLength = 0;
    const finalText = 'Final answer';
    sendEvent({ type: 'session-state', session: sessionPayload({ state: 'requesting-model', busy: true, queueLength: 0 }) });
    sendEvent({ type: 'session-event', event: {
      type: 'model-stream-update', streamId: 'stream-tools', reasoning: 'thinking', text: 'Checking',
      toolCalls: [{ index: 0, id: 'call-1', name: 'read_file' }],
    } });
    append({
      role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read_file', args: { path: 'README.md' } } }],
      __meta: { modelId: state.model, usage: { inputTokens: 2, outputTokens: 1, cachedTokens: 1 } },
    });
    append({ role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-1', name: 'read_file', response: { output: 'ok' } } }] });
    sendEvent({ type: 'session-event', event: {
      type: 'model-stream-update', streamId: 'stream-final', reasoning: '', text: finalText, toolCalls: [],
    } });
    append({
      role: 'model', parts: [{ text: finalText }],
      __meta: { modelId: state.model, usage: { inputTokens: 3, outputTokens: 4, cachedTokens: 1 } },
    });
    sendEvent({ type: 'session-state', session: sessionPayload() });
  };

  const server = http.createServer(async (request, response) => {
    state.authHeaders.push(request.headers.authorization || '');
    const url = new URL(request.url, 'http://localhost');
    if (request.headers.authorization !== 'Bearer foxwarm-secret') {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: `denied foxwarm-secret ${options.secretPrompt || ''}` }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/sessions') {
      const body = await readBody(request);
      state.created += 1;
      state.agent = body.agentId;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ success: true, sessionId }));
      return;
    }
    const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(state|history|cwd|model|message|stream)$/);
    if (!match) { response.writeHead(404); response.end(); return; }
    const action = match[2];
    if (action === 'state') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ session: sessionPayload() }));
    } else if (action === 'history') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ session: sessionPayload(), messages: state.messages }));
    } else if (action === 'cwd') {
      state.cwd = (await readBody(request)).cwd;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ success: true, cwd: state.cwd }));
    } else if (action === 'model') {
      state.model = (await readBody(request)).model;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ success: true, modelKey: state.model }));
    } else if (action === 'stream') {
      state.streamOpened = true;
      state.sse = response;
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      sendEvent({ type: 'connected' });
      sendEvent({ type: 'session-state', session: sessionPayload() });
      request.on('close', () => { if (state.sse === response) state.sse = null; });
    } else if (action === 'message') {
      const body = await readBody(request);
      if (body.text === '/stop') {
        state.stops += 1;
        options.onStop?.();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ success: true }));
        return;
      }
      state.prompt = body.text;
      state.streamBeforeMessage = state.streamOpened;
      if (options.failMessage) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: `reflected ${body.text} foxwarm-secret` }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ success: true }));
      options.onMessage?.();
      if (!options.hold) setImmediate(complete);
      else sendEvent({ type: 'session-state', session: sessionPayload({ state: 'requesting-model', busy: true, queueLength: 0 }) });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      state.sse?.destroy();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function bridgeEnv(url, extra = {}) {
  return {
    FOXWARM_MULTICA_BASE_URL: url,
    FOXWARM_MULTICA_TOKEN: 'foxwarm-secret',
    FOXWARM_MULTICA_AGENT: 'multica-agent',
    MULTICA_TOKEN: 'must-not-propagate',
    ...extra,
  };
}

test('public package bin completes an authenticated HTTP/SSE turn from an unrelated cwd', { timeout: 15_000 }, async t => {
  const fake = await createFakeFoxwarm();
  t.after(fake.close);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-multica-bin-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const packageRoot = process.env.FOXWARM_PUBLISHED_CORE || path.join(__dirname, '..');
  const metadata = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  const child = spawn(process.execPath, [path.join(packageRoot, metadata.bin['foxwarm-multica']), '-p', 'packaged task', '--output-format', 'stream-json'], {
    cwd,
    env: bridgeEnv(fake.url),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: 0, signal: null }, stderr + stdout);
  assert.equal(fake.state.created, 1);
  assert.equal(fake.state.cwd, cwd);
  assert.equal(fake.state.streamBeforeMessage, true);
  assert.equal(fake.state.prompt, 'packaged task');
  assert.equal(fake.state.stops, 0);
  assert.ok(fake.state.authHeaders.every(value => value === 'Bearer foxwarm-secret'));
  const events = jsonLines(stdout);
  assert.equal(events[0].type, 'system');
  const results = events.filter(event => event.type === 'result');
  assert.equal(results.length, 1);
  assert.equal(results[0].subtype, 'success');
  assert.equal(results[0].session_id, 'multica-agent/run-1');
  assert.equal(results[0].result, 'Final answer');
  assert.equal(stderr, '');
});

test('HTTP errors fail the public stream without reflecting its token or prompt', async t => {
  const prompt = 'redaction-prompt-value';
  const failing = await createFakeFoxwarm({ failMessage: true, secretPrompt: prompt });
  t.after(failing.close);
  const stdout = captureStream();
  const stderr = captureStream();
  assert.equal(await runBridge(
    ['-p', prompt, '--output-format', 'stream-json'],
    { env: bridgeEnv(failing.url), stdout: stdout.stream, stderr: stderr.stream, cwd: os.tmpdir(), terminationPromise: new Promise(() => {}) },
  ), 1);
  const diagnostics = `${stdout.value()}${stderr.value()}`;
  assert.doesNotMatch(diagnostics, /redaction-prompt-value/);
  assert.doesNotMatch(diagnostics, /foxwarm-secret/);
  assert.equal(jsonLines(stdout.value()).filter(event => event.type === 'result' && event.is_error).length, 1);

  const unauthorizedOut = captureStream();
  const unauthorizedErr = captureStream();
  assert.equal(await runBridge(
    ['-p', prompt, '--output-format', 'stream-json'],
    {
      env: bridgeEnv(failing.url, { FOXWARM_MULTICA_TOKEN: 'wrong-token' }),
      stdout: unauthorizedOut.stream,
      stderr: unauthorizedErr.stream,
      cwd: os.tmpdir(),
      terminationPromise: new Promise(() => {}),
    },
  ), 1);
  assert.match(unauthorizedErr.value(), /HTTP 401/);
  assert.doesNotMatch(`${unauthorizedOut.value()}${unauthorizedErr.value()}`, /redaction-prompt-value|foxwarm-secret|wrong-token/);

});

test('hard-killed bridge leaves an orphan watchdog that forwards /stop without protocol duplication', async t => {
  let releaseMessage;
  let releaseStop;
  const messageReceived = new Promise(resolve => { releaseMessage = resolve; });
  const stopReceived = new Promise(resolve => { releaseStop = resolve; });
  const fake = await createFakeFoxwarm({ hold: true, onMessage: releaseMessage, onStop: releaseStop });
  t.after(fake.close);
  const child = spawn(process.execPath, [path.join(__dirname, 'multicaBridge.js'), '-p', 'hard cancel', '--output-format', 'stream-json'], {
    cwd: os.tmpdir(),
    env: bridgeEnv(fake.url),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  await messageReceived;
  child.kill('SIGKILL');
  const exit = await new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  assert.deepEqual(exit, { code: null, signal: 'SIGKILL' }, stderr);
  await Promise.race([
    stopReceived,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('watchdog did not forward /stop')), 5_000);
      timer.unref();
    }),
  ]);
  assert.equal(fake.state.stops, 1);
  const events = jsonLines(stdout);
  assert.equal(events.filter(event => event.type === 'system').length, 1);
  assert.equal(events.filter(event => event.type === 'result').length, 0);
});
