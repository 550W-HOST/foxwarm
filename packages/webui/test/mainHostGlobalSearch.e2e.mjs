// Global search on a real Main (D-webui-global-search): the sidebar field and the rail open the
// palette, Ctrl+K toggles it, recent Sessions fill the empty box, ranked Sessions match as you
// type, an Enter typed before they arrive opens the top match, message references resolve to a
// Go to row, and message hits open their Session at the message in Conversation and Detailed
// views, with the History tab as the Detailed view's fallback. Message search results come from a
// page-level stand-in for /api/history/search (the route itself has backend tests); everything
// else is the real server. Screenshots go to GLOBAL_SEARCH_SCREENSHOT_DIR when it is set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { restoreStateSnapshot, stateSnapshot } from './stateSeeds.mjs'

const shots = process.env.GLOBAL_SEARCH_SCREENSHOT_DIR
const PALETTE = '[data-global-search]'
const INPUT = '[data-global-search-input]'
const route = id => '/api/sessions/' + encodeURIComponent(id)

// Before the app loads: message search readiness and results are scripted per test step, and
// `__delays` holds back responses whose URL contains a key, to press keys before they arrive.
function standIn() {
  const original = window.fetch.bind(window)
  window.__searchState = 'ready'
  window.__historyResults = []
  window.__historySearches = []
  window.__historyWindows = []
  window.__delays = {}
  const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    for (const [part, ms] of Object.entries(window.__delays)) if (url.includes(part)) await new Promise(done => setTimeout(done, ms))
    if (url.includes('/api/history/window')) window.__historyWindows.push(url)
    if (url.includes('/api/setup/status')) {
      const body = await (await original(input, init)).json()
      body.capabilities = { ...body.capabilities, historySearch: { available: window.__searchState === 'ready', state: window.__searchState } }
      return json(body)
    }
    if (url.includes('/api/history/search')) {
      window.__historySearches.push(url)
      if (!url.includes('view=compact')) return original(input, init)
      return json({ results: window.__historyResults, searchKind: 'semantic search' })
    }
    return original(input, init)
  }
}

async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  const cdp = await page.createCDPSession()
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1440, height: 900, scale: 2 } })
  await writeFile(join(shots, name + '.png'), Buffer.from(data, 'base64'))
  await cdp.detach()
}

const rowIds = page => page.$$eval('[data-global-search-row="session"]', rows => rows.map(row => row.dataset.sessionId))
const highlighted = page => page.$eval('[data-global-search-row][aria-selected="true"]', row => ({ kind: row.dataset.globalSearchRow, sessionId: row.dataset.sessionId || null, text: row.textContent }))
const chatOpen = (page, id) => page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${id}"]`, { visible: true })
const closed = page => page.waitForFunction(selector => !document.querySelector(selector), {}, PALETTE)
async function ctrlK(page) { await page.keyboard.down('Control'); await page.keyboard.press('KeyK'); await page.keyboard.up('Control') }
async function chord(page, modifier, key) { await page.keyboard.down(modifier); await page.keyboard.press(key); await page.keyboard.up(modifier) }
async function openPalette(page) { await ctrlK(page); await page.waitForSelector(INPUT); await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), {}, INPUT) }
async function typeQuery(page, text) { await page.$eval(INPUT, input => { input.select() }); await page.keyboard.type(text) }
const delay = (page, delays) => page.evaluate(delays => { window.__delays = delays }, delays)
const historySearchCount = page => page.evaluate(() => window.__historySearches.length)

// The History tab opened at a reference, showing the message's text.
async function historyShows(page, reference, marker) {
  await page.waitForFunction((reference, marker) => [...document.querySelectorAll('[data-history-search-view]')].some(view => view.getClientRects().length > 0
    && view.querySelector('[data-history-query-input]')?.value === reference
    && [...view.querySelectorAll('[data-history-result]')].some(result => result.textContent.includes(marker))), { timeout: 20_000 }, reference, marker).catch(async error => {
    const views = await page.$$eval('[data-history-search-view]', views => views.map(view => ({
      visible: view.getClientRects().length > 0, query: view.querySelector('[data-history-query-input]')?.value, text: view.textContent.slice(0, 300),
    })))
    const chats = await page.$$eval('.foxwarm-chat-root', roots => roots.map(root => root.dataset.chatSessionId))
    const state = await page.evaluate(() => ({ hash: location.hash, windows: window.__historyWindows.slice(-4), workbench: JSON.parse(localStorage.getItem('foxwarm_workbench_state_v4') || 'null') }))
    throw new Error(`${reference} not shown in History: ${JSON.stringify({ views, chats, ...state })}`, { cause: error })
  })
}

