// Repeated pointer and keyboard input on the tab strip against a real Main. The current tab is wider
// than the others, so every check leaves time for a layout between two presses at one place.
// FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, restingBox, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const STATE_KEY = ['foxwarm', 'workbench', 'state', 'v4'].join('_')
const names = {
  refund: '对账服务：修复跨月退款重复入账，并补齐回归测试（第二轮复核）', weekly: '每周账单核对',
  sdk: '升级支付网关 SDK 到 v7，兼容旧签名', ticket: '客服工单 #4821：退款金额少了 0.01 元，排查取整规则', invoice: '迁移历史发票到对象存储',
}
const id = name => `chat:${name}`
const tab = name => `[data-tab-id="${id(name)}"]`
let fixture, page

before(async () => {
  fixture = await createHostFixture('tab-pointer', {})
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await fixture.start()
  for (const [name, title] of Object.entries(names)) {
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })).status, 200)
    await rename(name, title)
  }
  page = await fixture.openApp()
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
})
after(async () => { await fixture?.cleanup() })

const rename = async (name, title) => assert.equal((await fixture.api('POST', `/api/sessions/${name}/name`, { name: title })).status, 200)
const pane = (key, tabs, active = tabs[0]) => ({ id: key, kind: 'pane', tabIds: tabs.map(id), activeTabId: id(active), collapsed: false })
const row = (sizes, ...children) => ({ id: 'root', kind: 'split', direction: 'row', sizes, children })
async function seed(root, { width = 1440, route, preview = [], touch = false } = {}) {
  await page.mouse.move(5, 890)
  await page.setViewport({ width, height: 900, hasTouch: touch })
  const panes = root.kind === 'pane' ? [root] : root.children
  const used = panes.flatMap(item => item.tabIds)
  const current = route ? id(route) : panes[0].activeTabId
  const focus = panes.find(item => item.tabIds.includes(current)).id
  const tabsById = Object.fromEntries(Object.entries(names).filter(([name]) => used.includes(id(name))).map(([name, title]) => [id(name), { id: id(name), type: 'chat', sessionId: name, title, ...(preview.includes(name) ? { preview: true } : {}) }]))
  const script = await page.evaluateOnNewDocument((key, state, route) => {
    if (window !== window.top) return
    localStorage.setItem(key, JSON.stringify({ state, version: 1 }))
    history.replaceState(null, '', '#tab/' + encodeURIComponent(route))
  }, STATE_KEY, { version: 4, tabsById, root, focusedPaneId: focus, recentPaneIds: [focus] }, current)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.removeScriptToEvaluateOnNewDocument(script.identifier)
  await waitForWebUiReady(page)
  await page.waitForSelector(`[data-workbench-content-tab="${current}"]`)
  await sleep(500)
}
/** Renames a Session and waits until its tab shows the name. */
async function renamed(name, title) {
  await rename(name, title)
  await until(async () => await page.$eval(`${tab(name)} > span`, element => element.textContent) === title, `the tab named ${title}`)
}
/** A tab's width once it has stayed the same for ten frames; fonts differ between machines. */
const settledWidth = name => page.$eval(tab(name), async element => {
  let width = -1
  for (let same = 0; same < 10;) {
    await new Promise(requestAnimationFrame)
    const next = element.getBoundingClientRect().width
    same = next === width ? same + 1 : 0
    width = next
  }
  return width
})
const layout = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).state, STATE_KEY)
const only = async () => (await layout()).root
const box = selector => page.$eval(selector, element => { const { left, top, width, height, right } = element.getBoundingClientRect(); return { left, top, width, height, right } })
const middle = ({ left, top, width, height }) => ({ x: left + width / 2, y: top + height / 2 })
const under = ({ x, y }) => page.evaluate((x, y) => { const element = document.elementFromPoint(x, y); return { tab: element?.closest('[data-tab-id]')?.dataset.tabId, close: !!element?.closest('.foxwarm-workbench-tab-close') } }, x, y)
/** Whole tab and its Close inside the tab row, by at most a rounding pixel. */
const inView = name => page.$eval(tab(name), element => {
  const strip = element.closest('.foxwarm-workbench-tab-row').getBoundingClientRect(), close = element.querySelector('button').getBoundingClientRect(), own = element.getBoundingClientRect()
  return own.left >= strip.left - 1 && close.left >= strip.left - 1 && close.right <= strip.right + 1
})
const scrollLeft = name => page.$eval(tab(name), element => element.closest('.foxwarm-workbench-tab-row').scrollLeft)
const focused = () => page.evaluate(() => ({ tab: document.activeElement.dataset.tabId, item: document.activeElement.dataset.contextMenuKey, note: document.getElementById(document.activeElement.getAttribute('aria-describedby') ?? '')?.textContent }))
const shot = async name => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) }

