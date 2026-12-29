import test, { before, after } from 'node:test'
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
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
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

for (const action of ['focus', 'selection']) test(`offscreen ${action} does not pin every page between the reader and the tail`, async () => {
  const page = await open()
  const active = await page.evaluate(action => {
    const timeline = document.querySelector('[data-chat-timeline]')
    if (action === 'focus') {
      const button = [...timeline.querySelectorAll('button')].reverse().find(e => !e.disabled && e.getClientRects().length)
      button.focus({ preventScroll: true })
      return document.activeElement === button
    }
    const text = [...timeline.querySelectorAll('[data-chat-message-anchor-key]')].at(-1)
    window.getSelection().selectAllChildren(text)
    return !window.getSelection().isCollapsed
  }, action)
  assert.ok(active)
  await scroll(page, -900, at => at.seq < LAST - 200)
  const mounted = await page.$$eval('[data-chat-message-anchor-key^="seq-local-"]', rows => rows.length)
  assert.ok(mounted <= LIMIT, `${mounted} mounted rows`)
  assert.ok((await loaded(page)).count <= LIMIT)
  await page.close()
})

test('reading far up and back keeps a bounded part, while new messages arrive', async () => {
  const page = await open()
  let most = 0
  for (const target of [1900, 1000, 400]) {
    await scroll(page, -700, at => at.seq <= target)
    const now = await loaded(page)
    assert.ok(now.whole, 'the loaded messages have no gap')
    most = Math.max(most, now.count)
  }
  const up = await loaded(page)
  assert.ok(up.count <= LIMIT && up.last < LAST, JSON.stringify(up))
  assert.ok(most <= 2 * LIMIT, `${most} display rows were loaded`)
  await pause(400)
  const before = await place(page), held = await loaded(page)
  await page.evaluate(() => window.commit(150))
  // Reconnecting after missed messages reads the current context, not the pages in between.
  await page.evaluate(() => { const socket = window.socket; socket.readyState = 3; window.commit(5); socket.onclose?.({}) })
  await page.waitForFunction(() => window.socket.readyState === 1, { timeout: 15000 })
  await pause(1000)
  assert.deepEqual(await place(page), before, 'the reader stays')
  assert.deepEqual(await loaded(page), held)
  await scroll(page, 700, at => at.seq > LAST + 100)
  await page.waitForSelector(row(LAST + 155))
  for (let step = 0; step < 10; step += 1) { await page.mouse.wheel({ deltaY: 700 }); await pause(40) }
  await atBottom(page)
  // Back at the end, the timeline follows again. The next message drops what a scroll without a
  // pause kept above.
  await page.evaluate(() => window.commit(1))
  await page.waitForSelector(row(LAST + 156))
  await atBottom(page)
  const down = await loaded(page)
  assert.ok(down.whole && down.count <= LIMIT && down.last === LAST + 156, JSON.stringify(down))
  await page.close()
})

for (const growth of ['oversized last page', 'late image']) test(`the beginning stays reachable when the ${growth} consumes the entire reserve`, async () => {
  const page = await open('/?two-pages', true)
  if (growth === 'oversized last page') await page.addStyleTag({ content: `${row(1)} { min-height: 140000px }` })
  await page.$eval(SCROLLER, s => {
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: y }] }))
    touch('touchstart', 100)
    touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 100
  })
  await page.waitForSelector(row(1))
  if (growth === 'late image') {
    // Reach the real beginning and let it discard the positive reserve first.
    await page.$eval(SCROLLER, s => {
      s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 320
      s.dispatchEvent(new Event('touchend', { bubbles: true }))
    })
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages').scrollTop < 330)
    await page.$eval(SCROLLER, s => {
      s.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: [{ clientY: 150 }] }))
      s.scrollTop = 1800
    })
    await pause(100)
    await page.$eval(row(1), e => { e.style.minHeight = '3000px' })
  }
  await page.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector('.foxwarm-chat-messages-content')).marginTop) < -900, { timeout: 2500 })
  const reading = await place(page)
  await page.$eval(SCROLLER, s => s.dispatchEvent(new Event('touchend', { bubbles: true })))
  await page.waitForFunction(() => !document.querySelector('.foxwarm-chat-messages-content').style.marginTop, { timeout: 2500 })
  assert.deepEqual(await place(page), reading)
  await page.$eval(SCROLLER, s => { s.scrollTop = 0 })
  const top = await place(page)
  assert.ok(top.seq === 1 && top.top >= -1 && top.top < 200, JSON.stringify(top))
  await page.close()
})

test('following a growing short conversation creates its first reserve only after touch settles', async () => {
  const page = await open('/?short', true)
  await page.$eval(SCROLLER, s => {
    s.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: [{ clientY: 300 }] }))
    return window.commit(24)
  })
  await page.waitForSelector(row(28))
  await pause(350)
  const origin = () => page.$eval('.foxwarm-chat-messages-content', e => parseFloat(getComputedStyle(e).paddingTop))
  assert.equal(await origin(), 0, 'the growing tail did not rebase under the finger')
  await atBottom(page)
  await page.$eval(SCROLLER, s => s.dispatchEvent(new Event('touchend', { bubbles: true })))
  await page.waitForFunction(() => parseFloat(document.querySelector('.foxwarm-chat-messages-content').style.paddingTop) > 0, { timeout: 4000 })
  await atBottom(page)
  assert.equal(await page.$(bottomButton), null)
  await page.close()
})