// The message reached by a jump: mounted inside the timeline's viewport, its row highlighted.
async function revealed(page, sessionId, marker) {
  await page.waitForFunction((sessionId, marker) => {
    const root = document.querySelector(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(sessionId)}"]`)
    const scroller = root?.querySelector('.foxwarm-chat-messages')
    const target = [...(root?.querySelectorAll('[data-chat-message-anchor-key]') || [])].find(element => element.textContent.includes(marker))
    if (!scroller || !target || !root.querySelector('.fw-exec-link-flash')) return false
    const view = scroller.getBoundingClientRect(), rect = target.getBoundingClientRect()
    return rect.bottom > view.top && rect.top < view.bottom
  }, { timeout: 20_000 }, sessionId, marker).catch(async error => {
    const state = await page.evaluate((sessionId, marker) => {
      const root = document.querySelector(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(sessionId)}"]`)
      const scroller = root?.querySelector('.foxwarm-chat-messages')
      const anchors = [...(root?.querySelectorAll('[data-chat-message-anchor-key]') || [])]
      const target = anchors.find(element => element.textContent.includes(marker))
      return { roots: [...document.querySelectorAll('.foxwarm-chat-root')].map(element => element.dataset.chatSessionId), history: [...document.querySelectorAll('[data-history-query-input]')].map(input => input.value), root: !!root, anchors: anchors.length, first: anchors[0]?.getAttribute('data-chat-message-anchor-key'), last: anchors.at(-1)?.getAttribute('data-chat-message-anchor-key'),
        target: target && { key: target.getAttribute('data-chat-message-anchor-key'), top: target.getBoundingClientRect().top }, view: scroller && { top: scroller.getBoundingClientRect().top, bottom: scroller.getBoundingClientRect().bottom, scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight } }
    }, sessionId, marker)
    throw new Error(`${marker} not revealed: ${JSON.stringify(state)}`, { cause: error })
  })
}

