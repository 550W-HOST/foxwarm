import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Jumps from the latest messages of a 600-message Conversation to an unloaded one, through a
// sent quote. The test holds and releases the page and CTX-BLOCK reads, so layout changes
// happen while the jump waits and again after it lands.
const webui = new URL('..', import.meta.url).pathname
let browser, server, fixtureUrl

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the message reveal browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { activityRow, appendConversationRows, conversationKey, conversationLatestPage, conversationResponse, conversationSuffix, conversationTail, createConversationStore, detailMessage, imageRow, previewMessage, questionRow, textRow, userRow } from './test/conversationFixture.mjs'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    const merged = new URLSearchParams(location.search).has('merged')
    const view = new URLSearchParams(location.search).get('view') || 'conversation'
    // Active history keeps the last page, so only a jump needs a block's ranges.
    const LAST = 600, KEPT = 501, id = 'fixture/message-reveal'
    // Turns of four: question, tool call, tool result, reply.
    const all = Array.from({ length: LAST }, (_, index) => {
      const seq = index + 1, turn = Math.floor(index / 4), __meta = { seq, timestamp: 1765000000000 + seq * 7000 }
      if (seq === LAST - 3) return { role: 'user', parts: [{ text: '<quote msg="5">Question 1</quote><quote msg="203">Result 50</quote>What changed since?' }], __meta }
      if (index % 4 === 0) return { role: 'user', parts: [{ text: 'Question ' + turn }], __meta }
      if (index % 4 === 1) return { role: 'model', parts: [{ functionCall: { id: 'call-' + turn, name: 'exec', args: { command: 'check ' + turn } } }], __meta }
      if (index % 4 === 2) return { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-' + turn, name: 'exec', response: { output: 'Result ' + turn } } }], __meta }
      return { role: 'model', parts: [{ text: 'Reply ' + turn + '. ' + 'Enough text to take a few lines. '.repeat(12) }], __meta }
    })
    // Late turns whose message also has folded work: thought with its reply, commentary beside
    // a call that no reply follows (the collapsed Activity previews it), and a thought with a call.
    const work = new URLSearchParams(location.search).has('work')
    if (work) {
      const thought = { thinking: 'Considering the question first.' }
      all[561].parts = [thought, { text: 'Body after thought. ' + 'Enough text to take a few lines. '.repeat(6) }]
      all[560] = { role: 'user', parts: [{ text: 'Question before thought' }], __meta: all[560].__meta }
      all[569].parts = [thought, { text: 'Commentary beside a call.', phase: 'commentary' }, all[569].parts[0].functionCall ? all[569].parts[0] : { functionCall: { id: 'call-142', name: 'exec', args: {} } }]
      all[571] = { role: 'user', parts: [{ text: 'Next question' }], __meta: all[571].__meta }
      all[577].parts = [thought, all[577].parts[0]]
      // Images make reply rows too: before the text of one message, and alone in another.
      const image = { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' } }
      all[581].parts = [thought, image, { text: 'Text after an image.' }]
      all[582] = { role: 'user', parts: [{ text: 'About the image' }], __meta: all[582].__meta }
      all[585].parts = [thought, image]
      all[586] = { role: 'user', parts: [{ text: 'About the picture' }], __meta: all[586].__meta }
      all[596].parts = [{ text: '<quote msg="5">Question 1</quote><quote msg="562">Body</quote><quote msg="570">Commentary</quote><quote msg="578">Call</quote><quote msg="582">Text</quote><quote msg="586">Image</quote>What changed since?' }]
    }
    // One long unloaded message with many matches of a common character.
    const commas = Number(new URLSearchParams(location.search).get('commas'))
    if (commas) all[299].parts = [{ text: 'x,'.repeat(commas) }]
    const card = (blockId, level, sourceKind, start, end, sources) => ({ role: 'model', parts: [{ text: '[CTX-BLOCK B#' + blockId + '] Summary' }],
      __meta: { timestamp: 1765000000000, contextBlock: { id: blockId, level, sourceKind, sourceStart: sources?.[0] ?? start, sourceEnd: sources?.[1] ?? end, rawStartSeq: start, rawEndSeq: end } } })
    // Messages 1 to 20 and 81 on stay in the context around a merged block, whose message 42 asks
    // a question still open.
    const gap = new URLSearchParams(location.search).has('gap')
    const question = { question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] }
    if (gap) all[41].parts = [{ functionCall: { id: 'call-ask', name: 'ask_user', args: { context: 'What to weigh.', afterAsk: 'continue', questions: [question] } } }]
    const leaves = gap ? [card(1, 1, 'message', 21, 48), card(2, 1, 'message', 49, 80)] : [card(1, 1, 'message', 1, 200), card(2, 1, 'message', 201, KEPT - 1)]
    const active = gap ? [...all.slice(0, 20), card(3, 2, 'block', 21, 80, [1, 2]), ...all.slice(80)] : [...(merged ? [card(3, 2, 'block', 1, KEPT - 1, [1, 2])] : leaves), ...all.slice(KEPT - 1)]
    const timestamp = seq => 1765000000000 + seq * 7000
    // Explicit display rows for every effective message. Special turns (compacted question,
    // folded thought/commentary/image work) are spelled out; ordinary turns are question,
    // one call+receipt Activity and the reply text.
    const displayRows = [], displayDetails = {}
    const pushActivity = (seq, lastSeq, role, activity, detail) => {
      const key = conversationKey(seq, 0, 'activity')
      displayDetails[key] = detail
      displayRows.push(activityRow({ seq, lastSeq, timestamp: timestamp(seq), role,
        activity: { called: 0, created: 0, sent: 0, received: 0, detailCount: detail.length, pendingRequests: 0, missingRequests: 0, usage: null, ...activity } }))
      return key
    }
    const skipUsers = new Set()
    if (gap) skipUsers.add(41)
    if (work) for (const seq of [561, 569, 577, 581, 585]) skipUsers.add(seq)
    for (let userSeq = 1; userSeq <= LAST - 3; userSeq += 4) {
      if (skipUsers.has(userSeq)) {
        if (userSeq === 41) {
          displayRows.push(userRow(41, timestamp(41), all[40].parts[0].text))
          displayRows.push(questionRow(42, timestamp(42), 0, all[41].parts[0]))
          pushActivity(43, 44, 'tool', { called: 1 }, [detailMessage(43, timestamp(43), 'tool', all[42].parts)])
          displayRows.push(textRow(44, timestamp(44), 0, all[43].parts[0]))
        } else if (userSeq === 561) {
          displayRows.push(userRow(561, timestamp(561), all[560].parts[0].text))
          pushActivity(562, 562, 'model', { called: 0 }, [detailMessage(562, timestamp(562), 'model', [all[561].parts[0]])])
          displayRows.push(textRow(562, timestamp(562), 1, all[561].parts[1]))
          // The replaced call leaves its tool receipt as its own Activity.
          pushActivity(563, 564, 'tool', { called: 1 }, [detailMessage(563, timestamp(563), 'tool', all[562].parts)])
          displayRows.push(textRow(564, timestamp(564), 0, all[563].parts[0]))
        } else if (userSeq === 569) {
          displayRows.push(userRow(569, timestamp(569), all[568].parts[0].text))
          pushActivity(570, 571, 'model', { called: 1, detailCount: 2,
            preview: previewMessage(570, timestamp(570), 1, all[569].parts[1]) },
            [detailMessage(570, timestamp(570), 'model', all[569].parts), detailMessage(571, timestamp(571), 'tool', all[570].parts)])
          displayRows.push(userRow(572, timestamp(572), all[571].parts[0].text))
        } else if (userSeq === 577) {
          displayRows.push(userRow(577, timestamp(577), all[576].parts[0].text))
          pushActivity(578, 580, 'model', { called: 1, detailCount: 2 },
            [detailMessage(578, timestamp(578), 'model', all[577].parts), detailMessage(579, timestamp(579), 'tool', all[578].parts)])
          displayRows.push(textRow(580, timestamp(580), 0, all[579].parts[0]))
        } else if (userSeq === 581) {
          displayRows.push(userRow(581, timestamp(581), all[580].parts[0].text))
          pushActivity(582, 582, 'model', { called: 0 }, [detailMessage(582, timestamp(582), 'model', [all[581].parts[0]])])
          displayRows.push(imageRow(582, timestamp(582), 1, all[581].parts[1]))
          displayRows.push(textRow(582, timestamp(582), 2, all[581].parts[2]))
          displayRows.push(userRow(583, timestamp(583), all[582].parts[0].text))
          displayRows.push(textRow(584, timestamp(584), 0, all[583].parts[0]))
        } else if (userSeq === 585) {
          displayRows.push(userRow(585, timestamp(585), all[584].parts[0].text))
          pushActivity(586, 586, 'model', { called: 0 }, [detailMessage(586, timestamp(586), 'model', [all[585].parts[0]])])
          displayRows.push(imageRow(586, timestamp(586), 1, all[585].parts[1]))
          displayRows.push(userRow(587, timestamp(587), all[586].parts[0].text))
          displayRows.push(textRow(588, timestamp(588), 0, all[587].parts[0]))
        }
        continue
      }
      displayRows.push(userRow(userSeq, timestamp(userSeq), all[userSeq - 1].parts[0].text))
      const callSeq = userSeq + 1, toolSeq = userSeq + 2, replySeq = userSeq + 3
      pushActivity(callSeq, replySeq, 'model', { called: 1, detailCount: 2 },
        [detailMessage(callSeq, timestamp(callSeq), 'model', all[callSeq - 1].parts), detailMessage(toolSeq, timestamp(toolSeq), 'tool', all[toolSeq - 1].parts)])
      displayRows.push(textRow(replySeq, timestamp(replySeq), 0, all[replySeq - 1].parts[0]))
    }
    window.conversation = createConversationStore(displayRows, { details: displayDetails, version: 1, latestSeq: LAST })
    const session = { id, busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: active.length, latestMessageSeq: LAST, historyVersion: 1, ...(gap ? { questions: { open: 1, revision: 1 } } : {}) }
    const tail = () => conversationTail({ ...session }, { isEmpty: all.length === 0, latestUserInputAt: all.findLast(message => message.role === 'user')?.__meta.timestamp ?? null })
    const turns = all.filter(message => message.role === 'user').map(message => ({ seq: message.__meta.seq, timestamp: message.__meta.timestamp, kind: 'user', preview: 'Question' }))
    // A held read waits here until the test releases it.
    window.held = {}; window.hold = {}; window.fallbacks = []; window.rawReads = 0; window.tailReads = 0; window.conversationQueries = []
    const gate = name => window.hold[name] ? new Promise(resolve => { (window.held[name] ??= []).push(resolve) }) : null
    window.release = name => { window.hold[name] = false; for (const resolve of window.held[name] ?? []) resolve(); window.held[name] = [] }
    window.finds = []
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href)
      // Find over the whole Session, 200 messages a request, newest first.
      if (url.pathname.endsWith('/history/find')) {
        const query = url.searchParams.get('query'), before = Number(url.searchParams.get('beforeSeq')) || LAST + 1
        const request = { query, view: url.searchParams.get('view'), before, aborted: false, at: performance.now() }
        window.finds.push(request)
        init.signal.addEventListener('abort', () => { request.aborted = true })
        await gate('find')
        if (window.failFinds) return new Response('{}', { status: 500 })
        const from = Math.max(1, before - 200)
        const matches = all.slice(from - 1, before - 1).filter(row => row.parts.some(part => part.text?.includes(query) || request.view === 'detailed' && JSON.stringify(part).includes(query))).map(row => row.__meta.seq).reverse()
        return Response.json({ matches, examined: before - from, nextBeforeSeq: from > 1 ? from : null })
      }
      if (url.pathname.endsWith('/history/turns')) return Response.json({ turns, latestSeq: LAST, hasEarlier: false })
      if (url.pathname.endsWith('/history/conversation/details')) return conversationResponse(url, window.conversation)
      if (url.pathname.endsWith('/history/conversation')) {
        window.conversationQueries.push(url.search)
        if (url.searchParams.get('tail') === '1') window.tailReads += 1
        const response = conversationResponse(url, window.conversation, tail)
        await gate('page')
        if (window.failPages && url.searchParams.has('aroundSeq')) return new Response('{}', { status: 500 })
        return response
      }
      if (url.pathname.endsWith('/questions')) return Response.json({ questions: gap ? [{ id: 'q-1', status: 'open', toolCallId: 'call-ask', callSeq: 42, context: 'What to weigh.', questions: [question] }] : [] })
      if (url.pathname.includes('/context-blocks/')) {
        await gate('block')
        return window.failBlocks ? new Response('{}', { status: 500 }) : Response.json({ messages: leaves })
      }
      if (url.pathname.endsWith('/history')) {
        window.rawReads += 1
        return Response.json({ session, messages: active, queuedMessages: [], queueLength: 0, historyVersion: 1, latestSeq: all.length, nextMessageSeq: all.length + 1, historyComplete: true })
      }
      if (url.pathname.endsWith('/models')) return Response.json({ models: [] })
      if (url.pathname.endsWith('/asr/status')) return Response.json({ configured: false, available: false })
      return Response.json({})
    }
    class Socket {
      static CLOSED = 3
      constructor() { window.socket = this; this.readyState = 0; this.conversation = null; this.technical = false; this.feed = null; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { [id]: id } })
        this.conversation = (payload.conversations || []).find(watch => watch.sessionId === id) || null
        this.technical = !!payload.sessionIds?.includes(id)
        this.feed = null
        if (this.technical) this.emit({ type: 'session-state', sessionId: id, session: { ...session } })
        if (this.conversation) {
          this.feed = { projection: this.conversation.projection, latest: all.length, version: window.conversation.version,
            rows: conversationLatestPage(window.conversation).rows }
          this.emit({ type: 'conversation-start', sessionId: id, projection: this.feed.projection, state: { ...session },
            latestSeq: all.length, historyVersion: window.conversation.version })
        }
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    // A message committed while the page is open.
    window.commit = text => {
      const row = { role: 'user', parts: [{ text }], __meta: { seq: all.length + 1, timestamp: 1765000000000 + (all.length + 1) * 7000 } }
      all.push(row); active.push(row)
      appendConversationRows(window.conversation, [userRow(row.__meta.seq, row.__meta.timestamp, text)])
      window.conversation.latestSeq = row.__meta.seq
      session.messageCount = active.length; session.latestMessageSeq = all.length
      const socket = window.socket
      if (socket.conversation && socket.feed) {
        const page = conversationLatestPage(window.conversation)
        const suffix = conversationSuffix(socket.feed.rows, page.rows)
        socket.emit({ type: 'conversation-patch', sessionId: id, projection: socket.feed.projection, state: { ...session },
          baseSeq: socket.feed.latest, latestSeq: all.length, historyVersion: window.conversation.version,
          tail: tail(), ...suffix, hasEarlier: page.hasEarlier,
          turns: [{ seq: row.__meta.seq, timestamp: row.__meta.timestamp, kind: 'user', preview: text }] })
        socket.feed.latest = all.length
        socket.feed.version = window.conversation.version
        socket.feed.rows = page.rows
      } else if (socket.technical) {
        socket.emit({ type: 'session-state', sessionId: id, session: { ...session } })
        socket.emit({ type: 'message', sessionId: id, message: row })
      }
    }
    createRoot(document.getElementById('root')).render(<Chat historyMode={view === 'conversation' ? 'continuous' : 'active'} sessionId={id} canonicalSessionId={id} sessionDisplayName="Message reveal fixture" timelineView={view} showCommentary={!work} onOpenHistoryReference={(sessionId, reference) => window.fallbacks.push(reference)} />)
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'message-reveal-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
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
const frames = (page, count) => page.evaluate(count => new Promise(resolve => { const step = left => left ? requestAnimationFrame(() => step(left - 1)) : resolve(); step(count) }), count)
/** Where message `seq`'s row is, below the top of the timeline; null when it isn't mounted. */
const rowTop = (page, seq) => page.evaluate((selector, seq) => {
  const scroller = document.querySelector(selector), row = scroller.querySelector(`[data-chat-message-anchor-key="seq-local-${seq}"]`)
  return row && Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top)
}, SCROLLER, seq)
const heldRead = (page, name) => page.waitForFunction(name => window.held[name]?.length > 0, {}, name)