for (const event of ['touchend', 'touchcancel']) test(`${event} on a detached touch target unblocks calibration`, async () => {
  const page = await open('/?two-pages', true)
  await page.$eval(SCROLLER, s => {
    const target = window.touchTarget = s.querySelector('[data-chat-message-anchor-key]').appendChild(document.createElement('span'))
    const touch = (type, y) => target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: y }] }))
    touch('touchstart', 100)
    touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 50
    target.remove()
  })
  await page.waitForSelector(row(1))
  await page.$eval(SCROLLER, s => { s.scrollTop = parseFloat(s.querySelector('.foxwarm-chat-messages-content').style.paddingTop) + 300 })
  await pause(350)
  assert.ok(await page.$eval(SCROLLER, s => s.scrollTop > 300))
  await page.evaluate(type => window.touchTarget.dispatchEvent(new Event(type, { bubbles: true })), event)
  await page.waitForFunction(() => Math.abs(document.querySelector('.foxwarm-chat-messages').scrollTop - 300) <= 1, { timeout: 4000 })
  await page.close()
})

test('calibrating the beginning preserves the exact row offset after fractional growth', async () => {
  const page = await open('/?two-pages', true)
  await page.$eval(SCROLLER, s => {
    for (const [type, clientY] of [['touchstart', 100], ['touchmove', 200]]) {
      s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY }] }))
    }
    s.scrollTop = parseFloat(s.querySelector('.foxwarm-chat-messages-content').style.paddingTop) + 50
  })
  await page.waitForSelector(row(1))
  const before = await page.$eval(SCROLLER, async s => {
    const frame = () => new Promise(requestAnimationFrame)
    s.scrollTop = parseFloat(s.querySelector('.foxwarm-chat-messages-content').style.paddingTop) + 300
    await frame()
    s.querySelector('.foxwarm-chat-timeline').style.paddingTop = '7.375px'
    await frame()
    await frame()
    const y = s.querySelector('[data-chat-message-anchor-key]').getBoundingClientRect().top
    s.dispatchEvent(new Event('touchend', { bubbles: true }))
    return y
  })
  await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages').scrollTop < 400, { timeout: 4000 })
  assert.equal(await page.$eval(row(1), e => e.getBoundingClientRect().top), before)
  await page.close()
})

test('a held touch and a long frame during momentum both postpone calibration at the beginning', async () => {
  const page = await open('/?two-pages', true)
  await page.$eval(SCROLLER, s => {
    window.touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    window.touch('touchstart', 100)
    window.touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 50
  })
  await page.waitForSelector(row(1))
  const motion = await page.$eval(SCROLLER, async s => {
    const frame = () => new Promise(requestAnimationFrame)
    const origin = () => parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop)
    const start = origin()
    s.scrollTop = start + 400
    await new Promise(resolve => setTimeout(resolve, 250))
    const held = origin()
    window.touch('touchend')
    s.scrollTop -= 40
    await frame()
    const until = performance.now() + 250
    while (performance.now() < until) {}
    await frame()
    await frame()
    const stalled = origin()
    s.scrollTop -= 40
    await frame()
    return { start, held, stalled, offset: s.scrollTop - start }
  })
  assert.ok(motion.start > 0)
  assert.equal(motion.held, motion.start)
  assert.equal(motion.stalled, motion.start)
  assert.equal(motion.offset, 320)
  await page.waitForFunction(() => Math.abs(document.querySelector('.foxwarm-chat-messages').scrollTop - 320) <= 1)
  await page.close()
})

test('flinging back to the end after a prepend rejoins without moving the native origin', async () => {
  const page = await open('', true)
  await page.$eval(SCROLLER, s => {
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    touch('touchstart', 100)
    touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 100
    touch('touchend')
  })
  await page.waitForSelector(row(LAST - 60))
  const result = await page.$eval(SCROLLER, async s => {
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    const writes = []
    Object.defineProperty(s, 'scrollTop', { get: native.get, set(value) { writes.push(value); native.set.call(s, value) } })
    touch('touchstart', 400)
    touch('touchmove', 200)
    touch('touchend')
    native.set.call(s, s.scrollHeight)
    const end = s.scrollTop
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame)
    return { end, position: s.scrollTop, writes }
  })
  assert.deepEqual(result.writes, [])
  assert.equal(result.position, result.end)
  await page.waitForSelector(bottomButton, { hidden: true, timeout: 2500 })
  await page.evaluate(() => window.commit(1))
  await page.waitForSelector(row(LAST + 1))
  await atBottom(page)
  await page.close()
})

test('one pixel of finger reversal at the end does not resume follow', async () => {
  const page = await open('', true)
  await page.$eval(SCROLLER, async s => {
    const touch = y => s.dispatchEvent(Object.assign(new Event(y === 100 ? 'touchstart' : 'touchmove', { bubbles: true }), { touches: [{ clientY: y }] }))
    touch(100)
    touch(110)
    s.scrollTop -= 4
    await new Promise(requestAnimationFrame)
    touch(109)
    s.scrollTop = s.scrollHeight
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
  })
  assert.ok(await page.$(bottomButton))
  await page.$eval(SCROLLER, s => s.dispatchEvent(Object.assign(new Event('touchmove', { bubbles: true }), { touches: [{ clientY: 107 }] })))
  await page.waitForSelector(bottomButton, { hidden: true, timeout: 2500 })
  await page.close()
})

test('passive clamping to the end does not resume follow after an upward gesture', async () => {
  const page = await open()
  await page.mouse.wheel({ deltaY: -320 })
  await page.waitForSelector(bottomButton)
  // Native clamping moves to the end as the content below the reader shrinks.
  await page.$eval(SCROLLER, s => {
    const list = s.querySelector('.foxwarm-chat-timeline')
    list.style.height = `${list.offsetHeight - 500}px`
    list.style.overflow = 'clip'
  })
  await atBottom(page)
  await pause(200)
  assert.ok(await page.$(bottomButton))
  await page.mouse.wheel({ deltaY: 200 })
  await page.waitForSelector(bottomButton, { hidden: true, timeout: 2500 })
  await page.close()
})

