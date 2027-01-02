import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Scrolling a long conversation with real wheel and touch input while the timeline changes under
// the reader: rows mount, Archive pages, images and streamed text arrive. Every painted frame
// records how far the row at the top of the view moved on screen; only the reader may move it.
// CHAT_SCROLL_PAGE=<file> writes the page for running the same scrolls in another browser.
const webui = new URL('..', import.meta.url).pathname
let browser, server, fixtureUrl

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the chat scroll browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { MarkdownContent } from './src/components/AssistantMarkdown'
    import Chat from './src/components/Chat'
    import { storeChatViewportState } from './src/chatViewportState'
    import { prepareChatHistory } from './src/preparedChatHistory'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { activityRow, appendConversationRows, conversationKey, conversationLatestPage, conversationResponse, conversationSuffix, conversationTail, createConversationStore, detailMessage, imageRow, textRow, userRow } from './test/conversationFixture.mjs'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    const params = new URLSearchParams(location.search)
    const view = params.get('view') || 'conversation', pageDelay = Number(params.get('page') || 150), live = params.has('live'), images = params.get('images') !== 'none'
    const LAST = 900, id = 'fixture/chat-scroll'
    // Rows from one line to several screens, with tool runs, code, images and a compacted start.
    const all = Array.from({ length: LAST }, (_, index) => {
      const seq = index + 1, turn = Math.floor(index / 6), __meta = { seq, timestamp: 1765000000000 + seq * 7000 }
      const image = { inlineDataRef: { blobId: 'image-' + seq, mimeType: 'image/png', apiPath: '/blobs/image-' + seq } }
      if (index % 6 === 0) return { role: 'user', parts: [{ text: 'Question ' + turn + '. ' + 'More detail. '.repeat(turn * 7 % 40) }], __meta }
      if (index % 6 === 1 || index % 6 === 3) return { role: 'model', parts: [{ thinking: 'Considering ' + turn }, { functionCall: { id: 'call-' + seq, name: 'exec', args: { command: 'check ' + turn } } }], __meta }
      if (index % 6 === 2 || index % 6 === 4) return { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-' + (seq - 1), name: 'exec', response: { output: ('Result ' + turn + '\\n').repeat(turn % 9 + 1) } } }, ...(images && turn % 3 === 1 ? [{ ...image, toolUseId: 'call-' + (seq - 1) }] : [])], __meta }
      return { role: 'model', parts: [{ text: 'Reply ' + turn + '.\\n\\n' + Array.from({ length: turn * 5 % 14 + 1 }, (_, line) => (line % 4 === 3 ? '\`\`\`js\\nconst value = ' + line + '\\nrun(value)\\n\`\`\`' : 'Paragraph ' + line + ' has some text to read. '.repeat(turn % 5 + 2))).join('\\n\\n') }, ...(images && turn % 2 ? [image] : [])], __meta }
    })
    const timestamp = seq => 1765000000000 + seq * 7000
    // Explicit display rows for the same turns: a question, one Activity of two calls and
    // their receipts, and the answer with its optional image.
    const displayRows = [], displayDetails = {}
    for (let turn = 0; turn < LAST / 6; turn++) {
      const base = turn * 6 + 1, userSeq = base, call1 = base + 1, tool1 = base + 2, call2 = base + 3, tool2 = base + 4, reply = base + 5
      displayRows.push(userRow(userSeq, timestamp(userSeq), all[userSeq - 1].parts[0].text))
      displayRows.push(activityRow({ seq: call1, lastSeq: reply, timestamp: timestamp(call1),
        activity: { called: 2, created: 0, sent: 0, received: 0, detailCount: 4, pendingRequests: 0, missingRequests: 0, usage: null } }))
      displayDetails[conversationKey(call1, 0, 'activity')] = [
        detailMessage(call1, timestamp(call1), 'model', all[call1 - 1].parts),
        detailMessage(tool1, timestamp(tool1), 'tool', all[tool1 - 1].parts),
        detailMessage(call2, timestamp(call2), 'model', all[call2 - 1].parts),
        detailMessage(tool2, timestamp(tool2), 'tool', all[tool2 - 1].parts),
      ]
      const replyParts = all[reply - 1].parts
      displayRows.push(textRow(reply, timestamp(reply), 0, replyParts[0]))
      if (replyParts.length > 1) displayRows.push(imageRow(reply, timestamp(reply), 1, replyParts[1]))
    }
    window.conversation = createConversationStore(displayRows, { details: displayDetails, version: 1, latestSeq: LAST })
    const card = { role: 'model', parts: [{ text: '[CTX-BLOCK B#1] ' + 'Summary of the start. '.repeat(20) }], __meta: { timestamp: 1765000000000, contextBlock: { id: 1, level: 1, sourceKind: 'message', sourceStart: 1, sourceEnd: 300, rawStartSeq: 1, rawEndSeq: 300 } } }
    const active = [card, ...all.slice(300)]
    if (params.has('dense')) {
      // Ten consecutive calls per turn leave fewer than 500px above the
      // viewport at the end of the newest hundred source messages.
      for (let i = 306; i < LAST; i++) {
        const n = (i - 306) % 22
        const source = n === 0 ? 0 : n === 21 ? 5 : n % 2 ? 1 : 2
        const parts = structuredClone(all[source].parts)
        if (n === 21) parts[0].text = 'Done.'
        if (source === 1) parts[1].functionCall.id = 'dense-' + i
        if (source === 2) parts[0].functionResponse.tool_use_id = 'dense-' + (i - 1)
        active[i - 299] = { ...all[source], parts, __meta: all[i].__meta }
      }
    }
    const acp = params.has('acp')
    if (params.has('restore')) storeChatViewportState(id, { kind: 'anchor', messageKey: 'seq-local-601', offsetPx: -5 }, acp ? 'continuous' : 'active')
    const session = { id, busy: live, runtimeState: { state: live ? 'streaming' : 'idle', busy: live, queueLength: 0 }, queueLength: 0, messageCount: active.length, latestMessageSeq: LAST, historyVersion: 1 }
    const tail = () => conversationTail({ ...session }, { isEmpty: all.length === 0, latestUserInputAt: all.findLast(message => message.role === 'user')?.__meta.timestamp ?? null })
    const turns = all.filter(message => message.role === 'user').map(message => ({ seq: message.__meta.seq, timestamp: message.__meta.timestamp, kind: 'user', preview: 'Question' }))
    window.observeScrollWrites = scroller => {
      const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
      const writes = []
      Object.defineProperty(scroller, 'scrollTop', { get: native.get, set(y) { writes.push(y); native.set.call(this, y) } })
      for (const name of ['scrollBy', 'scrollTo']) {
        const original = scroller[name].bind(scroller)
        scroller[name] = (...args) => { writes.push(name); original(...args) }
      }
      return { writes, input: y => native.set.call(scroller, y) }
    }
    window.pages = 0; window.rawReads = 0; window.tailReads = 0; window.conversationQueries = []
    window.fetch = async input => {
      const url = new URL(String(input), location.href)
      if (url.pathname.endsWith('/history/turns')) return Response.json({ turns, latestSeq: LAST, hasEarlier: false })
      if (url.pathname.endsWith('/history/conversation/details')) return conversationResponse(url, window.conversation)
      if (url.pathname.endsWith('/history/conversation')) {
        window.conversationQueries.push(url.search)
        if (url.searchParams.get('tail') === '1') window.tailReads += 1
        if (url.searchParams.has('before')) { window.pages += 1; await new Promise(resolve => setTimeout(resolve, pageDelay)) }
        return conversationResponse(url, window.conversation, tail)
      }
      if (url.pathname.endsWith('/history/continuous') && acp) {
        await new Promise(resolve => (window.release ??= []).push(resolve))
        const before = Number(url.searchParams.get('beforeSeq'))
        const start = before ? before - 101 : Number(url.searchParams.get('afterSeq'))
        return Response.json({ messages: all.slice(start, start + 100), firstSeq: start + 1, lastSeq: start + 100, latestSeq: LAST, historyVersion: 1, hasMore: true })
      }
      if (url.pathname.endsWith('/history')) {
        window.rawReads += 1
        if (params.has('restore') || params.has('slow')) {
          const prefix = url.searchParams.has('prefixLength')
          if (prefix || params.has('slow')) await new Promise(resolve => (window.release ??= []).push(resolve))
          return Response.json({ session, messages: prefix ? active.slice(0, -100) : active.slice(-100), historyVersion: 1, latestSeq: LAST, nextMessageSeq: LAST + 1, windowedHistory: acp, hasEarlier: true, prefixLength: acp ? 0 : active.length - 100 })
        }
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
      send(raw) { const payload = JSON.parse(raw); if (payload.type !== 'set-subscriptions') return; queueMicrotask(() => {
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
        if (live && !window.streaming) this.stream()
      }) }
      streamEvent(payload) {
        if (this.conversation) this.emit({ ...payload, projection: this.conversation.projection })
        if (this.technical) this.emit(payload)
      }
      // An answer in steps: text streams, becomes a message, and a call and its result follow.
      stream() {
        let step = 0, sequence = 0, text = ''
        const commit = message => {
          const seq = all.length + 1, time = timestamp(seq)
          const row = { ...message, __meta: { seq, timestamp: time } }
          all.push(row); active.push(row)
          session.messageCount = active.length; session.latestMessageSeq = all.length
          // Explicit display rows for the committed message: an answer, then its Activity.
          const textPart = row.parts.findIndex(part => part.text)
          if (row.role === 'model' && textPart >= 0) {
            const callIndex = row.parts.findIndex(part => part.functionCall)
            const added = [textRow(seq, time, textPart, row.parts[textPart])]
            if (callIndex >= 0) {
              const activityKey = conversationKey(seq, callIndex, 'activity')
              added.push(activityRow({ seq, lastSeq: seq, timestamp: time, partIndex: callIndex,
                activity: { called: 1, created: 0, sent: 0, received: 0, detailCount: 1, pendingRequests: 0, missingRequests: 0, usage: null } }))
              window.conversation.details[activityKey] = [detailMessage(seq, time, 'model', [row.parts[callIndex]])]
              window.liveActivityKey = activityKey
            }
            appendConversationRows(window.conversation, added)
          } else if (row.role === 'tool' && window.liveActivityKey) {
            const activity = window.conversation.rows.find(item => item.key === window.liveActivityKey)
            if (activity) {
              activity.lastSeq = seq
              activity.activity.detailCount = (activity.activity.detailCount || 0) + 1
              window.conversation.details[window.liveActivityKey].push(detailMessage(seq, time, 'tool', row.parts))
            }
          }
          window.conversation.latestSeq = Math.max(window.conversation.latestSeq, seq)
          if (this.conversation && this.feed) {
            const page = conversationLatestPage(window.conversation)
            const suffix = conversationSuffix(this.feed.rows, page.rows)
            this.emit({ type: 'conversation-patch', sessionId: id, projection: this.feed.projection, state: { ...session },
              baseSeq: this.feed.latest, latestSeq: all.length, historyVersion: window.conversation.version,
              tail: tail(), ...suffix, hasEarlier: page.hasEarlier })
            this.feed.latest = all.length
            this.feed.version = window.conversation.version
            this.feed.rows = page.rows
          }
          if (this.technical) {
            this.emit({ type: 'session-state', sessionId: id, session: { ...session } })
            this.emit({ type: 'message', sessionId: id, message: row })
          }
        }
        window.streaming = setInterval(() => {
          sequence += 1
          if (sequence < 25) {
            text += 'Streaming part ' + sequence + ' with a few words. ' + (sequence % 5 ? '' : '\\n\\n')
            this.streamEvent({ type: 'model-stream-snapshot', sessionId: id, draft: { streamId: 'live-' + step, iteration: step, sequence, startedAt: Date.now(), llmRequestId: 'r' + step, reasoning: '', text, toolCalls: [] } })
          } else if (sequence === 25) commit({ role: 'model', parts: [{ text }, { functionCall: { id: 'live-' + step, name: 'exec', args: { command: 'live ' + step } } }] })
          else if (sequence === 30) commit({ role: 'tool', parts: [{ functionResponse: { tool_use_id: 'live-' + step, name: 'exec', response: { output: 'Done\\n'.repeat(step % 6 + 1) } } }] })
          else if (sequence === 33) { step += 1; sequence = 0; text = '' }
        }, 50)
      }
    }
    window.WebSocket = Socket
    // Positions as painted: the last ResizeObserver of a frame runs after the timeline's own.
    window.ready = async () => {
      const scroller = () => document.querySelector('.foxwarm-chat-messages')
      while (!scroller()?.querySelector('[data-chat-message-anchor-key="seq-local-900"]') || scroller().scrollHeight - scroller().scrollTop - scroller().clientHeight > 1) await new Promise(done => setTimeout(done, 50))
      const probe = document.createElement('i')
      probe.style.cssText = 'position:fixed;width:1px;height:1px'
      document.body.append(probe)
      let held = null
      window.samples = []
      const sample = () => {
        const view = scroller().getBoundingClientRect(), rows = [...scroller().querySelectorAll('[data-chat-timeline="committed"] [data-chat-message-anchor-key]')]
        if (held) {
          const row = held.row.isConnected ? held.row : rows.find(row => row.dataset.chatMessageAnchorKey === held.key)
          // An image that loads in view pushes the text below it down; that isn't a jump.
          const grown = held.images.reduce((sum, { image, height }) => sum + (image.isConnected ? image.getBoundingClientRect().height - height : 0), 0)
          const at = performance.now(), moved = row ? row.getBoundingClientRect().top - view.top - held.top - grown : null
          // Safari reports the position from before a large write once more during momentum.
          if (Math.abs(moved) > 2000 && (held.late = (held.late || 0) + 1) < 20) { window.late = (window.late || 0) + 1; return }
          window.samples.push({ ms: Math.round(at - held.at), key: held.key, moved })
        }
        const row = rows.find(row => { const { top } = row.getBoundingClientRect(); return top >= view.top && top < view.bottom }) || rows.findLast(row => row.getBoundingClientRect().top < view.bottom)
        if (!row) { held = null; return }
        const { top } = row.getBoundingClientRect()
        const images = [...scroller().querySelectorAll('img')].map(image => ({ image, rect: image.getBoundingClientRect() })).filter(({ rect }) => rect.top >= view.top && rect.top < top).map(({ image, rect }) => ({ image, height: rect.height }))
        held = { row, key: row.dataset.chatMessageAnchorKey, top: top - view.top, images, at: performance.now() }
      }
      const frame = () => { new ResizeObserver((_, observer) => { observer.disconnect(); sample() }).observe(probe); requestAnimationFrame(frame) }
      requestAnimationFrame(frame)
    }
    // What the reader saw since the last call: the distance, and frames that moved more than
    // \`limit\` or against the scroll. Text moving down is positive.
    window.collect = (direction, limit) => {
      const samples = window.samples.splice(0)
      const late = window.late || 0
      window.late = 0
      return { late, frames: samples.length, travel: Math.round(samples.reduce((sum, { moved }) => sum + (moved || 0), 0)),
        jumps: samples.filter(({ moved }) => moved === null || Math.abs(moved) > limit || moved * direction < -2).map(item => ({ ...item, moved: item.moved && Math.round(item.moved) })) }
    }
    // WebKit can clamp the scroller to the height without the growing paragraph when
    // another text node (the work clock) changed earlier in the same commit.
    const root = createRoot(document.getElementById('root'))
    if (params.has('clock')) {
      const render = second => flushSync(() => root.render(
        <div id="reader" style={{ containerType: 'size', height: 540, overflow: 'auto', overflowAnchor: 'none' }}>
          <div style={{ height: 1500 }}>Worked for {second}s</div>
          <MarkdownContent streaming text={'First block.\\n\\n' + 'A long reply. '.repeat(600) + second} />
        </div>
      ))
      render(1)
      window.advanceClock = () => {
        const reader = document.getElementById('reader')
        const first = reader.querySelector('p')
        reader.scrollTop = reader.scrollHeight - reader.clientHeight - 100
        const before = reader.scrollTop
        render(2)
        return { before, after: reader.scrollTop, kept: first === reader.querySelector('p'), updated: reader.textContent.trimEnd().endsWith('2') }
      }
    } else {
      window.show = view => root.render(<Chat historyMode={view === 'conversation' ? 'continuous' : 'active'} sessionId={id} canonicalSessionId={id} sessionDisplayName="Chat scroll fixture" timelineView={view} />)
      if (params.has('restore')) prepareChatHistory(id, new AbortController().signal).then(() => window.show(view))
      else window.show(view)
    }
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-scroll-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  // Without the browser's scroll anchoring, as in Safari before 27.
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}.foxwarm-chat-messages{overflow-anchor:none!important}</style></head><body><div id="root"></div><script>localStorage.clear()</script><script>${bundle.outputFiles[0].text}</script></body></html>`
  if (process.env.CHAT_SCROLL_PAGE) await writeFile(process.env.CHAT_SCROLL_PAGE, html)
  server = createServer((request, response) => {
    const image = /\/blobs\/image-(\d+)/.exec(request.url)
    if (image) {
      const seq = Number(image[1])
      setTimeout(() => {
        response.writeHead(200, { 'Content-Type': 'image/svg+xml' })
        response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="${120 + seq % 80}"><rect width="100%" height="100%" fill="teal"/></svg>`)
      }, 30 + seq % 7 * 40)
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

