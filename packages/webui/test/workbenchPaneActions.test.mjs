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
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const pane = (id, tabIds = [`${id}-tab`], extra = {}) => ({ id, kind: 'pane', tabIds, activeTabId: tabIds[0] || null, collapsed: false, ...extra })
const split = (id, direction, children, sizes) => ({ id, kind: 'split', direction, sizes: sizes || children.map(() => 100 / children.length), children })
const neighbors = (utils, root, id, measured) => utils.findAdjacentPanes(root, id, measured).map(({ paneId, edge }) => `${edge}:${paneId}`)

test('adjacent panes follow the split tree and list several neighbors along one edge in screen order', async () => {
  const utils = await loadTypeScriptModule('../src/workbench/utils.ts')
  // A | B
  //   | C
  const nested = split('root', 'row', [pane('a'), split('right', 'column', [pane('b'), pane('c')])])
  assert.deepEqual(neighbors(utils, nested, 'a'), ['right:b', 'right:c'])
  assert.deepEqual(neighbors(utils, nested, 'b'), ['left:a', 'bottom:c'])
  assert.deepEqual(neighbors(utils, nested, 'c'), ['left:a', 'top:b'])

  // A splits twice to the right: the inner split has the same direction.
  const sameDirection = split('root', 'row', [pane('a'), split('inner', 'row', [pane('b'), pane('c')])])
  assert.deepEqual(neighbors(utils, sameDirection, 'a'), ['right:b'])
  assert.deepEqual(neighbors(utils, sameDirection, 'b'), ['left:a', 'right:c'])
  assert.deepEqual(neighbors(utils, sameDirection, 'c'), ['left:b'])

  assert.deepEqual(neighbors(utils, pane('alone'), 'alone'), [])
  assert.deepEqual(neighbors(utils, nested, 'missing'), [])
})

test('adjacent panes across a grid are only those that overlap the shared edge', async () => {
  const utils = await loadTypeScriptModule('../src/workbench/utils.ts')
  // A  | B
  // C | D      (the lower divider sits further left)
  const grid = split('root', 'column', [
    split('upper', 'row', [pane('a'), pane('b')], [50, 50]),
    split('lower', 'row', [pane('c'), pane('d')], [30, 70]),
  ])
  assert.deepEqual(neighbors(utils, grid, 'a'), ['right:b', 'bottom:c', 'bottom:d'])
  assert.deepEqual(neighbors(utils, grid, 'b'), ['left:a', 'bottom:d'])
  assert.deepEqual(neighbors(utils, grid, 'c'), ['right:d', 'top:a'])
  assert.deepEqual(neighbors(utils, grid, 'd'), ['left:c', 'top:a', 'top:b'])

  // Aligned dividers: panes that meet only at a corner aren't neighbors.
  const aligned = split('root', 'column', [
    split('upper', 'row', [pane('a'), pane('b')], [50, 50]),
    split('lower', 'row', [pane('c'), pane('d')], [50, 50]),
  ])
  assert.deepEqual(neighbors(utils, aligned, 'a'), ['right:b', 'bottom:c'])
  assert.deepEqual(neighbors(utils, aligned, 'd'), ['left:c', 'top:b'])

  // Rendered boxes win when they cover every pane: here A is a collapsed 48px rail, so it no longer
  // reaches D, and the stored sizes alone would say it does.
  const measured = new Map([
    ['a', { left: 0, top: 0, right: 48, bottom: 300 }],
    ['b', { left: 54, top: 0, right: 1000, bottom: 300 }],
    ['c', { left: 0, top: 306, right: 300, bottom: 600 }],
    ['d', { left: 306, top: 306, right: 1000, bottom: 600 }],
  ])
  assert.deepEqual(neighbors(utils, grid, 'a', measured), ['right:b', 'bottom:c'])
  assert.deepEqual(neighbors(utils, grid, 'b', measured), ['left:a', 'bottom:c', 'bottom:d'])
  // Boxes that miss a pane fall back to the stored sizes.
  measured.delete('d')
  assert.deepEqual(neighbors(utils, grid, 'a', measured), ['right:b', 'bottom:c', 'bottom:d'])
})

test('several neighbors along one edge are named by place, or numbered when there are more than three', async () => {
  const { getEdgeNeighborPosition } = await loadTypeScriptModule('../src/workbench/utils.ts')
  const places = count => Array.from({ length: count }, (_, index) => getEdgeNeighborPosition(index, count))
  assert.deepEqual(places(2), ['start', 'end'])
  assert.deepEqual(places(3), ['start', 'middle', 'end'])
  assert.deepEqual(places(5), [1, 2, 3, 4, 5])
})

