// The Session list's first load on a real Main: until the first root window arrives the mobile
// home, the desktop Sidebar (tree and Agent groups) and the collapsed rail show a quiet loading
// state rather than the empty list's Start a conversation; a failed first load offers Retry; a
// real empty list keeps its empty state; and a refresh that is slow or fails keeps the loaded
// rows. The Sidebar route is held or failed per request through Puppeteer interception.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, sleep } from './mainHostFixture.mjs'
import { route, zhDark } from './globalSearchHelpers.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const LIST = '[data-session-list-scroll-container]'
const ROWS = `${LIST} [data-session-id]`
const LOADING = `${LIST} [data-session-list-loading]`
const FAILED = `${LIST} [data-session-list-load-error]`
const START = `${LIST} [data-session-list-start]`

// Holds or fails `/api/session-list/sidebar` requests (or `path`, narrowed by `match`) while the test says so.
function sidebarGate(page) {
  const gate = { mode: 'pass', held: [], count: 0, path: '/api/session-list/sidebar', match: () => true }
  page.on('request', request => {
    if (request.isInterceptResolutionHandled()) return
    const url = new URL(request.url())
    if (url.pathname.endsWith(gate.path) && gate.match(url)) {
      gate.count++
      if (gate.mode === 'hold') { gate.held.push(request); return }
      if (gate.mode === 'fail') { void request.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic outage' }) }); return }
    }
    void request.continue()
  })
  gate.release = async () => { gate.mode = 'pass'; for (const request of gate.held.splice(0)) await request.continue() }
  gate.failHeld = async () => { for (const request of gate.held.splice(0)) await request.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic outage' }) }) }
  gate.fail = async () => { gate.mode = 'pass'; await gate.failHeld() }
  return gate
}

async function start(name) {
  let gate
  const fixture = await createHostFixture(name, { onPage: page => { gate = sidebarGate(page); return page.setRequestInterception(true) } })
  await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    apiKey: synthetic-session-list\n    models: [wire]\n')
  await fixture.start()
  return { fixture, gate: () => gate }
}

async function createSession(fixture, id, name, parentSessionId) {
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name })).status, 200)
  return created.body.sessionId
}

const rowIds = page => page.$$eval(ROWS, rows => rows.map(row => row.dataset.sessionId))
const listText = page => page.$eval(LIST, list => list.textContent)

// Reloads with the Sidebar route held or failed, once the startup splash is gone.
async function reloadWith(page, gate, mode, ready) {
  gate.mode = mode
  await page.reload({ waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page)
  await page.waitForSelector(ready)
}

test('a Sidebar refresh keeps the next root page requested while its response is pending', async () => {
  const { fixture, gate: currentGate } = await start('session-list-root-refresh')
  try {
    for (let i = 0; i < 51; i++) {
      const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: `root-${i}` })
      assert.equal(created.status, 200)
    }
    const page = await fixture.openApp(), gate = currentGate()
    await page.setViewport({ width: 1280, height: 900 })
    const more = `${LIST} [data-session-continuation-owner="roots"]`
    await page.waitForSelector(more)
    const sidebar = request => new URL(request.url()).pathname.endsWith(gate.path)
    const limit = request => new URL(request.url()).searchParams.get('limit')
    gate.mode = 'hold'
    gate.match = url => url.searchParams.get('limit') === '100' && !gate.held.length
    const pending = page.waitForRequest(request => sidebar(request) && limit(request) === '100')
    await page.click(more)
    await pending
    // A new root invalidates the list while the user's continuation is still on the wire.
    const refresh = page.waitForRequest(sidebar)
    await createSession(fixture, 'new-root', 'New root')
    assert.equal(limit(await refresh), '100')
    await page.waitForSelector(`${LIST} [data-session-id="new-root"]`)
    await page.waitForSelector(more, { hidden: true })
    assert.equal((await rowIds(page)).filter(id => id.startsWith('root-')).length, 51)
    await gate.release()
  } finally { await fixture.cleanup() }
})

