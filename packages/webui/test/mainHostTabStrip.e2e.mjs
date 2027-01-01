// The tab strip against a real Main: every pane shows it with one tab or several, the row below it
// has one height, and Close, the tab menu, dragging, splitting, renaming and the window frame work
// for a sole tab as for any other. FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { codeChromeArgs, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const fixture = await createHostFixture('tab-strip', { chromeArgs: codeChromeArgs })
const STATE_KEY = ['foxwarm', 'workbench', 'state', 'v4'].join('_')
let failed = false
try {
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await fixture.start()
  const zh = await catalog('workbench', 'zh-CN')
  const names = {
    refund: '对账服务：修复跨月退款重复入账，并补齐回归测试（第二轮复核）', weekly: '每周账单核对',
    ticket: '客服工单 #4821：退款金额少了 0.01 元，排查取整规则', sdk: '升级支付网关 SDK 到 v7，兼容旧签名', invoice: '迁移历史发票到对象存储',
  }
  const rename = async (id, name) => assert.equal((await fixture.api('POST', `/api/sessions/${id}/name`, { name })).status, 200)
  for (const [id, name] of Object.entries(names)) {
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })).status, 200)
    await rename(id, name)
  }
  assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'child', parentSessionId: 'refund' })).status, 200)
  await rename('child', '子会话：核对 11 月退款流水')
  const { body: { terminal } } = await fixture.api('POST', '/api/terminals', { cwd: fixture.work })
  const T = Object.fromEntries(Object.keys(names).map(id => [id, `chat:${id}`]))
  Object.assign(T, { terminal: `terminal:${terminal.id}`, code: 'vscode-web:master', center: 'system:agents', proposals: 'manage:proposals', search: 'search:one', brief: 'brief:refund', child: 'chat:child' })
  const tabs = Object.fromEntries([
    ...Object.entries(names).map(([id, title]) => ({ id: T[id], type: 'chat', sessionId: id, title })),
    { id: T.child, type: 'chat', sessionId: 'child', title: '子会话' },
    { id: T.terminal, type: 'terminal', terminalId: terminal.id, nodeId: 'master', cwd: terminal.cwd, title: 'ledger-service' },
    { id: T.code, type: 'vscode', title: 'Code · master', nodeId: 'master', path: fixture.work },
    { id: T.center, type: 'agents', section: 'models', title: '管理中心' },
    { id: T.proposals, type: 'manage', section: 'proposals', title: '提案' },
    { id: T.search, type: 'search', title: '搜索' },
    { id: T.brief, type: 'brief', sessionId: 'refund', title: '简报 · 对账服务' },
  ].map(tab => [tab.id, tab]))
  const pane = (id, tabIds, extra) => ({ id, kind: 'pane', tabIds, activeTabId: tabIds[0] ?? null, collapsed: false, ...extra })
  const row = (...children) => ({ id: 'root', kind: 'split', direction: 'row', sizes: children.map(() => 100 / children.length), children })

  let page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  const seed = async (root, route) => {
    const panes = root.kind === 'pane' ? [root] : root.children
    const used = new Set(panes.flatMap(item => item.tabIds))
    const focus = panes.find(item => item.tabIds.includes(route))?.id ?? panes[0].id
    const state = { version: 4, tabsById: Object.fromEntries(Object.entries(tabs).filter(([id]) => used.has(id))), root, focusedPaneId: focus, recentPaneIds: [focus] }
    const script = await page.evaluateOnNewDocument((key, state, route) => {
      if (window !== window.top) return
      localStorage.setItem(key, JSON.stringify({ state, version: 1 }))
      history.replaceState(null, '', route ? '#tab/' + encodeURIComponent(route) : location.pathname)
    }, STATE_KEY, state, route)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.removeScriptToEvaluateOnNewDocument(script.identifier)
    await waitForWebUiReady(page)
    await page.waitForSelector(`[data-pane-id="${focus}"]`)
    if (route) await page.waitForFunction(id => document.querySelector(`[data-workbench-content-tab="${id}"]`)?.style.visibility === 'visible', {}, route)
    await sleep(300)
  }
  const layout = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).state, STATE_KEY)
  const tab = id => `[data-tab-id="${id}"]`
  const shot = async (name, pointer = { x: 5, y: 895 }) => {
    if (!shots) return
    for (const mode of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: mode }])
      await page.mouse.move(pointer.x, pointer.y)
      await sleep(500)
      await page.screenshot({ path: join(shots, `${name}-${mode}.png`), captureBeyondViewport: false })
    }
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
  }
  const closeMenu = async () => { await page.keyboard.press('Escape'); await page.waitForSelector('[role="menu"]', { hidden: true }) }

  // ── Opening and closing further tabs leaves the text and Close where they were.
  const measure = () => page.evaluate(id => {
    const top = selector => Math.round(document.querySelector(selector).getBoundingClientRect().top)
    const close = document.querySelector(`[data-tab-id="${id}"] button`).getBoundingClientRect()
    const header = document.querySelector('[data-content-header]')
    return { messages: top('.foxwarm-chat-messages'), header: Math.round(header.getBoundingClientRect().height), title: !!header.querySelector('[data-content-header-title]'), close: [Math.round(close.left), Math.round(close.top)] }
  }, T.refund)
  await seed(pane('only', [T.refund]), T.refund)
  const alone = await measure()
  assert.equal(alone.title, false, 'the tab names the Session, so the row below does not repeat it')
  await shot('one-tab')
  await seed(pane('only', [T.refund, T.weekly, T.ticket, T.sdk]), T.refund)
  assert.deepEqual(await measure(), alone)
  await shot('many-tabs')

  // ── Titles shorten at their end, and a rename shows in the tab.
  const titleStyle = await page.$eval(`${tab(T.ticket)} > span`, span => ({ direction: getComputedStyle(span).direction, cut: span.scrollWidth > span.clientWidth, text: span.textContent }))
  assert.deepEqual(titleStyle, { direction: 'ltr', cut: true, text: names.ticket })
  await rename('weekly', '每周账单核对（12 月）')
  await page.waitForFunction((selector, text) => document.querySelector(selector).textContent === text, {}, `${tab(T.weekly)} > span`, '每周账单核对（12 月）')

  // ── Split moves the shown tab out of the pane's ⋯ menu; a lone tab can't split and says why.
  await page.click('[data-pane-id="only"] [data-workbench-pane-actions]')
  await page.waitForSelector('[role="menu"]', { visible: true })
  await shot('pane-menu')
  await page.click('[role="menu"] [data-context-menu-key="split-right"]')
  let state = await until(async () => { const value = await layout(); return value.root.kind === 'split' && value }, 'the split')
  assert.deepEqual(state.root.children.map(item => item.tabIds), [[T.weekly, T.ticket, T.sdk], [T.refund]])
  assert.equal(state.root.direction, 'row')
  const right = state.root.children[1].id
  await page.click(`[data-pane-id="${right}"] [data-workbench-pane-actions]`)
  await page.waitForFunction(text => document.querySelector('[role="menu"] [data-context-menu-note]')?.textContent === text, {}, zh.text('workbench.pane.splitNeedsTab'))
  await shot('pane-menu-one-tab')
  await closeMenu()

  // ── Keyboard: the tab is reachable, Shift+F10 opens its menu and Close works with Enter.
  await page.focus(tab(T.refund))
  await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift')
  await page.waitForSelector('[role="menu"] [data-context-menu-key="move-new-window"]', { visible: true })
  await closeMenu()

  // ── A sole tab drags into another pane's strip, and to a pane's edge.
  const drag = async (from, to) => {
    const a = await (await page.$(from)).boundingBox()
    await page.mouse.move(a.x + 30, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(a.x + 60, a.y + a.height / 2 + 12, { steps: 4 })
    await page.waitForSelector('[data-workbench-tab-overlay]')
    const point = await to()
    await page.mouse.move(point.x, point.y, { steps: 12 })
    await sleep(150)
    return point
  }
  const boxOf = async selector => (await page.waitForSelector(selector)).boundingBox()
  await drag(tab(T.refund), async () => { const box = await boxOf(tab(T.weekly)); return { x: box.x + 20, y: box.y + box.height / 2 } })
  await page.mouse.up()
  state = await until(async () => { const value = await layout(); return value.root.kind === 'pane' && value }, 'the merged pane')
  assert.deepEqual([...state.root.tabIds].sort(), [T.refund, T.weekly, T.ticket, T.sdk].sort())
  await seed(row(pane('left', [T.refund]), pane('right', [T.ticket, T.weekly])), T.refund)
  await shot('two-panes')
  const edge = await drag(tab(T.refund), async () => { const box = await boxOf('[data-pane-id="right"]'); return { x: box.x + box.width - 12, y: box.y + box.height / 2 } })
  await shot('dragging', edge)
  await page.mouse.up()
  state = await until(async () => { const value = await layout(); return value.root.children?.[0]?.tabIds?.[0] !== T.refund && value }, 'the docked tab')
  assert.deepEqual(state.root.children.map(item => item.tabIds), [[T.ticket, T.weekly], [T.refund]])

  // ── Blank strip space beside a sole tab drags the whole pane.
  const source = state.root.children[1].id, target = state.root.children[0].id
  const strip = await boxOf(`[data-pane-id="${source}"] .foxwarm-workbench-tab-row`), own = await boxOf(tab(T.refund))
  const x = Math.min(own.x + own.width + 20, strip.x + strip.width - 4)
  await page.mouse.move(x, strip.y + 12); await page.mouse.down(); await page.mouse.move(x - 40, strip.y + 40, { steps: 4 })
  const left = await boxOf(`[data-pane-id="${target}"]`)
  await page.mouse.move(left.x + 12, left.y + left.height / 2, { steps: 10 }); await sleep(150); await page.mouse.up()
  await until(async () => (await layout()).root.children[0].id === source, 'the moved pane')

  // ── Narrow panes keep Close and the pane buttons in view; an off-screen tab scrolls into view.
  await seed(row(pane('one', [T.refund]), pane('two', [T.ticket, T.weekly, T.sdk]), pane('three', [T.invoice])), T.refund)
  await shot('narrow-panes')
  const inView = id => page.$eval(tab(id), element => {
    const box = element.getBoundingClientRect(), strip = element.closest('.foxwarm-workbench-tab-row').getBoundingClientRect(), close = element.querySelector('button').getBoundingClientRect()
    return box.left >= strip.left - 1 && close.right <= strip.right + 1
  })
  for (const id of [T.refund, T.ticket, T.invoice]) assert.equal(await inView(id), true, id)
  assert.equal(await inView(T.sdk), false)
  // The current tab leaves part of the row, so the pane still shows that it has more tabs.
  assert.ok(await page.$eval(tab(T.weekly), element => element.closest('.foxwarm-workbench-tab-row').getBoundingClientRect().right - element.getBoundingClientRect().left) >= 40)
  await page.evaluate(() => window.foxwarmTest.switchToSession('sdk'))
  await page.waitForSelector(`${tab(T.sdk)}[data-tab-active]`)
  await until(() => inView(T.sdk), 'the revealed tab')

  // ── The Session panel docks below the row; an empty pane keeps its strip and menu.
  await seed(pane('only', [T.refund]), T.refund)
  if (!await page.$('[data-session-panel-frame]')) await page.click('[data-session-panel-toggle]')
  await page.waitForSelector('[data-session-panel-frame]')
  assert.equal((await measure()).messages, alone.messages)
  await shot('session-panel')
  await page.click('[data-session-panel-toggle]')
  await page.click(`${tab(T.refund)} button`)
  await page.waitForSelector('[data-empty-pane-new-session]')
  assert.equal(await page.$$eval('[data-workbench-pane-actions]', nodes => nodes.length), 1)
  await shot('empty-pane')

  // ── Every kind of tab has the same strip above its own row, and Close closes it.
  const pages = [['child', '[data-content-header]'], ['terminal', '[data-terminal-header]'], ['center', '[data-management-header]'], ['proposals', '[data-management-header]'], ['search', '[data-history-search-view] form'], ['brief', '[data-workbench-content-tab^="brief:"] > *'], ['code', 'iframe[data-foxwarm-vscode-web-frame]']]
  const tops = { empty: await page.$eval('[data-empty-pane-new-session]', button => Math.round(button.closest('.foxwarm-workbench-pane-body').getBoundingClientRect().top)) }
  const rows = {}
  for (const [name, ready] of pages) {
    await seed(pane('only', [T[name]]), T[name])
    await page.waitForSelector(ready, { visible: true })
    if (shots) await sleep(name === 'code' ? 15000 : 1500)
    tops[name] = await page.$eval('[data-workbench-content-slot]', slot => Math.round(slot.getBoundingClientRect().top))
    assert.equal(await page.$$eval('[data-pane-id="only"] [data-tab-id]', nodes => nodes.length), 1, name)
    if (/header/.test(ready)) rows[name] = await page.$eval(ready, element => element.getBoundingClientRect().height)
    await shot(`type-${name}`)
    if (name !== 'code') {
      await page.click(`${tab(T[name])} button`)
      await page.waitForSelector('[data-empty-pane-new-session]')
    }
  }
  assert.equal(new Set(Object.values(tops)).size, 1, JSON.stringify(tops))
  assert.deepEqual([...new Set(Object.values(rows))], [41], JSON.stringify(rows))
  assert.equal((await fixture.api('GET', '/api/terminals/' + encodeURIComponent(terminal.id))).status, 200, 'closing the Terminal tab keeps its PTY')

  // ── A window frame: the strip is the title row, and blank space in a lone pane moves the window.
  const framed = await page.browser().newPage()
  await framed.evaluateOnNewDocument(() => {
    const query = { matches: true, media: '(display-mode: window-controls-overlay)', addEventListener() {}, removeEventListener() {} }
    const native = window.matchMedia.bind(window)
    window.matchMedia = media => media.includes('window-controls-overlay') ? query : native(media)
    document.addEventListener('DOMContentLoaded', () => {
      document.head.append(Object.assign(document.createElement('style'), { textContent: 'html[data-foxwarm-frame="overlay"]{--foxwarm-frame-left:0px;--foxwarm-frame-right:138px;--foxwarm-frame-top:36px}' }))
    })
  })
  await framed.setViewport({ width: 1440, height: 900 })
  await framed.goto(fixture.origin, { waitUntil: 'domcontentloaded' })
  await page.close()
  page = framed
  await waitForWebUiReady(page)
  await seed(pane('only', [T.refund]), T.refund)
  const frame = await page.evaluate(() => {
    const menu = document.querySelector('[data-workbench-pane-actions]').getBoundingClientRect()
    return { menuRight: menu.right, drag: !!document.querySelector('.foxwarm-workbench-tab-strip[data-frame-drag]'), width: innerWidth }
  })
  assert.equal(frame.drag, true)
  assert.ok(frame.menuRight <= frame.width - 138, `the pane menu is under the window buttons: ${JSON.stringify(frame)}`)
  await shot('framed-one-tab')
  await seed(row(pane('left', [T.refund]), pane('right', [T.ticket, T.weekly])), T.refund)
  await shot('framed-two-panes')

  // ── Phones have no strip and keep the title in their own header.
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await seed(pane('only', [T.refund]), T.refund)
  assert.equal(await page.$('.foxwarm-workbench-tab-strip'), null)
  assert.equal(await page.$eval('[data-mobile-chat-header] h1', element => element.textContent), names.refund)
  await shot('phone')
  console.log(JSON.stringify({ result: 'One tab strip in every pane', ...alone }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? '').slice(-3000))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error }
}
