import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import sharp from 'sharp'
import { screenshotDir } from './screenshots.mjs'

// Real Chat over a scripted history at a wide desktop pane: non-user messages fill the timeline's
// content width while user bubbles keep their 80% cap, and each request's usage badge sits inline at
// the end of a thread card's header line (its first reasoning card, else its first call card), or in
// a right-aligned row under a plain reply.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the full-width timeline browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const photo = await sharp({ create: { width: 90, height: 60, channels: 3, background: '#2563eb' } }).png().toBuffer()
  // As the server writes it: only this exact hint (ChannelFileNames.FolderHint) is left out.
  const agentFile = `<foxwarm-file name="plan.txt" node="@agent" path="$fw_agentdir/plan.txt" mime="text/plain" hint="On the Foxwarm server, not on a Node. Read it with run_script: return call_tool('node:@agent/read', {'filePath': '...'}) with this path. Other Sessions of this Agent can do the same." />`
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { projectSessionSearchFields } from './src/components/chatSessionSearch'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    let seq = 0
    const at = () => 1765000000000 + seq * 7000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const usage = (cachedTokens, inputTokens, outputTokens) => ({ usage: { cachedTokens, inputTokens, outputTokens }, modelId: 'local/wire', llmRequestTiming: { startedAt: at() - 4000, completedAt: at(), durationMs: 4000 } })
    const messages = [
      row('user', [{ text: 'Please check the build and summarise it.' }]),
      // One request: reasoning, then a call. Its usage ends the reasoning card's header line.
      row('model', [{ thinking: 'Run the build first, then read the timeline component to confirm where each usage badge ends up.' }, { functionCall: { id: 'call-build', name: 'exec', args: { command: 'npm run build -- --mode production --verbose --and-a-long-tail-of-flags' } } }], usage(80000, 1200, 40)),
      row('tool', [{ functionResponse: { tool_use_id: 'call-build', name: 'exec', response: { output: 'build passed' }, executionTiming: { startedAt: at() - 2500, completedAt: at(), durationMs: 2500 } } }]),
      row('model', [{ functionCall: { id: 'call-read', name: 'read', args: { filePath: 'packages/webui/src/components/ChatTimeline.tsx' } } }], usage(81000, 300, 30)),
      row('tool', [{ functionResponse: { tool_use_id: 'call-read', name: 'read', response: { output: 'file contents' } } }]),
      // The reply directly follows the tool run, so in Grouped it sits right under the collapsed group.
      row('model', [{ text: 'PLAIN-REPLY: the build passed and the file reads cleanly.' }], usage(82000, 400, 90)),
      row('user', [{ system: '<foxwarm-message type="inter-agent" sourceSessionId="fixture/worker">\\nSYSTEM-CARD: the worker finished its part.\\n</foxwarm-message>' }]),
      row('user', [{ text: 'Thanks.' }]),
      // A response ending in an ask_user card: its badge ends the card's header line.
      row('model', [{ functionCall: { id: 'call-ask', name: 'ask_user', args: { questions: [{ question: 'ASK-CARD: roll it out now?', options: [{ label: 'Yes' }, { label: 'No' }] }] } } }], usage(83000, 200, 20)),
      row('tool', [{ functionResponse: { tool_use_id: 'call-ask', name: 'ask_user', response: { questionId: 'q-1' } } }]),
      row('model', [{ text: '[CTX-BLOCK L1 B#7 raw#1-#8] Checked the build and read the timeline file.' }], { contextBlock: { id: 7, level: 1, rawStartSeq: 1, rawEndSeq: 8 } }),
    ]
    if (params.has('sources')) {
      messages.length = 0
      messages.push(
        row('user', [{ system: '<foxwarm-message type="channel" channelType="matrix" sender="@' + 'a'.repeat(80) + ':example.org">\\nHello\\n</foxwarm-message>' }]),
        row('user', [{ system: '<foxwarm-message type="channel" channelType="webui">\\nThanks\\n</foxwarm-message>' }]),
      )
    }
    if (params.has('folds')) {
      messages.length = 0
      const direct = body => row('user', [{ system: '<foxwarm-message type="channel" channelType="webui">\\n' + body + '\\n</foxwarm-message>' }])
      messages.push(
        direct('<quote msg="1">Earlier words</quote>AFTER-QUOTE'), direct('<quote msg="1">Earlier words</quote>\\nAFTER-QUOTE-LINE'),
        direct('<pasted-text>pasted words</pasted-text>AFTER-PASTE'), direct('<ref node="laptop"/> AFTER-MENTION'),
        direct('<attachment-ref ref="attachment1" /> AFTER-ATTACHMENT'), direct('<quote msg="1">Earlier words</quote>' + 'LONG-LINE\\n'.repeat(9)),
        row('user', [{ system: '<foxwarm-message type="inter-agent" sourceSessionId="fixture/worker">\\nLONG-EVENT\\n' + 'event line\\n'.repeat(30) + 'END-EVENT\\n</foxwarm-message>' }]),
      )
    }
    if (params.has('media')) {
      const media = (type, sender, descriptor, part) => row('user', [
        { system: '<foxwarm-message type="channel" channelType="' + type + '" sender="' + sender + '">' },
        { text: descriptor }, part, { system: '</foxwarm-message>' },
      ])
      const image = () => ({ inlineData: { data: '${photo.toString('base64')}', mimeType: 'image/png' } })
      const descriptor = '<foxwarm-image name="photo.png" node="master" path="photo.png" />'
      const agentFile = ${JSON.stringify(agentFile)}
      messages.length = 0
      messages.push(
        media('matrix', '@dana:example.org', descriptor, image()),
        media('telegram', 'Alex', '<foxwarm-audio name="voice.ogg" node="master" path="voice.ogg" mime="audio/ogg" duration="0:08" />',
          { audioRef: { blobId: 'voice.ogg', apiPath: '/blobs/voice.ogg', mimeType: 'audio/ogg', durationMs: 8000 } }),
        media('matrix', '@lee:example.org', 'Another photo\\n\\n' + descriptor, image()),
        row('user', [
          { system: '<foxwarm-message type="channel" channelType="qqbot" sender="林晓">' },
          { system: '<foxwarm-metadata kind="group-message" mentioned="true" />' },
          { text: '<foxwarm-qqbot-context count="1" untrusted="true">\\n<foxwarm-qqbot-context-item senderId="bob" senderName="小李" time="2026-01-04T12:00:00.000Z">\\n有海边的照片吗？\\n</foxwarm-qqbot-context-item>\\n</foxwarm-qqbot-context>' },
          { text: '这张怎么样？' },
          { text: '<foxwarm-image name="beach.png" node="master" path="beach.png" />' }, image(),
          { system: '</foxwarm-message>' },
        ]),
        row('user', [{ system: '<foxwarm-message type="channel" channelType="matrix" sender="@lee:example.org">\\n<foxwarm-file name="notes.txt" node="master" path="notes.txt" mime="text/plain" />\\n</foxwarm-message>' }]),
      )
      if (params.has('examples')) {
        messages.length = 0
        messages.push(
          media('matrix', '@lee:example.org', '&lt;foxwarm-image name="old.png" node="master" path="old.png" />', image()),
          row('user', [{ system: '<foxwarm-message type="channel" channelType="webui">\\nExample:\\n' + descriptor + '\\n</foxwarm-message>' }]),
          row('user', [
            { system: '<foxwarm-message type="channel" channelType="qqbot" sender="Alice">' },
            { text: '<foxwarm-qqbot-context count="1" untrusted="true">\\n<foxwarm-qqbot-context-item source="platform-history">\\nA &amp; B\\n&lt;foxwarm-file name="fake" node="master" path="fake" /&gt;\\n</foxwarm-qqbot-context-item>\\n</foxwarm-qqbot-context>' },
            { text: 'Current message' }, { system: '</foxwarm-message>' },
          ]),
          row('user', [
            { system: '<foxwarm-message type="channel" channelType="webui">' }, { text: 'UNPAIRED-FILE\\n' + agentFile }, { system: '</foxwarm-message>' },
          ]),
          media('telegram', 'Alex', agentFile, { text: 'PAIRED-FILE' }),
        )
      }
      window.searchText = () => projectSessionSearchFields(messages, params.get('view')).map(field => field.text).join('\\n')
    }
    // Static prepared Conversation rows. Activity facts, usage and attribution are declared explicitly.
    const simpleUsers = params.has('media') || params.has('sources') || params.has('folds')
    const conversationRows = simpleUsers
      ? messages.map(message => ({ key: message.__meta.seq + ':0:user:0', kind: 'user', seq: message.__meta.seq, lastSeq: message.__meta.seq, literalUserText: true, message }))
      : [
          { key: '1:0:user:0', kind: 'user', seq: 1, lastSeq: 1, literalUserText: true, message: messages[0] },
          { key: '2:0:activity:0', kind: 'activity', seq: 2, lastSeq: 6, partIndex: 0, role: 'model', timestamp: messages[1].__meta.timestamp,
            activity: { detailCount: 4, called: 2, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0,
              usage: { usage: { cachedTokens: 243000, inputTokens: 1900, outputTokens: 160 }, callCount: 3,
                attribution: { models: ['local/wire (high)', 'local/wire (high)', 'local/wire (high)'],
                  timestamps: [messages[1].__meta.timestamp, messages[3].__meta.timestamp, messages[5].__meta.timestamp],
                  apiDurationsMs: [4000, 4000, 4000], messageSeqs: [2, 4, 6], textRedaction: [null, null, null] } },
              complete: true, workedShown: true, workedMs: 12000, waitedMs: 0, elapsedMs: 14000, dynamic: false } },
          { key: '6:0:text:0', kind: 'text', seq: 6, lastSeq: 6, partIndex: 0,
            message: { role: 'model', __meta: { seq: 6, timestamp: messages[5].__meta.timestamp, modelId: 'local/wire', effort: 'high' }, parts: [{ text: messages[5].parts[0].text }] } },
          { key: '7:0:communication:0', kind: 'communication', seq: 7, lastSeq: 7, role: 'user', timestamp: messages[6].__meta.timestamp,
            communication: { key: 'received', direction: 'received', peerSessionId: 'fixture/worker', message: 'SYSTEM-CARD: the worker finished its part.' } },
          { key: '8:0:user:0', kind: 'user', seq: 8, lastSeq: 8, literalUserText: true, message: messages[7] },
          { key: '9:0:question:0', kind: 'question', seq: 9, lastSeq: 9, partIndex: 0,
            message: { role: 'model', __meta: { seq: 9, timestamp: messages[8].__meta.timestamp, modelId: 'local/wire', effort: 'high' }, parts: [{ functionCall: messages[8].parts[0].functionCall }] } },
          { key: '10:0:activity:0', kind: 'activity', seq: 10, lastSeq: 10, partIndex: 0, role: 'tool', timestamp: messages[9].__meta.timestamp,
            activity: { detailCount: 1, called: 1, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0 } },
          { key: '11:0:text:0', kind: 'text', seq: 11, lastSeq: 11, partIndex: 0,
            message: { role: 'model', __meta: { seq: 11, timestamp: messages[10].__meta.timestamp }, parts: [{ text: messages[10].parts[0].text }] } },
        ]
    if (params.has('foldedInput')) conversationRows[1].role = 'user'
    const session = { id: 'fixture/width', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    const conversationTail = { session, queueLength: 0, queuedMessages: [],
      controls: { isEmpty: false, turnIncomplete: false, latestUserInputAt: [...messages].reverse().find(message => message.role === 'user')?.__meta?.timestamp ?? null },
      confirmedIds: [] }
    const conversationResponse = (url, page) => Response.json(new URL(url, location.href).searchParams.get('tail') === '1' ? { ...page, tail: conversationTail } : page)
    window.fetch = async input => {
      const url = String(input)
      if (url.includes('/history/conversation/details')) return Response.json({ error: 'Missing activity' }, { status: 404 })
      if (url.includes('/history/conversation')) return conversationResponse(url, { historyVersion: 1, latestSeq: messages.at(-1).__meta.seq, hasEarlier: false, hasLater: false, rows: conversationRows })
      return Response.json(url.includes('/history') ? { session, messages, queuedMessages: [], queueLength: 0, historyVersion: 1 }
        : url.includes('/models') ? { models: [] }
        : url.includes('/asr/status') ? { configured: false, available: false } : {})
    }
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/width': 'fixture/width' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(<Chat sessionId="fixture/width" canonicalSessionId="fixture/width" sessionDisplayName="Full width" timelineView={params.get('view') || 'detailed'} fullWidth={params.get('fullWidth') !== 'false'} />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-full-width-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function mount(view, width = 1200, { fullWidth = true, lang = 'en' } = {}) {
  await page.setViewport({ width, height: 1000 })
  await page.goto(`${fixtureUrl}/?view=${view}&fullWidth=${fullWidth}&lang=${lang}`, { waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('PLAIN-REPLY'))
  await wait(300)
  if (shots) await page.screenshot({ path: join(shots, `${view}-${width}${fullWidth ? '' : '-column'}${lang === 'en' ? '' : '-' + lang}.png`) })
}

/** The committed row whose text includes `text`; the last match wins. */
const rowWith = async text => {
  let found = null
  for (const handle of await page.$$('[data-chat-timeline="committed"] [data-search-row]'))
    if (await handle.evaluate((element, text) => element.textContent.includes(text), text)) found = handle
  assert.ok(found, `row with ${text}`)
  return found
}
const timelineBox = () => page.$eval('[data-chat-timeline="committed"]', element => {
  const box = element.getBoundingClientRect()
  return { left: box.left, right: box.right, width: box.width }
})
/** The box of the row's direct message wrapper, which `widthClass` sizes. */
const wrapperBox = row => row.evaluate(element => {
  const box = element.firstElementChild.getBoundingClientRect()
  return { left: box.left, right: box.right, width: box.width }
})
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance

test('non-user messages fill the timeline width; user bubbles keep the 80% cap (Detailed)', async () => {
  await mount('detailed')
  const timeline = await timelineBox()
  for (const text of ['PLAIN-REPLY', 'SYSTEM-CARD', 'npm run build', 'Checked the build']) {
    const box = await wrapperBox(await rowWith(text))
    assert.ok(near(box.left, timeline.left) && near(box.right, timeline.right), `${text}: ${JSON.stringify({ box, timeline })}`)
  }
  const user = await (await rowWith('Please check the build')).evaluate(element => {
    const bubble = element.querySelector('.foxwarm-user-message-bubble').getBoundingClientRect()
    return { right: bubble.right, width: bubble.width }
  })
  assert.ok(near(user.right, timeline.right) && user.width <= timeline.width * 0.8 + 1, JSON.stringify({ user, timeline }))
})

for (const width of [1200, 390]) test(`an Activity that starts with a folded input keeps its usage at the right edge (${width}px)`, async () => {
  await page.setViewport({ width, height: 1000 })
  await page.goto(`${fixtureUrl}/?view=conversation&foldedInput=1`)
  await page.waitForSelector('[data-timeline-activity] [data-conversation-usage-toggle]')
  const { activity, usage, bubble } = await page.evaluate(() => {
    const box = element => { const { left, right, width } = element.getBoundingClientRect(); return { left, right, width } }
    const activity = document.querySelector('[data-timeline-activity]')
    return { activity: box(activity), usage: box(activity.querySelector('[data-conversation-usage-toggle]')), bubble: box(document.querySelector('.foxwarm-user-message-bubble')) }
  })
  const timeline = await timelineBox()
  assert.ok(near(activity.left, timeline.left) && near(activity.right, timeline.right), JSON.stringify({ activity, timeline }))
  assert.ok(near(usage.right, timeline.right, 10), JSON.stringify({ usage, timeline }))
  assert.ok(near(bubble.right, timeline.right) && bubble.width <= timeline.width * 0.8 + 1, JSON.stringify({ bubble, timeline }))
})

test('a long channel sender stays in the user column on a phone; plain WebUI input has no source', async () => {
  await page.setViewport({ width: 390, height: 844 })
  await page.goto(`${fixtureUrl}/?view=conversation&sources=1`)
  await page.waitForSelector('[data-user-message-source]')
  const sources = await page.$$eval('[data-user-message-source]', elements => elements.map(element => {
    const box = element.getBoundingClientRect()
    const column = element.parentElement.getBoundingClientRect()
    return { text: element.textContent, fits: box.left >= column.left && box.right <= column.right && element.scrollWidth <= element.clientWidth }
  }))
  assert.deepEqual(sources, [{ text: `Matrix · @${'a'.repeat(80)}:example.org`, fits: true }])
  await rowWith('Thanks')
})

for (const view of ['conversation', 'grouped', 'detailed']) test(`channel sources precede photos, voice messages and captions (${view})`, async () => {
  await page.setViewport({ width: 820, height: 1120 })
  await page.goto(`${fixtureUrl}/?view=${view}&media=1&lang=zh-CN`)
  await page.waitForSelector('[data-audio-card]')
  const rows = await page.$$eval('[data-chat-timeline="committed"] [data-search-row]', elements => elements.map(row => {
    const source = row.querySelector('[data-user-message-source]')
    const media = row.querySelector('.foxwarm-history-attachment-grid, [data-audio-card]')
    const bubble = row.querySelector('.foxwarm-user-message-bubble')
    const above = element => !!source && !!element && source.getBoundingClientRect().bottom <= element.getBoundingClientRect().top
    const name = row.querySelector('.composer-attachment-filename, .foxwarm-audio-card-name')
    return [source?.textContent, above(media) && (!bubble || above(bubble)), name?.textContent, bubble?.innerText.trim() ?? null]
  }))
  assert.deepEqual(rows, [
    ['Matrix · @dana:example.org', true, 'photo.png', null],
    ['Telegram · Alex', true, 'voice.ogg', null],
    ['Matrix · @lee:example.org', true, 'photo.png', 'Another photo'],
    ['QQ 机器人 · 林晓', true, 'beach.png', '小李: 有海边的照片吗？\n这张怎么样？'],
    ['Matrix · @lee:example.org', true, 'notes.txt', null],
  ])
  const searchText = await page.evaluate(() => window.searchText())
  assert.match(searchText, /小李: 有海边的照片吗？/)
  assert.doesNotMatch(searchText, /foxwarm-(?:image|audio|file|qqbot-context)/)
  assert.equal((await page.$$('.foxwarm-history-attachment-grid img')).length, 3)
  if (shots) await page.screenshot({ path: join(shots, `${view}-channel-media.png`), captureBeyondViewport: false })
})

for (const [view, lang] of [['grouped', 'en'], ['detailed', 'zh-CN'], ['conversation', 'en']]) test(`a message starting with a quote or chip never folds; one from the system still does (${view})`, async () => {
  await page.setViewport({ width: 820, height: 1400 })
  await page.goto(`${fixtureUrl}/?view=${view}&folds=1&lang=${lang}`)
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('LONG-EVENT'))
  await wait(300)
  if (shots) await page.screenshot({ path: join(shots, `${view}-folds.png`), captureBeyondViewport: false })
  for (const text of ['AFTER-QUOTE', 'AFTER-QUOTE-LINE', 'AFTER-PASTE', 'AFTER-MENTION', 'AFTER-ATTACHMENT', 'LONG-LINE']) {
    const buttons = await (await rowWith(text)).$$eval('button', nodes => nodes.map(node => node.textContent))
    assert(!buttons.some(label => /Show more|展开/.test(label)), `${text}: ${buttons}`)
  }
  if (view === 'conversation') return
  const height = async () => (await rowWith('LONG-EVENT')).evaluate(node => node.getBoundingClientRect().height)
  const folded = await height()
  await (await (await rowWith('LONG-EVENT')).$('[aria-expanded="false"]')).click(); await wait(500)
  assert(await height() > folded + 60)
})