const pause = ms => new Promise(done => setTimeout(done, ms))

/** Swipes of up to 500px, each let go at full speed. */
async function swipe(client, distance) {
  for (let left = Math.abs(distance); left > 0; left -= 500) {
    const length = Math.min(left, 500), from = distance > 0 ? 180 : 700, steps = Math.ceil(length / 40)
    const point = y => [{ x: 180, y, id: 1 }]
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from) })
    for (let step = 1; step <= steps; step += 1) {
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(from + Math.sign(distance) * length * step / steps) })
      await pause(14)
    }
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await pause(250)
  }
}
async function wheel(client, distance) {
  for (let left = Math.abs(distance); left > 0; left -= 120) {
    await client.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 500, y: 400, deltaX: 0, deltaY: -Math.sign(distance) * 120 })
    await pause(40)
  }
}

for (const [view, input] of [['conversation', 'wheel'], ['conversation', 'touch'], ['grouped', 'wheel'], ['detailed', 'wheel']]) {
  test(`nothing but the reader moves the text while a reply streams (${view}, ${input})`, async () => {
    const page = await browser.newPage()
    const touch = input === 'touch'
    await page.setViewport(touch ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1200, height: 900 })
    await page.goto(`${fixtureUrl}/?live&view=${view}`, { waitUntil: 'load' })
    await page.evaluate(() => window.ready())
    const tails = await page.evaluate(() => window.tailReads)
    const client = await page.createCDPSession()
    if (!touch) await page.mouse.move(500, 400)
    // The end follows the reply until the reader leaves it.
    await (touch ? swipe : wheel)(client, 360)
    await pause(400)
    await page.evaluate(() => window.collect(1, 0))
    // Up through several pages, back, and turning around.
    for (const distance of touch ? [2400, 4800, -2400, 1200, -960] : [2400, 9600, -2400, 4800, -4800, 1200, -960, 1200, -960]) {
      await (touch ? swipe : wheel)(client, distance)
      await pause(400)
      // Two wheel steps can land in one frame.
      const { travel, jumps } = await page.evaluate((direction, limit) => window.collect(direction, limit), Math.sign(distance), 245)
      assert.deepEqual(jumps, [], `scrolling ${distance}`)
      if (!touch) assert.ok(Math.abs(travel - distance) <= 4, `the wheel asked for ${distance} and the text moved ${travel}`)
    }
    if (view === 'conversation') {
      assert.equal(await page.evaluate(() => window.rawReads), 0, 'Conversation does not read raw history')
      assert.equal(await page.evaluate(() => window.tailReads), tails, 'committed messages arrive without another tail read')
      if (!touch) assert.ok(await page.evaluate(() => window.pages) > 0, 'older pages arrived meanwhile')
    } else {
      assert.ok(await page.evaluate(() => window.rawReads) > 0, 'a technical view reads raw history')
    }
    await page.close()
  })
}