test('a double-click keeps the tab under the pointer, and the widths follow once it leaves', async () => {
  await seed(pane('only', ['refund', 'weekly', 'sdk']), { preview: ['weekly'] })
  const start = await box(tab('weekly')), point = { x: start.left + 36, y: start.top + start.height / 2 }
  await page.mouse.move(point.x, point.y)
  await page.mouse.down({ clickCount: 1 }); await page.mouse.up({ clickCount: 1 })
  await page.waitForSelector(`${tab('weekly')}[data-tab-active]`)
  await sleep(130)
  assert.deepEqual(await under(point), { tab: id('weekly'), close: false })
  assert.deepEqual(await box(tab('weekly')), start)
  await shot('held-after-click')
  await page.mouse.down({ clickCount: 2 }); await page.mouse.up({ clickCount: 2 })
  await until(async () => !(await layout()).tabsById[id('weekly')].preview, 'the kept tab')
  assert.equal(await page.evaluate(() => getSelection().toString()), '', 'the title is not selected')
  assert.equal((await only()).tabIds.length, 3)
  await page.mouse.move(point.x, 500)
  await until(async () => (await box(tab('refund'))).width === 160, 'the narrower former tab')
  await shot('released')
})

test('clicks at one place close one tab after another', async () => {
  for (const [first, tabs] of [['refund', ['refund', 'weekly', 'sdk', 'ticket']], ['weekly', ['refund', 'weekly', 'sdk', 'ticket']]]) {
    await seed(pane('only', tabs))
    await page.hover(tab(first))
    const point = middle(await box(`${tab(first)} button`))
    await page.mouse.move(point.x, point.y)
    const expected = [...tabs]
    while (expected.indexOf(first) >= 0 || expected.length > tabs.indexOf(first)) {
      const target = expected[tabs.indexOf(first)]
      assert.deepEqual(await under(point), { tab: id(target), close: true }, `the Close of ${target}`)
      await page.mouse.down(); await page.mouse.up()
      expected.splice(tabs.indexOf(first), 1)
      await until(async () => (await only()).tabIds.length === expected.length, `${target} closed`)
      await sleep(130)
      assert.deepEqual((await only()).tabIds, expected.map(id))
    }
    // One more click at the same place closes nothing.
    await page.mouse.down(); await page.mouse.up(); await sleep(130)
    assert.equal((await only()).tabIds.length, expected.length)
  }
})

test('closing at the end of a scrolled strip keeps the next Close there too', async () => {
  await seed(row([42, 58], pane('left', ['refund', 'weekly', 'sdk', 'ticket', 'invoice'], 'sdk'), { ...pane('right', ['refund']), tabIds: [], activeTabId: null }), { route: 'sdk' })
  await page.$eval(tab('sdk'), element => { const strip = element.closest('.foxwarm-workbench-tab-row'); strip.scrollLeft = strip.scrollWidth })
  await sleep(100)
  await page.hover(tab('ticket'))
  const point = middle(await box(`${tab('ticket')} button`))
  await page.mouse.move(point.x, point.y)
  await page.mouse.down(); await page.mouse.up()
  await page.waitForSelector(tab('ticket'), { hidden: true }); await sleep(130)
  assert.deepEqual(await under(point), { tab: id('invoice'), close: true })
})