test('escaped history and authored examples stay literal, including within QQ platform context', async () => {
  await page.goto(`${fixtureUrl}/?view=conversation&media=1&examples=1`)
  await page.waitForSelector('.foxwarm-user-message-bubble blockquote')
  assert.equal((await page.$$('.foxwarm-history-attachment')).length, 2)
  await rowWith('&lt;foxwarm-image name="old.png"')
  await rowWith('Example:\n<foxwarm-image name="photo.png"')
  assert.equal(await page.$eval('blockquote', quote => quote.textContent), 'A & B\n<foxwarm-file name="fake" node="master" path="fake" />')
})

for (const view of ['conversation', 'grouped', 'detailed']) test(`the reading hint of a file is for the model and never shows (${view})`, async () => {
  await page.goto(`${fixtureUrl}/?view=${view}&media=1&examples=1`)
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('PAIRED-FILE'))
  const shown = await page.$eval('[data-chat-timeline="committed"]', timeline => timeline.innerHTML)
  assert.match(shown, /UNPAIRED-FILE/)
  assert.doesNotMatch(shown, /run_script|hint=/)
  assert.doesNotMatch(await page.evaluate(() => window.searchText()), /run_script|hint=/)
})

test('a Conversation reply fills the timeline width', async () => {
  await mount('conversation')
  const timeline = await timelineBox()
  const reply = await page.$$eval('[data-chat-timeline="committed"] [data-conversation-body]', rows => rows.filter(row => row.textContent.includes('PLAIN-REPLY')).map(row => {
    const box = row.firstElementChild.getBoundingClientRect()
    return { left: box.left, right: box.right }
  }))
  assert.equal(reply.length, 1)
  assert.ok(near(reply[0].left, timeline.left) && near(reply[0].right, timeline.right), JSON.stringify({ reply, timeline }))
})

