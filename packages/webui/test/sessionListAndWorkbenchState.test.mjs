import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({
    entryPoints: [new URL(relativePath, import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  const source = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}

test('workbench normalization ignores and removes legacy tab pinned state', async () => {
  const { normalizePersistedWorkbenchState } = await loadTypeScriptModule('../src/workbench/utils.ts')
  const normalized = normalizePersistedWorkbenchState({
    version: 4,
    tabsById: {
      'chat:one': {
        id: 'chat:one',
        type: 'chat',
        sessionId: 'one',
        title: 'One',
        pinned: true,
      },
      'terminal:two': {
        id: 'terminal:two',
        type: 'terminal',
        title: 'Two',
        cwd: '/tmp',
        pinned: false,
      },
      'vscode-web': {
        id: 'vscode-web',
        type: 'vscode',
        title: 'VS Code',
      },
    },
    root: {
      id: 'pane-one',
      kind: 'pane',
      tabIds: ['chat:one', 'terminal:two', 'vscode-web'],
      activeTabId: 'terminal:two',
    },
    focusedPaneId: 'pane-one',
  })

  assert.deepEqual(normalized.root.tabIds, ['chat:one', 'terminal:two', 'vscode-web:master'])
  assert.equal(normalized.root.activeTabId, 'terminal:two')
  assert.equal(normalized.focusedPaneId, 'pane-one')
  assert.equal(Object.hasOwn(normalized.tabsById['chat:one'], 'pinned'), false)
  assert.equal(Object.hasOwn(normalized.tabsById['terminal:two'], 'pinned'), false)
  assert.equal(normalized.tabsById['vscode-web:master'].type, 'vscode')
  assert.equal(normalized.tabsById['vscode-web:master'].title, 'Code · master')
})

test('workbench normalization preserves positions and selection of old pages as Management tabs', async () => {
  const { normalizePersistedWorkbenchState } = await loadTypeScriptModule('../src/workbench/utils.ts')
  const normalized = normalizePersistedWorkbenchState({
    version: 4,
    tabsById: {
      'system:agents': { id: 'system:agents', type: 'agents', title: 'Agents' },
      'system:setup': { id: 'system:setup', type: 'setup', title: 'Setup' },
      'system:logs': { id: 'system:logs', type: 'logs', title: 'Logs' },
      'system:nodes': { id: 'system:nodes', type: 'nodes', title: 'Nodes' },
      'system:tasks': { id: 'system:tasks', type: 'tasks', title: 'Tasks' },
    },
    root: {
      id: 'pane-system',
      kind: 'pane',
      tabIds: ['system:agents', 'system:setup', 'system:logs', 'system:tasks', 'system:nodes'],
      activeTabId: 'system:setup',
    },
    focusedPaneId: 'pane-system',
  })

  assert.deepEqual(normalized.root.tabIds, ['system:agents', 'manage:appearance', 'manage:logs', 'manage:tasks', 'manage:nodes'])
  assert.equal(normalized.root.activeTabId, 'manage:appearance')
  assert.equal(normalized.tabsById['system:agents'].type, 'agents')
  for (const section of ['appearance', 'logs', 'tasks', 'nodes']) {
    const tab = normalized.tabsById[`manage:${section}`]
    assert.equal(tab.type, 'manage')
    assert.equal(tab.section, section)
  }
  assert.deepEqual(normalizePersistedWorkbenchState(normalized), normalized)

  const both = normalizePersistedWorkbenchState({
    version: 4,
    tabsById: {
      'system:agents': { id: 'system:agents', type: 'agents', title: 'System', section: 'nodes' },
      'system:nodes': { id: 'system:nodes', type: 'nodes', title: 'Nodes' },
    },
    root: { id: 'pane', kind: 'pane', tabIds: ['system:agents', 'system:nodes'], activeTabId: 'system:nodes' },
    focusedPaneId: 'pane',
  })
  assert.equal(both.tabsById['system:agents'].section, 'overview')
  assert.equal(both.root.activeTabId, 'manage:nodes')
  assert.equal(both.tabsById['manage:nodes'].section, 'nodes')

  // Without one, the Nodes tab becomes the center on its Nodes section, in the same place.
  const nodesOnly = normalizePersistedWorkbenchState({
    version: 4,
    tabsById: {
      'chat:a': { id: 'chat:a', type: 'chat', title: 'a', sessionId: 'a' },
      'system:nodes': { id: 'system:nodes', type: 'nodes', title: 'Nodes' },
    },
    root: {
      id: 'split', kind: 'split', direction: 'row', sizes: [1, 1], children: [
        { id: 'left', kind: 'pane', tabIds: ['chat:a'], activeTabId: 'chat:a' },
        { id: 'right', kind: 'pane', tabIds: ['system:nodes'], activeTabId: 'system:nodes', collapsed: true },
      ],
    },
    focusedPaneId: 'right',
  })
  assert.deepEqual(nodesOnly.root.children.map(child => [child.id, child.tabIds, child.activeTabId, child.collapsed]), [['left', ['chat:a'], 'chat:a', false], ['right', ['system:agents'], 'system:agents', true]])
  assert.deepEqual(nodesOnly.tabsById['system:agents'], { id: 'system:agents', type: 'agents', title: 'Management', section: 'nodes' })
  assert.equal(nodesOnly.focusedPaneId, 'right')
  // Written state is already in the new form.
  assert.deepEqual(normalizePersistedWorkbenchState(nodesOnly), nodesOnly)
})

test('saved General locations reopen as one Appearance section', async () => {
  const { normalizePersistedWorkbenchState } = await loadTypeScriptModule('../src/workbench/utils.ts')
  const normalize = (...tabs) => normalizePersistedWorkbenchState({
    version: 4, tabsById: Object.fromEntries(tabs.map(tab => [tab.id, tab])),
    root: { id: 'pane', kind: 'pane', tabIds: tabs.map(tab => tab.id), activeTabId: tabs[0].id },
    focusedPaneId: 'pane',
  })
  const center = { id: 'system:agents', type: 'agents', title: 'Management', section: 'general' }
  const general = { id: 'manage:general', type: 'manage', title: 'General', section: 'general' }
  const appearance = { id: 'manage:appearance', type: 'manage', title: 'Appearance', section: 'appearance' }
  assert.equal(normalize(center).tabsById[center.id].section, 'appearance')
  const migrated = normalize(general)
  assert.equal(migrated.root.activeTabId, appearance.id)
  assert.equal(migrated.tabsById[appearance.id].section, 'appearance')
  assert.deepEqual(normalizePersistedWorkbenchState(migrated), migrated)
  assert.deepEqual(normalize(general, appearance).root.tabIds, [appearance.id])
  assert.equal(normalize(center, appearance).tabsById[center.id].section, 'overview')
})

test('overlapping global session refreshes cannot let an older response hide a new child', async () => {
  const {
    applyLatestSessionListRequest,
    createLatestSessionListRequestGate,
  } = await loadTypeScriptModule('../src/sessionListRefresh.ts')

  const gate = createLatestSessionListRequestGate()
  const applied = []
  let resolveOlder
  let resolveNewer
  const olderResponse = new Promise(resolve => { resolveOlder = resolve })
  const newerResponse = new Promise(resolve => { resolveNewer = resolve })

  const olderRefresh = applyLatestSessionListRequest(gate, () => olderResponse, sessions => applied.push(sessions))
  const newerRefresh = applyLatestSessionListRequest(gate, () => newerResponse, sessions => applied.push(sessions))

  resolveNewer([{ id: 'parent' }, { id: 'parent_child', parentSessionId: 'parent' }])
  await newerRefresh
  resolveOlder([{ id: 'parent' }])
  await olderRefresh

  assert.deepEqual(applied, [[{ id: 'parent' }, { id: 'parent_child', parentSessionId: 'parent' }]])
})

test('a child row names its Agent only when it differs from its parent row', async () => {
  const { getSessionListAgentTag } = await loadTypeScriptModule('../src/sessionListPresentation.ts')
  const parent = { id: 'coord/eval-host', agent: 'coord', pinned: true }
  assert.equal(getSessionListAgentTag({ id: 'evals/runner', agent: 'evals' }, 'evals/runner', parent), 'evals')
  assert.equal(getSessionListAgentTag({ id: 'coord/helper', agent: 'coord' }, '/helper', parent), null)
  // The default Agent is named too when it differs from the parent's.
  assert.equal(getSessionListAgentTag({ id: 'side', agent: 'main' }, 'side', parent), 'main')
  assert.equal(getSessionListAgentTag({ id: 'side' }, 'side', { id: 'main' }), null)
  // Top-level rows keep their rule: pinned rows and titles naming the Agent carry no tag.
  assert.equal(getSessionListAgentTag({ id: 'evals/runner', agent: 'evals' }, 'evals/runner'), null)
  assert.equal(getSessionListAgentTag({ id: 'evals/runner', agent: 'evals' }, 'Runner'), 'evals')
  assert.equal(getSessionListAgentTag({ id: 'evals/runner', agent: 'evals', pinned: true }, 'Runner'), null)
})