test('repeated top navigation and Home land directly on the first loaded row', async () => {
  const page = await open()
  await page.mouse.wheel({ deltaY: -300 })
  const button = '[data-chat-scroll-button="top"]'
  for (const action of ['top', 'top', 'Home']) {
    await page.waitForSelector(button)
    await pause(250)
    const first = (await loaded(page)).first
    if (action === 'Home') {
      await page.mouse.click(500, 400)
      await page.keyboard.press('Home')
    } else await page.click(button)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const top = await page.$eval(row(first), e => e.getBoundingClientRect().top - e.closest('.foxwarm-chat-messages').getBoundingClientRect().top)
    assert.ok(top >= -1 && top < 200, `${action}: row ${first} at ${top}`)
    await page.mouse.move(500, 400)
    await page.mouse.wheel({ deltaY: 600 })
  }
  await page.close()
})

test('opening asks for no earlier page, and one scroll step for one', async () => {
  const page = await open()
  const pages = () => page.evaluate(() => window.requests.filter(query => query.includes('before=')).length)
  await pause(1500)
  assert.equal(await pages(), 0)
  // The page is asked for well ahead of the first loaded message.
  for (let step = 0; step < 40 && !await pages(); step += 1) { await page.mouse.wheel({ deltaY: -200 }); await pause(60) }
  assert.equal(await pages(), 1)
  const older = await page.evaluate(() => window.requests.filter(query => query.includes('before=')))
  assert.ok(older[0] && !older[0].includes('tail='), 'an older page does not ask for the tail')
  await pause(1500)
  assert.equal(await pages(), 1, 'a page that arrives does not ask for the next')
  await page.close()
})

test('the turn rail includes new inputs while the reader stays on an earlier page', async () => {
  const page = await open()
  const rail = '.foxwarm-turn-rail-focus'
  const count = await page.$eval(rail, element => Number(/of (\d+)/.exec(element.getAttribute('aria-label'))[1]))
  await page.focus(rail)
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await page.waitForSelector(row(1))
  await pause(300)
  const before = await place(page)
  for (let i = 1; i <= 3; i++) {
    await page.evaluate(() => window.commit(4))
    await page.waitForFunction((selector, n) => document.querySelector(selector)?.getAttribute('aria-label')?.includes(`of ${n}:`), {}, rail, count + i)
    const after = await place(page)
    assert.equal(after.seq, before.seq)
    assert.ok(Math.abs(after.top - before.top) <= 2)
  }
  await page.close()
})

test('following a long run of new messages drops the oldest rows and keeps every turn on the rail', async () => {
  const page = await open()
  const turns = () => page.$eval('.foxwarm-turn-rail-focus', element => element.getAttribute('aria-label')).then(label => Number(/of (\d+)/.exec(label)[1]))
  const start = await turns()
  const reads = await page.evaluate(() => window.tailReads)
  await page.evaluate(() => window.commit(600))
  await page.waitForSelector(row(LAST + 600))
  await atBottom(page)
  assert.equal(await page.evaluate(() => window.tailReads), reads, 'committed messages arrive without another tail read')
  const now = await loaded(page)
  assert.ok(now.whole && now.count <= LIMIT && now.last === LAST + 600, JSON.stringify(now))
  await pause(300)
  assert.equal(await turns(), start + 150)
  await page.close()
})

test('a jump to a dropped message loads it, and the bottom button returns to the latest', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= 1100)
  const rail = async key => { await page.focus('.foxwarm-turn-rail-focus'); await page.keyboard.press(key); await page.keyboard.press('Enter') }
  await rail('End')
  await page.waitForSelector(row(LAST - 3))
  await pause(300)
  assert.ok((await loaded(page)).count <= LIMIT)
  await rail('Home')
  await page.waitForSelector(row(1))
  await pause(300)
  assert.ok(Math.abs((await place(page)).seq - 1) <= 1)
  await page.click('button[aria-label="Scroll to bottom"]')
  await page.waitForSelector(row(LAST))
  await atBottom(page)
  assert.equal((await loaded(page)).last, LAST)
  await page.close()
})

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

for (const [name, back] of [
  ['the bottom button', page => page.click(bottomButton)],
  ['scrolling', async page => { await scroll(page, 1500, at => at.seq >= LAST - 12); for (let step = 0; step < 6; step += 1) { await page.mouse.wheel({ deltaY: 1500 }); await pause(40) } }],
]) test(`an earlier page that arrives after returning to the end by ${name} is dropped`, async () => {
  const page = await open()
  // Keep the end within the 160-row window until the older page lands.
  await scroll(page, -700, at => at.seq <= LAST - 90)
  await page.waitForFunction(() => window.loaded().count > 80, { timeout: 5000 })
  await page.evaluate(() => { window.holdPages = 'before=' })
  for (let step = 0; step < 100 && !await page.evaluate(() => window.held.length); step += 1) { await page.mouse.wheel({ deltaY: -700 }); await pause(40) }
  await back(page)
  await atBottom(page)
  await page.evaluate(() => window.release())
  await pause(300)
  assert.equal((await loaded(page)).last, LAST)
  await follows(page, LAST)
  await page.close()
})