async function openAtLatest(search, viewport) {
  const page = await browser.newPage()
  await page.setViewport(viewport)
  // A phone keeps the place an earlier test read at.
  await page.evaluateOnNewDocument(() => localStorage.removeItem('foxwarm_reading_places_v1'))
  await page.goto(fixtureUrl + '/' + search, { waitUntil: 'load' })
  await page.waitForSelector('[data-message-quote-block="5"] [data-message-quote-open]')
  await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight <= 1 }, {}, SCROLLER)
  await frames(page, 5)
  const view = new URLSearchParams(search.replace(/^\?/, '')).get('view') || 'conversation'
  if (view === 'conversation') {
    assert.equal(await page.evaluate(() => window.rawReads), 0, 'Conversation does not read raw history')
    assert.ok((await page.evaluate(() => window.conversationQueries))[0]?.includes('tail=1'), 'the first Conversation page asks for its tail')
  } else {
    assert.ok(await page.evaluate(() => window.rawReads) > 0, 'a technical view reads raw history')
  }
  return page
}
const openQuote = (page, seq) => page.$eval(`[data-message-quote-block="${seq}"] [data-message-quote-open]`, button => button.click())
/** Later layout work: resizes that reapply the reading position, both ways. */
async function staysAt(page, seq, top) {
  await frames(page, 10)
  assert.equal(await rowTop(page, seq), top, 'the row stays where the jump put it')
  const { width, height, ...rest } = page.viewport()
  await page.setViewport({ width, height: height - 60, ...rest })
  await frames(page, 10)
  await page.setViewport({ width, height, ...rest })
  await frames(page, 10)
  assert.ok(Math.abs(await rowTop(page, seq) - top) <= 2, 'a resize keeps the row in place')
}

