import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import Module from 'node:module';

class EventEmitter {
  constructor() {
    this.event = () => undefined;
  }
  fire() {}
  dispose() {}
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') {
    return {
      EventEmitter,
      workspace: { workspaceFolders: undefined },
      window: { registerTerminalProfileProvider: () => ({ dispose() {} }), createTerminal: () => ({ show() {} }) },
      commands: { registerCommand: () => ({ dispose() {} }) },
      TerminalProfile: class TerminalProfile { constructor(options) { this.options = options; } },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const { ensureSupportedTarget, getWorkspaceTerminalTarget, isTerminalInsideWorkspace, parseFoxwarmUri, shouldKillBackendTerminal } = require('../dist/extension.js');

function uri(value) {
  const parsed = new URL(value);
  return {
    scheme: parsed.protocol.slice(0, -1),
    authority: parsed.host,
    path: parsed.pathname,
    toString: () => value,
  };
}

test('parses foxwarm workspace URI into terminal target', () => {
  assert.deepEqual(parseFoxwarmUri(uri('foxwarm://node+master/app/packages')), {
    namespace: 'node',
    nodeId: 'master',
    realPath: '/app/packages',
  });
});

test('derives terminal target from first workspace folder', () => {
  const target = getWorkspaceTerminalTarget([{ uri: uri('foxwarm://node+master/tmp/hello%20world') }]);
  assert.equal(target.nodeId, 'master');
  assert.equal(target.realPath, '/tmp/hello world');
});

test('derives a remote node terminal target without falling back to master', () => {
  const target = getWorkspaceTerminalTarget([{ uri: uri('foxwarm://node+worker-1/workspace/src') }]);
  assert.equal(target.nodeId, 'worker-1');
  assert.equal(target.realPath, '/workspace/src');
});

test('supports legacy workspace URI shape', () => {
  const target = getWorkspaceTerminalTarget([{ uri: uri('foxwarm://node/master/app') }]);
  assert.equal(target.nodeId, 'master');
  assert.equal(target.realPath, '/app');
});

test('defaults to master root when no workspace folder exists', () => {
  assert.deepEqual(getWorkspaceTerminalTarget(undefined), {
    namespace: 'node',
    nodeId: 'master',
    realPath: '/',
  });
});

test('restores only terminals on the workspace node and inside its path boundary', () => {
  const workspace = { nodeId: 'master', realPath: '/app' };
  assert.equal(isTerminalInsideWorkspace({ id: 'one', nodeId: 'master', cwd: '/app' }, workspace), true);
  assert.equal(isTerminalInsideWorkspace({ id: 'two', nodeId: 'master', cwd: '/app/src' }, workspace), true);
  assert.equal(isTerminalInsideWorkspace({ id: 'three', nodeId: 'master', cwd: '/application' }, workspace), false);
  assert.equal(isTerminalInsideWorkspace({ id: 'four', nodeId: 'worker', cwd: '/app' }, workspace), false);
  assert.equal(isTerminalInsideWorkspace({ id: 'five', nodeId: 'worker', cwd: '/app/src' }, { nodeId: 'worker', realPath: '/app' }), true);
});

test('kills backend terminals only for explicit user close reasons', () => {
  assert.equal(shouldKillBackendTerminal(3), true);
  assert.equal(shouldKillBackendTerminal(1), false);
  assert.equal(shouldKillBackendTerminal(2), false);
  assert.equal(shouldKillBackendTerminal(4), false);
  assert.equal(shouldKillBackendTerminal(undefined), false);
});

test('empty Node workspaces retain their own terminal namespace', () => {
  assert.deepEqual(getWorkspaceTerminalTarget([], uri('foxwarm://node+master/state/node-development%252Freview.code-workspace')), {
    namespace: 'node', nodeId: 'development/review', realPath: '/',
  });
});

test('accepts native and Provider-qualified Node IDs for terminal targets and rejects malformed ones', () => {
  for (const nodeId of ['master', 'worker-1', 'relay/svc', 'development/code-per-node']) {
    assert.equal(ensureSupportedTarget({ nodeId, cwd: '/work' }).nodeId, nodeId);
  }
  for (const nodeId of ['', 'a/b/c', '/svc', 'relay/', 'relay/../x', 'bad id', 'relay/-x']) {
    assert.throws(() => ensureSupportedTarget({ nodeId, cwd: '/work' }), /Invalid Foxwarm terminal node id/);
  }
  const target = getWorkspaceTerminalTarget([{ uri: uri('foxwarm://node+relay%2Fsvc/work/repository') }]);
  assert.equal(target.nodeId, 'relay/svc');
  assert.equal(ensureSupportedTarget({ nodeId: target.nodeId, cwd: target.realPath }).nodeId, 'relay/svc');
});

test('an empty persisted workspace without master targets its own Node', () => {
  const workspaceFile = uri('foxwarm://workspace/node-sandbox%252Fbox.code-workspace');
  const target = getWorkspaceTerminalTarget([], workspaceFile);
  assert.equal(target.nodeId, 'sandbox/box');
  assert.throws(() => parseFoxwarmUri(workspaceFile), /Unsupported foxwarm URI authority/);
});
