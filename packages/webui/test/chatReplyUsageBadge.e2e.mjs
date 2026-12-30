// A desktop reply's usage badge on the real Chat: at the end of the reply's first line, on the right
// edge of the card-header badges, in every built-in look; blocks that can't wrap start below it at
// full width; replies of images alone; no rewrapping when a streamed reply gets its badge; clear of
// the hover toolbar and left out of copied text.
// Screenshots go to FOXWARM_SCREENSHOT_DIR when it is set.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { screenshotDir } from './screenshots.mjs'

const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
const wait = ms => new Promise(done => setTimeout(done, ms))
let browser, page, server, origin

const LONG = {
  en: 'LONG-REPLY measures its own column before it decides where the badge goes, so the first frame already has the final layout and nothing moves afterwards, however wide or narrow the pane is when the conversation opens.\n\nThe second paragraph uses the whole width of the card, because only the first line shares its row with the badge.',
  'zh-CN': 'LONG-REPLY 这次改动只影响布局测量，不改消息数据。新打开的会话先量一次自己的列宽，再决定标签放在哪里，所以第一帧就在最终位置，之后不会再跳，窗格是宽是窄都一样，切换标签页时也不会重新排版。\n\n第二段使用卡片的整个宽度，因为只有第一行和标签共用一行。',
}
const CODE = '```ts\nconst observer = new ResizeObserver(() => flushSync(measureLayout)) // commits before the frame paints, so no frame shows the narrow layout\nobserver.observe(chatRoot)\n```'
const TABLE = '| Case | Before | After |\n| --- | --- | --- |\n| Open | Second frame | First frame |\n| Switch | Second frame | First frame |'
const LIST = '- LIST-REPLY: the first item shares its line\n- The second item has the full width'

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the reply usage badge browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    const lang = params.get('lang') || 'en'
    initializeThemeRuntime()
    setThemeSelection({ themeId: params.get('theme') || 'foxwarm.default', colorMode: params.has('dark') ? 'dark' : 'light' })
    const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 150
    const pen = canvas.getContext('2d'); pen.fillStyle = '#d9c7b8'; pen.fillRect(0, 0, 480, 150); pen.fillStyle = '#b4633a'; pen.fillRect(20, 20, 200, 110)
    const image = { inlineData: { mimeType: 'image/png', data: canvas.toDataURL('image/png').split(',')[1] } }
    let seq = 0
    const at = () => 1765000020000 + seq * 1000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const usage = (durationMs, extra = {}) => ({ usage: { cachedTokens: 107600, inputTokens: 2600, outputTokens: 372, ...extra }, modelId: 'local/wire', llmRequestTiming: { startedAt: at() - durationMs, completedAt: at(), durationMs } })
    const reply = (text, ms = 2300) => row('model', [{ text }], usage(ms))
    const text = ${JSON.stringify({ LONG, CODE, TABLE, LIST })}
    const messages = params.has('stream') ? [row('user', [{ text: 'Explain.' }])] : [
      row('user', [{ text: 'Is it fixed?' }]),
      reply('SHORT-REPLY: it is.'),
      reply(text.LONG[lang], 11000),
      reply('## HEADING-REPLY\\n\\nOnly the measurement changed.'),
      reply(text.CODE + '\\n\\nCODE-REPLY'),
      reply('AFTER-LINE\\n\\n' + text.CODE),
      reply(text.TABLE + '\\n\\nTABLE-REPLY'),
      reply(text.LIST),
      row('model', [{ text: 'CAPTION-REPLY' }, image], usage(9000)),
      row('user', [{ text: 'Only the picture.' }]),
      row('model', [image], usage(9000)),
      row('model', [{ functionCall: { id: 'types', name: 'exec', args: { command: 'npm run typecheck' } } }], usage(3100)),
      row('tool', [{ functionResponse: { tool_use_id: 'types', name: 'exec', response: { output: 'ok' }, executionTiming: { startedAt: at() - 2000, completedAt: at(), durationMs: 2000 } } }]),
      reply('LAST-REPLY: all passed.'),
    ]
    const id = 'fixture/reply'
    const session = { id, busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    window.fetch = async input => {
      const url = String(input)
      return Response.json(url.includes('/history') ? { session, messages, queuedMessages: [], queueLength: 0, historyVersion: 1 }
        : url.includes('/models') ? { models: [] } : url.includes('/asr/status') ? { configured: false, available: false } : {})
    }
    class Socket {
      static CLOSED = 3
      constructor() { window.socket = this; this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      accept() {
        const { revision } = this
        this.emit({ type: 'subscriptions-accepted', revision, sessionListResolutions: {}, sessionResolutions: { [id]: id } })
        this.emit({ type: 'subscriptions-applied', revision })
      }
      send(raw) { const payload = JSON.parse(raw); if (payload.type !== 'set-subscriptions') return; this.revision = payload.revision; if (!window.holdConnection) setTimeout(() => this.accept(), Number(params.get('connect') || 0)) }
    }
    window.holdConnection = params.has('hold')
    window.WebSocket = Socket
    let step = 0
    window.stream = (text, reasoning) => {
      if (!step) window.socket.emit({ type: 'session-state', sessionId: id, session: { ...session, busy: true, runtimeState: { state: 'running', busy: true, queueLength: 0 } } })
      window.socket.emit({ type: 'model-stream-snapshot', sessionId: id, draft: { streamId: 'live', iteration: 1, sequence: ++step, startedAt: Date.now(), llmRequestId: 'r1', reasoning: '', text, toolCalls: [],
        ...(reasoning ? { parts: [{ kind: 'reasoning', outputIndex: 0, summaryIndex: 0, text: '' }, { kind: 'text', outputIndex: 1, text }] } : {}) } })
    }
    window.complete = (text, reasoning) => {
      window.socket.emit({ type: 'message', sessionId: id, message: row('model', [...(reasoning ? [{ thinking: '' }] : []), { text }], { ...usage(83000, { inputTokens: 107600, outputTokens: 12300, ...(reasoning ? { reasoningTokens: 10240 } : {}) }), llmRequestId: 'r1', iteration: 1 }) })
      window.socket.emit({ type: 'session-event', sessionId: id, event: { type: 'model-stream-reset', streamId: 'live', iteration: 1, sequence: ++step } })
    }
    setLocalePreference(lang).then(() => createRoot(document.getElementById('root')).render(<Chat historyMode="active" sessionId={id} canonicalSessionId={id} sessionDisplayName="Reply usage" timelineView={params.get('view') || 'detailed'} showUsageBadge={!params.has('noUsage')} fullWidth />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-reply-usage-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  await browser.defaultBrowserContext().overridePermissions(origin, ['clipboard-read', 'clipboard-write'])
  page = await browser.newPage()
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(done => server.close(done)) })

async function mount(query = '', width = 1200, height = 1700) {
  await page.setViewport({ width, height })
  await page.goto(`${origin}/?${query}`, { waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelectorAll('[data-chat-timeline="committed"] [data-search-row]').length > 0)
  await wait(300)
}
const shot = async name => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) }

/** Every reply card: its content box, its badge and toolbar, and its blocks that can't wrap. */
const replies = () => page.$$eval('[data-chat-timeline="committed"] .foxwarm-assistant-message-card', cards => cards.map(card => {
  const rect = element => { if (!element) return null; const { left, right, top, bottom } = element.getBoundingClientRect(); return { left, right, top, bottom } }
  const content = rect(card.querySelector('.foxwarm-assistant-message-markdown'))
  const badge = rect(card.querySelector('[data-usage-badge]'))
  const bar = rect(card.querySelector('.foxwarm-assistant-action-toolbar'))
  const range = document.createRange(); range.selectNodeContents(card.querySelector('.foxwarm-assistant-message-markdown'))
  const crosses = (a, b) => a && b && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5
  return {
    text: card.textContent.match(/[A-Z]+-REPLY|AFTER-LINE/)?.[0], card: rect(card), content, badge, bar,
    code: rect(card.querySelector('.foxwarm-code-block')), table: rect(card.querySelector('.foxwarm-markdown-table-scroll')),
    underBadge: [...range.getClientRects()].some(line => line.width > 0 && line.width < content.right - content.left - 1 && crosses(line, badge)),
    underBar: crosses(bar, badge),
  }
}))

const LOOKS = [
  ['light', 'theme=foxwarm.foxwarm'], ['dark', 'theme=foxwarm.foxwarm&dark=1'], ['zh', 'theme=foxwarm.foxwarm&lang=zh-CN'],
  ['classic-light', ''], ['classic-dark', 'dark=1'],
  ['vector', 'theme=foxwarm.vector'], ['550a', 'theme=foxwarm.550a'],
]
for (const [look, query] of LOOKS) test(`a reply's badge ends its first line, on the edge of the card-header badges (${look})`, async () => {
  for (const width of [1200, 800]) for (const view of ['detailed', 'grouped']) {
    const label = `${look} ${view} ${width}`
    await mount(`${query}&view=${view}`, width)
    if (view === 'detailed') await shot(`${look}-${width}`)
    const cards = await replies()
    assert.equal(cards.length, 9, label)
    // The call's own header in Detailed; the collapsed group's in Grouped.
    const header = await page.$eval(':is(.foxwarm-tool-header-toggle, .foxwarm-tool-group-header) [data-usage-badge]', badge => badge.getBoundingClientRect().right)
    for (const card of cards) {
      const seen = `${label} ${card.text}: ${JSON.stringify(card)}`
      assert.ok(card.badge && card.badge.top >= card.card.top && card.badge.top - card.card.top < 16, seen)
      assert.ok(Math.abs(card.badge.right - header) <= 1.5, `${header} ${seen}`)
      assert.equal(card.underBadge, false, seen)
      assert.equal(card.underBar, false, seen)
      // A block that can't wrap has the card's whole width, first in the reply or after a line.
      for (const block of [card.code, card.table].filter(Boolean)) {
        assert.ok(block.top >= card.badge.bottom, seen)
        assert.ok(block.right >= card.content.right - 1, seen)
      }
    }
    assert.equal(await page.$('[data-usage-badge-anchor]'), null, label)
    // Images without text have the badge at the right, level with their top.
    const picture = await page.$eval('[data-image-usage]', element => {
      const badge = element.querySelector('[data-usage-badge]').getBoundingClientRect(), image = element.parentElement.querySelector('.foxwarm-image-item').getBoundingClientRect()
      return { right: badge.right, offset: badge.top - image.top, clear: image.right <= badge.left }
    })
    assert.ok(Math.abs(picture.right - header) <= 1.5 && Math.abs(picture.offset) <= 1 && picture.clear, `${label}: ${JSON.stringify({ picture, header })}`)
  }
})

test('narrow panes keep the badge under the reply, and the preference removes it', async () => {
  await mount('', 700)
  assert.deepEqual([await page.$$eval('[data-usage-badge-anchor]', rows => rows.length), await page.$('[data-reply-usage], [data-image-usage]')], [11, null])
  await mount('noUsage=1')
  assert.equal(await page.$('[data-usage-badge], [data-reply-usage]'), null)
})

/** Each line of the reply's text, relative to the first row. */
const lines = () => page.evaluate(() => {
  const range = document.createRange()
  range.selectNodeContents([...document.querySelectorAll('.foxwarm-assistant-message-markdown')].at(-1))
  const top = document.querySelector('[data-search-row]').getBoundingClientRect().top
  return [...range.getClientRects()].map(rect => [rect.left, rect.top - top, rect.width].map(Math.round).join())
})
for (const reasoning of [false, true]) test(`a streamed reply doesn't rewrap when its badge arrives (${reasoning ? 'with hidden reasoning' : 'plain'})`, async () => {
  for (const width of [1200, 800]) for (const text of [...Object.values(LONG), `${CODE}\n\nDone.`]) {
    await mount('stream=1', width, 700)
    await page.evaluate((text, reasoning) => window.stream(text, reasoning), text, reasoning)
    await page.waitForFunction(() => document.querySelector('.foxwarm-assistant-message-markdown'))
    let before = [], last
    do { last = before; await wait(400); before = await lines() } while (JSON.stringify(before) !== JSON.stringify(last))
    if (text === LONG['zh-CN']) await shot(`stream-${reasoning ? 'reasoning-' : ''}${width}-1`)
    await page.evaluate((text, reasoning) => window.complete(text, reasoning), text, reasoning)
    await page.waitForSelector('[data-reply-usage] [data-usage-badge]')
    await wait(400)
    if (text === LONG['zh-CN']) await shot(`stream-${reasoning ? 'reasoning-' : ''}${width}-2`)
    assert.equal(await page.$$eval('.foxwarm-assistant-message-card', cards => cards.length), 1)
    if (reasoning) assert.ok(await page.$('[data-reply-usage] [data-reasoning-handoff]'), 'the hidden reasoning hands its tokens to the reply')
    // Highlighting splits a finished code block into more boxes; its text stays where it was.
    const after = await lines()
    if (text.startsWith('```')) assert.equal(after.at(-1), before.at(-1), `${width}`)
    else assert.deepEqual(after, before, `${width}`)
  }
})

test('the hover toolbar is clear of the badge, and copied text leaves the badge out', async () => {
  await mount('', 1200, 700)
  const card = await page.evaluateHandle(() => [...document.querySelectorAll('.foxwarm-assistant-message-card')].find(card => card.textContent.includes('LAST-REPLY')))
  await card.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await card.hover()
  await wait(400)
  if (shots) {
    const cdp = await page.createCDPSession()
    await writeFile(join(shots, 'hover.png'), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  }
  const hit = selector => card.evaluate((element, selector) => {
    const target = element.querySelector(selector), box = target.getBoundingClientRect()
    return target.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
  }, selector)
  assert.equal(await hit('[data-usage-badge]'), true)
  assert.equal(await hit('.foxwarm-assistant-action-toolbar button:last-child'), true)
  await card.evaluate(element => { const range = document.createRange(); range.selectNode(element); getSelection().removeAllRanges(); getSelection().addRange(range) })
  await page.keyboard.down('Control'); await page.keyboard.press('c'); await page.keyboard.up('Control')
  assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trim(), 'LAST-REPLY: all passed.')
})

test('the connection banner waits for a slow first connection and shows a lost one at once', async () => {
  const banner = () => page.$eval('[data-chat-connection-status]', element => element.textContent).catch(() => null)
  // An ordinary connection: no frame shows the banner.
  await page.evaluateOnNewDocument(() => {
    window.banners = 0
    const tick = () => { if (document.querySelector('[data-chat-connection-status]')) window.banners++; requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
  })
  await mount('connect=300')
  await page.waitForSelector('[data-chat-connection-state="connected"]')
  await wait(1200)
  assert.equal(await page.evaluate(() => window.banners), 0)
  // Lost afterwards: at once.
  await page.evaluate(() => { window.holdConnection = true; window.socket.onclose({ code: 1006 }) })
  await page.waitForSelector('[data-chat-connection-status]', { timeout: 500 })
  assert.equal(await banner(), 'Reconnecting...')
  // The next attempt keeps it until it is accepted.
  await page.waitForFunction(() => document.querySelector('[data-chat-connection-status]')?.textContent === 'Connecting...', { polling: 'raf' })
  await page.waitForFunction(() => window.socket.revision)
  await page.evaluate(() => window.socket.accept())
  await page.waitForFunction(() => !document.querySelector('[data-chat-connection-status]'))

  // A first connection that stays open without an answer.
  await page.setViewport({ width: 1200, height: 700 })
  await page.goto(`${origin}/?hold=1`, { waitUntil: 'load' })
  await page.waitForSelector('[data-chat-connection-state="connecting"]')
  await wait(400)
  assert.equal(await banner(), null)
  await page.waitForSelector('[data-chat-connection-status]', { timeout: 2000 })
  assert.equal(await banner(), 'Connecting...')
})