for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true }]]) {
  test(`a jump reaches the text a message shows, and its Activity only when it shows none (${name})`, async () => {
    const page = await openAtLatest('?work', viewport)
    // What flashes, and how far below the top of the timeline it lands.
    const jump = async seq => {
      await page.evaluate(() => document.querySelectorAll('.fw-exec-link-flash').forEach(element => element.classList.remove('fw-exec-link-flash')))
      await openQuote(page, seq)
      await page.waitForSelector('.fw-exec-link-flash')
      await frames(page, 10)
      return page.$eval('.fw-exec-link-flash', (element, selector) => ({
        kind: ['data-conversation-body', 'data-conversation-preview', 'data-timeline-activity'].find(name => element.hasAttribute(name)) || (element.closest('[data-activity-details]') ? 'activity-step' : element.tagName),
        source: element.getAttribute('data-quote-source'), text: element.innerText,
        top: Math.round(element.getBoundingClientRect().top - document.querySelector(selector).getBoundingClientRect().top),
      }), SCROLLER)
    }
    const nearTop = shown => assert.ok(shown.top >= 0 && shown.top < viewport.height / 3, JSON.stringify(shown))

    const body = await jump(562)
    assert.equal(body.kind, 'data-conversation-body')
    assert.match(body.text, /Body after thought/)
    nearTop(body)
    // The reply row has no anchor of its own: later layout still leaves it where it landed.
    const bodyTop = () => page.$eval('[data-conversation-body][data-quote-source="562"]', (element, selector) => Math.round(element.getBoundingClientRect().top - document.querySelector(selector).getBoundingClientRect().top), SCROLLER)
    const { width, height, ...rest } = viewport
    await page.setViewport({ width, height: height - 60, ...rest })
    await frames(page, 10)
    await page.setViewport(viewport)
    await frames(page, 10)
    assert.ok(Math.abs(await bodyTop() - body.top) <= 2, 'a resize keeps the text in place')

    const preview = await jump(570)
    assert.equal(preview.kind, 'data-conversation-preview')
    assert.match(preview.text, /Commentary beside a call/)
    nearTop(preview)

    // An image row leads the text row of the same message.
    const afterImage = await jump(582)
    assert.equal(afterImage.kind, 'data-conversation-body')
    assert.match(afterImage.text, /Text after an image/)
    nearTop(afterImage)

    // Without text, the image row is what the message shows.
    const imageOnly = await jump(586)
    assert.equal(imageOnly.kind, 'data-conversation-body')
    assert.equal(await page.$eval('.fw-exec-link-flash', element => !!element.querySelector('img') && !element.querySelector('.foxwarm-assistant-message-card')), true)
    nearTop(imageOnly)

    // Only a thought and a call: the collapsed Activity stands for the message.
    const call = await jump(578)
    assert.equal(call.kind, 'data-timeline-activity')
    assert.equal(await page.$('[data-timeline-activity][data-activity-expanded="true"]'), null)
    nearTop(call)

    // Opened, the Activity shows the commentary among its steps, and the jump goes there.
    await page.evaluate(() => document.querySelector('[data-conversation-preview]').closest('[data-timeline-activity]').querySelector('[data-activity-toggle="top"]').click())
    await page.waitForSelector('[data-activity-details] [data-quote-source="570"]')
    await frames(page, 30)
    const step = await jump(570)
    assert.equal(step.kind, 'activity-step')
    assert.match(step.text, /Commentary beside a call/)
    nearTop(step)
    await page.close()
  })

  test(`a jump keeps the message it reached through later layout (${name})`, async () => {
    const page = await openAtLatest('', viewport)
    // Message 203 is a tool result folded into its Activity: its call's row, 202, shows it.
    for (const [seq, row] of [[5, 5], [203, 202]]) {
      await page.evaluate(() => { window.hold.page = true })
      await openQuote(page, seq)
      await heldRead(page, 'page')
      // The loading row changes the layout of a timeline that still ends at the bottom.
      await frames(page, 10)
      await page.evaluate(() => window.release('page'))
      await page.waitForSelector(`[data-chat-message-anchor-key="seq-local-${row}"].fw-exec-link-flash`)
      const top = await rowTop(page, row)
      assert.ok(top >= 0 && top < 160, `the row is at the top of the timeline (${top})`)
      await staysAt(page, row, top)
      assert.deepEqual(await page.evaluate(() => window.fallbacks), [])
      await page.click('button[aria-label="Scroll to bottom"]')
      await page.waitForSelector(`[data-message-quote-block="${seq}"] [data-message-quote-open]`)
      await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight <= 1 }, {}, SCROLLER)
    }
    await page.close()
  })
}

