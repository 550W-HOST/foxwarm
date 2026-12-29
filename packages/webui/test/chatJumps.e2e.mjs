import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// The ways into a message or row that messageReveal.e2e.mjs and mainHostQuestionReveal.e2e.mjs
// don't cover: execId links, Find, block and message quotes in the current context, the turn
// scrollbar and the overview, each to a target that isn't mounted when the jump starts.
const webui = new URL('..', import.meta.url).pathname
let browser, server, fixtureUrl

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the chat jump browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { activityRow, conversationKey, conversationResponse, conversationTail, createConversationStore, detailMessage, textRow, userRow } from './test/conversationFixture.mjs'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    localStorage.setItem('foxwarm.turnRail.range', 'all')
    const view = new URLSearchParams(location.search).get('view')
    const LAST = 400, id = 'fixture/chat-jumps'
    // Turns of four: question, tool call, tool result, reply. Messages 1 to 20 are compacted.
    const all = Array.from({ length: LAST }, (_, index) => {
      const seq = index + 1, turn = Math.floor(index / 4), __meta = { seq, timestamp: 1765000000000 + seq * 7000 }
      if (index % 4 === 0) return { role: 'user', parts: [{ text: 'Question ' + turn + '.' }], __meta }
      if (index % 4 === 1) return { role: 'model', parts: [{ functionCall: { id: 'call-' + turn, name: 'exec', args: { command: 'check ' + turn } } }], __meta }
      if (index % 4 === 2) return { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-' + turn, name: 'exec', response: { output: 'Result ' + turn } } }], __meta }
      return { role: 'model', parts: [{ text: 'Reply ' + turn + '. ' + 'Enough text to take a few lines. '.repeat(12) }], __meta }
    })
    // A command moved to the background at 63, inside a group of calls, and its completion at 399.
    all[62].parts[0].functionResponse.response.output = '[brave-fox] Still running after 15s, moved to background. No output yet.\\n---\\nNode: \`master\`'
    all[63] = { role: 'model', parts: [{ functionCall: { id: 'call-more', name: 'exec', args: { command: 'more' } } }], __meta: all[63].__meta }
    all[64] = { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-more', name: 'exec', response: { output: 'More' } } }], __meta: all[64].__meta }
    all[397] = { role: 'user', parts: [{ text: '<quote block="B#1">Summary</quote><quote msg="41">Question 10</quote>What changed?' }], __meta: all[397].__meta }
    all[398] = { role: 'user', parts: [{ system: '<foxwarm-system kind="event" type="background-process-finished">\\n[brave-fox] Finished: exit code 0, 2m 4s\\nCommand: \`check\`\\n</foxwarm-system>' }], __meta: all[398].__meta }
    const timestamp = seq => 1765000000000 + seq * 7000
    const displayRows = [], displayDetails = {}
    const normalTurn = userSeq => {
      const callSeq = userSeq + 1, toolSeq = userSeq + 2, replySeq = userSeq + 3
      const key = conversationKey(callSeq, 0, 'activity')
      displayDetails[key] = [
        detailMessage(callSeq, timestamp(callSeq), 'model', all[callSeq - 1].parts),
        detailMessage(toolSeq, timestamp(toolSeq), 'tool', all[toolSeq - 1].parts),
      ]
      displayRows.push(activityRow({ seq: callSeq, lastSeq: replySeq, timestamp: timestamp(callSeq),
        activity: { called: 1, created: 0, sent: 0, received: 0, detailCount: 2, pendingRequests: 0, missingRequests: 0, usage: null } }))
      displayRows.push(textRow(replySeq, timestamp(replySeq), 0, all[replySeq - 1].parts[0]))
    }
    const userMessages = all.filter(message => message.role === 'user' && message.parts[0].text !== undefined)
    for (const message of userMessages) {
      const seq = message.__meta.seq
      displayRows.push(userRow(seq, timestamp(seq), message.parts[0].text))
      if (seq === 61) {
        // Background call, another call in the group, and turn 16's call share one Activity.
        const key = conversationKey(62, 0, 'activity')
        displayDetails[key] = all.slice(61, 67).map(item => detailMessage(item.__meta.seq, item.__meta.timestamp, item.role, item.parts))
        displayRows.push(activityRow({ seq: 62, lastSeq: 68, timestamp: timestamp(62),
          activity: { called: 3, created: 0, sent: 0, received: 0, detailCount: 6, pendingRequests: 0, missingRequests: 0, usage: null } }))
        displayRows.push(textRow(68, timestamp(68), 0, all[67].parts[0]))
      } else if (seq !== 397 && seq !== 398) {
        normalTurn(seq)
      }
    }
    // The completion event folds into an Activity; the reply after it is its own text row.
    const eventKey = conversationKey(399, 0, 'activity')
    displayDetails[eventKey] = [detailMessage(399, timestamp(399), 'user', all[398].parts)]
    displayRows.push(activityRow({ seq: 399, lastSeq: 400, timestamp: timestamp(399), role: 'user',
      activity: { called: 0, created: 0, sent: 0, received: 0, detailCount: 1, pendingRequests: 0, missingRequests: 0, usage: null } }))
    displayRows.push(textRow(400, timestamp(400), 0, all[399].parts[0]))
    window.conversation = createConversationStore(displayRows, { details: displayDetails, version: 1, latestSeq: LAST })
    const card = { role: 'model', parts: [{ text: '[CTX-BLOCK B#1] Summary' }], __meta: { timestamp: 1765000000000, contextBlock: { id: 1, level: 1, sourceKind: 'message', sourceStart: 1, sourceEnd: 20, rawStartSeq: 1, rawEndSeq: 20 } } }
    const active = [card, ...all.slice(20)]
    const session = { id, busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: active.length, latestMessageSeq: LAST, historyVersion: 1 }
    const tail = () => conversationTail({ ...session }, { isEmpty: all.length === 0, latestUserInputAt: all.findLast(message => message.role === 'user')?.__meta.timestamp ?? null })
    const turns = all.filter(message => message.role === 'user' && message.parts[0].text).map(message => ({ seq: message.__meta.seq, timestamp: message.__meta.timestamp, kind: 'user', preview: 'Question' }))
    window.fallbacks = []; window.pages = []; window.hold = false; window.held = []; window.rawReads = 0; window.conversationQueries = []; window.aroundQueries = []
    window.release = () => { window.hold = false; for (const resolve of window.held.splice(0)) resolve() }
    window.fetch = async input => {
      const url = new URL(String(input), location.href)
      if (url.pathname.endsWith('/history/turns')) return Response.json({ turns, latestSeq: LAST, hasEarlier: false })
      if (url.pathname.endsWith('/history/conversation/details')) return conversationResponse(url, window.conversation)
      if (url.pathname.endsWith('/history/conversation')) {
        window.conversationQueries.push(url.search)
        if (url.searchParams.has('aroundSeq')) { window.pages.push(Number(url.searchParams.get('aroundSeq'))); window.aroundQueries.push(url.search) }
        const response = conversationResponse(url, window.conversation, tail)
        if (window.hold) await new Promise(resolve => window.held.push(resolve))
        return response
      }
      if (url.pathname.endsWith('/history')) {
        window.rawReads += 1
        return Response.json({ session, messages: active, queuedMessages: [], queueLength: 0, historyVersion: 1, latestSeq: LAST, nextMessageSeq: LAST + 1, historyComplete: true })
      }
      if (url.pathname.endsWith('/models')) return Response.json({ models: [] })
      if (url.pathname.endsWith('/asr/status')) return Response.json({ configured: false, available: false })
      return Response.json({})
    }
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { [id]: id } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    createRoot(document.getElementById('root')).render(<Chat historyMode={view === 'conversation' ? 'continuous' : 'active'} sessionId={id} canonicalSessionId={id} sessionDisplayName="Chat jump fixture" timelineView={view} onOpenHistoryReference={(sessionId, reference) => window.fallbacks.push(reference)} />)
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-jumps-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

const SCROLLER = '.foxwarm-chat-messages'
const RECEIPT = '[data-exec-link][data-exec-ref="brave-fox"][data-exec-role="receipt"]'
const COMPLETION = '[data-exec-link][data-exec-ref="brave-fox"][data-exec-role="completion"]'
const row = seq => `[data-chat-message-anchor-key="seq-local-${seq}"]`
const frames = (page, count) => page.evaluate(count => new Promise(resolve => { const step = left => left ? requestAnimationFrame(() => step(left - 1)) : resolve(); step(count) }), count)
/** How far below the top of the timeline an element is; null when it isn't mounted. */
const top = (page, selector) => page.evaluate((scroller, selector) => {
  const container = document.querySelector(scroller), element = container.querySelector(selector)
  return element && Math.round(element.getBoundingClientRect().top - container.getBoundingClientRect().top)
}, SCROLLER, selector)
const atBottom = page => page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight <= 1 }, {}, SCROLLER)
/** The element stays `expected` px below the top, also after a resize reapplies the reading position. */
// Jumps land below the Scroll to top button.
const BELOW_BUTTON = 60