test('switching from Conversation to a compacted source and back keeps the original until the reader moves', async () => {
  const page = await open()
  await page.focus('.foxwarm-turn-rail-focus')
  await page.keyboard.press('Home')
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await shown(page, 21)
  await pause(350)
  const before = await place(page)
  assert.ok(before.seq > 1 && before.seq <= 21, JSON.stringify(before))
  const block = '[data-chat-message-anchor-key="ctx-block-local-1"]'
  for (const view of ['grouped', 'detailed']) {
    await page.evaluate(view => window.show(view), view)
    await page.waitForSelector(block, { timeout: 4000 })
    await pause(350)
    assert.ok(await page.$eval(block, element => {
      const y = element.getBoundingClientRect().top - element.closest('.foxwarm-chat-messages').getBoundingClientRect().top
      return y >= -1 && y < 200
    }))
    if (view === 'detailed') {
      await page.mouse.wheel({ deltaY: 25 })
      await pause(350)
    }
    await page.evaluate(() => window.show('conversation'))
    await shown(page, view === 'grouped' ? before.seq : 1)
    await pause(350)
    const after = await place(page)
    if (view === 'grouped') assert.ok(before.seq === after.seq && Math.abs(before.top - after.top) <= 2, JSON.stringify({ before, after }))
    else assert.equal(after.seq, 1)
  }
  await page.close()
})

test('switching views keeps the same reading line while new messages arrive', async () => {
  const page = await open()
  await scroll(page, -300, at => at.seq <= LAST - 20)
  await pause(400)
  assert.equal(await page.evaluate(() => window.rawReads), 0, 'scrolling Conversation never reads raw history')
  const before = await place(page)
  await page.evaluate(() => window.show('detailed'))
  await pause(300)
  const checkReading = async () => {
    const current = await place(page)
    assert.ok(current.seq === before.seq && Math.abs(current.top - before.top) <= 2, JSON.stringify({ before, current }))
  }
  await checkReading()
  const rawReads = await page.evaluate(() => window.rawReads)
  assert.ok(rawReads > 0, 'Detailed reads the raw messages when entered')
  await page.evaluate(() => window.commit(470))
  await pause(350)
  await checkReading()
  assert.equal(await page.evaluate(() => window.rawReads), rawReads, 'commits reach Detailed without another raw snapshot')
  await page.evaluate(() => window.show('conversation'))
  await pause(500)
  assert.equal(await page.evaluate(() => window.rawReads), rawReads, 'returning to Conversation does not read raw history')
  const after = await place(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  await page.click(bottomButton)
  await follows(page, LAST + 470)
  await page.close()
})

test('a follower that missed more than a page continues at the end after reconnecting', async () => {
  const page = await open()
  await page.evaluate(() => window.reconnect(155))
  await follows(page, LAST + 155)
  assert.ok((await loaded(page)).whole)
  await page.close()
})

test('a registration after the last commit corrects a running HTTP snapshot at the same sequence', async () => {
  const page = await open('/?ending')
  await page.waitForFunction(() => window.loaded().whole && window.clock?.workedMs === 3000 && !window.clock.dynamic, { timeout: 5000 })
  assert.equal(await page.evaluate(() => window.tailReads), 2)
  await page.close()
})

test('a detached reader recovers the previous running edge even past a hundred new rows', async () => {
  const page = await open('/?offline')
  await scroll(page, -300, at => at.seq <= LAST - 20)
  await pause(400)
  const held = await place(page)
  await page.evaluate(() => { window.finish(); return window.reconnect(155) })
  await page.waitForFunction(() => window.loaded().whole && window.clock?.workedMs === 3000 && !window.clock.dynamic, { timeout: 6000 })
  assert.deepEqual(await place(page), held)
  await page.click(bottomButton)
  await follows(page, LAST + 155)
  await page.close()
})

test('a follower who scrolls up while the missed messages load stays there', async () => {
  const page = await open()
  await page.evaluate(() => { window.holdPages = '' })
  await page.evaluate(() => window.reconnect(155))
  await page.waitForFunction(() => window.held.length === 1, { timeout: 15000 })
  await scroll(page, -300, at => at.seq <= LAST - 20)
  await pause(400)
  const before = await place(page)
  await page.evaluate(() => window.release())
  await pause(500)
  const after = await place(page), now = await loaded(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  assert.ok(now.whole && now.last === LAST, JSON.stringify(now))
  await page.click(bottomButton)
  await follows(page, LAST + 155)
  await page.close()
})

test('messages arriving while the bottom button loads the end do not stop it', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 330)
  await page.waitForFunction(seq => window.loaded().last < seq, { timeout: 5000 }, LAST)
  await pause(400)
  await page.evaluate(() => { window.holdPages = '' })
  await page.evaluate(() => window.commit(250))
  await page.click(bottomButton)
  await page.waitForFunction(() => window.held.length >= 1)
  await page.evaluate(() => window.commit(2))
  await page.evaluate(() => window.release())
  await follows(page, LAST + 252)
  await page.close()
})

async function readSecondBatch() {
  const page = await open('/?folded-short')
  await page.$eval('[data-activity-toggle="top"]', toggle => toggle.click())
  const cards = '[data-activity-details] .foxwarm-tool-card'
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 20, {}, cards)
  await page.$eval('[data-activity-details] > button:last-child', button => button.click())
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 40, {}, cards)
  // A tall disclosure has both a loading transition and a measured content transition.
  // Wait for its real height before scrolling to the second batch.
  await page.waitForFunction(() => !document.querySelector('[data-activity-expanded=true]').style.height)
  await page.evaluate(selector => { window.reading = document.querySelectorAll(selector)[29]; window.reading.scrollIntoView({ block: 'center' }) }, cards)
  await page.waitForFunction(() => {
    const top = window.reading.getBoundingClientRect().top
    const stable = top === window.lastTop && !window.reading.closest('[data-timeline-activity]').style.height
    window.lastTop = top
    return stable && top > 0 && top < innerHeight
  })
  const y = await page.evaluate(() => window.reading.getBoundingClientRect().top)
  return { page, y }
}