test('a partly hidden tab stays put when clicked and comes into view afterwards', async () => {
  await seed(row([42, 58], pane('left', ['refund', 'weekly', 'sdk', 'ticket']), pane('right', ['invoice'])))
  const strip = await page.$eval(tab('refund'), element => { const { right, top, height } = element.closest('.foxwarm-workbench-tab-row').getBoundingClientRect(); return { right, top, height } })
  const point = { x: strip.right - 12, y: strip.top + strip.height / 2 }
  const target = (await under(point)).tab
  assert.ok(target && target !== id('refund'))
  const name = target.slice(5), left = (await box(tab(name))).left
  assert.equal(await inView(name), false)
  await page.mouse.click(point.x, point.y); await sleep(200)
  assert.equal((await box(tab(name))).left, left)
  await page.mouse.move(point.x, 500)
  await until(() => inView(name), 'the clicked tab in view')
})

test('switching to a tab and dragging it at once moves that tab', async () => {
  await seed(row([50, 50], pane('left', ['refund', 'weekly', 'sdk']), pane('right', ['invoice'])))
  const start = await box(tab('weekly')), point = { x: start.left + 36, y: start.top + start.height / 2 }
  await page.mouse.move(point.x, point.y); await page.mouse.down(); await page.mouse.up(); await sleep(100)
  await page.mouse.down()
  await page.mouse.move(point.x + 20, point.y + 10, { steps: 3 })
  await page.waitForSelector('[data-workbench-tab-overlay]')
  await page.mouse.move(point.x + 60, 400, { steps: 5 }); await sleep(150)
  assert.equal(Math.round((await box(tab('weekly'))).width), Math.round(start.width), 'no tab changes size during the drag')
  const over = middle(await box(tab('invoice')))
  await page.mouse.move(over.x - 40, over.y, { steps: 8 }); await sleep(150)
  await page.mouse.up()
  const state = await until(async () => { const value = await layout(); return value.root.children[1].tabIds.length === 2 && value }, 'the moved tab')
  assert.deepEqual(state.root.children.map(item => [...item.tabIds].sort()), [[id('refund'), id('sdk')].sort(), [id('invoice'), id('weekly')].sort()])
  await page.mouse.move(700, 600)
  await until(async () => (await box(tab('refund'))).width > 160, 'the current tab at its own width')
})

