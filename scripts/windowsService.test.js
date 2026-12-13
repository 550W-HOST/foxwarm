'use strict';
require('./test/test-process-env.cjs').initializeTestEnvironment();

const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { getControlPath, requestControl } = require('./windowsService');

test('requestControl keeps the pipe open for the server response', async t => {
  const controlPath = getControlPath(`roundtrip-${process.pid}-${Date.now()}`);
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    socket.once('data', command => socket.end(JSON.stringify({ ok: command.trim() === 'status' })));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(controlPath, resolve);
  });
  t.after(() => server.close());

  assert.deepEqual(await requestControl(controlPath, 'status'), { ok: true });
});