test('the mobile Sessions home: loading, real empty, failed first load and kept rows', async () => {
  const { fixture, gate: currentGate } = await start('session-list-loading-mobile')
  const errors = []
  try {
    const page = await fixture.openApp(); const gate = currentGate()
    page.on('pageerror', error => errors.push(error.message))
    await zhDark(page)
    await page.setViewport({ width: 440, height: 956, isMobile: true, hasTouch: true })

    // First load: loading, never the empty list, while the header, the New session button and the
    // bottom navigation stay usable.
    await reloadWith(page, gate, 'hold', '[data-mobile-session-home]')
    await page.waitForSelector(LOADING, { visible: true })
    assert.equal(await page.$(START), null)
    assert.doesNotMatch(await listText(page), /还没有会话/)
    assert.equal(await page.$eval(LOADING, element => element.getAttribute('role')), 'status')
    assert.match(await page.$eval('[data-mobile-session-home]', home => home.textContent), /新建会话/)
    assert.equal(await page.$eval('#mobile-tab-sessions', tab => tab.getAttribute('aria-selected')), 'true')

    // A real empty list keeps its empty state and Start a conversation.
    await gate.release()
    await page.waitForSelector(START, { visible: true })
    assert.equal(await page.$(LOADING), null)

    const ids = []
    for (const [id, name] of [['release', '准备 v0.5.0 发布'], ['invoice', '发票 PDF 导出'], ['tests', '修复失败的发票测试'], ['digest', '每周发票摘要']]) ids.push(await createSession(fixture, id, name))
    await page.waitForFunction((rows, count) => document.querySelectorAll(rows).length >= count, { timeout: 15_000 }, ROWS, ids.length)

    // A failed first load: visible failure with Retry, no empty state; Retry loads the list.
    await reloadWith(page, gate, 'fail', LIST)
    await page.waitForSelector(FAILED, { visible: true })
    assert.equal(await page.$(START), null)
    assert.equal(await page.$(ROWS), null)
    gate.mode = 'pass'
    await page.tap(`${FAILED} [data-session-list-retry]`)
    await page.waitForFunction((rows, count) => document.querySelectorAll(rows).length >= count, { timeout: 15_000 }, ROWS, ids.length)
    assert.equal(await page.$(FAILED), null)

    // A failing refresh keeps the loaded rows and shows neither loading nor failure.
    const before = await rowIds(page)
    gate.mode = 'fail'; const failedFrom = gate.count
    await createSession(fixture, 'late', '稍后的会话')
    for (let i = 0; i < 100 && gate.count === failedFrom; i++) await sleep(100)
    assert.ok(gate.count > failedFrom, 'the invalidation refresh requested the Sidebar')
    await sleep(300)
    assert.deepEqual(await rowIds(page), before)
    assert.equal(await page.$(FAILED), null); assert.equal(await page.$(LOADING), null)

    // A slow refresh keeps them too, and its result then replaces them.
    gate.mode = 'hold'; const heldFrom = gate.count
    await createSession(fixture, 'later', '更晚的会话')
    for (let i = 0; i < 100 && gate.count === heldFrom; i++) await sleep(100)
    assert.ok(gate.held.length > 0, 'the refresh is held')
    assert.deepEqual(await rowIds(page), before)
    assert.equal(await page.$(LOADING), null)
    await gate.release()
    await page.waitForFunction(rows => [...document.querySelectorAll(rows)].some(row => row.dataset.sessionId === 'later'), { timeout: 15_000 }, ROWS)
    assert.deepEqual(errors, [])
  } catch (error) { await fixture.retainDiagnostics(); throw error } finally { await fixture.cleanup() }
})