test('a message under a merged CTX-BLOCK is shown once its page is read', async () => {
  const page = await openAtLatest('?merged', { width: 1440, height: 900 })
  await page.evaluate(() => { window.hold.page = true })
  await openQuote(page, 5)
  await heldRead(page, 'page')
  await frames(page, 10)
  assert.deepEqual(await page.evaluate(() => window.fallbacks), [], 'the jump waits for the page')
  await page.evaluate(() => window.release('page'))
  await page.waitForSelector('[data-chat-message-anchor-key="seq-local-5"].fw-exec-link-flash')
  await staysAt(page, 5, await rowTop(page, 5))
  assert.deepEqual(await page.evaluate(() => window.fallbacks), [])
  await page.close()
})

// Rows on both sides of a merged block are loaded before its originals: they don't stand for one.
for (const [name, selector, start] of [
  ['the question dock', '[data-ask-user-card="q-1"]', page => page.click('[data-question-dock] > button[aria-expanded="false"]')],
  ['the turn scrollbar', '[data-chat-message-anchor-key="seq-local-41"]', async page => {
    await page.focus('.foxwarm-turn-rail-focus')
    for (const key of ['Home', 'PageDown', 'Enter']) await page.keyboard.press(key)
  }],
]) test(`${name} waits for a message under a merged CTX-BLOCK between loaded messages`, async () => {
  const page = await openAtLatest('?gap', { width: 1440, height: 900 })
  await page.waitForSelector('[data-question-dock]')
  await page.evaluate(() => { window.hold.page = true })
  await start(page)
  await heldRead(page, 'page')
  await frames(page, 12)
  assert.equal(await page.$(selector), null)
  await page.evaluate(() => window.release('page'))
  await page.waitForSelector(selector)
  await frames(page, 25)
  const top = await page.$eval(selector, (element, scroller) => element.getBoundingClientRect().top - document.querySelector(scroller).getBoundingClientRect().top, SCROLLER)
  assert.ok(top >= 0 && top < 160, `the target is at the top of the timeline (${top})`)
  await page.close()
})

