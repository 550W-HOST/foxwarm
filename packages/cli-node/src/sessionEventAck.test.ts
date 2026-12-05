require('../../../scripts/test/test-process-env.cjs').initializeTestEnvironment();
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { NodeClient } from './client';
import { setNodeToolSessionEventDispatcher } from '../../shared/dist/nodeTools';
import { getNodeAgentDir } from '../../shared/dist/nodeFileTransfer';

async function clientWithResponder(responder: (request: any) => any) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-node-session-event-ack-'));
  const client = new NodeClient({
    host: 'http://master.invalid',
    nodeId: 'remote-a',
    authToken: 'test-auth',
    credentialsFile: path.join(root, 'credentials.json'),
    localTrigger: false,
  });
  const sent: any[] = [];
  (client as any).ws = {
    readyState: 1,
    send(raw: string) {
      const request = JSON.parse(raw);
      sent.push(request);
      queueMicrotask(() => { void (client as any).handleMessage(responder(request)); });
    },
  };
  return { client, sent, root };
}

test('CLI exec cancellation hands off waiting with partial output and completion ACK, leaving the process alive', { timeout: 15_000 }, async () => {
  const { client, sent, root } = await clientWithResponder(request => ({ type: 'session_event_accepted', requestId: request.requestId }));
  const agentName = `node_stop_${Date.now()}`;
  const ready = path.join(root, 'ready');
  const release = path.join(root, 'release');
  const running = (client as any).handleMessage(JSON.parse(JSON.stringify({ type: 'tool_call', callId: 'stop-exec', tool: 'exec',
    sessionId: 'session-a', agentName, backgroundExecId: 'calm-otter', completionCapability: 'fixture-capability',
    args: { command: `printf partial; touch '${ready}'; while [ ! -f '${release}' ]; do sleep 0.05; done; printf finished`, timeout: 60 },
  })));
  try {
    const deadline = Date.now() + 5000;
    while (!await fs.stat(ready).then(() => true, () => false)) {
      if (Date.now() > deadline) throw new Error('CLI fixture command did not become ready.');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const before = Date.now();
    await (client as any).handleMessage(JSON.parse(JSON.stringify({ type: 'tool_call_cancel', callId: 'stop-exec' })));
    await running;
    assert(Date.now() - before < 1500);
    const response = sent.find(request => request.type === 'tool_call_response');
    assert.match(response.result.output, /partial[\s\S]*not killed[\s\S]*execId: calm-otter/);
    assert(sent.some(request => request.type === 'remote_exec_background' && request.execId === 'calm-otter'));
    assert.equal((client as any).foregroundExecCalls.size, 0);
    // A late cancellation cannot attach to an exec that has already handed off.
    await (client as any).handleMessage({ type: 'tool_call_cancel', callId: 'stop-exec' });
    await fs.writeFile(release, 'finish normally');
    const completionDeadline = Date.now() + 5000;
    while (!sent.some(request => request.type === 'session_event')) {
      if (Date.now() > completionDeadline) throw new Error('CLI completion notification was not sent.');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const completion = sent.find(request => request.type === 'session_event');
    assert.equal(completion.execId, 'calm-otter');
    assert.match(completion.message, /finished/);
    const forbidden = path.join(root, 'never-started');
    const unstarted = (client as any).handleMessage({ type: 'tool_call', callId: 'unstarted-exec', tool: 'exec',
      sessionId: 'session-a', agentName, args: { command: `touch '${forbidden}'` } });
    await (client as any).handleMessage({ type: 'tool_call_cancel', callId: 'unstarted-exec' });
    await unstarted;
    const skipped = sent.find(request => request.callId === 'unstarted-exec');
    assert.equal(skipped.type, 'tool_call_error');
    assert.equal(skipped.execStarted, false);
    assert.match(skipped.error.message, /not started/);
    assert.equal(await fs.stat(forbidden).then(() => true, () => false), false);

  } finally {
    await fs.writeFile(release, 'finish normally');
    await running.catch(() => {});
    setNodeToolSessionEventDispatcher(undefined);
    await fs.rm(getNodeAgentDir(agentName), { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
});


test('JSON exec cancellation ends pending approval promptly and a late approval cannot start the command', async () => {
  const { client, sent, root } = await clientWithResponder(() => ({}));
  let approve!: (result: boolean) => void;
  let approvalSignal: AbortSignal | undefined;
  const approval = new Promise<boolean>(resolve => { approve = resolve; });
  (client as any).toolCallInterceptor = (_tool: string, _args: any, _sessionId: string, _callId: string, _timeout: number, signal: AbortSignal) => {
    approvalSignal = signal;
    return approval;
  };
  const forbidden = path.join(root, 'must-not-start');
  const running = (client as any).handleMessage({ type: 'tool_call', callId: 'approval-exec', tool: 'exec', sessionId: 'session-a', agentName: 'main',
    args: { command: `touch '${forbidden}'` } });
  try {
    const before = Date.now();
    await (client as any).handleMessage({ type: 'tool_call_cancel', callId: 'approval-exec' });
    const fallback = setTimeout(() => approve(true), 1000);
    try { await running; }
    finally { clearTimeout(fallback); }
    assert(Date.now() - before < 200, 'Stop must not wait for the approval timer');
    const skipped = sent.find(item => item.callId === 'approval-exec');
    assert.equal(skipped.type, 'tool_call_error');
    assert.equal(skipped.execStarted, false);
    assert.match(skipped.error.message, /not started/);
    assert.equal(approvalSignal?.aborted, true, 'TUI receives cancellation to remove its prompt and timer');
    approve(true);
    await approval;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.filter(item => item.callId === 'approval-exec').length, 1);
    assert.equal(await fs.stat(forbidden).then(() => true, () => false), false);
    assert.equal((client as any).foregroundExecCalls.size, 0);
  } finally {
    approve(true);
    await running.catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});