async function staysAt(page, selector, expected, tolerance = 2) {
  const near = async label => { const found = await top(page, selector); assert.ok(found !== null && Math.abs(found - expected) <= tolerance, `${label}: ${selector} is at ${found}, expected ${expected}`) }
  await frames(page, 10)
  await near('landed')
  const { width, height, ...rest } = page.viewport()
  await page.setViewport({ width, height: height - 60, ...rest })
  await frames(page, 10)
  await page.setViewport({ width, height, ...rest })
  await frames(page, 10)
  await near('after a resize')
}

async function open(view) {
  const page = await browser.newPage()
  await page.setViewport({ width: 1200, height: 900 })
  await page.goto(`${fixtureUrl}/?view=${view}`, { waitUntil: 'load' })
  await page.waitForSelector('[data-message-quote-block="41"] [data-message-quote-open]')
  await atBottom(page)
  await frames(page, 5)
  if (view === 'conversation') {
    assert.equal(await page.evaluate(() => window.rawReads), 0, 'Conversation does not read raw history')
    assert.ok((await page.evaluate(() => window.conversationQueries))[0]?.includes('tail=1'), 'the first Conversation page asks for its tail')
  } else {
    assert.ok(await page.evaluate(() => window.rawReads) > 0, 'a technical view reads raw history')
  }
  return page
}
const openQuote = (page, reference) => page.$eval(`[data-message-quote-block="${reference}"] [data-message-quote-open]`, button => button.click())
async function find(page, query) {
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  await page.waitForSelector('[data-chat-search] input')
  await page.type('[data-chat-search] input', query)
}
const markTop = page => page.evaluate(scroller => {
  const mark = [...CSS.highlights].find(([name]) => name.startsWith('foxwarm-chat-search-'))?.[1]
  return mark?.size ? Math.round([...mark][0].getBoundingClientRect().top - document.querySelector(scroller).getBoundingClientRect().top) : null
}, SCROLLER)