test('a removed pane gives its share to the neighbor that receives its tabs', async () => {
  const { removePaneFromLayout } = await loadTypeScriptModule('../src/workbench/utils.ts')
  const row = split('root', 'row', [pane('a'), pane('b'), pane('c')], [30, 40, 30])
  assert.deepEqual(removePaneFromLayout(row, 'b', 'c').node.sizes, [30, 70])
  assert.deepEqual(removePaneFromLayout(row, 'b', 'a').node.sizes, [70, 30])
  assert.deepEqual(removePaneFromLayout(row, 'b').node.sizes, [30, 30])
  // A receiver inside the neighboring subtree grows that subtree.
  const nested = split('root', 'row', [pane('a'), pane('b'), split('right', 'column', [pane('c'), pane('d')])], [30, 40, 30])
  assert.deepEqual(removePaneFromLayout(nested, 'b', 'd').node.sizes, [30, 70])
  // A receiver reached through another split leaves the removed share to the pane's own siblings.
  const across = split('root', 'column', [pane('top'), split('lower', 'row', [pane('a'), pane('b'), pane('c')], [30, 40, 30])])
  assert.deepEqual(removePaneFromLayout(across, 'b', 'top').node.children[1].sizes, [30, 30])
})

test('merging a pane moves its tabs in order behind the destination\'s and shows the tab it showed', async () => {
  const storage = new Map()
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) }
  const { useWorkbenchStore } = await loadTypeScriptModule('../src/workbench/store.ts')
  const tab = (id, extra = {}) => ({ id, type: 'chat', sessionId: id, title: id, ...extra })
  const tabsById = Object.fromEntries(['a1', 'a2', 'b1', 'b2', 'b3', 'c1'].map(id => [id, tab(id, id === 'b3' ? { preview: true } : {})]))
  useWorkbenchStore.setState({
    tabsById,
    root: split('root', 'row', [
      pane('left', ['a1', 'a2'], { activeTabId: 'a2', recentTabIds: ['a2', 'a1'], collapsed: true }),
      pane('middle', ['b1', 'b2', 'b3'], { activeTabId: 'b2', recentTabIds: ['b2', 'b3', 'b1'] }),
      pane('right', ['c1']),
    ], [20, 50, 30]),
    focusedPaneId: 'middle',
    recentPaneIds: ['middle', 'right', 'left'],
  })

  useWorkbenchStore.getState().mergePaneInto('middle', 'left')
  let state = useWorkbenchStore.getState()
  assert.deepEqual(state.root.children.map(child => child.id), ['left', 'right'])
  assert.deepEqual(state.root.sizes, [70, 30], 'the destination takes the merged pane\'s space')
  const left = state.root.children[0]
  assert.deepEqual(left.tabIds, ['a1', 'a2', 'b1', 'b2', 'b3'])
  assert.equal(left.activeTabId, 'b2')
  assert.equal(left.collapsed, false, 'a collapsed destination opens to show the merged tabs')
  assert.deepEqual(left.recentTabIds, ['b2', 'a2', 'b3', 'b1', 'a1'])
  assert.equal(state.focusedPaneId, 'left')
  assert.deepEqual(state.recentPaneIds, ['left', 'right'])
  assert.equal(state.tabsById, tabsById, 'tab records, including preview flags, are untouched')

  // Closing the merged-in tab returns to what the destination showed before.
  useWorkbenchStore.getState().removeTab('b2')
  assert.equal(useWorkbenchStore.getState().root.children[0].activeTabId, 'a2')

  // Merging the last two panes leaves one pane; a pane can't merge into itself or a missing pane.
  useWorkbenchStore.getState().mergePaneInto('right', 'right')
  useWorkbenchStore.getState().mergePaneInto('right', 'gone')
  assert.equal(useWorkbenchStore.getState().root.kind, 'split')
  useWorkbenchStore.getState().mergePaneInto('right', 'left')
  state = useWorkbenchStore.getState()
  assert.equal(state.root.kind, 'pane')
  assert.deepEqual(state.root.tabIds, ['a1', 'a2', 'b1', 'b3', 'c1'])
  assert.equal(state.root.activeTabId, 'c1')
})