test('a work clock tick and a growing Markdown paragraph keep the reader inside the reply', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?clock`)
  const { before, after, kept, updated } = await page.evaluate(() => window.advanceClock())
  assert.ok(before > 1500 && kept && updated)
  assert.equal(after, before)
  await page.close()
})

async function slowDrag() {
  await window.ready()
  const s = document.querySelector('.foxwarm-chat-messages')
  const detached = () => !!document.querySelector('[data-chat-scroll-button="bottom"]')
  const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
  const frame = () => new Promise(requestAnimationFrame)
  touch('touchstart', 200)
  for (const y of [201, 200, 202, 201, 200, 202, 200]) {
    touch('touchmove', y)
    await frame()
  }
  const jitter = detached()
  for (let i = 1; i <= 24; i++) {
    touch('touchmove', 200 + i * 2)
    s.scrollTop -= 2
    await frame()
  }
  touch('touchend')
  await frame()
  const top = s.scrollTop, height = s.scrollHeight
  const deadline = performance.now() + 2500
  while (s.scrollHeight <= height && performance.now() < deadline) await frame()
  await frame()
  return { jitter, detached: detached(), grew: s.scrollHeight > height, drift: s.scrollTop - top, gap: s.scrollHeight - s.clientHeight - s.scrollTop }
}

test('a slow touch drag leaves a streaming tail while small finger jitter keeps following', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?live&images=none`)
  const result = await page.evaluate(slowDrag)
  assert.equal(result.jitter, false)
  assert.equal(result.detached, true)
  assert.ok(result.grew && result.gap >= 40 && Math.abs(result.drift) <= 1, JSON.stringify(result))
  await page.close()
})