test('a jump whose page cannot be read falls back once', async () => {
  const page = await openAtLatest('?merged', { width: 1440, height: 900 })
  await page.evaluate(() => { window.failPages = true })
  await openQuote(page, 5)
  await page.waitForFunction(() => window.fallbacks.length > 0)
  await frames(page, 10)
  assert.deepEqual(await page.evaluate(() => window.fallbacks), ['msg#5'])
  await page.close()
})

test('reader scrolling drops a jump that is still loading, with its page', async () => {
  const page = await openAtLatest('', { width: 1440, height: 900 })
  await page.evaluate(() => { window.hold.page = true })
  await openQuote(page, 5)
  await heldRead(page, 'page')
  await page.mouse.move(600, 400)
  await page.mouse.wheel({ deltaY: -200 })
  await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight > 100 }, {}, SCROLLER)
  await frames(page, 20)
  const before = await rowTop(page, 597)
  assert.notEqual(before, null)
  await page.evaluate(() => window.release('page'))
  await frames(page, 20)
  assert.equal(await rowTop(page, 5), null, 'the page around the target is not shown')
  assert.ok(Math.abs(await rowTop(page, 597) - before) <= 20, 'the reader stays where they scrolled')
  // The latest messages are still loaded: the bottom is the end of the conversation again.
  await page.mouse.wheel({ deltaY: 4000 })
  await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight <= 1 && e.querySelector('[data-chat-message-anchor-key="seq-local-600"]') }, {}, SCROLLER)
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Scroll to bottom"]'))
  await page.close()
})

