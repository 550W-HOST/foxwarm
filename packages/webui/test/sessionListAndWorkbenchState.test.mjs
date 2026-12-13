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

test('workbench normalization persists System, Setup, Logs and Tasks tabs and folds a saved Nodes tab into System', async () => {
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

  // An existing System tab absorbs the former Nodes page.
  assert.deepEqual(normalized.root.tabIds, ['system:agents', 'system:setup', 'system:logs', 'system:tasks'])
  assert.equal(normalized.root.activeTabId, 'system:setup')
  assert.deepEqual(normalized.tabsById['system:agents'], { id: 'system:agents', type: 'agents', title: 'System' })
  assert.equal(normalized.tabsById['system:setup'].type, 'setup')
  assert.equal(normalized.tabsById['system:logs'].type, 'logs')
  assert.equal(normalized.tabsById['system:tasks'].type, 'tasks')
  assert.equal(normalized.tabsById['system:nodes'], undefined)

  // Without one, the Nodes tab becomes the System tab on its Nodes section, in the same place.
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
  assert.deepEqual(nodesOnly.tabsById['system:agents'], { id: 'system:agents', type: 'agents', title: 'System', section: 'nodes' })
  assert.equal(nodesOnly.focusedPaneId, 'right')
  // Written state is already in the new form.
  assert.deepEqual(normalizePersistedWorkbenchState(nodesOnly), nodesOnly)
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