test('an unrelated commit keeps the second batch of an open activity mounted', async () => {
  const { page, y } = await readSecondBatch()
  await page.evaluate(() => window.commit(1))
  await page.waitForFunction(() => window.loaded().last === 301)
  await pause(100)
  assert.equal(await page.evaluate(() => window.disclosures.length), 2)
  assert.equal(await page.evaluate(() => window.reading.isConnected), true)
  assert.ok(Math.abs(await page.evaluate(() => window.reading.getBoundingClientRect().top) - y) <= 2)
  await page.close()
})

test('a disclosure reopens at the step being read after a rewrite or a display switch', async () => {
  const { page, y } = await readSecondBatch()
  for (const flag of ['historyVersion', 'showCommentary']) {
    const reads = await page.evaluate(name => {
      const n = window.disclosures.length
      window.holdDetails = true
      if (name === 'historyVersion') { window.conversation.version++; window.socket.state() }
      else window.show('conversation', { [name]: false })
      return n
    }, flag)
    await page.waitForFunction(n => window.disclosures.length > n, {}, reads)
    assert.ok(await page.evaluate(() => window.reading.isConnected), flag + ' still waiting')
    assert.match(await page.evaluate(() => window.disclosures.at(-1)), /aroundSeq=/)
    await pause(200)
    assert.ok(Math.abs(await page.evaluate(() => window.reading.getBoundingClientRect().top) - y) <= 2)
    await page.evaluate(() => { window.holdDetails = false; window.release() })
    await page.waitForFunction(() => !document.querySelector('[data-activity-details] [aria-busy=true]'))
    await pause(150)
    const top = await page.evaluate(() => window.reading.isConnected ? window.reading.getBoundingClientRect().top : null)
    assert.ok(top !== null && Math.abs(top - y) <= 2, flag + ': ' + y + ' to ' + top)
  }
  await page.close()
})

test('a failed page does not collect new messages aside', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 60)
  await page.evaluate(() => { window.failPages = true })
  for (let step = 0; step < 100 && !await page.evaluate(() => document.querySelector('[data-continuous-history]').textContent.includes('Retry')); step += 1) { await page.mouse.wheel({ deltaY: -700 }); await pause(40) }
  await page.waitForSelector('[data-continuous-history] button:not(:disabled)')
  const held = await place(page)
  await page.evaluate(() => { window.failPages = false; return window.commit(60) })
  await page.waitForFunction(seq => window.loaded().last === seq, {}, LAST + 60)
  assert.deepEqual(await place(page), held)
  const now = await loaded(page)
  assert.ok(now.whole && now.last === LAST + 60, JSON.stringify(now))
  await page.close()
})

test('a dropped frame triggers a compensating read and holds the loaded rows while pending', async () => {
  const page = await open('/?short')
  const tops = () => page.$$eval('[data-chat-message-anchor-key]', rows => rows.slice(0, 4).map(row => row.getBoundingClientRect().top))
  const initial = await tops()
  await page.evaluate(() => { window.skipPatches = 1; return window.commit(1) })
  assert.equal((await loaded(page)).last, 4, 'the skipped frame is not shown yet')
  await page.evaluate(() => { window.holdPages = ''; return window.commit(1) })
  await page.waitForFunction(() => window.held.length)
  assert.deepEqual(await tops(), initial)
  assert.equal((await loaded(page)).last, 4)
  await page.evaluate(() => window.release())
  await shown(page, 5)
  await shown(page, 6)
  const now = await loaded(page)
  assert.ok(now.whole && now.last === 6, JSON.stringify(now))
  assert.deepEqual(await tops(), initial)
  await page.close()
})

test('an upward scroll at the edge during a refresh still asks for one earlier page', async () => {
  const page = await open()
  const first = (await loaded(page)).first
  // Mount the already loaded rows without asking for another page.
  await page.$eval(SCROLLER, element => { element.scrollTop = 5 })
  await page.waitForSelector(row(first))
  await page.evaluate(() => {
    window.requests.length = 0
    window.holdPages = 'tail=1'
    window.conversation.version++
    window.socket.state()
  })
  await page.waitForFunction(() => window.held.length === 1)
  await page.$eval(SCROLLER, element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }))
    element.scrollTop = 5
    element.dispatchEvent(new Event('scroll'))
  })
  await pause(200)
  await page.evaluate(() => window.release())
  await page.waitForFunction(seq => window.loaded().first < seq, { timeout: 5000 }, first)
  assert.equal(await page.evaluate(() => window.requests.filter(url => url.includes('before=')).length), 1)
  await page.close()
})

test('a failed gap read retries while the old display remains readable', async () => {
  const page = await open('/?short')
  const reads = await page.evaluate(() => window.tailReads)
  await page.evaluate(() => { window.skipPatches = 1; window.failPages = true; return window.commit(2) })
  await page.waitForFunction(n => window.tailReads > n && document.querySelector('.foxwarm-chat-messages')?.textContent.includes('Retry'), {}, reads)
  assert.equal((await loaded(page)).last, 4)
  await page.evaluate(() => { window.failPages = false })
  await shown(page, 6)
  assert.ok((await loaded(page)).whole)
  await page.close()
})

