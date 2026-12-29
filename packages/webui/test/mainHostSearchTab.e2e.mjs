// The Search tab, the mobile Search page and Simple mode's search on a real Main
// (D-webui-global-search). The Search tab replaces the History tab: Sessions match as you type,
// scope chips narrow to an Agent or one Session, result cards open their Session at the message,
// and `B#` and Task references resolve to Go to rows (also in the palette). The mobile page
// searches the same way with compact hits; the Sessions page's search button leads to it. Simple
// mode finds topics by name and searches the conversations of every topic. Message search
// results and `B#` windows come from the page-level stand-in in globalSearchHelpers.mjs (the
// routes have backend tests). Screenshots go to FOXWARM_SCREENSHOT_DIR when it is set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { INPUT, chatOpen, closed, delay, openPalette, revealed, seedSessions, shot as capture, standIn, typeQuery, zhDark } from './globalSearchHelpers.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const shot = (page, name) => capture(page, shots, name)
const VIEW = '[data-history-search-view]'
const visibleView = `${VIEW}:not([hidden])`
const ids = (page, selector) => page.$$eval(selector, rows => rows.filter(row => row.checkVisibility({ visibilityProperty: true })).map(row => row.dataset.sessionId))
const lastUrl = (page, list) => page.evaluate(list => window[list].at(-1) || '', list)

// The visible Search view's box.
async function searchBox(page) {
  await page.waitForFunction(view => [...document.querySelectorAll(view)].some(element => element.checkVisibility({ visibilityProperty: true })), {}, VIEW)
  return page.evaluateHandle(view => [...document.querySelectorAll(view)].find(element => element.checkVisibility({ visibilityProperty: true })).querySelector('[data-history-query-input]'), VIEW)
}
async function typeInSearch(page, text) {
  const box = await searchBox(page)
  await box.evaluate(input => { input.focus(); input.select() })
  await page.keyboard.type(text)
}
const inView = (page, selector) => page.waitForFunction((view, selector) => [...document.querySelectorAll(view)].some(element => element.checkVisibility({ visibilityProperty: true }) && element.querySelector(selector)), { timeout: 15_000 }, VIEW, selector)
const toSearchTab = page => page.evaluate(() => document.querySelector('.foxwarm-workbench-tab[data-tab-id^="search:"]').click())
const viewText = page => page.evaluate(view => [...document.querySelectorAll(view)].find(element => element.checkVisibility({ visibilityProperty: true }))?.textContent || '', VIEW)