test('scroll keys on the clicked quote button drop a jump that is still loading', async () => {
  const page = await openAtLatest('', { width: 1440, height: 900 })
  await page.evaluate(() => { window.hold.page = true })
  await page.click('[data-message-quote-block="5"] [data-message-quote-open]')
  await heldRead(page, 'page')
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-message-quote-open')), true, 'the click leaves focus on the button')
  await page.keyboard.press('PageUp')
  await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight > 100 }, {}, SCROLLER)
  await frames(page, 30)
  const before = await rowTop(page, 597)
  await page.evaluate(() => window.release('page'))
  await frames(page, 20)
  assert.equal(await rowTop(page, 5), null, 'the page around the target is not shown')
  assert.ok(Math.abs(await rowTop(page, 597) - before) <= 20, 'the reader stays where they scrolled')
  await page.close()
})

test('a dropped jump whose page fails leaves no failed state', async () => {
  const page = await openAtLatest('', { width: 1440, height: 900 })
  await page.evaluate(() => { window.hold.page = true; window.failPages = true })
  await openQuote(page, 5)
  await heldRead(page, 'page')
  await page.mouse.move(600, 400)
  await page.mouse.wheel({ deltaY: -200 })
  await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight > 100 }, {}, SCROLLER)
  await page.evaluate(() => { window.commit('Committed meanwhile'); window.release('page') })
  await frames(page, 20)
  await page.mouse.wheel({ deltaY: 4000 })
  await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight <= 1 && e.querySelector('[data-chat-message-anchor-key="seq-local-601"]') }, {}, SCROLLER)
  await frames(page, 20)
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Retry')), false, 'no failed load is shown')
  assert.equal(await page.$('button[aria-label="Scroll to bottom"]'), null, 'the reader follows the latest messages again')
  assert.deepEqual(await page.evaluate(() => window.fallbacks), [])
  await page.close()
})

// Find over the whole Session (D-webui-find-whole-session).
const FIND = '[data-chat-search]', NOTE = '[data-chat-search-note]', HIDDEN = '[data-chat-search-hidden]'
const VIEWPORTS = [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true }]]
const findState = page => page.evaluate((find, note) => ({ count: document.querySelector(find + ' [data-chat-search-count]')?.textContent, note: document.querySelector(note + ' [role="status"]')?.textContent ?? null }), FIND, NOTE)
const findReads = (page, count, note) => page.waitForFunction((find, note, count, text) => document.querySelector(find + ' [data-chat-search-count]')?.textContent === count && (document.querySelector(note + ' [role="status"]')?.textContent ?? null) === text, { timeout: 10_000 }, FIND, NOTE, count, note)
  .catch(async error => { throw new Error(`expected ${count} / ${note}, got ${JSON.stringify(await findState(page))}`, { cause: error }) })
const noteAction = (page, label) => page.evaluate((note, label) => { const button = document.querySelector(note + ' button'); if (button?.textContent !== label) throw new Error('note action is ' + button?.textContent); button.click() }, NOTE, label)
const previous = page => page.click(`${FIND} button[aria-label="Previous match"]`)
const next = page => page.click(`${FIND} button[aria-label="Next match"]`)
async function openFind(page, query) {
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  await page.waitForSelector(FIND + ' input')
  await page.type(FIND + ' input', query)
}
/** Message `seq`'s row is on screen below the Find bar, its text marked. */
const findShows = (page, seq) => page.waitForFunction((selector, find, seq) => {
  const scroller = document.querySelector(selector), row = scroller.querySelector(`[data-chat-message-anchor-key="seq-local-${seq}"]`)
  const mark = [...CSS.highlights].find(([name]) => name.startsWith('foxwarm-chat-search-'))?.[1]
  if (!row || !mark?.size || ![...mark].every(range => row.contains(range.startContainer))) return false
  const rect = [...mark][0].getBoundingClientRect(), bar = document.querySelector(find).getBoundingClientRect()
  return rect.top >= bar.bottom && rect.bottom < scroller.getBoundingClientRect().bottom
}, { timeout: 10_000 }, SCROLLER, FIND, seq).catch(async error => {
  throw new Error(`message ${seq} not shown: ${JSON.stringify({ top: await rowTop(page, seq), ...await findState(page) })}`, { cause: error })
})