test('a rewrite or display change reloads the row the reader is looking at', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq < LAST - 70)
  await pause(400)
  const held = await place(page)
  for (const flag of ['showCommentary', 'showInterAgentMessages', 'showUsageBadge', 'historyVersion']) {
    await page.evaluate(name => {
      window.requests.length = 0
      window.holdPages = 'aroundSeq='
      if (name === 'historyVersion') { window.conversation.version++; window.socket.state() }
      else window.show('conversation', { [name]: false })
    }, flag)
    await page.waitForFunction(() => window.held.length)
    assert.deepEqual(await place(page), held, flag + ': during the read')
    await page.evaluate(() => window.release())
    await pause(150)
    assert.deepEqual(await place(page), held, flag + ': after the read')
  }
  await page.close()
})

test('the turn index is read again after a failed read', async () => {
  const page = await open()
  const reads = () => page.evaluate(() => window.turnReads)
  const start = await reads()
  await page.evaluate(() => { window.failTurns = true })
  await page.evaluate(() => window.commit(110))
  await pause(200)
  assert.equal(await reads(), start + 1)
  await page.evaluate(() => { window.failTurns = false })
  await page.evaluate(() => window.commit(100))
  await pause(200)
  assert.equal(await reads(), start + 2)
  await page.close()
})

test('scrolling down recycles rows above without a late correction', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 330)
  await pause(400)
  await page.evaluate(() => {
    const scrollBy = Element.prototype.scrollBy
    window.large = 0
    Element.prototype.scrollBy = function (x, y) {
      if (Math.abs(y) > 100) window.large++
      scrollBy.call(this, x, y)
    }
  })
  const mounted = () => page.$$eval('[data-chat-message-anchor-key^="seq-local-"]', rows => rows.length)
  const first = await page.$('[data-chat-message-anchor-key^="seq-local-"]')
  await scroll(page, 500, at => at.seq >= LAST - 60)
  assert.equal(await page.evaluate(() => window.large), 0, 'nothing moves the reader while scrolling')
  const before = await place(page)
  assert.ok(await mounted() <= LIMIT)
  assert.equal(await first.evaluate(element => element.isConnected), false, 'rows beyond the reading buffer were recycled')
  await pause(600)
  const after = await place(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  assert.equal(await page.evaluate(() => window.large), 0, 'nothing moves the reader after scrolling')
  assert.ok(await page.$(bottomButton), 'the reader is not taken for one at the end')
  await page.close()
})

test('switching to Detailed right after scrolling down leaves its rows alone, and Conversation settles on return', async () => {
  const page = await open()
  const mounted = () => page.$$eval('[data-chat-message-anchor-key^="seq-local-"]', rows => rows.length)
  await page.evaluate(() => window.show('detailed'))
  await atBottom(page)
  await pause(600)
  assert.ok(await mounted() <= LIMIT, 'the opening Detailed window is bounded')
  const rawReads = await page.evaluate(() => window.rawReads)
  assert.ok(rawReads > 0, 'Detailed reads raw messages')
  await page.evaluate(() => window.show('conversation'))
  await shown(page, LAST)
  await atBottom(page)
  await scroll(page, -700, at => at.seq <= LAST - 330)
  assert.equal(await page.evaluate(() => window.rawReads), rawReads, 'Conversation reuses display pages without reading raw history')
  await pause(400)
  // Switch while the mounted range is advancing.
  const { before } = await page.evaluate(selector => window.kept = (async () => {
    const scroller = document.querySelector(selector), all = () => [...scroller.querySelectorAll('[data-chat-message-anchor-key^="seq-local-"]')]
    const seq = element => Number(element.dataset.chatMessageAnchorKey.split('-').at(-1))
    const first = () => { const { top } = scroller.getBoundingClientRect(), row = all().find(element => element.getBoundingClientRect().bottom > top); return { seq: seq(row), top: Math.round(row.getBoundingClientRect().top - top) } }
    while (first().seq < 2300) {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 200 }))
      scroller.scrollBy(0, 200)
      await new Promise(requestAnimationFrame)
    }
    const state = { before: first() }
    window.show('detailed')
    return state
  })(), SCROLLER)
  await pause(800)
  assert.ok(await mounted() <= LIMIT, 'the restored Detailed window is bounded')
  const restored = await place(page)
  assert.ok(restored.seq === before.seq && Math.abs(restored.top - before.top) <= 2, JSON.stringify({ before, restored }))
  assert.ok(await page.evaluate(() => window.rawReads) > rawReads, 'switching to Detailed reads raw history')
  const detailedRaw = await page.evaluate(() => window.rawReads)
  await page.evaluate(() => window.show('conversation'))
  await pause(800)
  assert.equal(await page.evaluate(() => window.rawReads), detailedRaw, 'returning to Conversation reads only display pages')
  const after = await place(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  assert.ok(await mounted() <= LIMIT, 'the mounted range stays bounded')
  await page.close()
})

test('loading newer messages from the top uses the loaded ones first, however fast the buttons are pressed', async () => {
  const page = await open()
  await page.focus('.foxwarm-turn-rail-focus'); await page.keyboard.press('Home'); await page.keyboard.press('Enter')
  await page.waitForSelector(row(1))
  const newer = '.foxwarm-chat-messages-content > button'
  await page.waitForSelector(newer + ':not(:disabled)')
  const before = await page.evaluate(newer => window.kept = (async () => {
    const frame = () => new Promise(requestAnimationFrame), until = async done => { while (!done()) await frame() }
    // A press on a button in the timeline is a pointer press on the timeline.
    const press = button => {
      for (const type of ['pointerdown', 'pointerup']) button.dispatchEvent(new PointerEvent(type, { bubbles: true }))
      button.click()
    }
    while (window.loaded().last < 301) {
      await until(() => document.querySelector(newer + ':not(:disabled)'))
      const last = window.loaded().last
      press(document.querySelector(newer))
      await until(() => window.loaded().last > last || window.loaded().count > 80)
    }
    // A loaded page below the mounted window needs no server read.
    await until(() => document.querySelector(newer + ':not(:disabled)') && window.loaded().count > 80)
    const returned = document.querySelector('[data-chat-scroll-button="top"]').click()
    await frame(); await frame()
    const count = window.requests.length
    press(document.querySelector(newer))
    return count
  })(), newer)
  await page.waitForSelector(row(210), { timeout: 5000 })
  assert.deepEqual(await page.evaluate(count => window.requests.slice(count), before), [])
  assert.ok((await loaded(page)).last >= 301)
  await page.close()
})