for (const view of ['detailed', 'grouped']) {
  test(`an execId link reaches a receipt that isn't mounted (${view})`, async () => {
    const page = await open(view)
    assert.equal(await page.$(RECEIPT), null)
    await page.click(COMPLETION)
    await page.waitForSelector(RECEIPT + '.fw-exec-link-flash')
    // Some lines above it stay in view.
    await staysAt(page, RECEIPT, 96)
    // And back, to a mounted completion near the end.
    await page.click(RECEIPT)
    await page.waitForSelector(COMPLETION + '.fw-exec-link-flash')
    await frames(page, 10)
    const back = await top(page, COMPLETION)
    assert.ok(back >= 0 && back < 900, `the completion is in view (${back})`)
    await page.close()
  })

  test(`Find reaches a match outside the newest messages (${view})`, async () => {
    const page = await open(view)
    await find(page, view === 'grouped' ? 'Result 12' : 'Question 12.')
    await page.waitForFunction(() => [...CSS.highlights].some(([name, mark]) => name.startsWith('foxwarm-chat-search-') && mark.size))
    await frames(page, 10)
    assert.ok(Math.abs(await markTop(page) - 96) <= 2, `the match is at ${await markTop(page)}`)
    // The next step to the same only match returns to it.
    await page.mouse.move(500, 500); await page.mouse.wheel({ deltaY: 600 })
    await page.waitForFunction(scroller => { const e = document.querySelector(scroller); return e.scrollTop > 0 }, {}, SCROLLER)
    await frames(page, 20)
    if (view === 'detailed') {
      assert.notEqual(await markTop(page), 96)
      await page.click('[data-chat-search] button[aria-label="Next match"]')
      await frames(page, 10)
      assert.ok(Math.abs(await markTop(page) - 96) <= 2, `the match is back at ${await markTop(page)}`)
    }
    await page.close()
  })

  test(`quotes reach a block summary and an old message of the context (${view})`, async () => {
    const page = await open(view)
    for (const [reference, selector] of [['B#1', '[data-chat-message-anchor-key^="ctx-block-"]'], ['41', row(41)]]) {
      await openQuote(page, reference)
      await page.waitForSelector(selector + '.fw-exec-link-flash')
      await frames(page, 10)
      const found = await top(page, selector)
      assert.ok(found >= 0 && found < 160, `${reference} is at the top of the timeline (${found})`)
      await staysAt(page, selector, found)
      assert.deepEqual(await page.evaluate(() => window.fallbacks), [])
      await page.click('button[aria-label="Scroll to bottom"]')
      await page.waitForSelector(`[data-message-quote-block="41"] [data-message-quote-open]`)
      await atBottom(page)
    }
    await page.close()
  })
}