test('global search opens Sessions, references and message hits from one box', async () => {
  const fixture = await createHostFixture('global-search', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    const seed = await restoreStateSnapshot(stateSnapshot('continuous-history-unreferenced'), fixture.data)
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    apiKey: synthetic-global-search\n    models: [wire]\n')
    await fixture.start()
    async function session(id, name, parentSessionId) {
      const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
      assert.equal(created.status, 200, JSON.stringify(created.body))
      assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name })).status, 200)
      return created.body.sessionId
    }
    const long = seed.parent, fork = seed.child
    assert.equal((await fixture.api('POST', route(long) + '/name', { name: 'Long conversation' })).status, 200)
    const release = await session('release', 'Prepare v0.5.0')
    const pdf = await session('invoice-pdf', 'Invoice PDF export', release)
    const fix = await session('fix-ci', 'Fix failing invoice tests')
    const digest = await session('digest', 'Weekly invoice digest')
    assert.equal((await fixture.api('POST', route(digest) + '/archive', { archived: true, includeDescendants: false })).status, 200)

    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 1440, height: 900 })

    // The sidebar's search field replaces the filter, and the navigation row has no Search entry.
    await page.waitForSelector('[data-global-search-field]')
    assert.equal(await page.$('[data-sidebar-nav="search"]'), null)
    assert.equal(await page.$('[data-session-list-toolbar] input[type="search"]'), null)

    // Recent Sessions: the box opens empty and lists the Sessions opened before the current one.
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), long)
    await chatOpen(page, long)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)
    await openPalette(page)
    await page.waitForSelector('[data-global-search-group="recent"] [data-global-search-row="session"]')
    assert.deepEqual((await rowIds(page)).slice(0, 1), [long])
    assert.equal((await rowIds(page)).includes(fix), false)
    // Ctrl+K, Enter returns to the previous Session.
    await page.keyboard.press('Enter')
    await closed(page)
    await chatOpen(page, long)

    // Typing on the sidebar field opens search with that character; Sessions rank as you type.
    await page.focus('[data-global-search-field]')
    await page.keyboard.type('i')
    await page.waitForSelector(INPUT)
    assert.equal(await page.$eval(INPUT, input => input.value), 'i')
    await page.keyboard.type('nvoice')
    await page.waitForFunction(() => document.querySelectorAll('[data-global-search-row="session"]').length === 3)
    assert.deepEqual(await rowIds(page), [pdf, fix, digest])
    assert.match(await page.$eval(`[data-global-search-row="session"][data-session-id="${pdf}"]`, row => row.textContent), /in Prepare v0\.5\.0/)
    assert.match(await page.$eval(`[data-global-search-row="session"][data-session-id="${digest}"]`, row => row.textContent), /Archived/)
    assert.match(await page.$eval('[data-global-search-group="sessions"]', group => group.textContent), /3 matches/)
    await shot(page, 'palette-sessions-light-en')
    // Arrows move the highlight and wrap; the Messages actions follow the Sessions.
    assert.equal((await highlighted(page)).sessionId, pdf)
    await page.keyboard.press('ArrowUp')
    assert.equal((await highlighted(page)).kind, 'search-messages')
    assert.match((await highlighted(page)).text, /Search “invoice” in Long conversation/)
    await page.keyboard.press('ArrowDown')
    assert.equal((await highlighted(page)).sessionId, pdf)
    await page.keyboard.press('ArrowDown')
    assert.equal((await highlighted(page)).sessionId, fix)
    await page.keyboard.press('Enter')
    await closed(page)
    await chatOpen(page, fix)

    // An Enter typed before the Sessions arrive waits for them and opens the top match.
    await openPalette(page)
    await page.keyboard.type('invoice pdf')
    await page.keyboard.press('Enter')
    await closed(page)
    await chatOpen(page, pdf)
    // Typing on after Enter drops it: nothing runs for the longer text.
    await delay(page, { '/api/session-list/search': 400 })
    await openPalette(page)
    await page.keyboard.type('zzzz')
    await page.keyboard.press('Enter')
    await page.keyboard.type('newquery')
    await page.waitForSelector('[data-global-search-no-sessions]')
    await new Promise(done => setTimeout(done, 300))
    assert.equal(await page.$eval(INPUT, input => input.value), 'zzzznewquery')
    assert.equal(await historySearchCount(page), 0)
    await delay(page, {})
    await page.keyboard.press('Escape')
    await closed(page)

    // Esc closes and returns focus; Ctrl+K inside the palette closes it too.
    await page.click('[data-global-search-field]')
    await page.waitForSelector(INPUT)
    await page.keyboard.press('Escape')
    await closed(page)
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-global-search-field')), true)
    await openPalette(page)
    await ctrlK(page)
    await closed(page)
    // A press on a group heading leaves focus in the box, so Esc still closes it.
    await openPalette(page)
    await typeQuery(page, 'invoice')
    await page.waitForSelector('[data-global-search-group="sessions"] [data-global-search-row="session"]')
    await page.click('[data-global-search-group="sessions"] > div:first-child')
    assert.equal(await page.evaluate(selector => document.activeElement === document.querySelector(selector), INPUT), true)
    await page.keyboard.press('Escape')
    await closed(page)
    // With focus elsewhere all the same, Esc and Ctrl+K still close it.
    await openPalette(page)
    await page.evaluate(() => document.activeElement.blur())
    await page.keyboard.press('Escape')
    await closed(page)
    await openPalette(page)
    await page.evaluate(() => document.activeElement.blur())
    await ctrlK(page)
    await closed(page)

    // References: a Session and msg# resolve to a Go to row; a missing message says so.
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), long)
    await chatOpen(page, long)
    await openPalette(page)
    await typeQuery(page, `${long} msg#999`)
    await page.waitForSelector('[data-global-search-reference-state="missing"]')
    assert.equal(await page.$('[data-global-search-row="reference"]'), null)
    await typeQuery(page, `sessionId=${long} msg#40`)
    await page.waitForSelector('[data-global-search-row="reference"]')
    assert.match(await page.$eval('[data-global-search-row="reference"]', row => row.textContent), /msg#40 in Long conversation/)
    assert.equal((await highlighted(page)).kind, 'reference')
    await shot(page, 'palette-reference-light-en')
    await page.keyboard.press('Enter')
    await closed(page)
    // Conversation view loads Archive pages around an unloaded message and highlights it.
    await revealed(page, long, 'ORIGINAL-040:')
    // A bare msg# names the current Session.
    await openPalette(page)
    await typeQuery(page, 'msg#12')
    await page.waitForSelector('[data-global-search-row="reference"]')
    await page.keyboard.press('Enter')
    await revealed(page, long, 'ORIGINAL-012:')
    // Enter right after pasting a reference waits for its check, then goes to the message.
    await delay(page, { '/api/history/window': 500 })
    await openPalette(page)
    await page.keyboard.sendCharacter(`${long} msg#50`)
    await page.keyboard.press('Enter')
    await closed(page)
    await revealed(page, long, 'ORIGINAL-050:')
    await delay(page, {})

    // Message search runs on request only, and not while the server has it off.
    await page.evaluate(() => { window.__searchState = 'off' })
    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await page.waitForSelector('[data-global-search-state="off"]')
    assert.equal(await page.$('[data-global-search-row="search-messages"]'), null)
    await chord(page, 'Control', 'Enter')
    await page.keyboard.press('Escape')
    await closed(page)
    // While it starts, only the current Session can be searched (its Archive fallback).
    await page.evaluate(() => { window.__searchState = 'starting' })
    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await page.waitForSelector('[data-global-search-state="starting"]')
    assert.deepEqual(await page.$$eval('[data-global-search-row="search-messages"]', rows => rows.map(row => row.dataset.searchScope)), ['session'])
    await page.keyboard.press('Escape')
    await closed(page)
    assert.deepEqual(await page.evaluate(() => window.__historySearches), [])

    const scriptHits = () => page.evaluate((long, fork) => {
      window.__searchState = 'ready'
      window.__historyResults = [
        { key: 'hit-30', sessionId: long, kind: 'messages', anchorSeq: 30, anchorTime: Date.now() - 3_600_000, displayName: 'Long conversation', agent: 'main', archived: false,
          snippet: { text: 'ORIGINAL-030: Original persisted conversation. Original persisted conversation.', speaker: 'user' } },
        // An early message, which Detailed view hasn't loaded.
        { key: 'hit-fork', sessionId: fork, kind: 'messages', anchorSeq: 10, anchorTime: Date.now() - 7_200_000, displayName: null, agent: 'main', archived: false,
          snippet: { text: 'Original persisted conversation, before the fork.', speaker: 'assistant' } },
        { key: 'block-3', sessionId: long, kind: 'block', blockId: 3, anchorSeq: 61, anchorTime: Date.now() - 86_400_000, displayName: 'Long conversation', agent: 'main', archived: false,
          snippet: { text: 'Summary of the persisted conversation so far.', speaker: 'other' } },
      ]
    }, long, fork)
    await scriptHits()
    // Message hits that arrive before the Sessions keep the highlight when Sessions land above.
    await delay(page, { '/api/session-list/search': 800 })
    await openPalette(page)
    await typeQuery(page, 'invoice')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector('[data-global-search-row="message"]')
    assert.equal(await page.$('[data-global-search-row="session"]'), null)
    assert.equal((await highlighted(page)).kind, 'message')
    await page.waitForSelector('[data-global-search-row="session"]')
    const kept = await highlighted(page)
    assert.deepEqual([kept.kind, kept.sessionId], ['message', long])
    await delay(page, {})
    await page.keyboard.press('Escape')
    await closed(page)

    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await page.waitForSelector('[data-global-search-row="search-messages"]')
    await page.waitForSelector('[data-global-search-no-sessions]')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector('[data-global-search-row="message"]')
    assert.equal(await page.$$eval('[data-global-search-row="message"]', rows => rows.length), 3)
    const searched = await page.evaluate(() => window.__historySearches.at(-1))
    assert.match(searched, /view=compact/)
    assert.match(searched, /query=persisted\+conversation/)
    assert.doesNotMatch(searched, /sessionId=/)
    // The first hit is highlighted; Enter goes to its message.
    assert.equal((await highlighted(page)).kind, 'message')
    assert.match((await highlighted(page)).text, /You:/)
    assert.match(await page.$$eval('[data-global-search-row="message"]', rows => rows.at(-1).textContent), /CTX-BLOCK.*B#3/)
    await shot(page, 'palette-messages-light-en')
    // Editing the query drops the hits and offers the actions again.
    await page.keyboard.type('s')
    await page.waitForFunction(() => !document.querySelector('[data-global-search-row="message"]') && !!document.querySelector('[data-global-search-row="search-messages"]'))
    await page.keyboard.press('Backspace')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector('[data-global-search-row="message"]')
    await page.keyboard.press('Enter')
    await closed(page)
    await revealed(page, long, 'ORIGINAL-030:')
    // With recent searches listed, Enter on the empty box before the recent Sessions arrive
    // still returns to the previous Session rather than searching again.
    const searches = await historySearchCount(page)
    await delay(page, { '/api/session-list/by-id': 600 })
    await ctrlK(page)
    await page.waitForSelector(INPUT)
    await page.keyboard.press('Enter')
    await closed(page)
    await chatOpen(page, pdf)
    assert.equal(await historySearchCount(page), searches)
    await delay(page, {})

    // Detailed view shows a message of the loaded active history; one it doesn't hold opens the
    // History tab at the reference.
    await page.evaluate(() => { localStorage.setItem('foxwarm_timeline_view_v1', 'detailed') })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-global-search-field]')
    await scriptHits()
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)
    await openPalette(page)
    await typeQuery(page, `${long} msg#200`)
    await page.waitForSelector('[data-global-search-row="reference"]')
    await page.keyboard.press('Enter')
    await revealed(page, long, 'ORIGINAL-200:')
    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await closed(page)
    await historyShows(page, `sessionId=${fork} msg#10`, 'ORIGINAL-010:')

    // The collapsed rail's Search button opens the palette too.
    await page.click('[data-sidebar-toggle]')
    await page.waitForSelector('[data-global-search-rail]')
    await page.click('[data-global-search-rail]')
    await page.waitForSelector(INPUT)
    await page.keyboard.press('Escape')
    await closed(page)
    await page.click('.foxwarm-sidebar-rail-toggle')
    await page.waitForSelector('[data-global-search-field]')

    // Chinese, dark: the palette's copy comes from the globalSearch catalog.
    await page.evaluate(() => {
      localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
      localStorage.setItem('foxwarm_timeline_view_v1', 'conversation')
      localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'dark' }))
    })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-global-search-field]')
    await scriptHits()
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)
    assert.match(await page.$eval('[data-global-search-field]', field => field.textContent), /搜索/)
    await openPalette(page)
    assert.equal(await page.$eval(INPUT, input => input.placeholder), '搜索会话和消息')
    await typeQuery(page, 'invoice')
    await page.waitForFunction(() => document.querySelectorAll('[data-global-search-row="session"]').length === 3)
    assert.match(await page.$eval('[data-global-search-group="sessions"]', group => group.textContent), /会话3 个匹配/)
    assert.match(await page.$eval('[data-global-search-row="search-messages"]', row => row.textContent), /在消息中搜索“invoice”/)
    await shot(page, 'palette-sessions-dark-zh')
    await typeQuery(page, 'persisted conversation')
    await page.waitForSelector('[data-global-search-no-sessions]')
    assert.match(await page.$eval('[data-global-search-no-sessions]', row => row.textContent), /没有匹配的会话/)
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector('[data-global-search-row="message"]')
    assert.match(await page.$eval('[data-global-search-row="message"]', row => row.textContent), /你：/)
    await shot(page, 'palette-messages-dark-zh')
    await typeQuery(page, `${long} msg#40-42`)
    await page.waitForSelector('[data-global-search-row="reference"]')
    assert.match(await page.$eval('[data-global-search-row="reference"]', row => row.textContent), /Long conversation 中的 msg#40-42/)
    await shot(page, 'palette-reference-dark-zh')
    await page.keyboard.press('Enter')
    await revealed(page, long, 'ORIGINAL-040:')

    // A message Conversation can't show any more opens the History tab at it: cleared history,
    // which only the Archive keeps, and a deleted fork.
    assert.equal((await fixture.api('POST', route(long) + '/message', { text: '/session clear' })).status, 200)
    await until(async () => !JSON.stringify((await fixture.api('GET', route(long) + '/history')).body.messages || []).includes('ORIGINAL-'), 'history cleared')
    // The open Chat has dropped the cleared rows too.
    await page.waitForFunction(id => !document.querySelector(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(id)}"]`)?.textContent.includes('ORIGINAL-'), { timeout: 20_000 }, long)
    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${long}"][data-anchor-seq="30"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${long}"][data-anchor-seq="30"]`)
    await closed(page)
    await historyShows(page, `sessionId=${long} msg#30`, 'ORIGINAL-030:')
    assert.equal((await fixture.api('DELETE', route(fork))).status < 300, true)
    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await closed(page)
    await historyShows(page, `sessionId=${fork} msg#10`, 'ORIGINAL-010:')
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