test('the desktop Sidebar and collapsed rail: loading, real empty, failed first load in tree and Agent groups', async () => {
  const { fixture, gate: currentGate } = await start('session-list-loading-desktop')
  const errors = []
  try {
    const page = await fixture.openApp(); const gate = currentGate()
    page.on('pageerror', error => errors.push(error.message))
    await zhDark(page)
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })

    // Default tree: loading, then the real empty state.
    await reloadWith(page, gate, 'hold', LIST)
    await page.waitForSelector(LOADING, { visible: true })
    assert.equal(await page.$(START), null)
    assert.doesNotMatch(await listText(page), /还没有会话/)
    await gate.release()
    await page.waitForSelector(START, { visible: true })

    const release = await createSession(fixture, 'release', '准备 v0.5.0 发布')
    await createSession(fixture, 'invoice', '发票 PDF 导出', release)
    await createSession(fixture, 'tests', '修复失败的发票测试')
    await page.waitForFunction(rows => document.querySelectorAll(rows).length >= 2, { timeout: 15_000 }, ROWS)

    // Failed first load and Retry in the tree.
    await reloadWith(page, gate, 'fail', LIST)
    await page.waitForSelector(FAILED, { visible: true })
    assert.equal(await page.$(START), null)
    gate.mode = 'pass'
    await page.click(`${FAILED} [data-session-list-retry]`)
    await page.waitForFunction(rows => document.querySelectorAll(rows).length >= 2, { timeout: 15_000 }, ROWS)

    // A superseded first request that fails after the next mode's window loaded changes nothing.
    await reloadWith(page, gate, 'hold', LIST)
    await page.waitForSelector(LOADING, { visible: true })
    const stale = gate.held.splice(0); assert.ok(stale.length > 0)
    gate.mode = 'pass'
    await page.click('[data-session-list-display-options]')
    await page.waitForSelector('[role="menuitemradio"]')
    await page.evaluate(() => [...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent.includes('树形')).click())
    await page.waitForFunction(rows => document.querySelectorAll(rows).length >= 2, { timeout: 15_000 }, ROWS)
    for (const request of stale) await request.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic outage' }) })
    await sleep(300)
    assert.ok((await rowIds(page)).length >= 2)
    assert.equal(await page.$(FAILED), null)

    // Agent groups: loading without group headers or the empty state, then the groups.
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
    await reloadWith(page, gate, 'hold', LIST)
    await page.waitForSelector(LOADING, { visible: true })
    assert.equal(await page.$(START), null); assert.equal(await page.$(`${LIST} [data-session-group]`), null)
    await gate.release()
    await page.waitForSelector(`${LIST} [data-session-group]`, { visible: true })
    await reloadWith(page, gate, 'fail', LIST)
    await page.waitForSelector(FAILED, { visible: true })
    assert.equal(await page.$(START), null)
    gate.mode = 'pass'
    await page.click(`${FAILED} [data-session-list-retry]`)
    await page.waitForSelector(`${LIST} [data-session-group]`, { visible: true })
    await page.evaluate(() => localStorage.removeItem('foxwarm_session_list_grouping_v1'))

    // The collapsed rail: a loading tile, then a Retry button after a failed first load.
    await page.keyboard.down('Control'); await page.keyboard.press('KeyB'); await page.keyboard.up('Control')
    await page.waitForSelector('.foxwarm-sidebar-rail')
    await reloadWith(page, gate, 'hold', '.foxwarm-sidebar-rail')
    await page.waitForSelector('.foxwarm-sidebar-rail [data-session-list-loading]', { visible: true })
    assert.equal(await page.$('.foxwarm-sidebar-rail .collapsed-session-tile'), null)
    await gate.release()
    await page.waitForSelector('.foxwarm-sidebar-rail .collapsed-session-tile', { visible: true })
    assert.equal(await page.$('.foxwarm-sidebar-rail [data-session-list-loading]'), null)
    await reloadWith(page, gate, 'fail', '.foxwarm-sidebar-rail')
    await page.waitForSelector('.foxwarm-sidebar-rail [data-session-list-retry]', { visible: true })
    gate.mode = 'pass'
    await page.click('.foxwarm-sidebar-rail [data-session-list-retry]')
    await page.waitForSelector('.foxwarm-sidebar-rail .collapsed-session-tile', { visible: true })
    assert.equal(await page.$('.foxwarm-sidebar-rail [data-session-list-retry]'), null)
    assert.deepEqual(errors, [])
  } catch (error) { await fixture.retainDiagnostics(); throw error } finally { await fixture.cleanup() }
})

