import { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Conversation keeps a bounded part of a long Session in memory. Reading, live commits,
// reconnecting and jumps work across the ends of that part.
const webui = new URL('..', import.meta.url).pathname
const LAST = 2400
let browser, server, fixtureUrl

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running this browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { activityRow, appendConversationRows, conversationLatestPage, conversationResponse, conversationSuffix, conversationTail, createConversationStore, textRow, userRow } from './test/conversationFixture.mjs'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    localStorage.setItem('foxwarm.turnRail.range', 'all')
    const id = 'fixture/chat-loaded'
    const folded = location.search.startsWith('?folded'), short = location.search === '?short', tiny = location.search === '?folded-short'
    const message = seq => {
      const __meta = { seq, timestamp: 1765000000000 + seq * 7000 }
      // With ?folded, a turn is 100 messages and folds into a question, a line of work and an answer.
      const at = seq % 100
      if (folded && at > 1) return at % 2 === 0
        ? { role: 'model', parts: [{ functionCall: { id: 'call-' + seq, name: 'exec', args: { command: 'check ' + seq } } }], __meta }
        : { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-' + (seq - 1), name: 'exec', response: { output: 'Result' } } }], __meta }
      if (folded) return at === 1 ? { role: 'user', parts: [{ text: 'Question at ' + seq }], __meta } : { role: 'model', parts: [{ text: 'Reply at ' + seq + '.' }], __meta }
      // One turn runs tools for 500 messages, folded into one row.
      if (seq > 1200 && seq <= 1700) return seq % 2
        ? { role: 'model', parts: [{ functionCall: { id: 'call-' + seq, name: 'exec', args: { command: 'check ' + seq } } }], __meta }
        : { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-' + (seq - 1), name: 'exec', response: { output: 'Result' } } }], __meta }
      if (seq % 4 === 1) return { role: 'user', parts: [{ text: 'Question at ' + seq }], __meta }
      return { role: 'model', parts: [{ text: 'Reply at ' + seq + '. ' + 'Enough text to take a few lines. '.repeat(seq % 7 + 2) }], __meta }
    }
    const all = Array.from({ length: short ? 4 : tiny ? 300 : location.search === '?two-pages' ? 48 : ${LAST} }, (_, index) => message(index + 1))
    // All tools of a turn own one display position, even the 500-message run.
    const display = createConversationStore([], { latestSeq: all.length })
    const addDisplayRows = (raw, live = false) => {
      const { seq, timestamp } = raw.__meta, at = seq % 100
      if (folded ? at > 1 : seq > 1200 && seq <= 1700) {
        if (folded ? at === 2 : seq === 1201) {
          if (live && folded) {
            const row = activityRow({ seq, lastSeq: seq, timestamp, activity: { called: 1, detailCount: 1 } })
            display.details[row.key] = [raw]
            appendConversationRows(display, [row])
            return
          }
          const count = folded ? 98 : 500
          const row = activityRow({ seq, lastSeq: seq + count - 1, timestamp, activity: { called: count / 2, detailCount: count } })
          display.details[row.key] = all.slice(seq - 1, seq - 1 + count)
          appendConversationRows(display, [row])
        } else if (live && folded && at !== 0) {
          const row = display.rows.at(-1)
          if (row?.kind === 'activity') {
            row.lastSeq = seq
            row.activity.detailCount += 1
            if (at % 2 === 0) row.activity.called += 1
            display.details[row.key].push(raw)
          }
        }
        return
      }
      appendConversationRows(display, [raw.role === 'user' ? userRow(seq, timestamp, raw.parts[0].text) : textRow(seq, timestamp, 0, raw.parts[0])])
    }
    all.forEach(row => addDisplayRows(row))
    if (location.search === '?ending' || location.search === '?offline') {
      const row = activityRow({ seq: all.length, timestamp: all.at(-1).__meta.timestamp,
        activity: { dynamic: true, workedMs: 1000, runningField: 'worked', workedShown: true, called: 1 } })
      display.rows[display.rows.length - 1] = row
      window.finish = () => { row.activity = { dynamic: false, workedMs: 3000, workedShown: true, called: 1 } }
    }
    const active = short ? [...all] : [{ role: 'model', parts: [{ text: '[CTX-BLOCK B#1] Summary' }], __meta: { timestamp: 1765000000000, contextBlock: { id: 1, level: 1, sourceKind: 'message', sourceStart: 1, sourceEnd: 2000, rawStartSeq: 1, rawEndSeq: 2000 } } }, ...all.slice(2000)]
    window.conversation = display
    const session = { id, busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: active.length, latestMessageSeq: all.length, get historyVersion() { return display.version } }
    const tail = () => conversationTail({ ...session }, { isEmpty: all.length === 0, latestUserInputAt: all.findLast(row => row.role === 'user')?.__meta.timestamp ?? null })
    window.requests = []; window.disclosures = []; window.tailReads = 0; window.rawReads = 0; window.turnReads = 0; window.pageResponses = 0; window.failTurns = false; window.failPages = false
    window.skipPatches = 0
    // Pages matching holdPages answer once released, with the rows there are when answered.
    window.holdPages = null; window.held = []
    window.release = () => { window.holdPages = null; for (const resolve of window.held.splice(0)) resolve() }
    // Pages matching lagPages take their answer first, then wait until releaseLag for it to return.
    window.lagPages = new URLSearchParams(location.hash.slice(1)).get('lag') || null; window.lagging = []
    window.releaseLag = () => { window.lagPages = null; for (const resolve of window.lagging.splice(0)) resolve() }
    const json = async body => { await new Promise(resolve => setTimeout(resolve, 20)); return Response.json(body) }
    window.fetch = async input => {
      const url = new URL(String(input), location.href), latestSeq = all.length
      if (url.pathname.endsWith('/history/turns')) window.turnReads += 1
      if (url.pathname.endsWith('/history/turns')) return window.failTurns ? new Response('', { status: 503 }) : json({ turns: all.filter(row => row.role === 'user').map(row => ({ seq: row.__meta.seq, timestamp: row.__meta.timestamp, kind: 'user', preview: row.parts[0].text })), latestSeq, hasEarlier: false })
      if (url.pathname.endsWith('/history/conversation/details') || url.pathname.endsWith('/history/conversation')) {
        if (url.pathname.endsWith('/history/conversation/details')) {
          window.disclosures.push(url.search)
          if (window.holdDetails) await new Promise(resolve => window.held.push(resolve))
          return conversationResponse(url, window.conversation)
        }
        window.requests.push(url.search)
        if (url.searchParams.get('tail') === '1') window.tailReads += 1
        if (window.holdPages !== null && url.search.includes(window.holdPages)) await new Promise(resolve => window.held.push(resolve))
        if (window.failPages) return new Response('', { status: 503 })
        if (window.lagPages !== null && url.search.includes(window.lagPages)) {
          const response = conversationResponse(url, window.conversation, tail)
          await new Promise(resolve => window.lagging.push(resolve))
          window.pageResponses += 1
          return response
        }
        await new Promise(resolve => setTimeout(resolve, 20))
        window.pageResponses += 1
        const response = conversationResponse(url, window.conversation, tail)
        if (location.search === '?ending' && window.pageResponses === 1) {
          window.finish()
          window.socket.register()
        }
        return response
      }

      if (url.pathname.endsWith('/history')) {
        window.rawReads += 1
        const after = url.searchParams.has('afterSeq') ? Number(url.searchParams.get('afterSeq')) : null
        const messages = after === null ? active : active.filter(row => row.__meta.seq > after)
        return json({ session: { ...session }, messages, queuedMessages: [], queueLength: 0, historyVersion: display.version, latestSeq, nextMessageSeq: latestSeq + 1, prefixLength: active.length - messages.length, historyComplete: after === null })
      }
      if (url.pathname.endsWith('/models')) return Response.json({ models: [] })
      if (url.pathname.endsWith('/asr/status')) return Response.json({ configured: false, available: false })
      return Response.json({})
    }
    class Socket {
      static CLOSED = 3
      constructor() { window.socket = this; this.readyState = 0; this.conversation = null; this.technical = false; this.feed = null; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { [id]: id } })
        this.conversation = (payload.conversations || []).find(watch => watch.sessionId === id) || null
        this.technical = !!payload.sessionIds?.includes(id)
        this.feed = null
        if (this.technical) this.emit({ type: 'session-state', sessionId: id, session: { ...session } })
        if (this.conversation) {
          this.feed = { projection: this.conversation.projection, latest: all.length, version: display.version,
            rows: conversationLatestPage(display).rows }
          this.register = () => this.emit({ type: 'conversation-start', sessionId: id, projection: this.feed.projection,
            state: { ...session, busy: !!display.rows.at(-1).activity?.dynamic }, latestSeq: all.length, historyVersion: display.version })
          if (location.search !== '?ending' || window.pageResponses) this.register()
        }
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
      state() {
        if (this.conversation) this.updateConversation({ rewrite: display.version !== this.feed.version })
        else if (this.technical) this.emit({ type: 'session-state', sessionId: id, session: { ...session } })
      }
      updateConversation({ row = null, rewrite = false } = {}) {
        if (!this.conversation || !this.feed || this.readyState !== 1) return
        const page = conversationLatestPage(display)
        const suffix = conversationSuffix(rewrite ? null : this.feed.rows, page.rows)
        const turns = row?.role === 'user' ? [{ seq: row.__meta.seq, timestamp: row.__meta.timestamp, kind: 'user', preview: row.parts[0].text }] : []
        const patch = {
          type: 'conversation-patch', sessionId: id, projection: this.feed.projection, state: { ...session },
          baseSeq: this.feed.latest, latestSeq: all.length, historyVersion: display.version,
          tail: tail(), ...suffix, hasEarlier: page.hasEarlier, ...(turns.length ? { turns } : {}),
        }
        this.feed.latest = all.length
        this.feed.version = display.version
        this.feed.rows = page.rows
        if (window.skipPatches > 0) { window.skipPatches -= 1; return }
        this.emit(patch)
      }
    }
    window.WebSocket = Socket
    window.commit = async count => {
      for (let index = 0; index < count; index += 1) {
        const row = message(all.length + 1)
        all.push(row); active.push(row)
        addDisplayRows(row, true)
        window.conversation.latestSeq = row.__meta.seq
        session.messageCount = active.length; session.latestMessageSeq = all.length
        if (window.socket.conversation) window.socket.updateConversation({ row })
        else if (window.socket.technical) {
          window.socket.emit({ type: 'session-state', sessionId: id, session: { ...session } })
          window.socket.emit({ type: 'history-append', sessionId: id, messages: [row], historyVersion: display.version, messageCount: active.length, queueLength: 0, queuedMessages: [] })
        }
        if (index % 10 === 9) await new Promise(requestAnimationFrame)
      }
    }
    // The rows Chat holds, as its timeline receives them.
    window.loaded = () => {
      const element = document.querySelector('[data-chat-timeline]')
      let fiber = element[Object.keys(element).find(key => key.startsWith('__reactFiber$'))]
      const find = node => { for (; node; node = node.sibling) { if (node.memoizedProps?.historyMessages) return node; const inner = node.child && find(node.child); if (inner) return inner } }
      while (fiber.return) fiber = fiber.return
      const rows = find(fiber.stateNode.current.child).memoizedProps.historyMessages.filter(row => row.conversation)
      const seqs = rows.map(row => row.__meta.seq)
      const index = new Map(display.rows.map((row, at) => [row.key, at]))
      window.clock = rows.find(r => r.__meta.seq === ${LAST})?.conversation.activity
      const indices = rows.map(row => index.get(row.conversation.key))
      return { count: rows.length, first: seqs[0], last: seqs.at(-1), firstIndex: indices[0],
        whole: indices.length > 0 && indices.every((index, at) => index !== undefined && (!at || index === indices[at - 1] + 1)) }
    }
    window.rowIndexForSeq = seq => window.conversation.rows.findIndex(row => row.seq === seq)
    // Drops the connection, commits what is missed meanwhile, and lets Chat reconnect.
    window.reconnect = async missed => { const socket = window.socket; socket.readyState = 3; await window.commit(missed); socket.onclose?.({}) }
    const root = createRoot(document.getElementById('root'))
    window.show = (view, options = {}) => root.render(<Chat sessionId={id} canonicalSessionId={id} sessionDisplayName="Loaded rows fixture" timelineView={view} {...options} />)
    window.show('conversation')
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-loaded-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>localStorage.clear()</script><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

const SCROLLER = '.foxwarm-chat-messages'
// Sequences that run in the page keep their promise on `window`: Chromium may collect one only the driver waits for.
const row = seq => `[data-chat-message-anchor-key="seq-local-${seq}"]`
const pause = ms => new Promise(done => setTimeout(done, ms))
const loaded = page => page.evaluate(() => window.loaded())
const atBottom = page => page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight <= 1 }, {}, SCROLLER)
/** The first message in view and where it is. */
const place = page => page.evaluate(selector => {
  const scroller = document.querySelector(selector), { top } = scroller.getBoundingClientRect()
  const first = [...scroller.querySelectorAll('[data-chat-message-anchor-key^="seq-"]')].find(element => element.getBoundingClientRect().bottom > top)
  return { seq: Number(first.dataset.chatMessageAnchorKey.split('-').at(-1)), top: Math.round(first.getBoundingClientRect().top - top) }
}, SCROLLER)

