// What raises the on-screen keyboard on a phone, and simple mode under a status bar, against a
// real Main. No headless browser has an on-screen keyboard; focus in an editable element is what
// raises one. FOXWARM_WEBKIT names a module exporting Playwright's `webkit` and `devices`; with it
// the same steps also run in WebKit. All data is fictional.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const host = await createHostFixture('touch-keyboard')
const SEND = '.foxwarm-composer-send-button', EDITOR = '.foxwarm-chat-composer-form .cm-content', FILES = '[data-composer-file-input]'
const PICKER = '.foxwarm-model-selector-trigger', FILTER = '[data-model-selector-popup] input[type="search"]'
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const picture = join(host.root, 'receipt.png')
const errors = []
let chromium

const model = createServer(async (request, response) => {
  for await (const _ of request);
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted.' }] }], usage: { input_tokens: 4, output_tokens: 2 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

before(async () => {
  await writeFile(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire', 'other'] } } }))
  await host.start()
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'ledger' })).status, 200)
  chromium = await host.openApp()
  chromium.on('pageerror', error => errors.push(error.message))
})
after(async () => { model.close(); await host.cleanup(); assert.deepEqual(errors, []) })

test('desktop: a click on Send during a composition sends what shows, and typing goes on', async () => {
  const page = chromium
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
  await page.bringToFront(); await page.setViewport({ width: 1280, height: 860 })
  await page.goto(host.origin); await waitForWebUiReady(page)
  await page.evaluate(() => window.foxwarmTest.switchToSession('ledger'))
  await page.waitForSelector(EDITOR, { visible: true })
  const cdp = await page.createCDPSession()
  const text = () => page.$eval(EDITOR, element => element.textContent)
  await page.click(EDITOR)
  for (const words of ['zai shi', 'ming tian']) {
    await cdp.send('Input.imeSetComposition', { text: words, selectionStart: words.length, selectionEnd: words.length })
    assert.equal(await text(), words)
    const posted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/sessions/ledger/message'))
    await page.waitForSelector(`${SEND}[data-composer-action="send"]:not(:disabled)`)
    await page.click(SEND)
    assert.equal(JSON.parse((await posted).postData()).parts[0].text, words)
    await until(async () => await text() === '' && await page.evaluate(selector => document.activeElement === document.querySelector(selector), EDITOR), 'an empty, focused message box')
  }
  await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
  await cdp.send('Input.insertText', { text: '你' })
  await until(async () => await text() === '你', 'the next composition')
  await cdp.detach()
  await page.click(SEND); await until(async () => await text() === '', 'the last send')
})

/** Dictation without a microphone or a speech service: the recording's text is final once it stops. */
function fakeDictation() {
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } })
  const node = () => ({ connect() {}, disconnect() {}, gain: {} })
  window.AudioContext = class { sampleRate = 16000; state = 'running'; destination = {}; async resume() {} async close() {} createMediaStreamSource = node; createScriptProcessor = node; createGain = node }
  const request = window.fetch
  window.fetch = (url, init) => String(url).endsWith('/asr/status') ? Promise.resolve(Response.json({ configured: true, available: true })) : request(url, init)
  const Native = window.WebSocket
  class Speech extends EventTarget {
    readyState = 1
    constructor() { super(); window.speech = this; setTimeout(() => this.emit('open')) }
    emit(type, data) { const event = data ? new MessageEvent(type, { data: JSON.stringify(data) }) : new Event(type); this['on' + type]?.(event); this.dispatchEvent(event) }
    send() {}
    close() {}
  }
  window.WebSocket = new Proxy(Native, { construct: (target, args) => String(args[0]).includes('/asr/stream') ? new Speech() : new target(...args) })
}