test('the overview reaches rows that are not mounted', async () => {
  const page = await open('detailed')
  const box = await page.$eval('.foxwarm-context-scrollbar', element => element.getBoundingClientRect().toJSON())
  assert.equal(await page.$(row(41)), null)
  for (const fraction of [0.1, 0.5, 0.75, 0.3]) {
    await page.mouse.click(box.left + box.width / 2, box.top + box.height * fraction)
    await frames(page, 10)
    const seqs = await page.evaluate(scroller => {
      const view = document.querySelector(scroller).getBoundingClientRect()
      return [...document.querySelectorAll('[data-chat-message-anchor-key^="seq-local-"]')].filter(element => { const rect = element.getBoundingClientRect(); return rect.bottom > view.top && rect.top < view.bottom }).map(element => Number(element.dataset.chatMessageAnchorKey.split('-').at(-1)))
    }, SCROLLER)
    // The history begins with a summary, followed by nearly equal-weight turns.
    assert.ok(seqs.length && Math.abs(seqs[0] - fraction * 400) < 20, `messages ${seqs} at ${fraction}`)
  }
  await page.close()
})

const railTo = async (page, key, steps = 0) => {
  await page.focus('.foxwarm-turn-rail-focus')
  await page.keyboard.press(key)
  for (let step = 0; step < steps; step += 1) await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
}

test('the turn scrollbar reaches a loaded turn and one it has to load', async () => {
  const page = await open('conversation')
  // The newest 40 display rows start at turn 87 (message 349). Message 65 is no question, so
  // Home + 86 down reaches a loaded turn without a page read.
  await railTo(page, 'Home', 86)
  await page.waitForSelector(row(349))
  await staysAt(page, row(349), BELOW_BUTTON)
  assert.deepEqual(await page.evaluate(() => window.pages), [], 'a loaded turn needs no page')
  await railTo(page, 'Home', 5)
  await page.waitForSelector(row(21))
  await staysAt(page, row(21), BELOW_BUTTON)
  assert.deepEqual(await page.evaluate(() => window.pages), [21])
  const around = await page.evaluate(() => window.aroundQueries.at(-1))
  assert.ok(around?.includes('aroundSeq=21') && around.includes('tail=1'), 'an around page asks for its tail')
  assert.equal(await page.evaluate(() => window.rawReads), 0)
  assert.equal(await page.$('.fw-exec-link-flash'), null, 'a turn is not highlighted')
  await page.close()
})

test('a turn jump replaces the current tick even when the new page has the same geometry', async () => {
  const page = await open('conversation')
  let previous
  for (const index of [30, 60]) {
    await railTo(page, 'Home', index)
    await staysAt(page, row(4 * (index + 1) + 1), BELOW_BUTTON)
    await frames(page, 5)
    const position = await page.$eval(SCROLLER, s => [s.scrollTop, s.scrollHeight])
    if (previous) assert.deepEqual(position, previous)
    previous = position
    assert.equal(await page.$eval('.foxwarm-turn-rail-current', e => Number(e.dataset.turnIndex)), index)
  }
  await page.close()
})

test('a new jump replaces one still loading, whichever way it starts', async () => {
  const page = await open('conversation')
  await page.evaluate(() => { window.hold = true })
  await railTo(page, 'Home', 5)
  await page.waitForFunction(() => window.held.length === 1)
  // A loaded turn lands at once, and the page for the first turn is dropped when it arrives.
  await railTo(page, 'Home', 86)
  await page.waitForSelector(row(349))
  await page.evaluate(() => window.release())
  await frames(page, 20)
  assert.equal(await page.$(row(21)), null)
  const loaded = await top(page, row(349))
  assert.ok(Math.abs(loaded - BELOW_BUTTON) <= 45, `the later turn stays (${loaded})`)
  // A quote replaces a turn that is loading.
  await page.click('button[aria-label="Scroll to bottom"]')
  await page.waitForSelector('[data-message-quote-block="41"] [data-message-quote-open]')
  await atBottom(page)
  await page.evaluate(() => { window.hold = true })
  await railTo(page, 'Home', 40)
  await page.waitForFunction(() => window.held.length === 1)
  await openQuote(page, 41)
  await page.waitForFunction(() => window.held.length === 2)
  await page.evaluate(() => window.release())
  await page.waitForSelector(row(41) + '.fw-exec-link-flash')
  await frames(page, 20)
  const quoted = await top(page, row(41))
  assert.ok(quoted >= 0 && quoted < 160, `the quoted message is shown (${quoted})`)
  const around = await page.evaluate(() => window.aroundQueries.at(-1))
  assert.ok(around?.includes('aroundSeq=41') && around.includes('tail=1'), 'the quote jump asks for its tail')
  assert.equal(await page.evaluate(() => window.rawReads), 0)
  await page.close()
})
