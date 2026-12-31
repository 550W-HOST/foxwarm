// Global search on a real Main (D-webui-global-search): the sidebar field and the rail open the
// palette, Ctrl+K toggles it, recent Sessions fill the empty box, ranked Sessions match as you
// type, an Enter typed before they arrive opens the top match, message references resolve to a
// Go to row, and message hits open their Session at the message in Conversation and Detailed
// views, with the Search tab as the Detailed view's fallback. A Session opened from search takes
// focus to its composer, except on a touch device. Message search results come from a
// page-level stand-in for /api/history/search (the route itself has backend tests); everything
// else is the real server. Screenshots go to FOXWARM_SCREENSHOT_DIR when it is set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostFixture, until } from './mainHostFixture.mjs'
import {
  INPUT, chatOpen, chord, closed, ctrlK, delay, highlighted, historySearchCount, openPalette, revealed, route, rowIds,
  searchShows, seedSessions, shot as capture, standIn, typeQuery, typesInComposer,
} from './globalSearchHelpers.mjs'
import { screenshotDir } from './screenshots.mjs'

const STATE_KEY = 'foxwarm_workbench_state_v4'
const shots = screenshotDir(import.meta.url)
const shot = (page, name) => capture(page, shots, name)

test('global search opens Sessions, references and message hits from one box', async () => {
  const fixture = await createHostFixture('global-search', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    const { long, fork, pdf, fix, digest } = await seedSessions(fixture)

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
    // The bare input has no padding, so rounded corners would cut off its text.
    assert.equal(await page.$eval(INPUT, input => getComputedStyle(input).borderTopLeftRadius), '0px')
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
        // An early message of the active history, before the tail that Detailed view loads first.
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

    // Detailed view shows any message of the active history, also one before the tail it loads
    // first: the jump waits for the rest.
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
    // The Sessions group settles first, so rows don't move under the click.
    await page.waitForSelector('[data-global-search-no-sessions]')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await closed(page)
    await revealed(page, fork, 'ORIGINAL-010:')
    assert.equal(await page.$$eval('[data-history-search-view]', views => views.some(view => view.checkVisibility({ visibilityProperty: true }))), false)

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
    assert.equal(await page.$eval(INPUT, input => input.placeholder), '搜索会话、消息和页面')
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

    // A message Conversation can't show any more opens the Search tab at it: cleared history,
    // which only the Archive keeps, and a deleted fork.
    assert.equal((await fixture.api('POST', route(long) + '/message', { text: '/session clear' })).status, 200)
    await until(async () => !JSON.stringify((await fixture.api('GET', route(long) + '/history')).body.messages || []).includes('ORIGINAL-'), 'history cleared')
    // The open Chat has dropped the cleared rows too.
    await page.waitForFunction(id => !document.querySelector(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(id)}"]`)?.textContent.includes('ORIGINAL-'), { timeout: 20_000 }, long)
    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await page.waitForSelector('[data-global-search-no-sessions]')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${long}"][data-anchor-seq="30"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${long}"][data-anchor-seq="30"]`)
    await closed(page)
    await searchShows(page, `sessionId=${long} msg#30`, 'ORIGINAL-030:')
    // Opening the same reference again returns to its tab; another reference gets its own.
    const searchTabs = () => page.$$eval('[data-history-search-view]', views => views.length)
    const opened = await searchTabs()
    for (const [seq, tabs] of [[30, opened], [31, opened + 1], [30, opened + 1]]) {
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), long)
      await chatOpen(page, long)
      await openPalette(page)
      await typeQuery(page, `sessionId=${long} msg#${seq}`)
      await page.waitForSelector('[data-global-search-row="reference"]')
      await page.keyboard.press('Enter')
      await closed(page)
      await searchShows(page, `sessionId=${long} msg#${seq}`, `ORIGINAL-0${seq}:`)
      assert.equal(await searchTabs(), tabs)
    }
    assert.equal((await fixture.api('DELETE', route(fork))).status < 300, true)
    await openPalette(page)
    await typeQuery(page, 'persisted conversation')
    await page.waitForSelector('[data-global-search-no-sessions]')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await closed(page)
    await searchShows(page, `sessionId=${fork} msg#10`, 'ORIGINAL-010:')

    // Detailed view doesn't hold the cleared history either; the palette keeps the view.
    await page.evaluate(() => { localStorage.setItem('foxwarm_timeline_view_v1', 'detailed') })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-global-search-field]')
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)
    await openPalette(page)
    await typeQuery(page, `sessionId=${long} msg#32`)
    await page.waitForSelector('[data-global-search-row="reference"]')
    await page.keyboard.press('Enter')
    await closed(page)
    await searchShows(page, `sessionId=${long} msg#32`, 'ORIGINAL-032:')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_timeline_view_v1')), 'detailed')
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('a Session opened from search is ready to type in', async () => {
  const fixture = await createHostFixture('search-focus', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    const { long, fork, pdf, fix, digest } = await seedSessions(fixture)
    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector('[data-global-search-field]')
    const script = () => page.evaluate((long, fork) => {
      const hit = (sessionId, anchorSeq) => ({ key: `${sessionId}:${anchorSeq}`, sessionId, topicId: long, topicName: 'Long conversation', kind: 'messages', anchorSeq, anchorTime: Date.now(), displayName: 'Long conversation', agent: 'main', snippet: { text: 'Original persisted conversation.', speaker: 'user' } })
      window.__historyResults = [hit(long, 30), hit(fork, 10)]
      window.__fullResults = [{ sessionId: long, anchorSeq: 200 }]
    }, long, fork)
    await script()
    const show = async id => { await page.evaluate(id => window.foxwarmTest.switchToSession(id), id); await chatOpen(page, id) }
    const find = async query => { await openPalette(page); await typeQuery(page, query) }
    const row = (kind, id) => `[data-global-search-row="${kind}"][data-session-id="${id}"]`
    const focused = () => page.evaluate(() => {
      const active = document.activeElement
      if (active?.matches('[data-global-search-input]')) return 'search'
      return active?.closest('.foxwarm-chat-composer') ? active.closest('.foxwarm-chat-root').dataset.chatSessionId : null
    })
    const settle = () => new Promise(done => setTimeout(done, 500))
    // The timeline's place, and that it isn't following its end.
    const place = id => page.$eval(`.foxwarm-chat-root[data-chat-session-id="${id}"]`, root => ({
      top: root.querySelector('.foxwarm-chat-messages').scrollTop, away: !!root.querySelector('[data-chat-scroll-button="bottom"]'),
    }))
    const staysPut = async (id, marker) => {
      await revealed(page, id, marker)
      const before = await place(id)
      assert.equal(before.away, true)
      await typesInComposer(page, id)
      await settle()
      assert.deepEqual(await place(id), before)
    }

    // Enter on a recent Session and on a Session result, then a click.
    await show(long)
    await show(fix)
    await openPalette(page)
    await page.waitForSelector(row('session', long))
    await page.keyboard.press('Enter')
    await closed(page)
    await typesInComposer(page, long)
    await find('invoice pdf')
    await page.keyboard.press('Enter')
    await closed(page)
    await typesInComposer(page, pdf)
    await find('failing')
    await page.waitForSelector(row('session', fix))
    await page.click(row('session', fix))
    await closed(page)
    await typesInComposer(page, fix)
    // Esc still returns focus where it was.
    await openPalette(page)
    await page.keyboard.press('Escape')
    await closed(page)
    assert.equal(await focused(), fix)

    // A reference and a message hit keep the message in place.
    await find(`${long} msg#40`)
    await page.waitForSelector('[data-global-search-row="reference"]')
    await page.keyboard.press('Enter')
    await closed(page)
    await staysPut(long, 'ORIGINAL-040:')
    // Again in the Session already open.
    await find('persisted conversation')
    await page.waitForSelector('[data-global-search-no-sessions]')
    await chord(page, 'Control', 'Enter')
    await page.waitForSelector(row('message', long))
    await page.click(row('message', long))
    await closed(page)
    await staysPut(long, 'ORIGINAL-030:')

    // An archived Session has a composer too.
    await find('digest')
    await page.waitForSelector(row('session', digest))
    await page.keyboard.press('Enter')
    await closed(page)
    await typesInComposer(page, digest)

    // The Search tab's Session rows and results.
    const view = '[data-history-search-view]'
    await find('invoice')
    await page.waitForSelector(row('session', pdf))
    await chord(page, 'Alt', 'Enter')
    await closed(page)
    await page.waitForSelector(`${view} [data-search-row="session"][data-session-id="${pdf}"]`, { visible: true })
    await page.waitForSelector(`${view} [data-history-result]`, { visible: true })
    await page.click(`${view} [data-search-row="session"][data-session-id="${pdf}"]`)
    await typesInComposer(page, pdf)
    await page.click('.foxwarm-workbench-tab[data-tab-id^="search:"]')
    await page.waitForSelector(`${view} [data-search-open-at-message]`, { visible: true })
    await page.click(`${view} [data-search-open-at-message]`)
    await staysPut(long, 'ORIGINAL-200:')

    // While the Session's history loads, a press elsewhere, search opened again or another Session
    // keeps focus where it went.
    const slowly = async () => {
      await show(fix)
      await page.evaluate(() => document.activeElement?.blur())
      await delay(page, { [`/api/sessions/${encodeURIComponent(pdf)}/history`]: 1200 })
      await find('invoice pdf')
      await page.waitForSelector(row('session', pdf))
      await page.keyboard.press('Enter')
      await closed(page)
      assert.equal(await page.$(`.foxwarm-chat-root[data-chat-session-id="${pdf}"]`), null)
    }
    await slowly()
    await typesInComposer(page, pdf)
    await slowly()
    // The sidebar's empty space: a press in the Chat shown now stays there instead of opening the other.
    await page.mouse.click(120, 650)
    await chatOpen(page, pdf)
    await settle()
    assert.equal(await focused(), null)
    await slowly()
    await openPalette(page)
    await chatOpen(page, pdf)
    await settle()
    assert.equal(await focused(), 'search')
    await page.keyboard.press('Escape')
    await closed(page)
    await slowly()
    await show(digest)
    await new Promise(done => setTimeout(done, 1500))
    assert.equal(await focused(), null)
    await show(pdf)
    await settle()
    assert.equal(await focused(), null)
    await delay(page, {})

    // Nor does a composer take focus while something lies over it.
    await show(fix)
    await find('invoice pdf')
    await page.waitForSelector(row('session', pdf))
    await page.evaluate(() => {
      const cover = Object.assign(document.createElement('div'), { id: 'test-cover' })
      cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647'
      document.body.append(cover)
    })
    await page.keyboard.press('Enter')
    await closed(page)
    await chatOpen(page, pdf)
    await settle()
    assert.equal(await focused(), null)
    // A native confirmation blurs the window too, sometimes only after it was answered.
    await page.evaluate(() => { window.dispatchEvent(new Event('blur')); document.getElementById('test-cover').remove() })
    await typesInComposer(page, pdf)

    // Side by side, only the opened Session's composer takes focus.
    await page.evaluate((key, left, right) => {
      const pane = (id, session) => ({ id, kind: 'pane', tabIds: [`chat:${session}`], activeTabId: `chat:${session}`, collapsed: false })
      localStorage.setItem(key, JSON.stringify({ version: 1, state: {
        version: 4, focusedPaneId: 'left', recentPaneIds: ['left'],
        tabsById: Object.fromEntries([left, right].map(id => [`chat:${id}`, { id: `chat:${id}`, type: 'chat', sessionId: id, title: id }])),
        root: { id: 'root', kind: 'split', direction: 'row', sizes: [50, 50], children: [pane('left', left), pane('right', right)] },
      } }))
      history.replaceState(null, '', '#tab/' + encodeURIComponent(`chat:${left}`))
    }, STATE_KEY, fix, long)
    await page.reload({ waitUntil: 'networkidle0' })
    await chatOpen(page, fix)
    await chatOpen(page, long)
    await find(`${long} msg#40`)
    await page.waitForSelector('[data-global-search-row="reference"]')
    await page.keyboard.press('Enter')
    await closed(page)
    await staysPut(long, 'ORIGINAL-040:')
    await find('failing')
    await page.waitForSelector(row('session', fix))
    await page.keyboard.press('Enter')
    await closed(page)
    await typesInComposer(page, fix)

    // A narrow desktop window still focuses; its Search page takes the palette's place.
    await page.setViewport({ width: 480, height: 844 })
    await page.evaluate(() => { location.hash = '' })
    await page.waitForSelector('#mobile-tab-search', { visible: true })
    await page.click('#mobile-tab-search')
    const mobileRow = `#mobile-panel-search [data-search-row="session"][data-session-id="${pdf}"]`
    await page.waitForSelector('#mobile-panel-search [data-history-query-input]', { visible: true })
    await typeQuery(page, 'invoice pdf', '#mobile-panel-search [data-history-query-input]')
    await page.waitForSelector(mobileRow)
    await page.click(mobileRow)
    await typesInComposer(page, pdf)

    // A touch device doesn't, at any width.
    for (const width of [1440, 390]) {
      await page.setViewport({ width, height: 900, hasTouch: true, isMobile: width < 1000 })
      await page.reload({ waitUntil: 'networkidle0' })
      assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true)
      if (width > 1000) {
        await find('failing')
        await page.waitForSelector(row('session', fix))
        await page.keyboard.press('Enter')
        await closed(page)
      } else {
        await page.evaluate(() => { location.hash = '' })
        await page.waitForSelector('#mobile-tab-search', { visible: true })
        await page.tap('#mobile-tab-search')
        await page.waitForSelector('#mobile-panel-search [data-history-query-input]', { visible: true })
        await typeQuery(page, 'failing', '#mobile-panel-search [data-history-query-input]')
        await page.waitForSelector(mobileRow.replace(pdf, fix))
        await page.tap(mobileRow.replace(pdf, fix))
      }
      await chatOpen(page, fix)
      await settle()
      assert.equal(await focused(), null)
    }

    // Simple mode: a topic, then a hit in its own conversation; background work's view has no composer.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    await page.setViewport({ width: 1440, height: 900 })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-simple-app] [data-simple-search]')
    await script()
    for (const [query, topic] of [['long', long], ['failing', fix]]) {
      await find(query)
      await page.waitForSelector(row('session', topic))
      await page.click(row('session', topic))
      await closed(page)
      await typesInComposer(page, topic)
    }
    await find('persisted')
    await page.keyboard.press('Enter')
    await page.waitForSelector(row('message', long))
    await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-selected') === 'true', {}, row('message', long))
    await page.keyboard.press('Enter')
    await closed(page)
    await staysPut(long, 'ORIGINAL-030:')
    await find('persisted')
    await page.keyboard.press('Enter')
    await page.waitForSelector(row('message', fork))
    await page.click(row('message', fork))
    await closed(page)
    await revealed(page, fork, 'ORIGINAL-010:')
    await settle()
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-child-view-close')), true)
    await page.click('[data-child-view-close]')

    // From Settings: it closes first, so the typing is seen. A Models draft the user keeps stays,
    // with the conversation as it was.
    const settings = async () => {
      await page.click('[data-simple-account-card]')
      await page.waitForSelector('[data-simple-menu-model]', { visible: true })
      await page.click('[data-simple-menu-model]')
      await page.waitForSelector('[data-simple-setup] [data-models-view="yaml"]', { visible: true })
    }
    const openings = [
      ['session', fix, async () => { await find('failing') }],
      ['message', long, async () => { await find('persisted'); await page.keyboard.press('Enter') }],
    ]
    for (const [kind, topic, search] of openings) {
      await settings()
      await search()
      await page.waitForSelector(row(kind, topic))
      await page.click(row(kind, topic))
      await closed(page)
      assert.equal(await page.$('[data-simple-setup]'), null)
      await typesInComposer(page, topic)
    }
    await settings()
    await page.click('[data-models-view="yaml"]')
    await page.waitForSelector('#setup-panel-models [role="textbox"]', { visible: true })
    await page.click('#setup-panel-models [role="textbox"]')
    await page.keyboard.type('# ')
    await page.waitForSelector('[data-models-unsaved]')
    const dialogs = []
    let keep = true
    page.on('dialog', dialog => { dialogs.push(dialog.type()); void (keep ? dialog.dismiss() : dialog.accept()) })
    for (const [kind, topic, search] of [['session', fix, openings[0][2]], ['message', long, openings[1][2]]]) {
      await search()
      await page.waitForSelector(row(kind, topic))
      await page.click(row(kind, topic))
      await closed(page)
      await settle()
      assert.ok(await page.$('[data-simple-setup] [data-models-unsaved]'))
      assert.equal(await focused(), null)
      assert.ok(await page.$(`.foxwarm-chat-root[data-chat-session-id="${long}"]`), 'the conversation behind is still the same')
    }
    keep = false
    await openings[0][2]()
    await page.waitForSelector(row('session', fix))
    await page.click(row('session', fix))
    await closed(page)
    await typesInComposer(page, fix)
    assert.deepEqual(dialogs, ['confirm', 'confirm', 'confirm'])
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
