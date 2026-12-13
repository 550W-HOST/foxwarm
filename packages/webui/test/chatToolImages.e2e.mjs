import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Real Chat with historical ToolScript runs in each call form that returned images, beside a
// card without images. mainHostToolImages.e2e.mjs covers real runs, live and reloaded.
const webui = new URL('..', import.meta.url).pathname
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const forms = ['ctl-skill', 'ctl-script', 'unified-continue', 'direct-skill', 'direct-start', 'direct-continue']

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the tool image browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const image = (await sharp({ create: { width: 30, height: 20, channels: 3, background: '#2563eb' } }).png().toBuffer()).toString('base64')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    const image = ${JSON.stringify(image)}
    let seq = 0
    const row = (role, parts) => ({ role, parts, __meta: { seq: ++seq, timestamp: 1700000000000 + seq * 1000 } })
    const subCalls = [{ id: 'sub-1', name: 'read', status: 'completed', startedAt: 1700000000000, completedAt: 1700000000020, durationMs: 20, argsSummary: 'chart.png' }]
    const run = (id, name, args, images) => [
      row('model', [{ functionCall: { id, name, args } }]),
      row('tool', [
        { functionResponse: { tool_use_id: id, name, response: { status: 'completed', runId: 'tsr_' + id, result: { inlineDataItems: '[' + images + ' image(s) promoted]' } }, __meta: { toolScriptSubCalls: subCalls } } },
        ...Array.from({ length: images }, (_, index) => ({ toolUseId: id, inlineData: { mimeType: 'image/png', data: image }, imageMeta: { imageId: id + '#' + (index + 1), mimeType: 'image/png', width: 30, height: 20 } })),
      ]),
    ]
    const messages = [
      row('user', [{ text: 'Draw the charts.' }]),
      ...run('ctl-skill', 'ctl', { command: 'skill run charts' }, 1),
      ...run('ctl-script', 'ctl', { command: 'script start @code', values: { code: 'return 1' } }, 2),
      ...run('unified-continue', 'call_tool', { toolId: 'builtin:continue_script', args: { runId: 'tsr_1', continuationId: 'c1' } }, 1),
      ...run('direct-skill', 'run_skill', { name: 'charts' }, 1),
      ...run('direct-start', 'start_toolscript_run', { code: 'return 1' }, 1),
      ...run('direct-continue', 'continue_script', { runId: 'tsr_1', continuationId: 'c1' }, 1),
      row('model', [{ functionCall: { id: 'plain', name: 'exec', args: { command: 'echo plain', summary: 'Print' } } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'plain', name: 'exec', response: { output: 'plain' } } }]),
      row('model', [{ text: 'Reference answer' }]),
    ]
    const session = { id: 'fixture/images', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    window.fetch = async input => {
      const url = String(input)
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
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/images': 'fixture/images' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    createRoot(document.getElementById('root')).render(<Chat historyMode="active" sessionId="fixture/images" canonicalSessionId="fixture/images" sessionDisplayName="Tool images" timelineView="detailed" />)
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-tool-images-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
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

// Cards in timeline order; the fixture's calls render in the order of `forms`, then the exec.
const cards = () => page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-card', elements => elements.map(card => ({
  indicator: card.querySelector('[data-tool-image-indicator]')?.getAttribute('data-tool-image-indicator') ?? null,
  label: card.querySelector('[data-tool-image-indicator]')?.getAttribute('aria-label') ?? null,
  tags: card.querySelectorAll('[data-tool-tag-tone]').length,
  images: card.querySelectorAll('.foxwarm-image-item img').length,
})))

// An expanded card grows through the shared height transition after its content commits, and its
// images load into it, moving every card below. Clicking the next header before that finishes can
// land on the growing card instead. Settled: no card holds a transition height, and the timeline
// keeps its size for several frames.
const settled = () => page.waitForFunction(() => new Promise(resolve => {
  const timeline = document.querySelector('[data-chat-timeline="committed"]')
  let last = ''
  let stable = 0
  const tick = () => {
    const box = timeline.getBoundingClientRect()
    const key = `${box.top}:${box.height}`
    const moving = [...timeline.querySelectorAll('.foxwarm-tool-card')].some(card => card.style.height)
    stable = key === last && !moving ? stable + 1 : 0
    last = key
    if (stable >= 3) resolve(true)
    else requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}))

test('ToolScript runs in every call form show their images when expanded and mark them when collapsed', async () => {
  await page.setViewport({ width: 1000, height: 1400 })
  await page.goto(fixtureUrl, { waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('Reference answer'))
  await wait(150)
  const collapsed = await cards()
  assert.equal(collapsed.length, forms.length + 1, JSON.stringify(collapsed))
  forms.forEach((form, index) => {
    const card = collapsed[index]
    assert.equal(card.indicator, form === 'ctl-script' ? '2' : '1', form)
    assert(card.label && /\d/.test(card.label), form)
    assert(card.tags >= 2, form + ' shows its sub-call tag')
    assert.equal(card.images, 0, form)
  })
  assert.equal(collapsed[forms.length].indicator, null)

  for (const [index, form] of forms.entries()) {
    const handle = (await page.$$('[data-chat-timeline="committed"] .foxwarm-tool-card'))[index]
    await handle.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await (await handle.$('.foxwarm-tool-header-toggle')).click()
    await page.waitForFunction(index => {
      const card = document.querySelectorAll('[data-chat-timeline="committed"] .foxwarm-tool-card')[index]
      return card?.querySelector('.foxwarm-tool-expanded-content') && [...card.querySelectorAll('.foxwarm-image-item img')].every(image => image.naturalWidth === 30)
    }, {}, index)
    await settled()
    const card = (await cards())[index]
    assert.equal(card.images, form === 'ctl-script' ? 2 : 1, form)
    assert.equal(card.indicator, null, form)
  }
})
