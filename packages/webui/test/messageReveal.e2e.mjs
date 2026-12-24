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
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    const merged = new URLSearchParams(location.search).has('merged')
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
    const card = (blockId, level, sourceKind, start, end, sources) => ({ role: 'model', parts: [{ text: '[CTX-BLOCK B#' + blockId + '] Summary' }],
      __meta: { timestamp: 1765000000000, contextBlock: { id: blockId, level, sourceKind, sourceStart: sources?.[0] ?? start, sourceEnd: sources?.[1] ?? end, rawStartSeq: start, rawEndSeq: end } } })
    const leaves = [card(1, 1, 'message', 1, 200), card(2, 1, 'message', 201, KEPT - 1)]
    const active = [...(merged ? [card(3, 2, 'block', 1, KEPT - 1, [1, 2])] : leaves), ...all.slice(KEPT - 1)]
    const session = { id, busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: active.length, latestMessageSeq: LAST, historyVersion: 1 }
    const turns = all.filter(message => message.role === 'user').map(message => ({ seq: message.__meta.seq, timestamp: message.__meta.timestamp, kind: 'user', preview: 'Question' }))
    // A held read waits here until the test releases it.
    window.held = {}; window.hold = {}; window.fallbacks = []
    const gate = name => window.hold[name] ? new Promise(resolve => { (window.held[name] ??= []).push(resolve) }) : null
    window.release = name => { window.hold[name] = false; for (const resolve of window.held[name] ?? []) resolve(); window.held[name] = [] }
    window.fetch = async input => {
      const url = new URL(String(input), location.href)
      if (url.pathname.endsWith('/history/turns')) return Response.json({ turns, latestSeq: LAST, hasEarlier: false })
      if (url.pathname.endsWith('/history/continuous')) {
        const before = Number(url.searchParams.get('beforeSeq')), after = Number(url.searchParams.get('afterSeq'))
        if (before && after === 0) {
          await gate('page')
          if (window.failPages) return new Response('{}', { status: 500 })
        }
        const messages = before ? all.slice(Math.max(0, before - 101), before - 1) : after ? all.slice(after, after + 100) : all.slice(-100)
        const firstSeq = messages[0]?.__meta.seq, lastSeq = messages.at(-1)?.__meta.seq
        return Response.json({ messages, firstSeq, lastSeq, latestSeq: all.length, historyVersion: 1, hasMore: after ? lastSeq < all.length : firstSeq > 1 })
      }
      if (url.pathname.includes('/context-blocks/')) {
        await gate('block')
        return window.failBlocks ? new Response('{}', { status: 500 }) : Response.json({ messages: leaves })
      }
      if (url.pathname.endsWith('/history')) return Response.json({ session, messages: active, queuedMessages: [], queueLength: 0, historyVersion: 1, latestSeq: all.length, nextMessageSeq: all.length + 1, prefixLength: 0, historyComplete: true })
      if (url.pathname.endsWith('/models')) return Response.json({ models: [] })
      if (url.pathname.endsWith('/asr/status')) return Response.json({ configured: false, available: false })
      return Response.json({})
    }
    class Socket {
      static CLOSED = 3
      constructor() { window.socket = this; this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { [id]: id } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    // A message committed while the page is open.
    window.commit = text => {
      const row = { role: 'user', parts: [{ text }], __meta: { seq: all.length + 1, timestamp: 1765000000000 + (all.length + 1) * 7000 } }
      all.push(row); active.push(row)
      session.messageCount = active.length; session.latestMessageSeq = all.length
      window.socket.emit({ type: 'session-state', sessionId: id, session: { ...session } })
      window.socket.emit({ type: 'history-append', sessionId: id, messages: [row], historyVersion: 1, messageCount: active.length, queueLength: 0, queuedMessages: [] })
    }
    createRoot(document.getElementById('root')).render(<Chat historyMode="continuous" sessionId={id} canonicalSessionId={id} sessionDisplayName="Message reveal fixture" timelineView="conversation" onOpenHistoryReference={(sessionId, reference) => window.fallbacks.push(reference)} />)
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
  await page.goto(fixtureUrl + '/' + search, { waitUntil: 'load' })
  await page.waitForSelector('[data-message-quote-block="5"] [data-message-quote-open]')
  await page.waitForFunction(selector => { const e = document.querySelector(selector); return e.scrollHeight - e.scrollTop - e.clientHeight <= 1 }, {}, SCROLLER)
  await frames(page, 5)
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

test('a message under a merged CTX-BLOCK is shown once the block ranges are read', async () => {
  const page = await openAtLatest('?merged', { width: 1440, height: 900 })
  await page.evaluate(() => { window.hold.block = true })
  await openQuote(page, 5)
  await heldRead(page, 'block')
  await frames(page, 10)
  assert.deepEqual(await page.evaluate(() => window.fallbacks), [], 'the jump waits for the ranges')
  await page.evaluate(() => window.release('block'))
  await page.waitForSelector('[data-chat-message-anchor-key="seq-local-5"].fw-exec-link-flash')
  await staysAt(page, 5, await rowTop(page, 5))
  assert.deepEqual(await page.evaluate(() => window.fallbacks), [])
  await page.close()
})

test('a jump whose CTX-BLOCK ranges cannot be read falls back once', async () => {
  const page = await openAtLatest('?merged', { width: 1440, height: 900 })
  await page.evaluate(() => { window.failBlocks = true })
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