for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true }]]) {
  test(`Find says it searched loaded messages only, then finds in the whole Session (${name})`, async () => {
    const page = await openAtLatest('', viewport)
    // Questions 5 and 50 to 59 are messages 21 and 201 to 237: none is loaded.
    await openFind(page, 'Question 5')
    await findReads(page, '0/0', 'Only searched loaded messages')
    await page.evaluate(() => { window.hold.find = true })
    await noteAction(page, 'Search the whole session')
    await findReads(page, '0/0+', 'Searching the whole session…')
    const held = count => page.waitForFunction(count => window.finds.length === count && window.held.find.length === 1, {}, count)
    const answer = () => page.evaluate(() => window.held.find.shift()())
    await held(1); await answer()
    await held(2); await answer()
    await held(3)
    await findReads(page, '1/10+', 'Searching the whole session…')
    await findShows(page, 237)
    await previous(page)
    await findShows(page, 233)
    const top = await rowTop(page, 233)
    // The rest arrives: the count is complete and the current match stays.
    await answer()
    await findReads(page, '2/11', '11 messages match in the whole session')
    await frames(page, 20)
    assert.equal(await rowTop(page, 233), top)
    await page.evaluate(() => { window.hold.find = false })
    await next(page); await findShows(page, 237)
    // The ends join.
    await next(page); await findReads(page, '11/11', '11 messages match in the whole session'); await findShows(page, 21)
    assert.deepEqual(await page.evaluate(() => window.fallbacks), [])
    await page.close()
  })

  test(`quick steps end on the last one (${name})`, async () => {
    const page = await openAtLatest('', viewport)
    await openFind(page, 'Question 5')
    await noteAction(page, 'Search the whole session')
    await findShows(page, 237)
    await page.evaluate(() => { window.hold.page = true })
    // Message 201 and older are on other pages than the ones loaded around 237.
    for (let step = 0; step < 10; step += 1) await previous(page)
    await heldRead(page, 'page')
    // Back to loaded messages while that page is still on its way.
    for (let step = 0; step < 8; step += 1) await next(page)
    await findReads(page, '3/11', '11 messages match in the whole session')
    await findShows(page, 229)
    await page.evaluate(() => window.release('page'))
    await frames(page, 30)
    await findShows(page, 229)
    for (const pause of [0, 60, 200]) {
      for (let step = 0; step < 8; step += 1) { await previous(page); await new Promise(done => setTimeout(done, pause)) }
      await findReads(page, '11/11', '11 messages match in the whole session')
      await findShows(page, 21)
      for (let step = 0; step < 8; step += 1) { await next(page); await new Promise(done => setTimeout(done, pause)) }
      await findShows(page, 229)
      await frames(page, 30)
      await findShows(page, 229)
    }
    await page.close()
  })
}

test('the whole-Session scope stays while Find is open, and a new query drops the last request', async () => {
  const page = await openAtLatest('', { width: 1440, height: 900 })
  await openFind(page, 'Question 5')
  await noteAction(page, 'Search the whole session')
  await findReads(page, '1/11', '11 messages match in the whole session')
  await page.evaluate(() => {
    window.hold.find = true; window.finds = []
    addEventListener('keydown', () => { window.typedAt = performance.now() }, true)
  })
  const wait = index => page.evaluate(index => window.finds[index].at - window.typedAt, index)
  // Typing waits for a pause, then searches once.
  await page.keyboard.press('Backspace')
  await page.keyboard.type('6')
  await heldRead(page, 'find')
  assert.ok(await wait(0) >= 395, 'the request waits for a pause in typing')
  assert.deepEqual(await page.evaluate(() => window.finds.map(find => find.query)), ['Question 6'])
  // Enter doesn't wait.
  await page.keyboard.press('Backspace')
  await page.keyboard.type('12')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => window.finds.length === 2)
  assert.ok(await wait(1) < 395, 'Enter searches at once')
  assert.deepEqual(await page.evaluate(() => window.finds.map(find => find.aborted)), [true, false])
  await page.evaluate(() => window.release('find'))
  // 12 and 120 to 129.
  await findReads(page, '1/11', '11 messages match in the whole session')
  await findShows(page, 517)
  // A failed search says so and runs again.
  await page.evaluate(() => { window.failFinds = true })
  await page.keyboard.type('1')
  await findReads(page, '0/0', 'Couldn’t search the whole session')
  await page.evaluate(() => { window.failFinds = false })
  await noteAction(page, 'Retry')
  await findReads(page, '1/1', '1 message matches in the whole session')
  await findShows(page, 485)
  await noteAction(page, 'Only loaded messages')
  await findReads(page, '1/1', 'Only searched loaded messages')
  await noteAction(page, 'Search the whole session')
  await page.keyboard.press('Escape')
  await page.waitForFunction(find => !document.querySelector(find), {}, FIND)
  await openFind(page, 'Question 5')
  await findReads(page, '0/0', 'Only searched loaded messages')
  await page.close()
})

test('a match the view cannot show leaves the timeline alone and offers Search', async () => {
  const page = await openAtLatest('?view=grouped', { width: 1440, height: 900 })
  await openFind(page, 'Question 12')
  // Questions 125 to 129 are in the context; 12 and 120 to 124 are compacted.
  await findReads(page, '1/5', 'Only searched loaded messages')
  await noteAction(page, 'Search the whole session')
  await findShows(page, 517)
  assert.equal(await page.evaluate(() => window.finds[0].view), 'detailed')
  for (let step = 0; step < 4; step += 1) await previous(page)
  await findShows(page, 501)
  const top = await rowTop(page, 501)
  await previous(page)
  await page.waitForSelector(HIDDEN)
  await findReads(page, '6/11', '11 messages match in the whole session')
  assert.equal(await rowTop(page, 501), top)
  assert.deepEqual(await page.evaluate(() => window.fallbacks), [])
  await page.click(HIDDEN + ' button')
  assert.deepEqual(await page.evaluate(() => window.fallbacks), ['msg#497'])
  await next(page)
  await findReads(page, '5/11', '11 messages match in the whole session')
  await findShows(page, 501)
  assert.equal(await page.$(HIDDEN), null)
  await page.close()
})