test('on a phone the scroll-to-top button shows only while the reader heads up', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?images=none&view=conversation`)
  await page.evaluate(() => window.ready())
  const client = await page.createCDPSession(), shown = () => page.evaluate(() => !!document.querySelector('[data-chat-scroll-button="top"]'))
  assert.equal(await shown(), false)
  await swipe(client, 480)
  assert.equal(await shown(), true)
  await page.waitForFunction(() => !document.querySelector('[data-chat-scroll-button="top"]'), { timeout: 5000 })
  await swipe(client, -240)
  assert.equal(await shown(), false)
  await page.close()
})

const firstMounted = page => page.evaluate(() => { const first = document.querySelector('[data-chat-message-anchor-key^="seq-"]'); return first ? Number(first.dataset.chatMessageAnchorKey.split('-').at(-1)) : 0 })

test('a grouped fling past the known beginning keeps the first block in view without scroll writes', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?dense&images=none&view=grouped`)
  await page.evaluate(() => window.ready())
  const scroller = '.foxwarm-chat-messages'
  const first = '[data-chat-message-anchor-key^="ctx-block-"]'
  await page.$eval(scroller, s => {
    window.touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    window.touch('touchstart', 100)
    window.touch('touchmove', 300)
    s.scrollTop = parseFloat(s.querySelector('.foxwarm-chat-messages-content').style.paddingTop) - 12000
  })
  await page.waitForSelector(first, { timeout: 5000 })
  const result = await page.$eval(scroller, async (s, first) => {
    const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    const writes = []
    Object.defineProperty(s, 'scrollTop', { get: native.get, set(value) { writes.push(value); native.set.call(s, value) } })
    const block = s.querySelector(first)
    const offset = () => block.getBoundingClientRect().top - s.getBoundingClientRect().top
    window.touch('touchend')
    const start = s.scrollTop
    let gap = 0
    for (let i = 1; i <= 30; i++) {
      native.set.call(s, start - i * 100)
      await new Promise(requestAnimationFrame)
      gap = Math.max(gap, offset())
    }
    const before = offset()
    native.set.call(s, s.scrollTop + 80)
    await new Promise(requestAnimationFrame)
    return { gap, reversed: before - offset(), writes }
  }, first)
  assert.deepEqual(result.writes, [])
  assert.ok(result.gap < 240, JSON.stringify(result))
  assert.ok(Math.abs(result.reversed - 80) <= 1, JSON.stringify(result))
  await page.close()
})