test('reopening closed tabs restores the batch in its pane and order, or in the current pane when that pane is gone', async () => {
  const storage = new Map()
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) }
  const { useWorkbenchStore } = await loadTypeScriptModule('../src/workbench/store.ts')
  const tab = (id, extra = {}) => ({ id, type: 'chat', sessionId: id, title: id, ...extra })
  const tabsById = Object.fromEntries(['a1', 'a2', 'a3', 'b1', 'b2'].map(id => [id, tab(id, id === 'a1' ? { preview: true } : {})]))
  useWorkbenchStore.setState({
    tabsById,
    root: split('root', 'row', [
      pane('left', ['a1', 'a2', 'a3'], { activeTabId: 'a2' }),
      pane('right', ['b1', 'b2'], { activeTabId: 'b1' }),
    ], [60, 40]),
    focusedPaneId: 'left',
    recentPaneIds: ['left', 'right'],
    closedTabBatches: [],
  })

  // Closing other tabs around a2: a1 and a3 close as one batch, leaving a2 and the right pane.
  useWorkbenchStore.getState().recordClosedTabs('left', [
    { tab: tabsById.a1, index: 0 },
    { tab: tabsById.a3, index: 2 },
  ], 'a2')
  useWorkbenchStore.getState().removeTab('a1')
  useWorkbenchStore.getState().removeTab('a3')
  useWorkbenchStore.getState().focusPane('right')
  let reopen = useWorkbenchStore.getState().reopenLastClosedTabs()
  let state = useWorkbenchStore.getState()
  assert.deepEqual(reopen, { paneId: 'left', tabId: 'a2', restoredTabIds: ['a1', 'a3'] })
  assert.deepEqual(state.root.children[0].tabIds, ['a1', 'a2', 'a3'], 'original places around the surviving tab')
  assert.equal(state.root.children[0].activeTabId, 'a2')
  assert.equal(state.root.children[1].tabIds.join(), 'b1,b2', 'the other pane is untouched')
  assert.equal(state.focusedPaneId, 'left')
  assert.equal(state.tabsById.a1.preview, true, 'restored tab records keep their flags')
  assert.equal(state.closedTabBatches.length, 0)

  // A tab closed on the right is already open in the left pane when the close is undone.
  state.recordClosedTabs('right', [{ tab: tabsById.a1, index: 0 }], 'a1')
  state.focusPane('right')
  assert.equal(state.reopenLastClosedTabs().tabId, 'a1')
  state = useWorkbenchStore.getState()
  assert.equal(state.focusedPaneId, 'left')
  assert.equal(state.root.children[0].activeTabId, 'a1')
  assert.equal(state.closedTabBatches.length, 0)

  // Closing a pane's last tabs removes the pane; reopening puts the batch in the current pane.
  useWorkbenchStore.setState({
    tabsById,
    root: split('root', 'row', [
      pane('stay', ['a1', 'a2'], { activeTabId: 'a2' }),
      pane('gone', ['b1', 'b2'], { activeTabId: 'b1' }),
    ], [50, 50]),
    focusedPaneId: 'gone',
    recentPaneIds: ['gone', 'stay'],
    closedTabBatches: [],
  })
  useWorkbenchStore.getState().recordClosedTabs('gone', [
    { tab: tabsById.b1, index: 0 },
    { tab: tabsById.b2, index: 1 },
  ], 'b1')
  useWorkbenchStore.getState().removeTab('b1')
  useWorkbenchStore.getState().removeTab('b2')
  state = useWorkbenchStore.getState()
  assert.equal(state.root.kind, 'pane')
  reopen = state.reopenLastClosedTabs()
  state = useWorkbenchStore.getState()
  assert.equal(reopen.paneId, 'stay')
  assert.equal(reopen.tabId, 'b1')
  assert.deepEqual(state.root.tabIds, ['a1', 'a2', 'b1', 'b2'], 'restored in batch order in the current pane')
  assert.equal(state.root.activeTabId, 'b1')
  assert.equal(state.focusedPaneId, 'stay')

  // The window keeps only its ten latest close operations, and none is persisted.
  useWorkbenchStore.setState({ closedTabBatches: [] })
  for (let index = 0; index < 12; index += 1) {
    useWorkbenchStore.getState().recordClosedTabs('pane', [{ tab: tab(`x${index}`), index: 0 }], `x${index}`)
  }
  state = useWorkbenchStore.getState()
  assert.deepEqual(state.closedTabBatches.map(batch => batch.entries[0].tab.id), ['x11', 'x10', 'x9', 'x8', 'x7', 'x6', 'x5', 'x4', 'x3', 'x2'])
  const options = useWorkbenchStore.persist.getOptions()
  const persisted = (await options.storage.getItem(options.name)).state
  assert.equal(Object.hasOwn(persisted, 'closedTabBatches'), false, 'closed tab history stays in window memory')
})