test('a long task while scrolling down does not move the reading position', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 330)
  await pause(400)
  const counts = await page.evaluate(selector => window.kept = (async () => {
    const scroller = document.querySelector(selector)
    const step = async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
      scroller.scrollBy(0, 100)
      await new Promise(requestAnimationFrame)
    }
    const counts = []
    for (let i = 0; i < 25; i++) await step()
    for (let round = 0; round < 3; round += 1) {
      const before = scroller.scrollTop
      const end = performance.now() + 400
      while (performance.now() < end);
      // Input that waited arrives after the timers that were due.
      await new Promise(done => setTimeout(done, 30))
      await step()
      counts.push(scroller.scrollTop - before)
    }
    return counts
  })(), SCROLLER)
  assert.deepEqual(counts, [100, 100, 100])
  await page.close()
})

test('folded work shorter than the screen reads back page by page, without running far ahead', async () => {
  const page = await open('/?folded')
  let most = 0, first = LAST
  for (let step = 0; step < 190; step += 1) {
    // Small steps first: they leave time to load much more than is read.
    await page.mouse.wheel({ deltaY: step < 120 ? -5 : -40 })
    await pause(40)
    const at = await place(page)
    most = Math.max(most, await page.evaluate(seq => window.rowIndexForSeq(seq) - window.loaded().firstIndex, at.seq))
    assert.ok(at.seq <= first, `scrolling up went from message ${first} to ${at.seq}`)
    first = at.seq
  }
  const now = await loaded(page)
  assert.ok(now.first < 1100, JSON.stringify(now))
  assert.ok(now.count <= LIMIT, JSON.stringify(now))
  assert.ok(most <= 2 * 40, `${most} display rows were loaded ahead of the reader`)
  const count = await page.evaluate(() => window.requests.length)
  await pause(1000)
  assert.equal(await page.evaluate(() => window.requests.length), count, 'no page is asked for after the reader stops')
  await page.close()
})

for (const [name, back] of [
  ['scrolling', async page => { for (let step = 0; step < 40; step += 1) { await page.mouse.wheel({ deltaY: 100 }); await pause(40) } }],
  ['the bottom button', page => page.click(bottomButton)],
]) test(`returning to the end of folded work by ${name} keeps the view filled`, async () => {
  const page = await open('/?folded')
  for (let step = 0; step < 15; step += 1) { await page.mouse.wheel({ deltaY: -40 }); await pause(40) }
  await pause(400)
  assert.equal((await loaded(page)).last, LAST)
  await back(page)
  await atBottom(page)
  const filled = async label => {
    await pause(400)
    const { height, view } = await page.$eval(SCROLLER, scroller => ({ height: scroller.scrollHeight, view: scroller.clientHeight }))
    assert.ok(height > view + 300, `${label}: ${height}px of rows for a view of ${view}px`)
  }
  await filled('at the end')
  await page.evaluate(() => window.commit(300))
  await shown(page, LAST + 300)
  await atBottom(page)
  await filled('after new messages')
  const { count } = await loaded(page)
  assert.ok(count <= LIMIT, `${count} display rows are loaded`)
  const before = await place(page)
  await page.mouse.wheel({ deltaY: -30 })
  await filled('after scrolling up a little')
  assert.ok((await place(page)).seq <= before.seq)
  await page.close()
})

for (const [query, last] of [['/?folded-short', 300], ['/?short', 4]]) test(`a swipe down at the end follows again where nothing can scroll (${query.slice(2)})`, async () => {
  const page = await open(query, true), client = await page.createCDPSession()
  const touch = (type, y) => client.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: 180, y, id: 1 }] })
  // Slow and held before the finger lifts, so no momentum follows.
  const swipe = async direction => {
    await touch('touchStart', 300)
    for (let step = 1; step <= 3; step += 1) { await touch('touchMove', 300 + direction * step * 24); await pause(80) }
    await pause(160)
    await touch('touchEnd')
    await pause(360)
  }
  const position = () => page.$eval(SCROLLER, scroller => [scroller.scrollTop, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight])
  await swipe(1)
  const before = await position()
  assert.ok(before[1] <= 1, `the rows added above leave the timeline at its end: ${before}`)
  assert.ok(await page.$(bottomButton), 'reading back does not follow')
  await swipe(-1)
  assert.equal(await page.$(bottomButton), null)
  await page.evaluate(() => window.commit(100))
  await shown(page, last + 100)
  await atBottom(page)
  await page.close()
})