test('a click on a tab whose pointer slips still selects it', async () => {
  const tabs = ['refund', 'weekly', 'sdk', 'ticket']
  const overlay = () => page.waitForSelector('[data-workbench-tab-overlay]')
  const rest = name => restingBox(page, tab(name))
  // After a drag the tabs slide back into place, so a tab is measured only once it rests.
  const press = async (name, { fromRight, clickCount = 1 } = {}) => {
    const at = await rest(name), x = fromRight ? at.right - fromRight : at.left + 30, y = at.top + at.height / 2
    await page.mouse.move(x, y)
    assert.deepEqual(await rest(name), at, 'the tab stays under the pointer')
    await page.mouse.down({ clickCount })
    return { ...at, move: (dx, dy = 0) => page.mouse.move(x + dx, y + dy, { steps: 3 }) }
  }
  /** The tab on the left makes room for the dragged one. */
  const makesRoom = (name, before) => until(async () => (await box(tab(name))).left < before.left - 20, `room in place of ${name}`)
  const shown = () => page.evaluate(() => document.querySelector('[data-tab-id][aria-selected="true"]').dataset.tabId)
  const shows = name => until(async () => (await only()).activeTabId === id(name), `the tab ${name}`)
  await seed(pane('only', tabs), { preview: ['ticket'] })
  // Within the tab, a little and far, and onto the next one, which would reorder them.
  for (const [name, fromRight, path] of [['weekly', 0, [[8, 3]]], ['sdk', 0, [[60, 2], [20, 0]]], ['weekly', 4, [[14, 0]]]]) {
    const sdk = await rest('sdk'), at = await press(name, { fromRight })
    for (const point of path) await at.move(...point)
    await overlay()
    if (fromRight) await makesRoom('sdk', sdk)
    await page.mouse.up()
    await shows(name); await rest(name)
    assert.deepEqual((await only()).tabIds, tabs.map(id))
  }
  // Too short for a drag, but across the edge: into the space between the tabs, and onto the next one.
  await page.evaluate(() => { window.__clicks = 0; window.addEventListener('click', () => { window.__clicks++ }) })
  for (const [name, dx] of [['sdk', 3], ['weekly', 6]]) {
    const at = await press(name, { fromRight: 1 })
    await at.move(dx)
    assert.notEqual((await under({ x: at.right - 1 + dx, y: at.top + at.height / 2 })).tab, id(name))
    await page.mouse.up()
    await shows(name); await rest(name)
    assert.deepEqual([(await only()).tabIds, await page.evaluate(() => window.__clicks)], [tabs.map(id), 0])
  }
  // Out of the tab and back, or cancelled: the shown tab stays.
  let at = await press('sdk')
  await at.move(0, 200); await overlay(); await at.move(0); await page.mouse.up()
  await rest('sdk')
  assert.deepEqual([(await only()).activeTabId, await shown()], [id('weekly'), id('weekly')], 'left the tab')
  at = await press('sdk')
  await at.move(9); await overlay(); await page.keyboard.press('Escape'); await rest('sdk'); await page.mouse.up()
  await rest('sdk')
  assert.deepEqual([(await only()).activeTabId, await shown()], [id('weekly'), id('weekly')], 'cancelled')
  // A double-click keeps a preview although its second click slips.
  at = await press('ticket'); await page.mouse.up()
  at = await press('ticket', { clickCount: 2 }); await at.move(9); await overlay(); await page.mouse.up({ clickCount: 2 })
  await until(async () => !(await layout()).tabsById[id('ticket')].preview, 'the kept tab')
  assert.deepEqual((await only()).tabIds, tabs.map(id))
  // Past the slip a tab still moves.
  const sdk = await rest('sdk'), over = middle(sdk)
  at = await press('refund'); await at.move(20); await overlay()
  await page.mouse.move(over.x, over.y, { steps: 6 }); await makesRoom('sdk', sdk); await page.mouse.up()
  await until(async () => (await only()).tabIds.indexOf(id('refund')) === 2, 'the moved tab')
})

test('two taps with a finger land on the same tab', async () => {
  await seed(pane('only', ['refund', 'weekly', 'sdk']), { touch: true })
  const start = await box(tab('weekly')), point = { x: start.left + 36, y: start.top + start.height / 2 }
  await page.touchscreen.tap(point.x, point.y); await sleep(200)
  assert.equal((await under(point)).tab, id('weekly'))
  await page.touchscreen.tap(point.x, point.y); await sleep(100)
  assert.equal((await only()).tabIds.length, 3)
  await until(async () => (await box(tab('refund'))).width === 160, 'the widths after the taps')
})

