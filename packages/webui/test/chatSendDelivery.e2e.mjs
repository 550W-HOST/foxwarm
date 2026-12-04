import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Send delivery modes in the real Chat: the composer menu and shortcuts, queued notes and their
// menu, and delivered notes.
const webui = new URL('..', import.meta.url).pathname
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n/core'
    try { localStorage.clear() } catch {}
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('mode') || 'light' })
    const wrap = text => '<foxwarm-message type="channel" channelType="webui" time="2026-12-04 10:00:00 +0800" hint="direct user message via channel">\\n' + text + '\\n</foxwarm-message>'
    const messages = [
      { role: 'user', parts: [{ system: wrap('Start the refactor.') }], __meta: { seq: 1, timestamp: 1764813600000 } },
      { role: 'model', parts: [{ text: 'Working on it.' }], __meta: { seq: 2, timestamp: 1764813601000 } },
    ]
    if (params.has('delivered')) {
      messages.push({ role: 'user', parts: [{ system: wrap('Afterwards, write the changelog.') }], __meta: { seq: 3, timestamp: 1764813602000, delivery: 'when-idle' } })
      messages.push({ role: 'model', parts: [{ text: 'Changelog written.' }], __meta: { seq: 4, timestamp: 1764813603000 } })
      messages.push({ role: 'user', parts: [{ system: wrap('FYI: the runner is down.') }], __meta: { seq: 5, timestamp: 1764813604000, delivery: 'no-wake' } })
      messages.push({ role: 'model', parts: [{ text: 'Noted.' }], __meta: { seq: 6, timestamp: 1764813605000 } })
    }
    let queuedMessages = params.has('queued') ? [
      { role: 'user', parts: [{ text: 'Also keep old queues readable.' }], __meta: { synthetic: 'queued-0-user', temporary: true, queuedPreview: true, queueIndex: 0, queueType: 'user', clientMessageId: 'c-now' } },
      { role: 'user', parts: [{ text: 'Afterwards, write the changelog.' }], __meta: { synthetic: 'queued-1-user', temporary: true, queuedPreview: true, queueIndex: 1, queueType: 'user', clientMessageId: 'c-idle', delivery: 'when-idle' } },
      { role: 'user', parts: [{ text: 'FYI: the runner is down.' }], __meta: { synthetic: 'queued-2-user', temporary: true, queuedPreview: true, queueIndex: 2, queueType: 'user', clientMessageId: 'c-quiet', delivery: 'no-wake' } },
    ] : []
    if (params.has('steered') && queuedMessages.length) queuedMessages[0].__meta.sentToModel = true
    const busy = params.has('busy')
    const runtimeState = () => busy ? { state: 'running-tool', busy: true, queueLength: queuedMessages.length } : { state: 'idle', busy: false, queueLength: queuedMessages.length }
    const session = () => ({ id: 'fixture/delivery', busy, runtimeState: runtimeState(), queueLength: queuedMessages.length, messageCount: messages.length, historyVersion: 1 })
    window.requests = []
    window.fixture = { queueStatus: 200 }
    window.fetch = async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST' || init?.method === 'DELETE') {
        window.requests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null })
        if (url.includes('/queue/')) return Response.json(window.fixture.queueStatus === 200 ? { changed: true } : { error: 'Synthetic failure', code: window.fixture.queueCode }, { status: window.fixture.queueStatus })
        return Response.json({ accepted: true }, { status: 202 })
      }
      return Response.json(url.includes('/history') ? { session: session(), messages, queuedMessages, queueLength: queuedMessages.length, historyVersion: 1, latestSeq: messages.length, nextMessageSeq: messages.length + 1 }
        : url.includes('/models') ? { models: [] }
        : url.includes('/asr/status') ? { configured: false, available: false } : {})
    }
    class Socket {
      static CLOSED = 3
      static current
      constructor() { Socket.current = this; this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/delivery': 'fixture/delivery' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(
      <Chat historyMode="active" sessionId="fixture/delivery" canonicalSessionId="fixture/delivery" sessionDisplayName="Delivery" timelineView="conversation" sendKeyMode={params.get('sendKey') || 'modEnter'} webUiIdentityMode={params.has('identity')} />
    ))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-send-delivery-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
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