async function open(query = '', touch = false) {
  const page = await browser.newPage()
  await page.setViewport(touch ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1200, height: 900 })
  await page.goto(fixtureUrl + query, { waitUntil: 'load' })
  await page.waitForSelector(row(query === '/?short' ? 4 : query === '/?folded-short' ? 300 : query === '/?two-pages' ? 48 : LAST))
  await atBottom(page)
  assert.equal(await page.evaluate(() => window.rawReads), 0, 'Conversation reads display pages, not raw history')
  assert.ok((await page.evaluate(() => window.requests))[0]?.includes('tail=1'), 'the first Conversation page asks for its tail')
  if (!touch) await page.mouse.move(500, 400)
  return page
}
/** Scrolls until `done(place)`; the first message in view never moves against the scroll. */
async function scroll(page, deltaY, done) {
  let last = await place(page), stuck = 0
  while (!done(last)) {
    await page.mouse.wheel({ deltaY })
    await pause(40)
    const next = await place(page)
    assert.ok(deltaY < 0 ? next.seq <= last.seq : next.seq >= last.seq, `scrolling ${deltaY} went from message ${last.seq} to ${next.seq}`)
    stuck = next.seq === last.seq && next.top === last.top ? stuck + 1 : 0
    assert.ok(stuck < 60, `stopped at message ${next.seq}: ${JSON.stringify(await loaded(page))}`)
    last = next
  }
}
// A display window of 80 rows with one 40-row page on each side.
const LIMIT = 160

const bottomButton = 'button[aria-label="Scroll to bottom"]'
const shown = (page, seq) => page.waitForSelector(row(seq), { timeout: 5000 })
/** The latest message is on screen, and the next one comes into view by itself. */
async function follows(page, last) {
  await shown(page, last)
  await atBottom(page)
  assert.equal(await page.$(bottomButton), null, 'there is nothing below to go to')
  await page.evaluate(() => window.commit(1))
  await shown(page, last + 1)
  await atBottom(page)
}

export { browser, fixtureUrl, LAST, LIMIT, SCROLLER, row, pause, loaded, atBottom, place, open, scroll, bottomButton, shown, follows }