// Picks a display-options entry by its label.
async function chooseDisplay(page, label) {
  await page.click(`[data-session-list-display-options]`)
  await page.waitForSelector('[role="menuitemradio"]')
  await page.evaluate(label => [...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.querySelector('[data-context-menu-label]').textContent.trim() === label).click(), label)
}
const noRows = page => page.$$eval(ROWS, rows => rows.length).then(count => assert.equal(count, 0))

test('a changed view: grouped Flat mode and ungrouping load in place, and a failure offers Retry', async () => {
  const { fixture, gate: currentGate } = await start('session-list-loading-view')
  const errors = []
  try {
    const bravo = await createSession(fixture, 'bravo', 'Bravo 会话')
    const alpha = await createSession(fixture, 'alpha', 'Alpha 会话')
    const page = await fixture.openApp(); const gate = currentGate()
    page.on('pageerror', error => errors.push(error.message))
    await zhDark(page)
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
    await page.setViewport({ width: 1440, height: 900 })
    await reloadWith(page, gate, 'pass', LIST)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), alpha)
    await page.waitForSelector(`${LIST} [data-session-group]`, { visible: true })
    await page.waitForFunction((rows, ids) => ids.every(id => [...document.querySelectorAll(rows)].some(row => row.dataset.sessionId === id)), { timeout: 15_000 }, ROWS, [alpha, bravo])

    // Grouped Flat mode with a selected Session: loading in place of the old view, then Retry.
    gate.match = () => true; gate.mode = 'hold'
    await chooseDisplay(page, '平铺')
    await page.waitForSelector(LOADING, { visible: true })
    await noRows(page); assert.equal(await page.$(START), null)
    for (let i = 0; i < 100 && !gate.held.length; i++) await sleep(100)
    assert.ok(gate.held.length > 0, 'the Flat mode request is held')
    await gate.failHeld()
    await page.waitForSelector(FAILED, { visible: true })
    await noRows(page); assert.equal(await page.$(START), null)
    // Hold every response through the Retry click so a successful background refresh can't dismiss it first.
    await page.click(`${FAILED} [data-session-list-retry]`)
    await page.waitForSelector(FAILED, { hidden: true })
    await gate.release()
    await page.waitForSelector(`${LIST} [data-session-group]`, { visible: true })
    await page.waitForFunction((rows, ids) => ids.every(id => [...document.querySelectorAll(rows)].some(row => row.dataset.sessionId === id)), { timeout: 15_000 }, ROWS, [alpha, bravo])

    // Ungrouping that fails shows the failure rather than the grouped rows; Retry loads the plain list.
    gate.mode = 'hold'
    await chooseDisplay(page, '不分组')
    for (let i = 0; i < 100 && !gate.held.length; i++) await sleep(100)
    assert.ok(gate.held.length > 0, 'the ungrouping request is held')
    await gate.failHeld()
    await page.waitForSelector(FAILED, { visible: true })
    await noRows(page); assert.equal(await page.$(`${LIST} [data-session-group]`), null)
    await page.click(`${FAILED} [data-session-list-retry]`)
    await page.waitForSelector(FAILED, { hidden: true })
    await gate.release()
    await page.waitForFunction((rows, count) => document.querySelectorAll(rows).length >= count, { timeout: 15_000 }, ROWS, 2)
    assert.equal(await page.$(`${LIST} [data-session-group]`), null)

    // A successful change just replaces the rows.
    await chooseDisplay(page, '树形')
    await page.waitForFunction((rows, count) => document.querySelectorAll(rows).length >= count, { timeout: 15_000 }, ROWS, 2)
    assert.equal(await page.$(FAILED), null)
    assert.deepEqual(errors, [])
  } catch (error) { await fixture.retainDiagnostics(); throw error } finally { await fixture.cleanup() }
})

