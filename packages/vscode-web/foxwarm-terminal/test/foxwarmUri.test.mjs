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
const { parseFoxwarmUri, getWorkspaceTerminalTarget, isTerminalInsideWorkspace, shouldKillBackendTerminal } = require('../dist/extension.js');

function uri(value) {
  const parsed = new URL(value);
  return {
    scheme: parsed.protocol.slice(0, -1),
    authority: parsed.host,
    path: parsed.pathname,
    toString: () => value,
  };
}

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

test('an empty persisted workspace without master targets its own Node', () => {
  const workspaceFile = uri('foxwarm://workspace/node-sandbox%252Fbox.code-workspace');
  const target = getWorkspaceTerminalTarget([], workspaceFile);
  assert.equal(target.nodeId, 'sandbox/box');
  assert.throws(() => parseFoxwarmUri(workspaceFile), /Unsupported foxwarm URI authority/);
});