async function phoneInChromium(run) {
  const page = await chromium.browser().newPage()
  try {
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport(PHONE)
    await page.evaluateOnNewDocument(fakeDictation)
    await run(page, { visible: selector => page.waitForSelector(selector, { visible: true }), attach: async () => (await page.$(FILES)).uploadFile(picture) })
  } finally { await page.close() }
}
async function phoneInWebKit(run) {
  const { webkit, devices } = await import(process.env.FOXWARM_WEBKIT)
  const browser = await webkit.launch()
  try {
    const context = await browser.newContext(devices['iPhone 15'])
    await context.addInitScript(fakeDictation)
    const page = await context.newPage()
    page.on('pageerror', error => errors.push(error.message))
    // The two differences between Playwright's page and Puppeteer's that the shared steps meet.
    const waitForSelector = page.waitForSelector.bind(page)
    page.waitForSelector = (selector, { hidden, ...options } = {}) => waitForSelector(selector, { ...options, state: hidden ? 'hidden' : 'attached' })
    await page.goto(host.origin)
    await page.fill('input[type="password"]', host.token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page)
    await run(page, { visible: selector => waitForSelector(selector, { state: 'visible' }), attach: () => page.setInputFiles(FILES, picture) })
  } finally { await browser.close() }
}

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']]) {
  const typing = page => page.evaluate(selector => document.activeElement === document.querySelector(selector), EDITOR)
  const text = page => page.$eval(EDITOR, element => element.textContent)
  const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100)))))
  const editable = page => page.evaluate(() => !!document.activeElement?.matches('input, textarea, [contenteditable="true"]'))
  const dismissKeyboard = async page => { await page.evaluate(() => document.activeElement.blur()); assert.equal(await editable(page), false) }
  const send = async page => {
    await page.waitForSelector(`${SEND}[data-composer-action="send"]:not(:disabled)`)
    await page.tap(SEND)
    await until(async () => await text(page) === '', 'the draft to leave')
    await settle(page)
  }

  test(`${engine}: only touching the message box raises a phone's keyboard, and sending while typing keeps it`, { skip }, () => phone(async (page, { visible, attach }) => {
    assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    await page.goto(host.origin); await waitForWebUiReady(page)
    await page.evaluate(() => window.foxwarmTest.switchToSession('ledger'))
    await visible(EDITOR)
    await settle(page)
    assert.equal(await editable(page), false, 'opening a Session')

    await page.tap(EDITOR); await page.keyboard.type('first')
    await send(page)
    assert.equal(await typing(page), true, 'sending while typing')
    await page.keyboard.type('second')
    assert.equal(await text(page), 'second', 'the next message goes on without another touch')
    await dismissKeyboard(page)
    await send(page)
    assert.equal(await editable(page), false, 'sending with the keyboard away')

    await attach()
    await page.waitForSelector(`${SEND}:not(:disabled)`)
    await settle(page)
    assert.equal(await editable(page), false, 'adding a picture')
    await send(page)
    assert.equal(await editable(page), false, 'sending a picture')

    await page.tap(PICKER); await visible(FILTER); await settle(page)
    assert.equal(await editable(page), false, 'opening the model picker')
    await page.tap(FILTER); await settle(page)
    assert.equal(await editable(page), true, 'touching its filter')
    await page.keyboard.press('Escape'); await page.waitForSelector(FILTER, { hidden: true })
    await settle(page)
    assert.equal(await editable(page), false, 'closing it')

    await page.tap('[data-composer-voice]')
    await page.waitForFunction(() => window.speech)
    await page.evaluate(() => window.speech.emit('message', { type: 'ready' }))
    await page.waitForSelector('[data-composer-voice][aria-label^="Stop recording"]')
    await page.evaluate(() => window.speech.emit('message', { type: 'final', text: 'spoken words' }))
    await until(async () => await text(page) === 'spoken words', 'the dictated text')
    await page.waitForSelector(`${SEND}:not(:disabled)`)
    await settle(page)
    assert.equal(await editable(page), false, 'the end of a recording')
    await send(page)
  }))

  // iOS's order of events, seen on iOS 18.6: Send's press blurs the editor without ending the
  // composition, which is committed only some time after another field has focus.
  test(`${engine}: Send lets an unfinished composition end before it clears the message box`, { skip }, () => phone(async (page, { visible }) => {
    assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    const sent = async () => (await host.api('GET', '/api/sessions/ledger/history')).body.messages.filter(message => message.role === 'user').map(message => JSON.stringify(message))
    await page.goto(host.origin); await waitForWebUiReady(page)
    await page.evaluate(() => window.foxwarmTest.switchToSession('ledger'))
    await visible(EDITOR)
    for (const [letters, ends] of [[`nihao ${engine} one`, true], [`nihao ${engine} two`, false]]) {
      await page.tap(EDITOR)
      await page.evaluate(([selector, letters, ends]) => {
        const editor = document.querySelector(selector)
        window.atEnd = null
        // Typed keys would tell the editor that nothing is being composed; an IME writes the text itself.
        editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        editor.querySelector('.cm-line').textContent = letters
        document.getSelection().collapse(editor.querySelector('.cm-line').firstChild, letters.length)
        const form = editor.closest('form')
        form.addEventListener('focusin', function commit(event) {
          if (!event.target.matches('textarea')) return
          form.removeEventListener('focusin', commit)
          setTimeout(() => {
            window.atEnd = editor.textContent
            if (ends) editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
          }, 80)
        })
      }, [EDITOR, letters, ends])
      await send(page)
      assert.equal(await page.evaluate(() => window.atEnd), letters, 'the text stays until the composition ends')
      assert.equal(await typing(page), true)
      assert.equal(await page.$('.foxwarm-chat-composer-form textarea'), null)
      await page.keyboard.type('next'); assert.equal(await text(page), 'next')
      await until(async () => (await sent()).filter(message => message.includes(letters)).length === 1, `${letters} sent once`)
      await send(page)
    }
  }))

  test(`${engine}: simple mode's phone layers start below the status bar`, { skip }, () => phone(async (page, { visible }) => {
    assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    await page.goto(host.origin); await waitForWebUiReady(page)
    // Neither engine emulates a notch.
    await page.evaluate(() => document.documentElement.style.setProperty('--foxwarm-safe-area-top', '47px'))
    const clear = async (selector, layer) => {
      await visible(selector)
      const { top, surface } = await page.evaluate(([selector, layer]) => ({
        top: document.querySelector(selector).getBoundingClientRect().top,
        surface: document.querySelector(layer).getBoundingClientRect().top,
      }), [selector, layer])
      assert.equal(surface, 0, `${layer} fills the space behind the status bar`)
      assert(top >= 47 && top < 47 + 24, `${selector} starts at ${top}`)
    }
    await clear('[data-simple-drawer-open]', '[data-simple-app]')
    await page.tap('[data-simple-drawer-open]')
    await clear('[data-simple-drawer] [data-simple-sidebar-toggle]', '[data-simple-sidebar="drawer"]')
    await page.tap('[data-simple-account-card]')
    await page.tap('[data-simple-menu-channels]')
    await clear('[data-simple-setup-close]', '[data-simple-setup]')
  }))
}