for (const [name, viewport] of VIEWPORTS) {
  test(`scope and progress actions stay beside a match the view cannot show (${name})`, async () => {
    const page = await openAtLatest('?view=grouped', viewport)
    // Every match, 21 and 201 to 237, is compacted.
    await openFind(page, 'Question 5')
    await page.evaluate(() => { window.hold.find = true })
    await noteAction(page, 'Search the whole session')
    const answer = () => page.evaluate(() => window.held.find.shift()())
    for (let step = 0; step < 2; step += 1) { await page.waitForFunction(() => window.held.find?.length === 1); await answer() }
    await page.waitForSelector(HIDDEN)
    await findReads(page, '1/10+', 'Searching the whole session…')
    const actions = () => page.$$eval(`${FIND} button:not([aria-label])`, buttons => buttons.map(button => button.textContent))
    assert.deepEqual(await actions(), ['Cancel', 'View in Search'])
    // Two lines under the box, each with its action, inside the pane.
    const lines = await page.evaluate((note, hidden) => [note, hidden].map(selector => {
      const line = document.querySelector(selector), text = line.querySelector('[role="status"]').getBoundingClientRect(), button = line.querySelector('button').getBoundingClientRect()
      return { height: line.getBoundingClientRect().height, beside: text.right <= button.left && Math.abs((text.top + text.bottom) / 2 - (button.top + button.bottom) / 2) <= 2, inside: button.right <= innerWidth }
    }), NOTE, HIDDEN)
    for (const line of lines) assert.ok(line.height <= 48 && line.beside && line.inside, JSON.stringify(lines))
    // The last request fails while the match is hidden: it can run again.
    await page.waitForFunction(() => window.held.find?.length === 1)
    await page.evaluate(() => { window.failFinds = true; window.release('find') })
    await findReads(page, '1/10', 'Couldn’t search the whole session')
    assert.deepEqual(await actions(), ['Retry', 'View in Search'])
    await page.evaluate(() => { window.failFinds = false })
    await noteAction(page, 'Retry')
    await findReads(page, '1/11', '11 messages match in the whole session')
    await page.waitForSelector(HIDDEN)
    await noteAction(page, 'Only loaded messages')
    await findReads(page, '0/0', 'Only searched loaded messages')
    assert.equal(await page.$(HIDDEN), null)
    await page.close()
  })
}

for (const [name, leave] of [
  ['another query', async page => { await page.$eval(FIND + ' input', input => input.select()); await page.keyboard.type('xyz'); await findReads(page, '0/0', 'No messages match in the whole session') }],
  ['closing Find', async page => { await page.keyboard.press('Escape'); await page.waitForFunction(find => !document.querySelector(find), {}, FIND) }],
  ['leaving the whole Session', async page => { await noteAction(page, 'Only loaded messages'); await findReads(page, '0/0', 'Only searched loaded messages') }],
]) test(`${name} drops the jump of the old match`, async () => {
  const page = await openAtLatest('', { width: 1440, height: 900 })
  await page.evaluate(() => { window.hold.page = true })
  await openFind(page, 'Question 5')
  await noteAction(page, 'Search the whole session')
  await findReads(page, '1/11', '11 messages match in the whole session')
  await heldRead(page, 'page')
  await leave(page)
  await frames(page, 5)
  const before = await rowTop(page, 597)
  assert.notEqual(before, null)
  await page.evaluate(() => window.release('page'))
  await frames(page, 30)
  assert.equal(await rowTop(page, 237), null, 'the old match is not shown')
  // The row that loads newer messages leaves with the dropped page.
  assert.ok(Math.abs(await rowTop(page, 597) - before) <= 20, 'the reader stays in place')
  await page.close()
})

test('closing Find keeps a quote jump that replaced its own', async () => {
  const page = await openAtLatest('', { width: 1440, height: 900 })
  await page.evaluate(() => { window.hold.page = true })
  await openFind(page, 'Question 5')
  await noteAction(page, 'Search the whole session')
  await heldRead(page, 'page')
  await openQuote(page, 5)
  await page.focus(FIND + ' input')
  await page.keyboard.press('Escape')
  await page.waitForFunction(find => !document.querySelector(find), {}, FIND)
  await frames(page, 20)
  await page.evaluate(() => window.release('page'))
  await page.waitForFunction((selector, row) => document.querySelector(selector + ' ' + row), {}, SCROLLER, '[data-chat-message-anchor-key="seq-local-5"]')
  await page.close()
})

for (const count of [1000, 6000]) test(`a message with ${count} matches is read once, not once per match`, async context => {
  const page = await openAtLatest('?commas=' + count, { width: 1440, height: 900 })
  await page.evaluate(() => {
    window.walks = 0
    const create = document.createTreeWalker.bind(document)
    document.createTreeWalker = (...args) => { window.walks += 1; return create(...args) }
  })
  await openFind(page, ',')
  await page.evaluate(() => { window.started = performance.now() })
  await noteAction(page, 'Search the whole session')
  await findShows(page, 300)
  const { size, walks, ms } = await page.evaluate(() => ({ ms: Math.round(performance.now() - window.started), walks: window.walks, size: [...CSS.highlights].find(([name]) => name.startsWith('foxwarm-chat-search-'))[1].size }))
  context.diagnostic(`${count} matches: ${ms}ms to the highlight, ${walks} walks`)
  assert.equal(size, count)
  assert.ok(walks < 20, `${walks} walks`)
  await page.close()
})