async function mount(query = '', width = 900) {
  await page.setViewport({ width, height: 760 })
  await page.goto(`${fixtureUrl}/?${query}`, { waitUntil: 'load' })
  await page.waitForSelector('.foxwarm-chat-composer .cm-content')
  await page.waitForFunction(() => document.body.textContent.includes('Working on it.'))
  await page.evaluate(() => document.fonts.ready)
  await wait(100)
}
const screenshot = async name => {
  if (process.env.FOXWARM_PREVIEW_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.FOXWARM_PREVIEW_SCREENSHOT_DIR}/${name}.png` })
}
async function type(text) {
  await page.click('.foxwarm-chat-composer .cm-content')
  await page.keyboard.type(text)
}
const sent = () => page.evaluate(() => window.requests.filter(request => request.url.endsWith('/message')))
async function chooseMenuItem(label) {
  await page.waitForSelector('[role="menu"]')
  const items = await page.$$('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"]')
  for (const item of items) {
    if (await item.evaluate((element, label) => element.textContent.includes(label), label)) return item.click()
  }
  throw new Error(`Menu item not found: ${label}`)
}

test('the Send menu and shortcuts choose the delivery', async () => {
  await mount('busy')
  await type('After the refactor, update the docs.')
  await page.click('.foxwarm-composer-send-options')
  await page.waitForSelector('[role="menu"]')
  const labels = await page.$$eval('[role="menu"] [role="menuitem"]', items => items.map(item => item.textContent))
  assert.equal(labels.length, 3)
  assert.match(labels[0], /^Send.*Ctrl\+Enter$/)
  assert.match(labels[1], /^Send when idle.*Ctrl\+Alt\+Enter$/)
  assert.match(labels[2], /^Send without waking.*Ctrl\+Alt\+Shift\+Enter$/)
  await screenshot('send-delivery-menu')
  await chooseMenuItem('Send when idle')
  await page.waitForFunction(() => window.requests.some(request => request.url.endsWith('/message')))
  let [request] = await sent()
  assert.equal(request.body.delivery, 'when-idle')
  assert.ok(request.body.clientMessageId)
  // The pending send shows in the queue with its note.
  await page.waitForFunction(() => document.querySelector('[data-message-delivery="when-idle"]')?.textContent.includes('When idle'))

  await type('FYI only.')
  await page.keyboard.down('Control'); await page.keyboard.down('Alt'); await page.keyboard.down('Shift')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Shift'); await page.keyboard.up('Alt'); await page.keyboard.up('Control')
  await page.waitForFunction(() => window.requests.filter(request => request.url.endsWith('/message')).length === 2)
  request = (await sent())[1]
  assert.equal(request.body.delivery, 'no-wake')

  await type('Ordinary follow-up.')
  await page.keyboard.down('Control')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Control')
  await page.waitForFunction(() => window.requests.filter(request => request.url.endsWith('/message')).length === 3)
  request = (await sent())[2]
  assert.equal('delivery' in request.body, false)

  // Right-click on Send opens the same menu.
  await type('Another note.')
  await page.click('[data-composer-action="send"]', { button: 'right' })
  await page.waitForSelector('[role="menu"]')
  await page.keyboard.press('Escape')
})

test('Enter mode uses Alt+Enter and Alt+Shift+Enter', async () => {
  await mount('busy&sendKey=enter')
  await type('later')
  await page.keyboard.down('Alt')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Alt')
  await page.waitForFunction(() => window.requests.length === 1)
  assert.equal((await sent())[0].body.delivery, 'when-idle')
})

test('queued messages show their delivery and can be changed or removed', async () => {
  await mount('busy&queued')
  await page.waitForSelector('[data-message-delivery="no-wake"]')
  const notes = await page.$$eval('[data-message-delivery]', items => items.map(item => [item.dataset.messageDelivery, item.textContent]))
  assert.deepEqual(notes.map(([mode]) => mode), ['now', 'when-idle', 'no-wake'])
  assert.match(notes[1][1], /When idle/)
  assert.match(notes[2][1], /Won't wake/)
  const buttons = await page.$$('[data-message-delivery] button')
  assert.equal(buttons.length, 3)
  await buttons[1].click()
  await page.waitForSelector('[role="menu"]')
  const checked = await page.$eval('[role="menuitemradio"][aria-checked="true"]', item => item.textContent)
  assert.match(checked, /Send when idle/)
  await screenshot('send-delivery-queue-menu')
  await chooseMenuItem('Send now')
  await page.waitForFunction(() => window.requests.some(request => request.url.includes('/queue/')))
  let request = await page.evaluate(() => window.requests.at(-1))
  assert.match(request.url, /\/sessions\/fixture%2Fdelivery\/queue\/c-idle$/)
  assert.equal(request.method, 'POST')
  assert.deepEqual(request.body, { delivery: 'now' })

  await (await page.$$('[data-message-delivery] button'))[2].click()
  await chooseMenuItem('Remove from queue')
  await page.waitForFunction(() => window.requests.at(-1).method === 'DELETE')
  request = await page.evaluate(() => window.requests.at(-1))
  assert.match(request.url, /\/queue\/c-quiet$/)

  // Delivered meanwhile: no error.
  await page.evaluate(() => { window.fixture.queueStatus = 409 })
  await (await page.$$('[data-message-delivery] button'))[0].click()
  await chooseMenuItem('Remove from queue')
  await wait(200)
  assert.equal(await page.evaluate(() => document.getElementById('root').textContent.includes("Couldn't change the queued message")), false)
  // A present item already sent to the model is a different race from a gone item.
  await page.evaluate(() => { window.fixture.queueCode = 'QUEUED_MESSAGE_DISPATCHED' })
  await (await page.$$('[data-message-delivery] button'))[0].click()
  await chooseMenuItem('Remove from queue')
  await page.waitForFunction(() => document.getElementById('root').textContent.includes("already sent to the model"))
  // Any other failure is reported.
  await page.evaluate(() => { window.fixture.queueStatus = 500 })
  await (await page.$$('[data-message-delivery] button'))[0].click()
  await chooseMenuItem('Remove from queue')
  await page.waitForFunction(() => document.getElementById('root').textContent.includes("Couldn't change the queued message: Synthetic failure"))
})

test('steered queue previews remain visible without a recall action', async () => {
  await mount('busy&queued&steered')
  await page.waitForFunction(() => document.getElementById('root').textContent.includes('Sent to the model'))
  assert.equal((await page.$$('[data-message-delivery] button')).length, 2)
})

test('delivered messages keep their note, in both languages', async () => {
  await mount('delivered')
  // Idle with an empty draft: the choices are visible but disabled, like Send.
  assert.equal(await page.$eval('.foxwarm-composer-send-options', element => element.disabled), true)
  const notes = await page.$$eval('[data-message-delivery]', items => items.map(item => item.textContent))
  assert.deepEqual(notes, ['Held until idle', 'Sent without waking'])
  assert.equal(await page.$('[data-message-delivery] button'), null)
  await mount('delivered&lang=zh-CN&mode=dark')
  await page.waitForFunction(() => document.querySelectorAll('[data-message-delivery]').length === 2)
  const zh = await page.$$eval('[data-message-delivery]', items => items.map(item => item.textContent))
  assert.deepEqual(zh, ['已在空闲时送达', '发送时未唤醒'])
  await screenshot('send-delivery-delivered-dark-zh')
})

test('identity mode offers no delivery choices or queue actions', async () => {
  await mount('busy&queued&identity')
  await type('hello')
  assert.equal(await page.$('.foxwarm-composer-send-options'), null)
  await page.waitForSelector('[data-message-delivery="when-idle"]')
  assert.equal(await page.$('[data-message-delivery] button'), null)
})