for (const width of [1200, 800]) test(`each request badge sits on a header line of its response or a plain reply's first line (Detailed, ${width}px)`, async () => {
  await mount('detailed', width)
  // One badge per usage-bearing request, each with its API duration.
  assert.deepEqual(await page.$$eval('[data-chat-timeline="committed"] [data-usage-badge]', badges => badges.map(badge => badge.querySelector('[data-usage-timing-kind="api"]')?.textContent)), ['4s', '4s', '4s', '4s'])

  // A call's badge ends its card's header line, after the duration, without adding height.
  for (const text of ['ChatTimeline.tsx']) {
    const placement = await (await rowWith(text)).evaluate(row => {
      const cards = row.querySelectorAll('.foxwarm-tool-card')
      const card = cards[cards.length - 1]
      const header = card.querySelector('.foxwarm-tool-header-toggle')
      const badge = row.querySelector('[data-usage-badge]')
      const summary = header.querySelector('.foxwarm-tool-call-summary')
      return {
        inHeader: header.contains(badge),
        last: header.lastElementChild.contains(badge),
        headerHeight: header.getBoundingClientRect().height,
        badgeRight: badge.getBoundingClientRect().right,
        headerRight: header.getBoundingClientRect().right,
        summaryRight: summary.getBoundingClientRect().right,
        badgeLeft: badge.getBoundingClientRect().left,
        durationBeforeBadge: [...header.querySelectorAll('[data-tool-execution-time]')].every(duration => duration.getBoundingClientRect().right <= badge.getBoundingClientRect().left),
      }
    })
    assert.ok(placement.inHeader && placement.last, `${text}: ${JSON.stringify(placement)}`)
    assert.ok(placement.headerHeight <= 18.5, `${text}: header grows to ${placement.headerHeight}`)
    assert.ok(placement.badgeRight <= placement.headerRight + 1 && placement.summaryRight <= placement.badgeLeft, `${text}: ${JSON.stringify(placement)}`)
    assert.ok(placement.durationBeforeBadge, `${text}: ${JSON.stringify(placement)}`)
  }
  assert.ok(await (await rowWith('npm run build')).$('[data-tool-execution-time]'), 'the exec card shows its duration')
  // At a narrower pane the reasoning preview truncates; the badge keeps its full width.
  if (width < 1000) assert.deepEqual(await (await rowWith('npm run build')).evaluate(row => ({
    preview: row.querySelector('.foxwarm-reasoning-preview').scrollWidth > row.querySelector('.foxwarm-reasoning-preview').clientWidth,
    badge: row.querySelector('[data-usage-badge]').scrollWidth <= row.querySelector('[data-usage-badge]').clientWidth,
  })), { preview: true, badge: true })
  // Reasoning before the call takes the badge at the end of its header line; the call card has none.
  const reasoned = await (await rowWith('npm run build')).evaluate(row => {
    const header = row.querySelector('.foxwarm-reasoning-header')
    const badge = row.querySelector('[data-usage-badge]')
    return { count: row.querySelectorAll('[data-usage-badge]').length, inHeader: header.contains(badge), last: header.lastElementChild.contains(badge), tool: !!row.querySelector('.foxwarm-tool-header-toggle [data-usage-badge]') }
  })
  assert.deepEqual(reasoned, { count: 1, inHeader: true, last: true, tool: false })

  // An ask_user card carries its badge at the end of its header line, not in a row under it.
  const ask = await (await rowWith('ASK-CARD')).evaluate(row => {
    const header = row.querySelector('[data-ask-user-card] header')
    const badge = row.querySelector('[data-usage-badge]')
    return { inHeader: header.contains(badge), last: header.lastElementChild.contains(badge), rows: row.querySelectorAll('[data-usage-badge-anchor]').length, label: header.querySelector('span.truncate').getBoundingClientRect().right <= badge.getBoundingClientRect().left }
  })
  assert.deepEqual(ask, { inHeader: true, last: true, rows: 0, label: true })
  // A plain reply's badge ends its first line.
  const reply = await (await rowWith('PLAIN-REPLY')).evaluate(row => {
    const card = row.querySelector('.foxwarm-assistant-message-card') || row.querySelector('[data-search-surface="model"]')
    const badge = row.querySelector('[data-usage-badge]').getBoundingClientRect()
    const box = card.getBoundingClientRect()
    return { badgeTop: badge.top, badgeBottom: badge.bottom, badgeRight: badge.right, cardTop: box.top, cardRight: box.right }
  })
  assert.ok(reply.badgeTop > reply.cardTop && reply.badgeBottom < reply.cardTop + 34 && near(reply.badgeRight, reply.cardRight - 8), JSON.stringify(reply))
  if (shots) {
    const tool = await rowWith('npm run build')
    const box = await tool.boundingBox()
    await page.screenshot({ path: join(shots, `detailed-tool-badge-${width}.png`), clip: { x: box.x - 16, y: box.y - 8, width: box.width + 32, height: box.height + 16 } })
    // The reply's hover toolbar sits on the card's top edge, above the badge.
    const replyRow = await rowWith('PLAIN-REPLY')
    await replyRow.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await replyRow.hover()
    await wait(600)
    await page.screenshot({ path: join(shots, `detailed-reply-hover-${width}.png`) })
  }
})