test('a tool-dense grouped opening follows the next question and reply without a scroll gesture', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1300, height: 800 })
  await page.goto(`${fixtureUrl}/?dense&images=none&view=grouped`)
  await page.evaluate(() => window.ready())
  await pause(350)
  assert.equal(await page.$('[data-chat-scroll-button="bottom"]'), null)
  await page.evaluate(() => {
    for (const [seq, role, text] of [[901, 'user', 'Another question'], [902, 'model', 'Here is the next reply. '.repeat(60)]]) {
      window.socket.emit({ type: 'message', sessionId: 'fixture/chat-scroll', message: { role, parts: [{ text }], __meta: { seq, timestamp: Date.now() } } })
    }
  })
  const reply = '[data-chat-message-anchor-key="seq-local-902"]'
  await page.waitForSelector(reply, { timeout: 4000 })
  await pause(250)
  assert.ok(await page.$eval(reply, row => {
    const s = row.closest('.foxwarm-chat-messages')
    return s.scrollHeight - s.scrollTop - s.clientHeight <= 1 && row.getBoundingClientRect().bottom <= document.querySelector('.foxwarm-chat-composer').getBoundingClientRect().top
  }))
  await page.close()
})

for (const acp of [true, false]) test(`a ${acp ? 'windowed ACP' : 'local'} reader waits for the saved row outside the opening tail`, async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1100, height: 800 })
  await page.goto(`${fixtureUrl}/?restore&images=none&view=grouped${acp ? '&acp' : ''}`)
  await page.waitForFunction(n => window.release?.length === n, { timeout: 5000 }, acp ? 2 : 1)
  await pause(250)
  if (acp) assert.ok(await page.$eval('[data-continuous-history]', header => {
    const s = header.closest('.foxwarm-chat-messages').getBoundingClientRect(), r = header.getBoundingClientRect()
    return header.textContent.includes('Loading') && r.bottom > s.top && r.top < s.bottom
  }), 'the loading message is in the viewport while the saved page is in flight')
  await page.evaluate(() => window.release.forEach(resolve => resolve()))
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-chat-message-anchor-key="seq-local-601"]')
    return row && Math.abs(row.getBoundingClientRect().top - row.closest('.foxwarm-chat-messages').getBoundingClientRect().top + 5) <= 1
  }, { timeout: 5000 })
  await page.close()
})

