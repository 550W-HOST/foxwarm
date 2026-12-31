import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Conversation's turn scrollbar over a scripted six-turn history: incoming turns are dashed
// and, with few enough turns to fit, the ticks keep their fixed pitch and the group is
// centred vertically instead of spreading across the track.
const webui = new URL('..', import.meta.url).pathname
let browser, page, server, fixtureUrl

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the turn rail browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    let seq = 0
    const at = () => 1765000000000 + seq * 7000
    const row = (role, text) => { seq++; return { role, parts: [{ text }], __meta: { seq, timestamp: at() } } }
    const reply = label => row('model', label + ': here is a substantial reply.\\n\\n' + 'Paragraph text for the turn rail fixture. '.repeat(8))
    const messages = [
      row('user', 'Can you check the first thing?'), reply('First'),
      row('user', '<foxwarm-message type="inter-agent" from="other-session">Please review item two.</foxwarm-message>'), reply('Second'),
      row('user', 'What about the third item?'), reply('Third'),
      row('user', 'And the fourth piece?'), reply('Fourth'),
      row('user', '<foxwarm-message type="task">Task notification for item five</foxwarm-message>'), reply('Fifth'),
      row('user', '<foxwarm-message type="inter-agent" from="other-session">Latest incoming turn</foxwarm-message>'), reply('Sixth'),
    ]
    const session = { id: 'fixture/turn-rail', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    const conversationTail = { session, queueLength: 0, queuedMessages: [],
      controls: { isEmpty: false, turnIncomplete: false, latestUserInputAt: [...messages].reverse().find(message => message.role === 'user')?.__meta?.timestamp ?? null },
      confirmedIds: [] }
    const conversationResponse = (url, page) => Response.json(new URL(url, location.href).searchParams.get('tail') === '1' ? { ...page, tail: conversationTail } : page)
    const turns = messages.filter(message => message.role === 'user').map(message => {
      const text = message.parts[0].text
      const incoming = text.startsWith('<foxwarm')
      return { seq: message.__meta.seq, timestamp: message.__meta.timestamp, kind: incoming ? 'incoming' : 'user', preview: incoming ? text.replace(/<[^>]+>/g, '') : text }
    })
    window.fetch = async input => {
      const url = String(input)
      if (url.includes('/history/conversation')) return conversationResponse(url, { historyVersion: 1, latestSeq: seq, rows: messages.map(message => {
        const { seq, timestamp } = message.__meta
        const turn = turns.find(turn => turn.seq === seq)
        const kind = !turn ? 'text' : turn.kind === 'incoming' ? 'communication' : 'user'
        return { key: seq + ':0:' + kind + ':0', seq, lastSeq: seq, kind, partIndex: !turn ? 0 : undefined, role: message.role, timestamp,
          ...(kind === 'communication' ? { communication: { key: String(seq), direction: 'received', peerSessionId: 'other-session', message: turn.preview } } : { message }) }
      }) })
      if (url.includes('/history/turns')) return Response.json({ turns, latestSeq: messages.at(-1).__meta.seq, hasEarlier: false })
      if (url.includes('/models')) return Response.json({ models: [] })
      if (url.includes('/asr/status')) return Response.json({ configured: false, available: false })
      return Response.json({})
    }
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/turn-rail': 'fixture/turn-rail' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    createRoot(document.getElementById('root')).render(<Chat historyMode="continuous" sessionId="fixture/turn-rail" canonicalSessionId="fixture/turn-rail" sessionDisplayName="Turn rail fixture" timelineView="conversation" />)
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'turn-rail-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

test('few turns keep the tick pitch and sit centred, with incoming turns dashed', async () => {
  await page.setViewport({ width: 1200, height: 820 })
  await page.goto(`${fixtureUrl}/`, { waitUntil: 'load' })
  await page.waitForSelector('.foxwarm-turn-rail-tick', { visible: true, timeout: 15000 })
  await page.waitForFunction(() => {
    const current = document.querySelector('.foxwarm-turn-rail-current')
    return current?.dataset.turnIndex === '5' && current?.dataset.turnKind === 'incoming'
  })
  const layout = await page.evaluate(() => {
    const track = document.querySelector('.foxwarm-turn-rail').getBoundingClientRect()
    const describe = element => {
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return {
        kind: element.dataset.turnKind,
        center: rect.top + rect.height / 2,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        backgroundImage: style.backgroundImage,
        boxShadow: style.boxShadow,
      }
    }
    const current = document.querySelector('.foxwarm-turn-rail-current')
    return {
      track: { top: track.top, bottom: track.bottom, center: track.top + track.height / 2 },
      ticks: [...document.querySelectorAll('.foxwarm-turn-rail-tick')].map(describe),
      current: current ? describe(current) : null,
      currentIndex: current?.dataset.turnIndex,
      caps: document.querySelectorAll('.foxwarm-turn-rail-cap').length,
    }
  })
  assert.equal(layout.caps, 0, 'six turns fit without window caps')
  assert.equal(layout.ticks.length, 6)
  assert.deepEqual(layout.ticks.map(tick => tick.kind), ['user', 'incoming', 'user', 'user', 'incoming', 'incoming'])
  const pitch = 8
  for (let index = 1; index < layout.ticks.length; index += 1) {
    const spacing = layout.ticks[index].center - layout.ticks[index - 1].center
    assert.ok(Math.abs(spacing - pitch) < 0.6, `tick ${index} spacing ${spacing} should be ${pitch}px`)
  }
  const first = layout.ticks[0], last = layout.ticks.at(-1)
  const topGap = first.top - layout.track.top
  const bottomGap = layout.track.bottom - (last.top + last.height)
  assert.ok(topGap > 100, `ticks should not spread over the full track (top gap ${topGap})`)
  assert.ok(Math.abs(topGap - bottomGap) < 1, `gaps ${topGap} and ${bottomGap} should match`)
  const middle = (first.center + last.center) / 2
  assert.ok(Math.abs(middle - layout.track.center) < 1, `tick group centre ${middle} should match track centre ${layout.track.center}`)

  for (const tick of layout.ticks) assert.equal(tick.height, 2)
  assert.equal(layout.ticks[0].backgroundImage, 'none')
  for (const tick of layout.ticks.filter(tick => tick.kind === 'incoming')) {
    assert.match(tick.backgroundImage, /repeating-linear-gradient/)
    assert.equal(tick.boxShadow, 'none')
  }
  assert.equal(layout.current?.kind, 'incoming')
  assert.equal(layout.current?.width, 12)
  assert.equal(layout.current?.height, 3)
  assert.match(layout.current?.backgroundImage || '', /repeating-linear-gradient/)
  assert.equal(layout.current?.boxShadow, 'none')
})