test('Grouped puts the aggregate badge on the group header and per-row badges inside an opened group', async () => {
  await mount('grouped')
  const group = await page.$('[data-chat-timeline="committed"] [data-tool-group-card]')
  assert.ok(group)
  const collapsed = await group.evaluate(card => {
    const header = card.querySelector('.foxwarm-tool-group-header')
    const badges = card.querySelectorAll('[data-usage-badge]')
    return { count: badges.length, inHeader: badges.length === 1 && header.contains(badges[0]), text: badges[0]?.textContent, headerHeight: header.getBoundingClientRect().height }
  })
  assert.ok(collapsed.inHeader, JSON.stringify(collapsed))
  assert.match(collapsed.text, /×2/)
  assert.match(collapsed.text, /8s/, 'the aggregate badge sums the API durations')
  // The reply right under the group shows its toolbar on its top edge; the badge stays on top of it,
  // so a pointer coming up onto the badge's lower edge reaches the badge.
  const reply = await rowWith('PLAIN-REPLY')
  await reply.hover()
  await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-assistant-action-toolbar')].some(toolbar => getComputedStyle(toolbar).opacity === '1'))
  const edge = await group.evaluate(card => {
    const badge = card.querySelector('[data-usage-badge]').getBoundingClientRect()
    const toolbar = [...document.querySelectorAll('.foxwarm-assistant-action-toolbar')].find(element => getComputedStyle(element).opacity === '1').getBoundingClientRect()
    // Inside the part of the badge the toolbar overlaps horizontally, if any.
    const left = Math.max(badge.left, toolbar.left), right = Math.min(badge.right, toolbar.right)
    const x = right > left ? (left + right) / 2 : (badge.left + badge.right) / 2
    const hits = [badge.bottom - 1, badge.bottom - 3].map(y => card.querySelector('[data-usage-badge]').contains(document.elementFromPoint(x, y)))
    return { badge: { left: badge.left, right: badge.right, bottom: badge.bottom }, toolbar: { left: toolbar.left, right: toolbar.right, top: toolbar.top }, hits }
  })
  assert.deepEqual(edge.hits, [true, true], JSON.stringify(edge))
  if (shots) await page.screenshot({ path: join(shots, 'grouped-reply-hover-1200.png') })
  await page.mouse.move(5, 5)
  // Two requests in the group, one badge for them, one on the reply and one on the ask_user card.
  assert.equal(await page.$$eval('[data-chat-timeline="committed"] [data-usage-badge]', badges => badges.length), 3)
  if (shots) {
    const box = await group.boundingBox()
    await page.screenshot({ path: join(shots, 'grouped-collapsed-badge.png'), clip: { x: box.x - 16, y: box.y - 8, width: box.width + 32, height: box.height + 16 } })
  }
  await group.click()
  await page.waitForFunction(() => document.querySelector('[data-tool-group-card]')?.dataset.groupExpanded === 'true')
  await wait(300)
  const expanded = await page.$eval('[data-chat-timeline="committed"] [data-tool-group-card]', card => ({
    header: card.querySelector('.foxwarm-tool-group-header').querySelectorAll('[data-usage-badge]').length,
    tools: [...card.querySelectorAll('.foxwarm-tool-header-toggle')].filter(header => header.querySelector('[data-usage-badge]')).length,
    reasoning: [...card.querySelectorAll('.foxwarm-reasoning-header')].filter(header => header.querySelector('[data-usage-badge]')).length,
  }))
  assert.deepEqual(expanded, { header: 0, tools: 1, reasoning: 1 })
  assert.equal(await page.$$eval('[data-chat-timeline="committed"] [data-usage-badge]', badges => badges.length), 4)
  if (shots) await page.screenshot({ path: join(shots, 'grouped-expanded-1200.png') })
})