test('the embedded Sidebar filter: a new query shows its own results, failure or no-match, never older rows', async () => {
  const { fixture, gate: currentGate } = await start('session-list-loading-filter')
  const errors = []
  try {
    const bravo = await createSession(fixture, 'bravo', 'Bravo 会话')
    const alpha = await createSession(fixture, 'alpha', 'Alpha 会话')
    const page = await fixture.openApp(); const gate = currentGate()
    page.on('pageerror', error => errors.push(error.message))
    await zhDark(page)
    await page.setViewport({ width: 420, height: 800 })
    await page.goto(`${fixture.origin}/?foxwarmEmbed=sidebar&foxwarmEmbedNonce=session-list-filter`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction((rows, count) => document.querySelectorAll(rows).length >= count, { timeout: 15_000 }, ROWS, 2)
    const FILTER = 'input[type="search"]'
    const setFilter = async text => { await page.$eval(FILTER, input => { input.focus(); input.select() }); if (text) await page.keyboard.type(text); else await page.keyboard.press('Backspace') }
    gate.path = '/api/session-list/search'
    const retrySearch = async () => {
      // A successful background refresh also dismisses Retry. Hold all responses until
      // the click itself leaves the error state, then let the search complete.
      gate.mode = 'hold'
      await page.click(`${FAILED} [data-session-list-retry]`)
      await page.waitForSelector(FAILED, { hidden: true })
      await gate.release()
    }

    await setFilter('alpha')
    await page.waitForFunction((rows, id) => { const ids = [...document.querySelectorAll(rows)].map(row => row.dataset.sessionId); return ids.length === 1 && ids[0] === id }, { timeout: 15_000 }, ROWS, alpha)

    // A failed new query: its failure and Retry, not the previous query's rows.
    gate.mode = 'fail'
    await page.type(FILTER, 'z')
    await page.waitForSelector(FAILED, { visible: true })
    await noRows(page); assert.doesNotMatch(await listText(page), /没有匹配/)
    await retrySearch()
    await page.waitForFunction(list => document.querySelector(list).textContent.includes('没有匹配的会话。'), { timeout: 15_000 }, LIST)
    assert.equal(await page.$(FAILED), null)

    // After clearing, a failed query doesn't show the root rows either.
    await setFilter('')
    await page.waitForFunction((rows, count) => document.querySelectorAll(rows).length >= count, { timeout: 15_000 }, ROWS, 2)
    gate.mode = 'fail'
    await setFilter('nomatch')
    await page.waitForSelector(FAILED, { visible: true })
    await noRows(page)
    await retrySearch()
    await page.waitForFunction(list => document.querySelector(list).textContent.includes('没有匹配的会话。'), { timeout: 15_000 }, LIST)

    // The same query typed again after clearing is a new search: its failure shows, not no-match.
    await setFilter('')
    await page.waitForFunction((rows, count) => document.querySelectorAll(rows).length >= count, { timeout: 15_000 }, ROWS, 2)
    gate.mode = 'fail'
    await setFilter('nomatch')
    await page.waitForSelector(FAILED, { visible: true })
    await noRows(page); assert.doesNotMatch(await listText(page), /没有匹配/)
    await retrySearch()
    await page.waitForFunction(list => document.querySelector(list).textContent.includes('没有匹配的会话。'), { timeout: 15_000 }, LIST)

    // A loaded query keeps its rows when its background refresh fails.
    await setFilter('bravo')
    await page.waitForFunction((rows, id) => { const ids = [...document.querySelectorAll(rows)].map(row => row.dataset.sessionId); return ids.length === 1 && ids[0] === id }, { timeout: 15_000 }, ROWS, bravo)
    gate.mode = 'fail'; const failedFrom = gate.count
    await createSession(fixture, 'charlie', 'Charlie 会话')
    for (let i = 0; i < 100 && gate.count === failedFrom; i++) await sleep(100)
    assert.ok(gate.count > failedFrom, 'the invalidation refresh repeated the search')
    await sleep(300)
    assert.deepEqual(await rowIds(page), [bravo])
    assert.equal(await page.$(FAILED), null)
    assert.deepEqual(errors, [])
  } catch (error) { await fixture.retainDiagnostics(); throw error } finally { await fixture.cleanup() }
})