test('switching to a slow local view shows loading through both the tail and prefix requests', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1100, height: 800 })
  await page.goto(`${fixtureUrl}/?slow&images=none&view=conversation`)
  await page.evaluate(() => window.ready())
  const question = '[data-chat-message-anchor-key="seq-local-757"]'
  await page.waitForFunction(selector => {
    const s = document.querySelector('.foxwarm-chat-messages'), row = s.querySelector(selector)
    const deltaY = row ? row.getBoundingClientRect().top - s.getBoundingClientRect().top + 5 : -600
    if (Math.abs(deltaY) <= 1) return true
    s.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }))
    s.scrollTop += deltaY
    return false
  }, { polling: 60, timeout: 8000 }, question)
  await pause(300)
  const offset = () => page.$eval(question, row => row.getBoundingClientRect().top - row.closest('.foxwarm-chat-messages').getBoundingClientRect().top)
  const before = await offset()
  await page.evaluate(() => window.show('grouped'))
  await page.waitForFunction(() => window.release?.length === 1)
  const indicator = '[data-local-history-loading]'
  assert.equal(await page.$(indicator), null)
  await page.waitForSelector(indicator, { timeout: 3000 })
  for (let request = 1; request <= 2; request++) {
    await page.waitForFunction(count => window.release.length === count, {}, request)
    if (request === 2) await page.waitForSelector('[data-chat-message-anchor-key="seq-local-900"]')
    assert.ok(await page.$eval(indicator, el => {
      const view = document.querySelector('.foxwarm-chat-messages').getBoundingClientRect(), box = el.getBoundingClientRect()
      return el.textContent.includes('Loading') && box.top >= view.top && box.bottom <= view.bottom
    }))
    await page.evaluate(index => window.release[index](), request - 1)
  }
  await page.waitForSelector(indicator, { hidden: true, timeout: 5000 })
  await page.waitForSelector(question, { timeout: 5000 })
  const after = await offset()
  assert.ok(Math.abs(after - before) <= 2, JSON.stringify({ before, after }))
  await page.close()
})

test('switching from an expanded Activity anchors the visible detail rather than the start of the Activity', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1100, height: 800 })
  await page.goto(`${fixtureUrl}/?images=none&view=conversation`)
  await page.evaluate(() => window.ready())
  const activity = '[data-chat-message-anchor-key="seq-local-878"]'
  await page.$eval(activity, row => {
    const s = row.closest('.foxwarm-chat-messages')
    s.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }))
    s.scrollTop += row.getBoundingClientRect().top - s.getBoundingClientRect().top - 80
  })
  await pause(350)
  await page.$eval(`${activity} [data-activity-toggle="top"]`, button => button.click())
  const detail = `${activity} [data-detail-seq="880"]`
  await page.waitForSelector(detail, { timeout: 4000 })
  await pause(350)
  await page.$eval(detail, row => {
    const s = row.closest('.foxwarm-chat-messages')
    s.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true }))
    s.scrollTop += row.getBoundingClientRect().top - s.getBoundingClientRect().top + 5
  })
  await pause(350)
  const offset = selector => page.$eval(selector, row => row.getBoundingClientRect().top - row.closest('.foxwarm-chat-messages').getBoundingClientRect().top)
  const before = await offset(detail)
  assert.ok(Math.abs(before + 5) < 2, `detail at ${before}`)
  await page.evaluate(() => window.show('detailed'))
  const raw = '[data-chat-message-anchor-key="seq-local-880"]'
  await page.waitForSelector(raw, { timeout: 4000 })
  await pause(350)
  const after = await offset(raw)
  assert.ok(Math.abs(before - after) <= 2, JSON.stringify({ before, after }))
  await page.close()
})

test('switching technical views retains the question the reader is on', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1100, height: 800 })
  await page.goto(`${fixtureUrl}/?images=none&view=grouped`)
  await page.evaluate(() => window.ready())
  await page.mouse.move(500, 400)
  for (let i = 0; i < 18; i++) {
    await page.mouse.wheel({ deltaY: -900 })
    await pause(70)
  }
  await pause(500)
  const question = await page.$eval('.foxwarm-chat-messages', s => [...s.querySelectorAll('[data-chat-message-anchor-key]')].find(row => row.textContent.includes('Question') && row.getBoundingClientRect().top > s.getBoundingClientRect().top)?.dataset.chatMessageAnchorKey)
  assert.ok(Number(question?.split('-').at(-1)) < 800, `reached ${question}`)
  const position = () => page.$eval(`[data-chat-message-anchor-key="${question}"]`, row => row.getBoundingClientRect().top - row.closest('.foxwarm-chat-messages').getBoundingClientRect().top)
  await page.$eval('.foxwarm-chat-messages', (s, key) => {
    s.scrollTop += s.querySelector(`[data-chat-message-anchor-key="${key}"]`).getBoundingClientRect().top - s.getBoundingClientRect().top + 4
  }, question)
  await pause(300)
  const before = await position()
  assert.ok(Math.abs(before + 4) <= 2, `question starts at ${before}`)
  for (const view of ['detailed', 'grouped']) {
    await page.evaluate(view => window.show(view), view)
    await page.waitForFunction(grouped => !!document.querySelector('[data-tool-group]') === grouped, {}, view === 'grouped')
    await pause(300)
    const after = await position()
    assert.ok(Math.abs(after - before) <= 2, `${view}: question moved from ${before} to ${after}`)
  }
  await page.close()
})