// With Full width off, Chat reads in its own 880px column (other pages keep the shared 1100px),
// centred, with the composer aligned to it; Full width fills the pane.
const columns = () => page.evaluate(() => {
  const box = selector => { const rect = document.querySelector(selector).getBoundingClientRect(); return { left: rect.left, right: rect.right, width: rect.width } }
  return { content: box('.foxwarm-chat-messages-content'), composer: box('.foxwarm-chat-composer-inner'), scroller: box('.foxwarm-chat-messages') }
})
for (const [view, width, lang] of [['detailed', 1440, 'en'], ['conversation', 1440, 'zh-CN'], ['detailed', 1920, 'zh-CN'], ['conversation', 1920, 'en']]) {
  test(`Chat reads in an 880px column unless Full width is on (${view}, ${width}px, ${lang})`, async () => {
    await mount(view, width, { fullWidth: false, lang })
    const narrow = await columns()
    assert.ok(near(narrow.content.width, 880), JSON.stringify(narrow))
    assert.ok(near(narrow.composer.left, narrow.content.left) && near(narrow.composer.right, narrow.content.right), JSON.stringify(narrow))
    // Centred in the scroller's content box, whose right padding also holds the overview column.
    const style = await page.$eval('.foxwarm-chat-messages', element => { const value = getComputedStyle(element); return { left: parseFloat(value.paddingLeft), right: parseFloat(value.paddingRight) } })
    const innerLeft = narrow.scroller.left + style.left, innerRight = narrow.scroller.right - style.right - (await page.$eval('.foxwarm-chat-messages', element => element.offsetWidth - element.clientWidth))
    assert.ok(near(narrow.content.left - innerLeft, innerRight - narrow.content.right, 2), JSON.stringify({ narrow, innerLeft, innerRight }))
    // Replies fill the column; a user bubble keeps its 80% cap of it.
    const timeline = await timelineBox()
    const reply = view === 'conversation'
      ? await page.$$eval('[data-chat-timeline="committed"] [data-conversation-body]', rows => { const box = rows.find(row => row.textContent.includes('PLAIN-REPLY')).firstElementChild.getBoundingClientRect(); return { left: box.left, right: box.right } })
      : await wrapperBox(await rowWith('PLAIN-REPLY'))
    assert.ok(near(reply.left, timeline.left) && near(reply.right, timeline.right), JSON.stringify({ reply, timeline }))
    const bubble = await (await rowWith('Please check the build')).evaluate(element => element.querySelector('.foxwarm-user-message-bubble').getBoundingClientRect().width)
    assert.ok(bubble <= 880 * 0.8 + 1)

    await mount(view, width, { fullWidth: true, lang })
    const wide = await columns()
    assert.ok(wide.content.width > 880 + 100, JSON.stringify(wide))
  })
}
