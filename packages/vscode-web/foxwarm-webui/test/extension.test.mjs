import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import Module from 'node:module';

class MockUri {
  constructor(scheme, authority, path, query = '', fragment = '') {
    this.scheme = scheme;
    this.authority = authority;
    this.path = path;
    this.query = query;
    this.fragment = fragment;
  }
  static from(value) {
    return new MockUri(value.scheme, value.authority || '', value.path || '', value.query || '', value.fragment || '');
  }
  static parse(value) {
    const parsed = new URL(value);
    return new MockUri(parsed.protocol.slice(0, -1), parsed.host, parsed.pathname, parsed.search.slice(1), parsed.hash.slice(1));
  }
  toString() {
    return `${this.scheme}://${this.authority}${this.path}${this.query ? `?${this.query}` : ''}`;
  }
}

const executed = [];
let tabChangeHandler;
const tabGroups = {
  activeTabGroup: { activeTab: null },
  all: [],
  onDidChangeTabs(handler) { tabChangeHandler = handler; return disposable(); },
  onDidChangeTabGroups: () => disposable(),
};
const disposable = () => ({ dispose() {} });
const vscodeMock = {
  Uri: MockUri,
  commands: {
    registerCommand: () => disposable(),
    executeCommand: async (id, ...args) => {
      executed.push({ id, args });
      if (id === 'vscode.openWith') {
        const tab = { input: { uri: args[0], viewType: args[1] } };
        tabGroups.activeTabGroup.activeTab = tab;
        tabGroups.all = [{ activeTab: tab }];
        tabChangeHandler?.({ opened: [tab], closed: [], changed: [tab] });
      }
    },
  },
  window: {
    registerWebviewViewProvider: () => disposable(),
    registerCustomEditorProvider: () => disposable(),
    tabGroups,
  },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};

const extension = createRequire(import.meta.url)('../dist/extension.js');
Module._load = originalLoad;

function mockContext(values = new Map()) {
  return {
    extensionUri: MockUri.parse('https://example.test/proxy/vscode-web/extensions/foxwarm-webui'),
    subscriptions: [],
    workspaceState: {
      values: new Map(),
      get(key, fallback) { return this.values.has(key) ? this.values.get(key) : fallback; },
      async update(key, value) { this.values.set(key, value); },
    },
    globalState: {
      values,
      get(key, fallback) { return this.values.has(key) ? this.values.get(key) : fallback; },
      async update(key, value) { this.values.set(key, value); },
    },
  };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('reads legacy open-session restore state and writes the generalized target state', async () => {
  tabGroups.activeTabGroup.activeTab = null;
  executed.length = 0;
  const values = new Map([
    ['foxwarm-webui.openSessions.v1', [{ sessionId: 'agent/legacy', title: 'Legacy' }]],
  ]);
  const context = mockContext(values);
  extension.activate(context);
  await tick();
  await tick();
  assert.equal(executed.filter(item => item.id === 'vscode.openWith').at(-1).args[1], 'foxwarm-webui.chatEditor');
  assert.deepEqual(context.workspaceState.values.get('foxwarm-webui.openTabs.v2'), [{ kind: 'session', sessionId: 'agent/legacy', title: 'Legacy' }]);
});

test('an Agent page waits for the Agents editor and reaches it once', async () => {
  const controller = new extension.FoxwarmWebUiController(mockContext());
  const posted = [];
  const panel = { webview: { options: {}, html: '', postMessage: async message => { posted.push(message); }, onDidReceiveMessage: disposable }, onDidDispose: disposable };
  await controller.handleHostMessage({ type: 'open-agents', agent: 'reader', tab: 'rules' });
  assert.equal(executed.at(-1).args[1], 'foxwarm-webui.agentsEditor');
  controller.resolveCustomEditor(controller.openCustomDocument(executed.at(-1).args[0]), panel);
  assert.deepEqual(posted, []);
  await controller.handleHostMessage({ type: 'agents-ready' }, panel.webview);
  assert.deepEqual(posted.map(({ type, agent, tab }) => ({ type, agent, tab })), [{ type: 'show-agent', agent: 'reader', tab: 'rules' }]);
  // Already open: shown at once. Without an Agent the editor stays where it is.
  await controller.handleHostMessage({ type: 'open-agents', agent: 'other' });
  assert.deepEqual([posted.length, posted[1].agent, posted[1].tab], [2, 'other', 'overview']);
  await controller.handleHostMessage({ type: 'open-agents' });
  assert.equal(posted.length, 2);
});