test('the Search tab: live Sessions, scope chips, Open at message, B# and Task references', async () => {
  const fixture = await createHostFixture('search-tab', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    const { long, fork, pdf, fix, digest } = await seedSessions(fixture)
    const created = await fixture.api('POST', '/api/tasks', { title: 'Ship the invoice fix' })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const taskId = created.body.task.id
    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector('[data-global-search-field]')
    const script = () => page.evaluate((long, fork) => {
      window.__fullResults = [{ sessionId: long, anchorSeq: 200 }, { sessionId: fork, anchorSeq: 12 }]
      window.__blocks = { [`${long} 1`]: { rawStartSeq: 120, rawEndSeq: 130, summary: 'BLOCK-SUMMARY: the invoice rounding decision.' } }
    }, long, fork)
    await script()
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)

    // Alt+Enter in the palette opens the Search tab with the query submitted.
    await openPalette(page)
    await typeQuery(page, 'invoice')
    await page.waitForSelector('[data-global-search-row="session"]')
    await page.keyboard.down('Alt'); await page.keyboard.press('Enter'); await page.keyboard.up('Alt')
    await closed(page)
    await inView(page, '[data-search-section="sessions"] [data-search-row="session"]')
    assert.deepEqual(await ids(page, `${VIEW} [data-search-section="sessions"] [data-search-row="session"]`), [pdf, fix, digest])
    await inView(page, '[data-history-result]')
    assert.match(await viewText(page), /2 results/)
    assert.match(await viewText(page), /Long conversation/)
    assert.match(await page.$eval('.foxwarm-workbench-tab[data-tab-active]', tab => tab.dataset.tabId + ' ' + tab.textContent), /^search:\S+ invoice$/)
    await shot(page, 'search-tab-light-en')

    // Open at message opens the Session at the hit.
    await page.click(`[data-history-result][data-session-id="${long}"] [data-search-open-at-message]`)
    await revealed(page, long, 'ORIGINAL-200:')

    // Back in the Search tab, a Session row opens its Session.
    await toSearchTab(page)
    await inView(page, '[data-search-row="session"]')
    await page.evaluate((view, id) => [...document.querySelectorAll(`${view} [data-search-row="session"][data-session-id="${id}"]`)].find(row => row.checkVisibility({ visibilityProperty: true })).click(), VIEW, pdf)
    await chatOpen(page, pdf)
    await toSearchTab(page)
    await inView(page, '[data-search-scope="agent"]')

    // The Agent chip narrows Sessions and messages to one Agent, and runs the submitted search again.
    // Its answer is held back until after the next change of scope.
    await delay(page, { 'agentName=main': 1500 })
    await page.evaluate(view => [...document.querySelectorAll(`${view} [data-search-scope="agent"]`)].find(button => button.checkVisibility({ visibilityProperty: true })).click(), VIEW)
    await page.waitForSelector('[role="menuitemradio"]')
    const agents = await page.$$eval('[role="menuitemradio"]', items => items.map(item => item.textContent))
    assert.equal(agents[0], 'All agents')
    const mainIndex = agents.findIndex(label => /main/i.test(label))
    assert.ok(mainIndex > 0, JSON.stringify(agents))
    await page.evaluate(index => document.querySelectorAll('[role="menuitemradio"]')[index].click(), mainIndex)
    await page.waitForFunction(() => window.__sessionSearches.at(-1)?.includes('agent=main'))
    // The results of the earlier scope are gone while the new search runs.
    await page.waitForFunction(view => ![...document.querySelectorAll(`${view} [data-history-result]`)].some(result => result.checkVisibility({ visibilityProperty: true })), {}, VIEW)

    // The Session chip picks one Session and replaces the Agent scope; Sessions then hide.
    await page.evaluate(view => [...document.querySelectorAll(`${view} [data-search-scope="session"]`)].find(button => button.checkVisibility({ visibilityProperty: true })).click(), VIEW)
    await page.waitForSelector('[data-search-session-picker] [data-session-selector-input]')
    await page.type('[data-search-session-picker] [data-session-selector-input]', fork)
    await page.waitForSelector(`[data-session-option="${fork}"]`)
    await page.click(`[data-session-option="${fork}"]`)
    await page.waitForSelector(`[data-search-scope="session"][data-scope-value="${fork}"]`)
    assert.equal(await page.$('[data-search-scope="agent"][data-scope-value]'), null)
    assert.equal(await page.$(`${VIEW} [data-search-section="sessions"]`), null)
    await page.waitForFunction(fork => window.__historySearches.some(url => url.includes(`sessionId=${encodeURIComponent(fork)}`) && !url.includes('agentName')), {}, fork)
    await inView(page, '[data-history-result]')
    // The late answer for the Agent changes nothing: only the last scope's results show.
    await page.waitForFunction(() => window.__historySearches.some(url => url.includes('agentName=main')))
    await new Promise(done => setTimeout(done, 500))
    assert.match(await viewText(page), /1 result(?!s)/)
    assert.deepEqual(await page.$$eval(`${VIEW} [data-history-result]`, results => results.map(result => result.dataset.sessionId)), [fork])
    await shot(page, 'search-tab-scope-session')
    await delay(page, {})
    await page.click(`[data-search-scope="session"][data-scope-value="${fork}"]`)
    await page.click('[data-search-scope-session-clear]')
    await page.waitForFunction(() => !document.querySelector('[data-search-scope="session"][data-scope-value]'))
    // From one Session straight to another: until its name is read, the chip shows its ID, never
    // the Session before it.
    const pick = async id => {
      await page.evaluate(view => [...document.querySelectorAll(`${view} [data-search-scope="session"]`)].find(button => button.checkVisibility({ visibilityProperty: true })).click(), VIEW)
      await page.waitForSelector('[data-search-session-picker] [data-session-selector-input]')
      await page.$eval('[data-search-session-picker] [data-session-selector-input]', input => { input.focus(); input.select() })
      await page.keyboard.type(id)
      await page.waitForSelector(`[data-session-option="${id}"]`)
      await page.click(`[data-session-option="${id}"]`)
      await page.waitForSelector(`[data-search-scope="session"][data-scope-value="${id}"]`)
    }
    const chip = () => page.$eval('[data-search-scope="session"][data-scope-value]', button => button.textContent)
    await pick(pdf)
    await page.waitForFunction(() => document.querySelector('[data-search-scope="session"][data-scope-value]')?.textContent.includes('Invoice PDF export'))
    await delay(page, { '/session-list/by-id': 2000 })
    await pick(fix)
    assert.match(await chip(), /fix-ci/)
    await page.waitForFunction(() => document.querySelector('[data-search-scope="session"][data-scope-value]')?.textContent.includes('Fix failing invoice tests'))
    await delay(page, {})
    await page.click('[data-search-scope="session"][data-scope-value]')
    await page.click('[data-search-scope-session-clear]')
    await page.waitForFunction(() => !document.querySelector('[data-search-scope="session"][data-scope-value]'))
    await page.waitForFunction(view => /2 results/.test([...document.querySelectorAll(view)].find(element => element.checkVisibility({ visibilityProperty: true }))?.textContent || ''), {}, VIEW)

    // A CTX-BLOCK reference: a Go to row as you type, the block's card on Enter, and Open at
    // message at its first original message.
    await typeInSearch(page, `sessionId=${long} B#1`)
    await inView(page, '[data-search-row="reference"]')
    assert.match(await viewText(page), /B#1 in Long conversation/)
    await (await searchBox(page)).press('Enter')
    await inView(page, '[data-history-result]')
    assert.match(await viewText(page), /BLOCK-SUMMARY/)
    // The tab names the reference and its Session, as the Go to row does.
    await page.waitForFunction(() => document.querySelector('.foxwarm-workbench-tab[data-tab-active]')?.textContent === 'B#1 · Long conversation')
    await shot(page, 'search-tab-block-light-en')
    await page.evaluate(view => [...document.querySelectorAll(`${view} [data-search-open-at-message]`)].find(button => button.checkVisibility({ visibilityProperty: true })).click(), VIEW)
    await revealed(page, long, 'ORIGINAL-120:')
    await toSearchTab(page)
    // A missing block says so.
    await typeInSearch(page, `sessionId=${long} B#9`)
    await inView(page, '[data-search-reference-state="missing"]')
    assert.match(await viewText(page), /No CTX-BLOCK at that reference/)

    // A Task ID: its Go to row opens the Task's details, in the tab and in the palette.
    await typeInSearch(page, taskId)
    await inView(page, '[data-search-row="reference"]')
    assert.match(await viewText(page), /Ship the invoice fix/)
    await page.evaluate(view => [...document.querySelectorAll(`${view} [data-search-row="reference"]`)].find(row => row.checkVisibility({ visibilityProperty: true })).click(), VIEW)
    await page.waitForFunction(() => document.querySelector('.tasks-detail-title')?.textContent === 'Ship the invoice fix', { timeout: 15_000 })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), long)
    await chatOpen(page, long)
    await openPalette(page)
    await typeQuery(page, taskId)
    await page.waitForSelector(`[data-global-search-row="reference"][data-task-id="${taskId}"]`)
    await page.keyboard.press('Enter')
    await closed(page)
    await page.waitForFunction(() => document.querySelector('.tasks-detail-title')?.checkVisibility({ visibilityProperty: true }), { timeout: 15_000 })
    // And B# in the palette, for the current Session.
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), long)
    await chatOpen(page, long)
    await openPalette(page)
    await typeQuery(page, 'B#1')
    await page.waitForSelector('[data-global-search-row="reference"]')
    assert.match(await page.$eval('[data-global-search-row="reference"]', row => row.textContent), /B#1 in Long conversation/)
    // Revealing a row in the visible preview must not stage another navigation:
    // a late bootstrap could overwrite the next hash before hashchange is delivered.
    const bootstraps = []
    const recordBootstrap = request => {
      const url = new URL(request.url())
      if (url.pathname === `/api/sessions/${encodeURIComponent(long)}/history` && url.searchParams.has('tail')) bootstraps.push(url.href)
    }
    page.on('request', recordBootstrap)
    await page.keyboard.press('Enter')
    await closed(page)
    await revealed(page, long, 'ORIGINAL-120:')
    page.off('request', recordBootstrap)
    assert.deepEqual(bootstraps, [])

    // A History tab saved before keeps opening, now as Search.
    await page.evaluate(() => { location.hash = '#tab/history%3Atab_legacy' })
    await page.waitForFunction(() => [...document.querySelectorAll('[data-history-search-view]')].some(view => view.checkVisibility({ visibilityProperty: true }) && view.dataset.historyTabId === 'history:tab_legacy'))
    assert.match(await viewText(page), /Search/)
    // Its Agent choice, made before any search, doesn't narrow a search handed over to it.
    await page.evaluate(view => [...document.querySelectorAll(`${view} [data-search-scope="agent"]`)].find(button => button.checkVisibility({ visibilityProperty: true })).click(), VIEW)
    await page.waitForSelector('[role="menuitemradio"]')
    await page.evaluate(() => [...document.querySelectorAll('[role="menuitemradio"]')].find(item => /main/i.test(item.textContent)).click())
    await page.waitForSelector('[data-search-scope="agent"][data-scope-value="main"]')
    await openPalette(page)
    await typeQuery(page, 'invoice')
    await page.waitForSelector('[data-global-search-row="session"]')
    await page.keyboard.down('Alt'); await page.keyboard.press('Enter'); await page.keyboard.up('Alt')
    await closed(page)
    await page.waitForFunction(() => window.__historySearches.at(-1)?.includes('query=invoice'))
    assert.doesNotMatch(await page.evaluate(() => window.__historySearches.at(-1)), /agentName/)
    assert.equal(await page.$eval('.foxwarm-workbench-tab[data-tab-active]', tab => tab.dataset.tabId), 'history:tab_legacy')

    // A move carries the submitted query and scope. The draft stays out of the HTTP URL.
    await pick(fix)
    const movedSearch = new Promise(resolve => page.once('popup', resolve))
    await page.click('[data-tab-id="history:tab_legacy"]', { button: 'right' })
    await page.locator('[data-context-menu-key="move-new-window"]').click()
    const moved = await movedSearch
    await moved.bringToFront()
    await moved.waitForSelector(`[data-search-scope="session"][data-scope-value="${fix}"]`)
    assert.equal(await moved.$eval('[data-history-query-input]', input => input.value), 'invoice')
    assert.doesNotMatch(new URL(moved.url()).search, /invoice/)
    await moved.close()
    await page.bringToFront()

    // A popped-out Search window can't open Sessions at a message or Tasks: no Go to rows, and
    // a reference opens in its results. Its Agent scope lists the Agents.
    const popup = await page.browser().newPage()
    await popup.setViewport({ width: 1100, height: 800 })
    await popup.goto(`${fixture.origin}/?foxwarmPopup=search&foxwarmPopupVersion=1`, { waitUntil: 'networkidle0' })
    await popup.waitForSelector('[data-history-query-input]')
    await popup.click('[data-search-scope="agent"]')
    await popup.waitForFunction(() => [...document.querySelectorAll('[role="menuitemradio"]')].some(item => /main/i.test(item.textContent)))
    await popup.keyboard.press('Escape')
    await popup.click('[data-history-query-input]')
    await popup.keyboard.type(`sessionId=${long} msg#40`)
    await popup.keyboard.press('Enter')
    await popup.waitForFunction(() => document.querySelector('[data-history-result]')?.textContent.includes('ORIGINAL-040:'), { timeout: 15_000 })
    assert.equal(await popup.$('[data-search-row="reference"]'), null)
    await popup.click('[data-history-query-input]', { clickCount: 3 })
    await popup.keyboard.type(taskId)
    await new Promise(done => setTimeout(done, 500))
    assert.equal(await popup.$('[data-search-section="goto"]'), null)
    await popup.close()

    // Chinese, dark.
    await zhDark(page)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-global-search-field]')
    await script()
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)
    await openPalette(page)
    await typeQuery(page, 'invoice')
    await page.waitForSelector('[data-global-search-row="session"]')
    await page.keyboard.down('Alt'); await page.keyboard.press('Enter'); await page.keyboard.up('Alt')
    await closed(page)
    await inView(page, '[data-history-result]')
    await inView(page, '[data-search-section="sessions"] [data-search-row="session"]')
    const text = await viewText(page)
    assert.match(text, /搜索消息/)
    assert.match(text, /2 条结果/)
    assert.match(text, /在消息处打开/)
    assert.match(text, /Agent全部/)
    await shot(page, 'search-tab-dark-zh')
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('the mobile Search page searches like the Search tab, from its tab and the Sessions page', async () => {
  const fixture = await createHostFixture('search-mobile', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    const { long, pdf, fix, digest } = await seedSessions(fixture)
    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-mobile-session-home]')
    const script = () => page.evaluate(long => {
      window.__historyResults = [
        { key: 'hit-200', sessionId: long, kind: 'messages', anchorSeq: 200, anchorTime: Date.now() - 3_600_000, displayName: 'Long conversation', agent: 'main', snippet: { text: 'The invoice rounding rule: round each line before the subtotal.', speaker: 'assistant' } },
        { key: 'hit-12', sessionId: long, kind: 'messages', anchorSeq: 12, anchorTime: Date.now() - 86_400_000 * 3, displayName: 'Long conversation', agent: 'main', snippet: { text: 'which invoices are still open?', speaker: 'user' } },
      ]
    }, long)
    await script()

    // The Sessions page's search button opens the Search page with its box focused; the list
    // itself no longer filters.
    assert.equal(await page.$('[data-mobile-session-home] input[type="search"]'), null)
    await page.tap('[data-mobile-open-search]')
    await page.waitForFunction(() => document.querySelector('#mobile-panel-search')?.style.display === 'flex'
      && document.activeElement === document.querySelector('#mobile-panel-search [data-history-query-input]'))
    await page.keyboard.type('invoice')
    await page.waitForFunction(() => document.querySelectorAll('#mobile-panel-search [data-search-row="session"]').length === 3)
    assert.deepEqual(await ids(page, '#mobile-panel-search [data-search-row="session"]'), [pdf, fix, digest])
    assert.match(await page.$eval('#mobile-panel-search [data-search-row="search-messages"]', row => row.textContent), /Search messages for “invoice”/)
    assert.equal(await page.$('#mobile-panel-search [data-search-scope-agent], #mobile-panel-search [data-search-submit]'), null)
    await shot(page, 'mobile-typing-light-en')

    // The keyboard's Search key runs the message search; a hit opens Chat at the message.
    await page.keyboard.press('Enter')
    await page.waitForSelector('#mobile-panel-search [data-search-row="message"]')
    assert.match(await page.$eval('#mobile-panel-search', panel => panel.textContent), /2 results/)
    assert.match(await page.$eval('#mobile-panel-search [data-search-row="message"][data-anchor-seq="12"]', row => row.textContent), /You: which invoices/)
    assert.match(await lastUrl(page, '__historySearches'), /view=compact/)
    await shot(page, 'mobile-results-light-en')
    await page.tap('#mobile-panel-search [data-search-row="message"][data-anchor-seq="200"]')
    await page.waitForSelector('[data-mobile-chat-ui]')
    await revealed(page, long, 'ORIGINAL-200:')
    // Back home, the Search page kept its text and hits.
    await page.evaluate(() => { location.hash = '' })
    await page.waitForFunction(() => document.querySelector('#mobile-panel-search')?.style.display === 'flex' && document.querySelector('#mobile-panel-search')?.checkVisibility({ visibilityProperty: true }))
    assert.equal(await page.$eval('#mobile-panel-search [data-history-query-input]', input => input.value), 'invoice')
    assert.equal((await page.$$('#mobile-panel-search [data-search-row="message"]')).length, 2)
    // With the box cleared, the Session just opened leads the recent list.
    await page.tap('#mobile-panel-search button[aria-label="Clear search"]')
    await page.waitForSelector(`#mobile-panel-search [data-search-section="recent"] [data-search-row="session"][data-session-id="${long}"]`)

    // Editing drops the hits and stops their search: a late answer doesn't bring them back.
    await delay(page, { '/api/history/search': 900 })
    await page.focus('#mobile-panel-search [data-history-query-input]')
    await page.keyboard.type('invoice')
    await page.keyboard.press('Enter')
    await page.waitForSelector('#mobile-panel-search [role="status"]')
    await page.keyboard.type('x')
    await page.keyboard.press('Backspace')
    await new Promise(done => setTimeout(done, 1200))
    assert.equal(await page.$('#mobile-panel-search [data-search-row="message"]'), null)
    assert.ok(await page.$('#mobile-panel-search [data-search-row="search-messages"]'))
    await delay(page, {})

    // A reference entered at once opens when its check finishes, unless the page was left.
    await delay(page, { '/api/history/window': 900 })
    await page.$eval('#mobile-panel-search [data-history-query-input]', input => input.select())
    await page.keyboard.type(`${long} msg#120`)
    await page.keyboard.press('Enter')
    await page.tap('#mobile-tab-sessions')
    await page.waitForFunction(() => document.querySelector('#mobile-panel-search')?.style.display !== 'flex')
    await new Promise(done => setTimeout(done, 2000))
    assert.equal(await page.$('[data-mobile-chat-ui]'), null)
    await delay(page, {})
    await page.tap('#mobile-tab-search')
    await page.waitForFunction(() => document.querySelector('#mobile-panel-search')?.style.display === 'flex')
    await page.$eval('#mobile-panel-search [data-history-query-input]', input => input.select())
    await page.keyboard.type(`${long} msg#200`)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-mobile-chat-ui]')
    await revealed(page, long, 'ORIGINAL-200:')
    await page.evaluate(() => { location.hash = '' })

    // Chinese, dark.
    await zhDark(page)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-mobile-session-home]')
    await script()
    await page.waitForSelector('#mobile-tab-search')
    await page.tap('#mobile-tab-search')
    await page.waitForFunction(() => document.querySelector('#mobile-panel-search')?.style.display === 'flex')
    await page.focus('#mobile-panel-search [data-history-query-input]')
    await page.keyboard.type('invoice')
    await page.waitForSelector('#mobile-panel-search [data-search-row="session"]')
    await page.keyboard.press('Enter')
    await page.waitForSelector('#mobile-panel-search [data-search-row="message"]')
    const text = await page.$eval('#mobile-panel-search', panel => panel.textContent)
    assert.match(text, /会话/)
    assert.match(text, /2 条结果/)
    assert.match(text, /你：which invoices/)
    await shot(page, 'mobile-results-dark-zh')
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('Simple mode finds topics by name and searches the conversations of every topic', async () => {
  const fixture = await createHostFixture('search-simple', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    const { long, fork, fix } = await seedSessions(fixture)
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector('[data-simple-app] [data-simple-search]')
    await page.evaluate((long, fork, fix) => {
      window.__historyResults = [
        { key: 'topic-hit', sessionId: long, topicId: long, topicName: 'Long conversation', kind: 'messages', anchorSeq: 200, anchorTime: Date.now() - 3_600_000, displayName: 'Long conversation', agent: 'main', snippet: { text: 'Two invoices need changes before you send them.', speaker: 'assistant' } },
        { key: 'work-hit', sessionId: fork, topicId: long, topicName: 'Long conversation', kind: 'messages', anchorSeq: 10, anchorTime: Date.now() - 7_200_000, displayName: 'Draft the invoice note', agent: 'main', snippet: { text: 'keep the invoice note short.', speaker: 'user' } },
        // A message the topic's conversation no longer holds.
        { key: 'gone-hit', sessionId: fix, topicId: fix, topicName: 'Fix failing invoice tests', kind: 'messages', anchorSeq: 50, anchorTime: Date.now() - 86_400_000, displayName: 'Fix failing invoice tests', agent: 'main', snippet: { text: 'The invoice test fixture was cleared.', speaker: 'assistant' } },
      ]
    }, long, fork, fix)

    // The header button opens the topic search: no IDs, Agents or references.
    await page.click('[data-simple-search]')
    await page.waitForSelector(`${INPUT}[data-global-search-variant="simple"]`)
    assert.equal(await page.$eval(INPUT, input => input.placeholder), 'Search topics, conversations and settings')
    await page.keyboard.type('invoice')
    // Topics by name: the archived digest and the child Session under release aren't topics.
    await page.waitForSelector('[data-global-search-group="sessions"] [data-global-search-row="session"]')
    assert.deepEqual(await page.$$eval('[data-global-search-group="sessions"] [data-global-search-row="session"]', rows => rows.map(row => row.dataset.sessionId)), [fix])
    assert.match(await lastUrl(page, '__sessionSearches'), /scope=topics/)
    // The first row searches conversations, so Enter does.
    assert.match(await page.$eval('[data-global-search-row][aria-selected="true"]', row => row.textContent), /Search conversations for “invoice”/)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-global-search-row="message"]')
    assert.match(await lastUrl(page, '__historySearches'), /scope=topics/)
    const work = await page.$eval(`[data-global-search-row="message"][data-session-id="${fork}"]`, row => row.textContent)
    assert.match(work, /Draft the invoice note/)
    assert.match(work, /in Long conversation/)
    assert.match(work, /You: keep the invoice note short/)
    assert.doesNotMatch(await page.$eval('[data-global-search]', palette => palette.textContent), /msg#|main\/|continuous-parent/)
    await shot(page, 'simple-mode-light-en')

    // A hit in background work opens its topic and that work's view at the message.
    await page.click(`[data-global-search-row="message"][data-session-id="${fork}"]`)
    await closed(page)
    await page.waitForFunction(title => document.querySelector('[data-simple-topic-title]')?.textContent === title, {}, 'Long conversation')
    await page.waitForSelector('[data-child-view-close]')
    await revealed(page, fork, 'ORIGINAL-010:')
    await page.click('[data-child-view-close]')

    // Ctrl+K opens it too; a topic row switches topics.
    await openPalette(page)
    await page.keyboard.type('failing')
    await page.waitForSelector(`[data-global-search-row="session"][data-session-id="${fix}"]`)
    await page.click(`[data-global-search-row="session"][data-session-id="${fix}"]`)
    await closed(page)
    await page.waitForFunction(title => document.querySelector('[data-simple-topic-title]')?.textContent === title, {}, 'Fix failing invoice tests')
    // A topic hit jumps in the topic's own conversation.
    await openPalette(page)
    await page.keyboard.type('invoice')
    await page.keyboard.press('Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${long}"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${long}"]`)
    await closed(page)
    await revealed(page, long, 'ORIGINAL-200:')
    assert.equal(await page.$('[data-child-view-close]'), null)
    // A hit the conversation no longer holds opens its topic with a notice.
    await openPalette(page)
    await page.keyboard.type('invoice')
    await page.keyboard.press('Enter')
    await page.waitForSelector(`[data-global-search-row="message"][data-session-id="${fix}"]`)
    await page.click(`[data-global-search-row="message"][data-session-id="${fix}"]`)
    await closed(page)
    await page.waitForFunction(title => document.querySelector('[data-simple-topic-title]')?.textContent === title, {}, 'Fix failing invoice tests')
    await page.waitForSelector('[data-simple-message-gone]', { timeout: 20_000 })
    assert.match(await page.$eval('[data-simple-message-gone]', notice => notice.textContent), /no longer in the conversation/)
    // The conversation stays at its latest messages.
    await page.waitForFunction(() => !document.querySelector('[data-simple-app] [data-chat-scroll-button="bottom"]'), { timeout: 5000 })
    await shot(page, 'simple-mode-message-gone-light-en')
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('with message search down a submit sends nothing; once it is back the same tab searches', async () => {
  const fixture = await createHostFixture('search-recovers', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    await seedSessions(fixture)
    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector('[data-global-search-field]')
    await page.evaluate(() => { window.__searchState = 'unavailable'; window.__fullResults = [] })

    // Alt+Enter submits in the new tab while search is down: no request, a localized line.
    await openPalette(page)
    await typeQuery(page, 'invoice')
    await page.keyboard.down('Alt'); await page.keyboard.press('Enter'); await page.keyboard.up('Alt')
    await closed(page)
    await page.waitForFunction(view => [...document.querySelectorAll(view)].some(element => element.textContent.includes('Message search is unavailable right now. Try again later.')), { timeout: 10_000 }, VIEW)
    assert.deepEqual(await page.evaluate(() => window.__historySearches), [])

    // Search is back: Enter in the same tab searches.
    await page.evaluate(() => { window.__searchState = 'ready' })
    await typeInSearch(page, 'invoice rounding')
    await page.keyboard.press('Enter')
    await until(async () => (await page.evaluate(() => window.__historySearches.length)) === 1, 'the search after search came back', 10_000)
    assert.match(await lastUrl(page, '__historySearches'), /query=invoice(\+|%20)rounding/)
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