test('an earlier page landing at the 160-row budget with new commits keeps the display sequence contiguous', async () => {
  const page = await open()
  const earlier = () => page.evaluate(() => window.requests.filter(query => query.includes('before=')).length)
  for (let expected = 1; expected <= 3; expected += 1) {
    const start = (await loaded(page)).count
    for (let step = 0; step < 60 && await earlier() < expected; step += 1) { await page.mouse.wheel({ deltaY: -700 }); await pause(40) }
    assert.equal(await earlier(), expected, 'an earlier page was asked for')
    await page.waitForFunction(count => window.loaded().count >= count, { timeout: 5000 }, Math.min(LIMIT, start + 40))
  }
  const full = await loaded(page)
  assert.equal(full.count, LIMIT)
  assert.ok(full.whole, JSON.stringify(full))
  await page.evaluate(() => { window.holdPages = 'before=' })
  for (let step = 0; step < 60 && !await page.evaluate(() => window.held.length); step += 1) { await page.mouse.wheel({ deltaY: -300 }); await pause(40) }
  await page.waitForFunction(() => window.held.length === 1, { timeout: 5000 })
  assert.equal(await earlier(), 4, 'the next earlier page is in flight')
  const before = await loaded(page), at = await place(page)
  assert.ok(at.seq > before.first + 3, `the reader is inside the window: ${JSON.stringify(at)} in ${JSON.stringify(before)}`)
  const answers = await page.evaluate(() => window.pageResponses)
  await page.evaluate(() => window.commit(2))
  await page.evaluate(() => window.release())
  await page.waitForFunction(n => window.pageResponses > n, { timeout: 5000 }, answers)
  await pause(150)
  const after = await loaded(page)
  assert.ok(after.whole, JSON.stringify(after))
  assert.ok(after.count <= LIMIT, JSON.stringify(after))
  await page.close()
})

test('a page mounted during touch stays contiguous through commits and refreshes after a rewrite', async () => {
  for (const action of ['commit', 'delete', 'compact', 'options']) {
    const page = await open('', true)
    const result = await page.evaluate(async action => {
      const box = document.querySelector('.foxwarm-chat-messages')
      const first = () => Number(box.querySelector('[data-chat-message-anchor-key^="seq-"]').dataset.chatMessageAnchorKey.split('-').at(-1))
      const before = first(), startKey = window.loaded().first
      let y = 100
      const touch = type => box.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: ++y }] }))
      touch('touchstart')
      y += 10
      touch('touchmove')
      box.scrollTop = parseFloat(getComputedStyle(box.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 5
      const tick = () => new Promise(resolve => requestAnimationFrame(resolve))
      const keepMoving = setInterval(() => touch('touchmove'), 30)
      try {
        const start = performance.now()
        while (window.loaded().first === startKey && performance.now() - start < 5000) await tick()
        const cached = window.loaded().first
        const reader = [...box.querySelectorAll('[data-chat-message-anchor-key]')].find(e => e.getBoundingClientRect().bottom > box.getBoundingClientRect().top)
        const y = reader.getBoundingClientRect().top
        if (action === 'commit') await window.commit(100)
        else {
          window.holdPages = 'aroundSeq='
          if (action === 'options') window.show('conversation', { showCommentary: false })
          else {
            window.conversation.version++
            if (action === 'delete') window.conversation.rows = window.conversation.rows.filter(r => r.seq !== cached)
            window.socket.state()
          }
        }
        await tick(); await tick()
        return { before, startKey, cached, mounted: first(), page: window.loaded(), held: reader.isConnected && Math.abs(reader.getBoundingClientRect().top - y) < 2 }
      } finally {
        clearInterval(keepMoving)
        box.dispatchEvent(new Event('touchend', { bubbles: true }))
      }
    }, action)
    assert.ok(result.cached < result.startKey, `${action}: fetched before touch settled: ${JSON.stringify(result)}`)
    assert.ok(result.mounted < result.before, action)
    if (action === 'commit') {
      assert.ok(result.page.whole)
      assert.ok(result.held, 'a live suffix kept the reading row in place')
      assert.ok(result.page.count <= LIMIT)
    } else {
      await page.waitForFunction(() => window.held.length > 0)
      await page.evaluate(() => window.release())
      await page.waitForFunction(() => window.loaded().whole && window.loaded().count <= 40)
      assert.equal(await page.$(row(result.cached)), null, `${action}: the old page edge did not survive replacement`)
    }
    await page.close()
  }
})

test('a jump around the last input keeps a reply committed before its delayed response returns', async () => {
  const page = await open()
  const rail = '.foxwarm-turn-rail-focus'
  const count = await page.$eval(rail, element => Number(/of (\d+)/.exec(element.getAttribute('aria-label'))[1]))
  await page.focus(rail)
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await shown(page, 1)
  await page.evaluate(() => window.commit(1))
  await page.waitForFunction((selector, n) => document.querySelector(selector)?.getAttribute('aria-label')?.includes(`of ${n}:`), {}, rail, count + 1)
  await page.evaluate(() => { window.lagPages = 'aroundSeq=' })
  await page.focus('.foxwarm-turn-rail-focus')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => window.lagging.length === 1, { timeout: 5000 })
  const around = await page.evaluate(() => window.requests.at(-1))
  assert.match(around, /aroundSeq=2401/, 'the jump asks for the last input')
  await page.evaluate(() => window.commit(1))
  await page.evaluate(() => window.releaseLag())
  await shown(page, 2401)
  await shown(page, 2402)
  assert.match(await page.$eval(SCROLLER, element => element.textContent), /Reply at 2402\./)
  await page.close()
})

test('the first page displays its original rows and a patch arriving during its delayed response', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1200, height: 900 })
  await page.goto(fixtureUrl + '/?short#lag=tail%3D1', { waitUntil: 'load' })
  await page.waitForFunction(() => window.lagging.length === 1, { timeout: 5000 })
  await page.evaluate(() => window.commit(1))
  await page.evaluate(() => window.releaseLag())
  await shown(page, 4)
  await shown(page, 5)
  const now = await loaded(page)
  assert.ok(now.whole && now.first === 1 && now.last === 5, JSON.stringify(now))
  assert.equal(await page.evaluate(() => window.requests.length), 1, 'the first response is kept without a second HTTP read')
  assert.equal(await page.evaluate(() => window.rawReads), 0)
  await page.close()
})