for (const view of ['grouped', 'detailed']) test(`${view} measures a card above the reader without painting its temporary height`, async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1100, height: 800 })
  await page.goto(`${fixtureUrl}/?images=none&view=${view}`)
  await page.evaluate(() => window.ready())
  const drift = await page.evaluate(async view => {
    const s = document.querySelector('.foxwarm-chat-messages')
    const frame = () => new Promise(requestAnimationFrame)
    s.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }))
    s.scrollTop -= 300
    for (let i = 0; i < 5; i++) await frame()
    const top = s.getBoundingClientRect().top
    const row = [...s.querySelectorAll('[data-chat-message-anchor-key]')].find(e => e.getBoundingClientRect().bottom > top)
    const card = [...s.querySelectorAll(view === 'grouped' ? '.foxwarm-tool-group-header' : '.foxwarm-tool-header-toggle')].filter(e => e.getBoundingClientRect().bottom < top).at(-1)
    const y = row.getBoundingClientRect().top
    let max = 0
    for (let press = 0; press < 2; press++) {
      card.click()
      const deadline = performance.now() + 440
      while (performance.now() < deadline) {
        // Sample after Chat's resize observer, at the position that paints.
        await new Promise(resolve => requestAnimationFrame(() => {
          new ResizeObserver((_, observer) => {
            observer.disconnect()
            max = Math.max(max, Math.abs(row.getBoundingClientRect().top - y))
            resolve()
          }).observe(s)
        }))
      }
    }
    return max
  }, view)
  assert.ok(drift <= 2, `the row moved ${drift}px`)
  await page.close()
})

test('dragging the desktop scrollbar past the mounted rows reaches the start of the active context', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1300, height: 900 })
  await page.goto(`${fixtureUrl}/?images=none&view=detailed`)
  await page.evaluate(() => window.ready())
  await page.$eval('.foxwarm-chat-messages', s => {
    s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    s.scrollTop = 0
  })
  await page.waitForFunction(() => {
    const loading = document.querySelector('[data-local-history]:not([hidden])')
    return loading && Math.abs(loading.getBoundingClientRect().top - document.querySelector('.foxwarm-chat-messages').getBoundingClientRect().top) < 100
  }, { timeout: 4000 })
  await page.waitForSelector('[data-chat-message-anchor-key^="ctx-block-"]', { timeout: 8000 })
  await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup')))
  await page.waitForFunction(() => {
    const s = document.querySelector('.foxwarm-chat-messages')
    const top = s.querySelector('[data-chat-message-anchor-key^="ctx-block-"]').getBoundingClientRect().top - s.getBoundingClientRect().top
    return top >= 0 && top < 180
  }, { timeout: 4000 })
  await page.close()
})

// The compositor continues in its own coordinates across page insertion and a long task.
// Use the native setter for those samples and intercept all application writes.
for (const view of ['conversation', 'grouped', 'detailed']) test(`${view} keeps the reader during absolute touch momentum and an earlier page`, async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?images=none&page=60&view=${view}`)
  await page.evaluate(() => window.ready())
  const first = await firstMounted(page)
  const result = await page.evaluate(async momentum => {
    const scroller = document.querySelector('.foxwarm-chat-messages')
    const touch = (type, y) => scroller.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: y }] }))
    const { writes, input } = window.observeScrollWrites(scroller)
    touch('touchstart', 100)
    touch('touchmove', 150)
    const origin = parseFloat(getComputedStyle(scroller.querySelector('.foxwarm-chat-messages-content')).paddingTop)
    input(origin + 80)
    const top = scroller.getBoundingClientRect().top
    const reading = [...scroller.querySelectorAll('[data-chat-message-anchor-key]')].find(row => row.getBoundingClientRect().bottom > top)
    window.reading = { row: reading, y: reading.getBoundingClientRect().top + 80 }
    for (let step = 1; step <= 16; step++) {
      if (!momentum) touch('touchmove', 150 + step * 5)
      else if (step === 1) scroller.dispatchEvent(new Event('touchend', { bubbles: true }))
      else if (step === 5) {
        // A busy main thread can delay the next native scroll beyond the idle time.
        const until = performance.now() + 220
        while (performance.now() < until) {}
      }
      input(origin + 80 - step * 5)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return { writes, pages: window.pages }
  }, view !== 'conversation')
  assert.deepEqual(result.writes, [])
  if (view === 'conversation') assert.equal(result.pages, 1, 'one page requested during motion')
  await page.waitForFunction(before => Number(document.querySelector('[data-chat-message-anchor-key^="seq-"]')?.dataset.chatMessageAnchorKey.split('-').at(-1)) < before, {}, first)
  const offset = await page.evaluate(() => window.reading.row.isConnected ? window.reading.row.getBoundingClientRect().top - window.reading.y : Infinity)
  assert.ok(Math.abs(offset) <= 2, `the row moved ${offset}px`)
  await page.close()
})

for (const rewrite of [false, true]) test(rewrite ? 'a rewrite while a page waits rechecks the top edge' : 'a bounce at the top does not postpone the earlier page until the next swipe', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?images=none&page=60`)
  await page.evaluate(() => window.ready())
  const before = await firstMounted(page)
  await page.evaluate(async rewrite => {
    const s = document.querySelector('.foxwarm-chat-messages')
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    touch('touchstart', 100)
    touch('touchmove', 150)
    const origin = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop)
    s.scrollTop = origin + 90
    for (let i = 1; i <= 20; i++) {
      touch('touchmove', 150 + i * 5)
      s.scrollTop = origin + Math.max(0, 90 - i * 5)
      if (rewrite && i === 10) {
        const id = 'fixture/chat-scroll'
        window.conversation.version = 2
        window.socket.emit({ type: 'session-state', sessionId: id, session: { id, busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: 601, latestMessageSeq: 900, historyVersion: 2 } })
      }
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    touch('touchend')
    if (!rewrite) {
      // A one-pixel bounce keeps issuing scroll events after the finger lifts.
      const end = performance.now() + 500
      while (performance.now() < end && s.scrollTop <= origin + 1) {
        s.scrollTop = s.scrollTop === origin ? origin + 1 : origin
        await new Promise(requestAnimationFrame)
      }
    }
  }, rewrite)
  if (rewrite) await page.waitForFunction(first => Number(document.querySelector('[data-chat-message-anchor-key^="seq-"]').dataset.chatMessageAnchorKey.split('-').at(-1)) < first, { timeout: 2500 }, before)
  assert.ok(await firstMounted(page) < before)
  if (!rewrite) assert.equal(await page.evaluate(() => window.pages), 1)
  await page.close()
})

