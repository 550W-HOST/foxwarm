// Pane actions against a real Main: the pane menu merges into the panes that actually touch it and
// closes the pane's tabs by number; tab × closes one tab. Merging only rearranges tabs (the shown
// Chat, Terminal and Code keep their DOM and connection), and closing tabs leaves Sessions and PTYs
// running. FOXWARM_SCREENSHOT_DIR=<dir> also saves English and Chinese screenshots.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { codeChromeArgs, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const fixture = await createHostFixture('pane-actions', { chromeArgs: codeChromeArgs })
const STATE_KEY = 'foxwarm_workbench_state_v4'
let failed = false
try {
  // Configured models keep the App out of first-run Setup; no turn runs in this test.
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await fixture.start()
  const en = await catalog('workbench'), zh = await catalog('workbench', 'zh-CN')
  const session = async name => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
    assert.equal(created.status, 200)
    return created.body.sessionId
  }
  const [notes, research, review] = [await session('design-notes'), await session('research'), await session('review')]
  const terminal = async name => {
    const cwd = join(fixture.root, name)
    await mkdir(cwd, { recursive: true })
    const created = await fixture.api('POST', '/api/terminals', { cwd })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    return created.body.terminal
  }
  // Two terminals in one directory: their tabs share a title.
  const [server, client, serverAgain] = [await terminal('api-server'), await terminal('web-client'), await terminal('api-server')]
  const chatTab = (id, extra = {}) => ({ id: `chat:${id}`, type: 'chat', sessionId: id, title: id, ...extra })
  const terminalTab = record => ({ id: `terminal:${record.id}`, type: 'terminal', terminalId: record.id, nodeId: 'master', cwd: record.cwd, title: record.cwd.split('/').pop() })
  const tabs = Object.fromEntries([chatTab(notes), chatTab(research, { preview: true }), chatTab(review), terminalTab(server), terminalTab(client), terminalTab(serverAgain)].map(tab => [tab.id, tab]))
  const T = { notes: `chat:${notes}`, research: `chat:${research}`, review: `chat:${review}`, server: `terminal:${server.id}`, client: `terminal:${client.id}`, serverAgain: `terminal:${serverAgain.id}` }
  const pane = (id, tabIds, extra = {}) => ({ id, kind: 'pane', tabIds, activeTabId: extra.activeTabId || tabIds[0], collapsed: false, ...extra })
  const split = (id, direction, children, sizes) => ({ id, kind: 'split', direction, sizes: sizes || children.map(() => 100 / children.length), children })

  let page = await fixture.openApp()
  await page.setViewport({ width: 1280, height: 800 })
  page.on('dialog', dialog => { void dialog.accept().catch(() => {}) })
  const terminalDeletes = [], terminalStreams = []
  page.on('request', request => { if (request.method() === 'DELETE' && request.url().includes('/api/terminals/')) terminalDeletes.push(request.url()) })
  const cdp = await page.createCDPSession()
  await cdp.send('Network.enable')
  cdp.on('Network.webSocketCreated', ({ url }) => { if (url.includes('/api/terminals/stream')) terminalStreams.push(url) })

  const seed = async (root, { focus, route, tabsById = tabs }) => {
    const used = JSON.stringify(root)
    const state = { version: 4, tabsById: Object.fromEntries(Object.entries(tabsById).filter(([id]) => used.includes(JSON.stringify(id)))), root, focusedPaneId: focus, recentPaneIds: [focus] }
    // The old page can still persist a title or split change until navigation commits.
    const seedScript = await page.evaluateOnNewDocument((key, state, route) => {
      if (window !== window.top) return
      localStorage.setItem(key, JSON.stringify({ state, version: 1 }))
      history.replaceState(null, '', '#tab/' + encodeURIComponent(route))
    }, STATE_KEY, state, route)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.removeScriptToEvaluateOnNewDocument(seedScript.identifier)
    await waitForWebUiReady(page)
    await page.waitForSelector(`[data-pane-id="${focus}"]`)
    await page.waitForFunction(id => !!document.querySelector(`[data-workbench-content-tab="${id}"]`)?.style.visibility.includes('visible'), {}, route)
  }
  const layout = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).state, STATE_KEY)
  const route = () => page.evaluate(() => decodeURIComponent(location.hash))
  const actions = paneId => `[data-pane-id="${paneId}"] [data-workbench-pane-actions]`
  // The split items open every pane menu; a pane with one tab can't split and says why.
  const splits = (tabCount, copy = en) => [
    `split-right|${copy.text('workbench.pane.splitRight')}`,
    `split-down|${copy.text('workbench.pane.splitDown')}`,
    ...(tabCount > 1 ? [] : [`split-note|${copy.text('workbench.pane.splitNeedsTab')}`]),
  ]
  const menuItems = () => page.$$eval('[role="menu"] > *', nodes => nodes.map(node => {
    if (node.getAttribute('role') === 'separator') return '---'
    if (node.hasAttribute('data-context-menu-header')) return `header|${node.textContent.trim()}`
    return `${node.dataset.contextMenuKey ?? 'split-note'}|${node.textContent.trim()}`
  }))
  const openPaneMenu = async paneId => {
    await page.waitForSelector(actions(paneId), { visible: true })
    await page.click(actions(paneId))
    await page.waitForSelector('[role="menu"]', { visible: true })
    return menuItems()
  }
  const closeMenu = async () => { await page.keyboard.press('Escape'); await page.waitForSelector('[role="menu"]', { hidden: true }) }
  const title = async tabId => (await layout()).tabsById[tabId].title
  const shot = async name => { if (shots) { await mkdir(shots, { recursive: true }); await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) } }
  // A visible content host that stays the same element across a layout change kept its component.
  const mark = tabId => page.$eval(`[data-workbench-content-tab="${tabId}"]`, element => { element.dataset.paneActionsMark = 'kept' })
  const marked = tabId => page.$eval(`[data-workbench-content-tab="${tabId}"]`, element => element.dataset.paneActionsMark === 'kept')
  const terminalAlive = async record => {
    const response = await fixture.api('GET', '/api/terminals/' + encodeURIComponent(record.id))
    return response.status === 200 && response.body.terminal?.pid === record.pid
  }

  // ── Nested split: left pane beside a right column of a Chat and a Terminal.
  const nested = () => split('root', 'row', [
    pane('left', [T.notes, T.research], { activeTabId: T.research }),
    split('right', 'column', [pane('right-top', [T.review]), pane('right-bottom', [T.server])]),
  ], [55, 45])
  await seed(nested(), { focus: 'left', route: T.research })
  const reviewTitle = await title(T.review), serverTitle = await title(T.server)
  assert.deepEqual(await openPaneMenu('left'), [
    ...splits(2), '---',
    `merge:right-top|${en.text('workbench.pane.mergeAtNamed', { action: en.text('workbench.pane.mergeRight'), position: en.text('workbench.pane.position.top'), title: reviewTitle })}`,
    `merge:right-bottom|${en.text('workbench.pane.mergeAtNamed', { action: en.text('workbench.pane.mergeRight'), position: en.text('workbench.pane.position.bottom'), title: serverTitle })}`,
    '---',
    `close-tabs|${en.text('workbench.pane.closeTabs', { count: 2 })}`,
  ], 'two panes along the right edge are named by the tab each shows, top first')
  assert.equal(await page.$eval(actions('left'), button => button.getAttribute('aria-expanded')), 'true')
  await shot('nested-pane-menu-en')
  await closeMenu()
  assert.deepEqual(await openPaneMenu('right-top'), [
    ...splits(1), '---',
    `merge:left|${en.text('workbench.pane.mergeLeft')}`,
    `merge:right-bottom|${en.text('workbench.pane.mergeDown')}`,
  ])
  await closeMenu()
  assert.deepEqual(await openPaneMenu('right-bottom'), [
    ...splits(1), '---',
    `merge:left|${en.text('workbench.pane.mergeLeft')}`,
    `merge:right-top|${en.text('workbench.pane.mergeUp')}`,
  ])
  await shot('single-tab-terminal-menu-en')
  await closeMenu()
  assert.equal(await page.$$eval('[aria-label="Close pane"], [data-tooltip="Close pane"]', nodes => nodes.length), 0, 'no pane × anywhere')

  // Keyboard: Enter opens the menu on its first item; Escape returns to the button.
  await page.focus(actions('left'))
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.dataset.contextMenuKey === 'split-right')
  await page.keyboard.press('ArrowDown')
  await page.waitForFunction(() => document.activeElement?.dataset.contextMenuKey === 'split-down')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-workbench-pane-actions'))

  // Merge the left pane into the Chat at the top right: its tabs follow in order, the Chat it
  // showed stays on screen with the same component, and nothing closes.
  await page.waitForSelector(`[data-workbench-content-tab="${T.server}"] .xterm-screen`)
  await mark(T.research); await mark(T.server)
  const streamsBefore = terminalStreams.length
  await openPaneMenu('left')
  await page.click('[role="menu"] [data-context-menu-key="merge:right-top"]')
  await page.waitForSelector('[data-pane-id="left"]', { hidden: true })
  let state = await layout()
  assert.equal(state.root.kind, 'split'); assert.equal(state.root.direction, 'column')
  const top = state.root.children[0]
  assert.equal(top.id, 'right-top')
  assert.deepEqual(top.tabIds, [T.review, T.notes, T.research])
  assert.equal(top.activeTabId, T.research)
  assert.equal(state.focusedPaneId, 'right-top')
  assert.equal(state.tabsById[T.research].preview, true, 'the preview Chat stays a preview')
  assert.equal(await route(), '#tab/' + T.research)
  assert.equal(await marked(T.research), true, 'the shown Chat kept its component')
  assert.equal(await marked(T.server), true, 'the Terminal kept its component')
  assert.equal(terminalStreams.length, streamsBefore, 'no terminal reconnected')
  assert.deepEqual(terminalDeletes, [])
  await page.waitForSelector(`[data-pane-id="right-top"] [data-tab-id="${T.research}"][data-tab-active]`)
  await shot('nested-merged-en')
  // Tab × closes that tab only, and the pane returns to what it showed before the merge.
  await page.click(`[data-tab-id="${T.research}"] button[aria-label="${en.text('workbench.closeTab')}"]`)
  await page.waitForFunction(id => decodeURIComponent(location.hash) === '#tab/' + id, {}, T.review)
  state = await layout()
  assert.deepEqual(state.root.children[0].tabIds, [T.review, T.notes])
  assert.equal(state.root.children[1].id, 'right-bottom', 'the other pane is untouched')

  // ── An all-Terminal pane gets the same choices; merging it keeps the shown Terminal attached.
  await seed(split('root', 'row', [pane('chat', [T.notes]), pane('terminals', [T.server, T.client], { activeTabId: T.client })]), { focus: 'terminals', route: T.client })
  await page.waitForSelector(`[data-workbench-content-tab="${T.client}"] .xterm-screen`)
  assert.deepEqual(await openPaneMenu('terminals'), [
    ...splits(2), '---',
    `merge:chat|${en.text('workbench.pane.mergeLeft')}`,
    '---',
    `close-tabs|${en.text('workbench.pane.closeTabs', { count: 2 })}`,
  ])
  await shot('terminal-pane-menu-en')
  await mark(T.client)
  const clientStreams = terminalStreams.length
  await page.click('[role="menu"] [data-context-menu-key="merge:chat"]')
  await page.waitForSelector('[data-pane-id="terminals"]', { hidden: true })
  state = await layout()
  assert.equal(state.root.kind, 'pane')
  assert.deepEqual(state.root.tabIds, [T.notes, T.server, T.client])
  assert.equal(state.root.activeTabId, T.client)
  assert.equal(await marked(T.client), true, 'the shown Terminal kept its emulator')
  assert.equal(terminalStreams.length, clientStreams, 'merging opened no terminal connection')
  assert.deepEqual(terminalDeletes, [])
  // A lone pane has nothing to collapse into or merge with; its menu splits and closes.
  assert.equal(await page.$$eval('[data-workbench-pane-collapse]', nodes => nodes.length), 0, 'a lone pane has no Collapse')
  assert.deepEqual(await openPaneMenu(state.root.id), [...splits(3), '---', `close-tabs|${en.text('workbench.pane.closeTabs', { count: 3 })}`])
  await closeMenu()
  await page.click(`[data-tab-id="${T.server}"]`, { button: 'right' })
  await page.waitForSelector('[role="menu"]', { visible: true })
  assert(JSON.stringify(await menuItems()).includes(`close-all|${en.text('workbench.menu.closeAll')}`))
  await closeMenu()

  // ── Closing a pane's tabs closes each tab: the pane goes, its Sessions and PTYs keep running.
  await seed(split('root', 'row', [pane('chat', [T.notes]), pane('mixed', [T.research, T.server, T.client], { activeTabId: T.server })]), { focus: 'mixed', route: T.server })
  await page.click(`[data-tab-id="${T.research}"]`, { button: 'right' })
  await page.waitForSelector('[role="menu"]', { visible: true })
  const tabMenu = await menuItems()
  assert(tabMenu.includes(`close-others|${en.text('workbench.menu.closeOthers')}`), JSON.stringify(tabMenu))
  assert(tabMenu.includes(`close-all|${en.text('workbench.menu.closeAll')}`), JSON.stringify(tabMenu))
  await shot('tab-menu-en')
  await closeMenu()
  await openPaneMenu('mixed')
  await page.click('[role="menu"] [data-context-menu-key="close-tabs"]')
  await page.waitForSelector('[data-pane-id="mixed"]', { hidden: true })
  await page.waitForFunction(id => decodeURIComponent(location.hash) === '#tab/' + id, {}, T.notes)
  state = await layout()
  assert.equal(state.root.kind, 'pane'); assert.deepEqual(state.root.tabIds, [T.notes])
  assert.deepEqual(Object.keys(state.tabsById), [T.notes])
  assert.deepEqual(terminalDeletes, [], 'closing Terminal tabs detaches without ending the PTY')
  assert.equal(await terminalAlive(server), true); assert.equal(await terminalAlive(client), true)
  assert.equal((await fixture.api('GET', '/api/sessions/' + encodeURIComponent(research) + '/history')).status, 200, 'the closed Chat\'s Session remains')
  // One pane with one tab: the pane menu can't split yet, the tab menu has no redundant bulk items,
  // and reopening is offered after the close.
  assert.deepEqual(await openPaneMenu(state.root.id), [...splits(1), '---', `reopen-closed-tab|${en.text('workbench.menu.reopenClosed')}`])
  assert.deepEqual(await page.$$eval('[role="menu"] [data-context-menu-key]', nodes => nodes.map(node => node.disabled || node.getAttribute('aria-disabled') === 'true')), [true, true, false])
  await closeMenu()
  await page.click(`[data-tab-id="${T.notes}"]`, { button: 'right' })
  await page.waitForSelector('[role="menu"]', { visible: true })
  assert.deepEqual((await menuItems()).filter(item => /^close/.test(item)), [`close|${(await catalog('common')).text('common.close')}`])
  assert((await menuItems()).includes(`reopen-closed-tab|${en.text('workbench.menu.reopenClosed')}`))
  await closeMenu()
  // The menu button's tooltip stays away while its menu is open, and returns after it.
  const tooltipShown = async () => { await page.mouse.move(700, 500); await page.hover(actions(state.root.id)); return page.$$eval('[data-tooltip-bubble]', nodes => nodes.length) }
  await openPaneMenu(state.root.id)
  assert.equal(await tooltipShown(), 0)
  await closeMenu()
  assert.equal(await tooltipShown(), 1)

  // ── A collapsed pane keeps Expand beside its menu and expands when it receives a merge.
  await seed(split('root', 'row', [pane('main', [T.notes]), pane('rail', [T.research, T.review], { activeTabId: T.review, collapsed: true })], [70, 30]), { focus: 'main', route: T.notes })
  assert.equal(await page.$$eval('[data-pane-id="rail"] [data-workbench-pane-collapse="rail"]', nodes => nodes.length), 1)
  assert.deepEqual(await openPaneMenu('rail'), [
    ...splits(2), '---',
    `merge:main|${en.text('workbench.pane.mergeLeft')}`,
    '---',
    `close-tabs|${en.text('workbench.pane.closeTabs', { count: 2 })}`,
  ])
  await shot('collapsed-pane-menu-en')
  await closeMenu()
  await openPaneMenu('main')
  await page.click('[role="menu"] [data-context-menu-key="merge:rail"]')
  await page.waitForSelector('[data-pane-id="main"]', { hidden: true })
  state = await layout()
  assert.equal(state.root.id, 'rail'); assert.equal(state.root.collapsed, false)
  assert.deepEqual(state.root.tabIds, [T.research, T.review, T.notes]); assert.equal(state.root.activeTabId, T.notes)
  assert.equal(await route(), '#tab/' + T.notes)

  // ── A grid whose dividers don't line up: A|B 30/70 above C|D 65/35. Presses elsewhere close the
  // menu, also on controls that stop their press (Collapse, another pane's ⋯), and a target that no
  // longer touches the pane is neither listed nor merged into.
  const grid = () => split('root', 'column', [
    split('upper', 'row', [pane('a', [T.notes]), pane('b', [T.research, T.client])], [30, 70]),
    split('lower', 'row', [pane('c', [T.review]), pane('d', [T.server])], [65, 35]),
  ])
  await seed(grid(), { focus: 'b', route: T.research })
  const below = async (position, tabId) => en.text('workbench.pane.mergeAtNamed', { action: en.text('workbench.pane.mergeDown'), position: en.text(`workbench.pane.position.${position}`), title: await title(tabId) })
  const bMenu = [
    ...splits(2), '---',
    `merge:a|${en.text('workbench.pane.mergeLeft')}`,
    `merge:c|${await below('left', T.review)}`,
    `merge:d|${await below('right', T.server)}`,
    '---',
    `close-tabs|${en.text('workbench.pane.closeTabs', { count: 2 })}`,
  ]
  assert.deepEqual(await openPaneMenu('b'), bMenu)
  await shot('grid-pane-menu-en')
  const menus = () => page.$$eval('[role="menu"]', nodes => nodes.length)
  const expanded = paneId => page.$eval(actions(paneId), button => button.getAttribute('aria-expanded'))
  const collapseButton = paneId => `[data-workbench-pane-collapse="${paneId}"]`
  const cWidth = () => page.$eval('[data-pane-id="c"]', element => element.getBoundingClientRect().width)
  // Collapse in another pane stops its press from reaching the page; the menu still closes.
  await page.click(collapseButton('c'))
  await page.waitForSelector('[role="menu"]', { hidden: true })
  await page.waitForSelector('[data-pane-id="c"][data-workbench-collapsed-pane]')
  await until(async () => await cWidth() < 60, 'collapsed C rail')
  assert.deepEqual(await openPaneMenu('b'), [
    ...splits(2), '---',
    `merge:a|${en.text('workbench.pane.mergeLeft')}`,
    `merge:d|${en.text('workbench.pane.mergeDown')}`,
    '---',
    `close-tabs|${en.text('workbench.pane.closeTabs', { count: 2 })}`,
  ], 'the collapsed C no longer reaches under B')
  // Another pane's ⋯ closes this menu as it opens its own.
  await page.click(actions('d'))
  await page.waitForFunction(() => document.querySelectorAll('[role="menu"]').length === 1 && !!document.querySelector('[role="menu"] [data-context-menu-key="merge:b"]'))
  assert.deepEqual([await menus(), await expanded('b'), await expanded('d')], [1, 'false', 'true'])
  // The same ⋯ closes its own menu.
  await page.click(actions('d'))
  await page.waitForSelector('[role="menu"]', { hidden: true })
  assert.equal(await expanded('d'), 'false')
  await page.click(actions('b'))
  await page.waitForSelector('[role="menu"]', { visible: true })
  await page.click(actions('b'))
  await page.waitForSelector('[role="menu"]', { hidden: true })
  assert.equal(await expanded('b'), 'false')
  // A layout change without a press leaves the open menu as it was; choosing the target it lists
  // after C stopped touching B merges nothing.
  await page.click(collapseButton('c'))
  await until(async () => await cWidth() > 200, 'expanded C')
  assert.deepEqual(await openPaneMenu('b'), bMenu)
  await page.$eval(collapseButton('c'), button => button.click())
  await until(async () => await cWidth() < 60, 'C collapsed under the open menu')
  assert.equal(await menus(), 1)
  const before = JSON.stringify((await layout()).root)
  await page.click('[role="menu"] [data-context-menu-key="merge:c"]')
  await page.waitForSelector('[role="menu"]', { hidden: true })
  assert.equal(JSON.stringify((await layout()).root), before, 'no merge into a pane that no longer touches B')

  // ── Reopening restores the last close operation as one batch in its pane and order.
  await seed(split('root', 'row', [pane('left', [T.research, T.notes, T.review], { activeTabId: T.notes }), pane('right', [T.server])], [60, 40]), { focus: 'left', route: T.notes })
  await page.click(`[data-tab-id="${T.notes}"]`, { button: 'right' })
  await page.waitForSelector('[role="menu"]', { visible: true })
  assert.equal((await menuItems()).some(item => item.startsWith('reopen-closed-tab|')), false, 'no close history yet')
  await page.click('[role="menu"] [data-context-menu-key="close-others"]')
  await page.waitForFunction((a, b) => !document.querySelector(`[data-tab-id="${a}"]`) && !document.querySelector(`[data-tab-id="${b}"]`), {}, T.research, T.review)
  state = await layout()
  assert.deepEqual(state.root.children[0].tabIds, [T.notes])
  await page.click(`[data-tab-id="${T.notes}"]`, { button: 'right' })
  await page.waitForSelector('[role="menu"]', { visible: true })
  assert((await menuItems()).includes(`reopen-closed-tab|${en.text('workbench.menu.reopenClosed')}`))
  await page.click('[role="menu"] [data-context-menu-key="reopen-closed-tab"]')
  await page.waitForSelector(`[data-pane-id="left"] [data-tab-id="${T.research}"]`)
  await page.waitForSelector(`[data-tab-id="${T.review}"]`)
  state = await layout()
  assert.deepEqual(state.root.children[0].tabIds, [T.research, T.notes, T.review], 'original places around the surviving tab')
  assert.equal(state.root.children[0].activeTabId, T.notes)
  assert.equal(state.tabsById[T.research].preview, true, 'the restored preview stays a preview')
  assert.deepEqual(state.root.children[1].tabIds, [T.server], 'the other pane is untouched')
  assert.equal(state.focusedPaneId, 'left')
  assert.equal(await route(), '#tab/' + T.notes)

  // Closing a pane's last tabs removes the pane; reopening puts the batch in the current pane.
  await seed(split('root', 'row', [pane('stay', [T.notes]), pane('gone', [T.research, T.server, T.client], { activeTabId: T.server })], [50, 50]), { focus: 'gone', route: T.server })
  await openPaneMenu('gone')
  await page.click('[role="menu"] [data-context-menu-key="close-tabs"]')
  await page.waitForSelector('[data-pane-id="gone"]', { hidden: true })
  await page.waitForFunction(id => decodeURIComponent(location.hash) === '#tab/' + id, {}, T.notes)
  state = await layout()
  assert.equal(state.root.kind, 'pane'); assert.deepEqual(state.root.tabIds, [T.notes])
  assert.deepEqual(await openPaneMenu(state.root.id), [...splits(1), '---', `reopen-closed-tab|${en.text('workbench.menu.reopenClosed')}`])
  await page.click('[role="menu"] [data-context-menu-key="reopen-closed-tab"]')
  await page.waitForFunction(id => decodeURIComponent(location.hash) === '#tab/' + id, {}, T.server)
  await page.waitForSelector(`[data-workbench-content-tab="${T.server}"] .xterm-screen`)
  state = await layout()
  assert.equal(state.root.kind, 'pane')
  assert.deepEqual(state.root.tabIds, [T.notes, T.research, T.server, T.client], 'batch order in the current pane')
  assert.equal(state.root.activeTabId, T.server)
  assert.equal(state.focusedPaneId, state.root.id)
  assert.equal(await terminalAlive(server), true); assert.equal(await terminalAlive(client), true)
  assert.deepEqual(await openPaneMenu(state.root.id), [...splits(4), '---', `close-tabs|${en.text('workbench.pane.closeTabs', { count: 4 })}`], 'reopening consumed the history')
  await closeMenu()

  // A single tab close reopens at its old place and is shown, even when it was not the shown tab.
  await seed(pane('only', [T.notes, T.research, T.review], { activeTabId: T.research }), { focus: 'only', route: T.research })
  await page.click(`[data-tab-id="${T.notes}"] button[aria-label="${en.text('workbench.closeTab')}"]`)
  await page.waitForFunction(id => !document.querySelector(`[data-tab-id="${id}"]`), T.notes)
  state = await layout(); assert.deepEqual(state.root.tabIds, [T.research, T.review])
  await openPaneMenu('only')
  assert.deepEqual(await menuItems(), [
    ...splits(2), '---',
    `close-tabs|${en.text('workbench.pane.closeTabs', { count: 2 })}`,
    `reopen-closed-tab|${en.text('workbench.menu.reopenClosed')}`,
  ])
  await page.click('[role="menu"] [data-context-menu-key="reopen-closed-tab"]')
  await page.waitForFunction(id => decodeURIComponent(location.hash) === '#tab/' + id, {}, T.notes)
  state = await layout()
  assert.deepEqual(state.root.tabIds, [T.notes, T.research, T.review])
  assert.equal(state.root.activeTabId, T.notes)
  assert.equal(state.focusedPaneId, 'only')

  // ── Only when the tabs don't all fit, the pane menu lists every tab and can select any of them.
  const extraSessions = []
  for (let index = 1; index <= 7; index += 1) extraSessions.push(await session(`overflow-${index}`))
  const crowdedTabs = {
    ...tabs,
    ...Object.fromEntries(extraSessions.map((id, index) => [`chat:${id}`, chatTab(id, { title: `Overflow session ${index + 1}` })])),
  }
  const crowdedTabIds = [T.notes, T.research, T.review, ...extraSessions.map(id => `chat:${id}`)]
  const crowdedActive = crowdedTabIds[crowdedTabIds.length - 1]
  await page.setViewport({ width: 1000, height: 800 })
  await seed(pane('crowded', crowdedTabIds, { activeTabId: crowdedActive }), { focus: 'crowded', route: crowdedActive, tabsById: crowdedTabs })
  const rowOverflows = () => page.$eval('[data-pane-id="crowded"] .foxwarm-workbench-tab-row', element => element.scrollWidth > element.clientWidth + 1)
  await until(rowOverflows, 'a strip whose tabs do not fit')
  const firstInView = () => page.$eval(`[data-tab-id="${T.notes}"]`, element => {
    const strip = element.closest('.foxwarm-workbench-tab-row').getBoundingClientRect(), own = element.getBoundingClientRect()
    return own.left >= strip.left - 1 && own.right <= strip.right + 1
  })
  await until(async () => !(await firstInView()), 'the first tab scrolled out of view')
  const crowdedMenu = await openPaneMenu('crowded')
  assert(crowdedMenu.includes(`header|${en.text('workbench.pane.tabsList')}`), JSON.stringify(crowdedMenu))
  assert.equal(crowdedMenu.filter(item => item.startsWith('tab:')).length, crowdedTabIds.length)
  for (const tabId of crowdedTabIds) assert(crowdedMenu.some(item => item.startsWith(`tab:${tabId}|`)), tabId)
  assert.equal(await page.$eval(`[role="menu"] [data-context-menu-key="tab:${crowdedActive}"]`, element => `${element.getAttribute('role')}:${element.getAttribute('aria-checked')}`), 'menuitemradio:true')
  assert.equal(await page.$eval(`[role="menu"] [data-context-menu-key="tab:${T.notes}"]`, element => element.getAttribute('aria-checked')), 'false')
  await shot('pane-menu-tab-list-en')
  await page.click(`[role="menu"] [data-context-menu-key="tab:${T.notes}"]`)
  await page.waitForFunction(id => decodeURIComponent(location.hash) === '#tab/' + id, {}, T.notes)
  await page.waitForSelector(`[data-tab-id="${T.notes}"][data-tab-active]`)
  await until(firstInView, 'the chosen tab revealed')
  await page.setViewport({ width: 1280, height: 800 })
  await closeMenu()

  // ── Chinese copy.
  // Three panes along one edge, two of them Terminals with the same title: their place on screen
  // tells them apart.
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await seed(split('root', 'row', [
    pane('left', [T.notes, T.research], { activeTabId: T.research }),
    split('right', 'column', [pane('right-top', [T.review]), pane('right-middle', [T.server]), pane('right-bottom', [T.serverAgain])]),
  ], [55, 45]), { focus: 'left', route: T.research })
  assert.equal(await title(T.server), await title(T.serverAgain))
  const zhRight = position => ({ action: zh.text('workbench.pane.mergeRight'), position: zh.text(`workbench.pane.position.${position}`) })
  assert.deepEqual(await openPaneMenu('left'), [
    ...splits(2, zh), '---',
    `merge:right-top|${zh.text('workbench.pane.mergeAtNamed', { ...zhRight('top'), title: await title(T.review) })}`,
    `merge:right-middle|${zh.text('workbench.pane.mergeAtNamed', { ...zhRight('middle'), title: await title(T.server) })}`,
    `merge:right-bottom|${zh.text('workbench.pane.mergeAtNamed', { ...zhRight('bottom'), title: await title(T.serverAgain) })}`,
    '---',
    `close-tabs|${zh.text('workbench.pane.closeTabs', { count: 2 })}`,
  ])
  await shot('nested-pane-menu-zh')
  await closeMenu()
  // A single neighbor on an edge keeps the plain direction.
  assert.deepEqual(await openPaneMenu('right-top'), [
    ...splits(1, zh), '---',
    `merge:left|${zh.text('workbench.pane.mergeLeft')}`,
    `merge:right-middle|${zh.text('workbench.pane.mergeDown')}`,
  ])
  await shot('single-tab-pane-menu-zh')
  await closeMenu()
  await page.click(`[data-tab-id="${T.notes}"]`, { button: 'right' })
  await page.waitForSelector('[role="menu"]', { visible: true })
  const zhTabMenu = await menuItems()
  assert(zhTabMenu.includes(`close-others|${zh.text('workbench.menu.closeOthers')}`) && zhTabMenu.includes(`close-all|${zh.text('workbench.menu.closeAll')}`), JSON.stringify(zhTabMenu))
  await shot('tab-menu-zh')
  await closeMenu()

  // ── Merging a pane that shows Code keeps the same iframe. Last on this page: reloading while Code
  // starts can stall the navigation.
  const code = { id: 'vscode-web:master', type: 'vscode', title: 'Code · master', nodeId: 'master', path: fixture.work }
  await seed(split('root', 'row', [pane('chat', [T.notes]), pane('code', [code.id, T.review])]), { focus: 'code', route: code.id, tabsById: { ...tabs, [code.id]: code } })
  const frame = '[data-workbench-content-tab="vscode-web:master"] iframe[data-foxwarm-vscode-web-frame]'
  await page.waitForSelector(frame)
  await page.$eval(frame, element => { element.dataset.paneActionsMark = 'kept'; window.paneActionsCodeWindow = element.contentWindow })
  await openPaneMenu('code')
  await page.click('[role="menu"] [data-context-menu-key="merge:chat"]')
  await page.waitForSelector('[data-pane-id="code"]', { hidden: true })
  state = await layout()
  assert.deepEqual(state.root.tabIds, [T.notes, code.id, T.review]); assert.equal(state.root.activeTabId, code.id)
  assert.equal(await page.$eval(frame, element => element.dataset.paneActionsMark === 'kept' && element.contentWindow === window.paneActionsCodeWindow), true, 'the Code iframe and its window stay')

  // ── Under a window frame (here the installed-app title-bar overlay) every pane keeps its tab
  // strip as the title row, and the menu sits in the strip.
  await page.evaluate(() => localStorage.removeItem('foxwarm_locale_v1'))
  const framed = await page.browser().newPage()
  await framed.evaluateOnNewDocument(() => {
    const query = { matches: true, media: '(display-mode: window-controls-overlay)', addEventListener() {}, removeEventListener() {} }
    const native = window.matchMedia.bind(window)
    window.matchMedia = media => media.includes('window-controls-overlay') ? query : native(media)
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = 'html[data-foxwarm-frame="overlay"]{--foxwarm-frame-left:0px;--foxwarm-frame-right:138px;--foxwarm-frame-top:36px}'
      document.head.appendChild(style)
    })
  })
  await framed.setViewport({ width: 1280, height: 800 })
  await framed.goto(fixture.origin, { waitUntil: 'domcontentloaded' })
  await page.close()
  page = framed
  await waitForWebUiReady(page)
  await seed(nested(), { focus: 'left', route: T.research })
  assert.equal(await page.evaluate(() => document.documentElement.dataset.foxwarmFrame), 'overlay')
  await page.waitForSelector(`[data-pane-id="right-top"] [data-tab-id="${T.review}"]`)
  assert.deepEqual(await openPaneMenu('right-top'), [
    ...splits(1), '---',
    `merge:left|${en.text('workbench.pane.mergeLeft')}`,
    `merge:right-bottom|${en.text('workbench.pane.mergeDown')}`,
  ])
  assert.equal(await page.$eval(actions('right-top'), button => !!button.closest('[data-pane-id="right-top"] .foxwarm-workbench-tab-strip')), true, 'the menu button is in the strip')
  await shot('framed-pane-menu-en')
  await closeMenu()

  assert.deepEqual(terminalDeletes, [])
  assert.equal(await terminalAlive(server), true); assert.equal(await terminalAlive(client), true)
  console.log(JSON.stringify({ result: 'Pane menus merge into the panes that touch them and close their tabs by number; merges keep content and PTYs, and closing tabs leaves Sessions and PTYs running.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error }
}