test('the current tab stays in view through restoring, renaming and resizing, unless the reader scrolled away', async () => {
  const root = () => row([50, 50], pane('left', ['refund']), pane('right', ['ticket', 'sdk', 'invoice', 'weekly'], 'weekly'))
  await seed(root(), { route: 'weekly' })
  assert.equal(await inView('weekly'), true, 'restored')
  const short = await settledWidth('weekly')
  await renamed('weekly', '每周账单核对：十二月第四周，含跨月退款与手续费分摊')
  assert.ok(await settledWidth('weekly') > short, 'the longer title widens the current tab')
  assert.equal(await inView('weekly'), true, 'renamed')
  await page.setViewport({ width: 1040, height: 900 }); await sleep(500)
  assert.equal(await inView('weekly'), true, 'narrower')
  // Looking at other tabs isn't undone by a new size or name.
  const strip = middle(await box(tab('weekly')))
  await page.mouse.move(strip.x, strip.y); await page.mouse.wheel({ deltaY: -2000 }); await sleep(300)
  assert.equal(await scrollLeft('weekly'), 0)
  await renamed('weekly', names.weekly); await page.setViewport({ width: 1100, height: 900 }); await settledWidth('weekly')
  assert.equal(await scrollLeft('weekly'), 0)
})

test('a very narrow pane still shows the current tab’s Close', async () => {
  for (const tabs of [['refund'], ['refund', 'weekly']]) {
    await seed(row([18, 82], pane('left', tabs), pane('right', ['sdk'])), { width: 1040 })
    assert.ok((await box('[data-pane-id="left"]')).width < 150)
    assert.equal(await inView('refund'), true)
    assert.deepEqual(await under(middle(await box(`${tab('refund')} button`))), { tab: id('refund'), close: true })
    await shot(`very-narrow-${tabs.length}`)
  }
})

test('the keyboard reaches the tab menu, the unavailable splits and the tabs', async () => {
  await seed(pane('only', ['refund', 'weekly', 'sdk']))
  const stops = () => page.$$eval('[role="tablist"] > [role="tab"]', nodes => nodes.map(node => [node.dataset.tabId.slice(5), node.getAttribute('aria-selected'), node.tabIndex, node.getAttribute('aria-expanded')]))
  assert.deepEqual(await stops(), [['refund', 'true', 0, 'false'], ['weekly', 'false', -1, 'false'], ['sdk', 'false', -1, 'false']])
  await page.focus(tab('refund'))
  await page.keyboard.press('ArrowRight')
  assert.equal((await focused()).tab, id('weekly'))
  assert.equal((await only()).activeTabId, id('refund'), 'arrows move focus only')
  // The tab menu takes focus, answers the arrow keys and gives focus back.
  await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift')
  await until(async () => (await focused()).item, 'focus in the menu')
  assert.equal((await stops())[1][3], 'true')
  const first = (await focused()).item
  await page.keyboard.press('ArrowDown')
  assert.notEqual((await focused()).item, first)
  await page.keyboard.press('Escape')
  await page.waitForSelector('[role="menu"]', { hidden: true })
  assert.equal((await focused()).tab, id('weekly'))
  await page.keyboard.press('Enter')
  await until(async () => (await only()).activeTabId === id('weekly'), 'the selected tab')
  // Closing by keyboard moves focus to the tab shown next.
  await page.focus(`${tab('weekly')} button`)
  await page.keyboard.press('Enter')
  await page.waitForSelector(tab('weekly'), { hidden: true })
  await until(async () => (await focused()).tab === id('refund'), 'focus on the new current tab')
  await page.keyboard.press('End'); await page.keyboard.press('Delete')
  await page.waitForSelector(tab('sdk'), { hidden: true })
  await until(async () => (await focused()).tab === id('refund'), 'focus after closing another tab')
  // With one tab left the pane menu says why it can't split.
  await page.focus('[data-workbench-pane-actions]')
  await page.keyboard.press('ArrowDown')
  await until(async () => (await focused()).item === 'split-right', 'focus on the unavailable split')
  assert.equal((await focused()).note, '再打开一个标签页就能拆分。')
  await page.keyboard.press('Enter'); await sleep(100)
  assert.equal((await only()).kind, 'pane'); assert.equal((await focused()).item, 'split-right')
  await page.keyboard.press('ArrowDown')
  assert.equal((await focused()).item, 'split-down')
  await shot('split-reason')
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => document.activeElement.hasAttribute('data-workbench-pane-actions')), true)
})