test('an earlier page and image growth use the existing range even with a finger down', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?images=none&page=100`)
  await page.evaluate(() => window.ready())
  const result = await page.evaluate(async () => {
    const s = document.querySelector('.foxwarm-chat-messages'), list = s.querySelector('.foxwarm-chat-timeline')
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: y }] }))
    touch('touchstart', 100)
    touch('touchmove', 150)
    s.scrollTop += list.getBoundingClientRect().top - s.getBoundingClientRect().top + 360
    const top = s.getBoundingClientRect().top
    const row = [...list.querySelectorAll('[data-chat-message-anchor-key]')].find(e => e.getBoundingClientRect().bottom > top)
    const snapshot = () => [s.scrollTop, s.scrollHeight, row.getBoundingClientRect().top]
    const before = snapshot(), first = list.firstElementChild
    const { writes } = window.observeScrollWrites(s)
    const frame = () => new Promise(requestAnimationFrame)
    const end = performance.now() + 3000
    while (list.firstElementChild === first && performance.now() < end) await frame()
    const page = snapshot()
    list.style.paddingTop = '1800px'
    for (let i = 0; i < 5; i++) await frame()
    return { before, page, grown: snapshot(), writes, inserted: first !== list.firstElementChild && row.isConnected }
  })
  assert.ok(result.inserted)
  assert.deepEqual(result.writes, [])
  assert.deepEqual(result.page, result.before)
  assert.deepEqual(result.grown, result.before)
  await page.close()
})

for (const distance of [35, 600]) test(`growth during a grouped fling preserves all ${distance}px of movement without scroll corrections`, async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?images=none&view=grouped`)
  await page.evaluate(() => window.ready())
  const result = await page.evaluate(async distance => {
    const scroller = document.querySelector('.foxwarm-chat-messages')
    const frame = () => new Promise(requestAnimationFrame)
    const touch = (type, y) => scroller.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: y }] }))
    touch('touchstart', 200)
    touch('touchmove', 290)
    scroller.scrollTop -= 90
    await frame()
    const before = scroller.scrollTop
    const row = [...scroller.querySelectorAll('[data-chat-message-anchor-key]')].find(element => element.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top)
    const y = row.getBoundingClientRect().top
    touch('touchend', 0)
    const { writes, input } = window.observeScrollWrites(scroller)
    scroller.querySelector('.foxwarm-chat-timeline').style.paddingTop = '1800px'
    await frame()
    input(before - distance)
    for (let i = 0; i < 6; i++) await frame()
    return { writes, moved: row.getBoundingClientRect().top - y }
  }, distance)
  assert.deepEqual(result.writes, [])
  assert.ok(Math.abs(result.moved - distance) <= 1, `the row moved ${result.moved}px`)
  await page.close()
})

// Reaching the top again right after rows landed above: the position is then nearer to where it
// was before they did than to where they put it, and no scroll event follows at the top.
for (const [name, toTop] of [
  ['Home', page => page.keyboard.press('Home')],
  ['one large wheel step', page => page.mouse.wheel({ deltaY: -60000 })],
  ['a swipe', async (page, client) => {
    const touch = (type, y) => client.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: 180, y, id: 1 }] })
    for (let step = 0; step < 60 && await page.$eval('.foxwarm-chat-messages', element => element.scrollTop) > 0; step += 1) {
      await touch('touchStart', 150)
      for (let y = 350; y <= 750; y += 200) await touch('touchMove', y)
      await touch('touchEnd')
    }
  }],
]) test(`${name} keeps loading older messages as soon as the last ones landed`, async () => {
  const page = await browser.newPage()
  const touch = name === 'a swipe'
  await page.setViewport(touch ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1200, height: 900 })
  await page.goto(`${fixtureUrl}/?images=none&page=50`, { waitUntil: 'load' })
  await page.evaluate(() => window.ready())
  assert.equal(await page.evaluate(() => window.rawReads), 0, 'Conversation does not read raw history')
  assert.ok((await page.evaluate(() => window.conversationQueries))[0]?.includes('tail=1'), 'the first page asks for its tail')
  const client = await page.createCDPSession()
  // Scroll keys go to the part of the page last clicked.
  if (!touch) await page.mouse.click(700, 400)
  for (let step = 1; await page.evaluate(() => window.pages) < (touch ? 2 : 5); step += 1) {
    const before = await firstMounted(page)
    await toTop(page, client)
    await page.waitForFunction(before => { const first = document.querySelector('[data-chat-message-anchor-key^="seq-"]'); return first && Number(first.dataset.chatMessageAnchorKey.split('-').at(-1)) < before }, { polling: 'raf', timeout: 4000 }, before)
      .catch(async () => assert.fail(`step ${step} stopped at message ${before}: ` + JSON.stringify(await page.$eval('.foxwarm-chat-messages', element => [element.scrollTop, window.pages]))))
  }
  await page.close()
})
