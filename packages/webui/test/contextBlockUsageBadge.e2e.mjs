import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Expanded CTX-BLOCK messages are Archive model messages with their own request usage and timing.
// The nested timeline renders them like active history: the same usage badge component and
// placement rules, under the same Show usage badges preference.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the CTX-BLOCK usage badge browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    let seq = 0
    const at = () => 1765001000000 + seq * 7000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const usage = (cachedTokens, inputTokens, outputTokens, durationMs, cost) => ({
      usage: { cachedTokens, inputTokens, outputTokens, ...(cost === undefined ? {} : { cost }) },
      modelId: 'anthropic/claude-opus-5-5',
      effort: 'high',
      llmRequestTiming: { startedAt: at() - durationMs, completedAt: at(), durationMs },
    })
    const exec = (id, command) => ({ functionCall: { id, name: 'exec', args: { command } } })
    const result = (id, durationMs) => ({ functionResponse: { tool_use_id: id, name: 'exec', response: { output: 'ok' }, executionTiming: { startedAt: at() - durationMs, completedAt: at(), durationMs } } })
    const messages = [
      row('user', [{ text: 'Compare the active request with the archived messages.' }]),
      row('model', [{ text: 'ACTIVE-REPLY: the active request is above the compacted range.' }], usage(90000, 1200, 120, 3500, 0.0123)),
      row('model', [{ text: '[CTX-BLOCK L1 B#7 raw#1-#12] Archived deployment work.' }], { contextBlock: { id: 7, level: 1, sourceKind: 'message', rawStartSeq: 1, rawEndSeq: 12 } }),
    ]
    const archived = [
      row('user', [{ text: 'ARCHIVED-USER: deploy the service.' }], { contextArchiveItem: { kind: 'message', seq: seq + 1 } }),
      row('model', [{ thinking: 'ARCHIVED-THINKING: check the deploy target first.' }, exec('arch-deploy', 'npm run deploy -- --target staging')], { ...usage(107645, 2590, 372, 6195, 0.0419), reasoningTokens: 147, contextArchiveItem: { kind: 'message', seq: seq + 1 } }),
      row('tool', [result('arch-deploy', 2000)], { contextArchiveItem: { kind: 'message', seq: seq + 1 } }),
      row('model', [{ text: 'ARCHIVED-REPLY: deployment succeeded.' }], { ...usage(108100, 640, 86, 2300, 0.0037), contextArchiveItem: { kind: 'message', seq: seq + 1 } }),
    ]
    const expansion = {
      sessionId: 'fixture/ctx',
      blockId: 7,
      expansionKind: 'messages',
      target: 'B#7',
      previewLength: 6000,
      items: archived.map(message => ({ kind: 'message', message, seq: message.__meta.seq, timestamp: message.__meta.timestamp, sourceSessionId: 'fixture/ctx', inherited: false })),
      messages: archived,
      totalItems: archived.length,
    }
    const session = { id: 'fixture/ctx', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    const conversationTail = { session, queueLength: 0, queuedMessages: [],
      controls: { isEmpty: false, turnIncomplete: false, latestUserInputAt: [...messages].reverse().find(message => message.role === 'user')?.__meta?.timestamp ?? null },
      confirmedIds: [] }
    const conversationResponse = (url, page) => Response.json(new URL(url, location.href).searchParams.get('tail') === '1' ? { ...page, tail: conversationTail } : page)
    window.fetch = async input => {
      const url = String(input)
      if (url.includes('/history/conversation')) return conversationResponse(url, { historyVersion: 1, latestSeq: 7, rows: [
        { key: '1:0:user:0', kind: 'user', seq: 1, lastSeq: 1, message: messages[0] },
        { key: '2:0:text:0', kind: 'text', partIndex: 0, seq: 2, lastSeq: 2, message: messages[1] },
        { key: '4:0:user:0', kind: 'user', seq: 4, lastSeq: 4, message: archived[0] },
        { key: '5:0:activity:0', kind: 'activity', seq: 5, lastSeq: 7, role: 'model', activity: { detailCount: 2, called: 1,
          usage: { usage: { cachedTokens: 215745, inputTokens: 3230, outputTokens: 458, cost: 0.0456 }, callCount: 2,
            attribution: { models: ['anthropic/claude-opus-5-5 (high)'], timestamps: [at()], apiDurationsMs: [6195, 2300], messageSeqs: [5,7], textRedaction: [null,null] } } } },
        { key: '7:0:text:0', kind: 'text', partIndex: 0, seq: 7, lastSeq: 7, message: archived[3] },
      ] })
      if (url.includes('/context-blocks/7/expand')) return Response.json(expansion)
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
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/ctx': 'fixture/ctx' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    setLocalePreference(params.get('lang')?.startsWith('zh') ? 'zh-CN' : 'en').then(() => createRoot(document.getElementById('root')).render(<Chat sessionId="fixture/ctx" canonicalSessionId="fixture/ctx" sessionDisplayName="CTX usage" timelineView={params.get('view') || 'detailed'} showUsageBadge={!params.has('noUsage')} fullWidth />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'ctx-block-usage-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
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

async function mount({ view = 'detailed', lang = 'en', noUsage = false } = {}) {
  await page.setViewport({ width: 1200, height: 1400 })
  await page.goto(`${fixtureUrl}/?view=${view}&lang=${lang}${noUsage ? '&noUsage=1' : ''}`, { waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('ACTIVE-REPLY'))
  await wait(300)
}

async function expandContextBlock() {
  await page.click('.foxwarm-context-block-card')
  await page.waitForFunction(() => document.querySelector('.foxwarm-context-block-nested')?.textContent.includes('ARCHIVED-REPLY'))
  await wait(300)
}

const timelineBadges = () => page.$$eval('[data-chat-timeline="committed"] [data-usage-badge]', badges => badges.map(badge => ({
  nested: !!badge.closest('.foxwarm-context-block-nested'),
  reasoning: !!badge.closest('[data-model-thread-card="reasoning"]'),
  row: !!badge.closest('[data-usage-badge-anchor]'),
  api: badge.querySelector('[data-usage-timing-kind="api"]')?.textContent || null,
})))

test('Detailed: expanded CTX-BLOCK messages show the active-history usage badge and panel', async () => {
  for (const lang of ['en', 'zh-CN']) {
    await mount({ lang })
    await expandContextBlock()
    if (shots) {
      await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 0 })
      await wait(100)
      await page.screenshot({ path: join(shots, `ctx-block-usage-detailed-${lang}.png`), captureBeyondViewport: false })
    }
  }

  await mount()
  await expandContextBlock()
  const badges = await timelineBadges()
  assert.deepEqual(badges.map(badge => [badge.nested, badge.reasoning, badge.row, badge.api]), [
    [false, false, true, '3s'],
    [true, true, false, '6s'],
    [true, false, true, '2s'],
  ])

  const badge = await page.$('.foxwarm-context-block-nested [data-model-thread-card="reasoning"] [data-usage-badge]')
  await badge.click()
  await page.waitForSelector('[data-usage-badge-details]')
  const details = await page.$eval('[data-usage-badge-details]', panel => panel.textContent)
  assert.match(details, /anthropic\/claude-opus-5-5 \(high\)/)
  assert.match(details, /\$0\.04/)
  assert.equal(await page.$eval('[data-usage-seq-value]', element => element.textContent), '5')
  await badge.click()
  await page.waitForFunction(() => !document.querySelector('[data-usage-badge-details]'))
})

test('Show usage badges off removes badges from expanded CTX-BLOCK messages too', async () => {
  await mount({ noUsage: true })
  await expandContextBlock()
  assert.equal((await timelineBadges()).length, 0)
})

test('Conversation: archived requests show process usage alongside the visible reply', async () => {
  await mount({ view: 'conversation', lang: 'zh-CN' })
  assert.equal(await page.$('.foxwarm-context-block-card'), null)
  assert.match(await page.$eval('[data-chat-timeline=committed]', node => node.textContent), /ARCHIVED-REPLY/)
  if (shots) {
    await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 0 })
    await wait(100)
    await page.screenshot({ path: join(shots, 'ctx-block-usage-conversation-zh-CN.png'), captureBeyondViewport: false })
  }
  const nestedToggles = await page.$$eval('[data-chat-timeline=committed] [data-conversation-usage-toggle]', toggles => toggles.map(toggle => toggle.textContent))
  assert.equal(nestedToggles.length, 1)
  assert.match(nestedToggles[0], /219(\.\d)?K token/)
  await page.click('[data-chat-timeline=committed] [data-conversation-usage-toggle]')
  await page.waitForSelector('[data-conversation-usage-details]')
  const details = await page.$eval('[data-conversation-usage-details]', panel => panel.textContent)
  assert.match(details, /anthropic\/claude-opus-5-5 \(high\)/)
})
