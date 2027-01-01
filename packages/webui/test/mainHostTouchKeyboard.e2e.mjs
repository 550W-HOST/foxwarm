// What raises the on-screen keyboard on a phone, what stays in view above it, and simple mode under
// a status bar, against a real Main. No headless browser has an on-screen keyboard; focus in an editable element is what
// raises one. FOXWARM_WEBKIT names a module exporting Playwright's `webkit` and `devices`; with it
// the same steps also run in WebKit. All data is fictional.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, restingBox, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const host = await createHostFixture('touch-keyboard')
const SEND = '.foxwarm-composer-send-button', EDITOR = '.foxwarm-chat-composer-form .cm-content', FILES = '[data-composer-file-input]'
const PICKER = '.foxwarm-model-selector-trigger', FILTER = '[data-model-selector-popup] input[type="search"]'
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const picture = join(host.root, 'receipt.png')
const errors = []
let chromium

const options = Array.from({ length: 6 }, (_, index) => ({ label: `Plan ${index + 1}`, description: 'What this plan costs, how long it takes and what it leaves for later.' }))
const CALLS = {
  questions: ['ask_user', { questions: [{ question: 'Which plan suits the trip?', options }, { question: 'And which one if it rains?', options }] }],
  approval: ['exec', { summary: 'Remove the old bookings', command: Array.from({ length: 30 }, (_, index) => `echo booking ${index + 1}`).join('\n') }],
}

const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const call = JSON.parse(raw).input.at(-1)?.type !== 'function_call_output' && CALLS[/TRIP:(\w+)/.exec(raw)?.[1]]
  const output = call ? { type: 'function_call', call_id: 'trip', name: call[0], arguments: JSON.stringify(call[1]) } : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted.' }] }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [output], usage: { input_tokens: 4, output_tokens: 2 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

before(async () => {
  await writeFile(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire', 'other'] } } }))
  await writeFile(join(host.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    op: env.exec\n')
  await host.start()
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'ledger' })).status, 200)
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'audit', parentSessionId: 'ledger' })).status, 200)
  assert.equal((await host.api('POST', '/api/sessions/audit/message', { text: 'Check the April invoices.' })).status, 202)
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
  await restingBox(page, EDITOR); await page.click(EDITOR)
  let sent = 0
  for (const words of ['zai shi', 'ming tian']) {
    await cdp.send('Input.imeSetComposition', { text: words, selectionStart: words.length, selectionEnd: words.length })
    assert.equal(await text(), words)
    const posted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/sessions/ledger/message'))
    await page.waitForSelector(`${SEND}[data-composer-action="send"]:not(:disabled)`)
    await page.click(SEND)
    assert.equal(JSON.parse((await posted).postData()).parts[0].text, words)
    await until(async () => await text() === '' && await page.evaluate(selector => document.activeElement === document.querySelector(selector), EDITOR), 'an empty, focused message box')
    // The first turns bring the turn scrollbar, which moves Send.
    sent += 1; await page.waitForFunction(sent => document.body.innerText.split('Noted.').length > sent, {}, sent); await restingBox(page, SEND)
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

/** A notice leaves after 4 seconds, which a slow machine can spend on loading the page. */
function lastingNotices() {
  const timeout = window.setTimeout
  window.setTimeout = (run, delay, ...args) => timeout(run, delay === 4000 ? 60_000 : delay, ...args)
}

async function phoneInChromium(run) {
  const page = await chromium.browser().newPage()
  try {
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport(PHONE)
    await page.evaluateOnNewDocument(fakeDictation); await page.evaluateOnNewDocument(lastingNotices)
    await run(page, { visible: selector => page.waitForSelector(selector, { visible: true }), resize: (width, height) => page.setViewport({ ...PHONE, width, height }), attach: async () => (await page.$(FILES)).uploadFile(picture) })
  } finally { await page.close() }
}
async function phoneInWebKit(run) {
  const { webkit, devices } = await import(process.env.FOXWARM_WEBKIT)
  const browser = await webkit.launch()
  try {
    const context = await browser.newContext(devices['iPhone 15'])
    await context.addInitScript(fakeDictation); await context.addInitScript(lastingNotices)
    const page = await context.newPage()
    // WebKit also reports the requests that a navigation ends.
    page.on('pageerror', error => { if (!error.message.endsWith('due to access control checks.')) errors.push(error.message) })
    // The two differences between Playwright's page and Puppeteer's that the shared steps meet.
    const waitForSelector = page.waitForSelector.bind(page)
    page.waitForSelector = (selector, { hidden, ...options } = {}) => waitForSelector(selector, { ...options, state: hidden ? 'hidden' : 'attached' })
    await page.goto(host.origin)
    await page.fill('input[type="password"]', host.token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page)
    await run(page, { visible: selector => waitForSelector(selector, { state: 'visible' }), resize: (width, height) => page.setViewportSize({ width, height }), attach: () => page.setInputFiles(FILES, picture) })
  } finally { await browser.close() }
}

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']]) {
  const typing = page => page.evaluate(selector => document.activeElement === document.querySelector(selector), EDITOR)
  // While it isn't written in, the box shows its draft in a row over the editor.
  const tapEditor = async page => {
    if (await page.evaluate(() => !!document.activeElement?.closest('[data-composer-editor]'))) { await page.tap(EDITOR); return }
    await page.waitForSelector('[data-composer-summary]'); await page.tap('[data-composer-summary]')
  }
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

    await tapEditor(page); await page.keyboard.type('first')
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

  const openLedger = async (page, visible) => {
    assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    await page.goto(host.origin); await waitForWebUiReady(page)
    await page.evaluate(() => window.foxwarmTest.switchToSession('ledger'))
    await visible(EDITOR)
  }
  // iOS's order of events, seen on iOS 18.6: Send's press blurs the editor without ending the
  // composition. iOS ends it later, in the editor that held it, and takes focus there to do so.
  // `ended` plays that part; `ends: false` leaves it out. Keys pressed before the end still join the
  // composition (`late`).
  const compose = async (page, letters, { ends = true, late = '' } = {}) => {
    await tapEditor(page)
    await page.evaluate(([selector, letters, ends, late]) => {
      const editor = document.querySelector(selector), line = editor.querySelector('.cm-line')
      // Typed keys would tell the editor that nothing is being composed; an IME writes the text itself.
      editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      const text = document.createTextNode(letters)
      line.querySelector('br')?.remove(); line.append(text)
      document.getSelection().collapse(text, letters.length)
      const pause = ms => new Promise(done => setTimeout(done, ms))
      let ending
      window.endComposition = () => ending ??= end()
      // As soon as iOS does: a driver may take longer than the editor waits.
      if (late) document.addEventListener('submit', () => setTimeout(window.endComposition, 40), { capture: true, once: true })
      const end = async () => {
        if (ends && document.activeElement === document.querySelector(selector)) {
          editor.focus()
          document.getSelection().collapse(text, text.length)
        }
        await pause(10)
        text.data += late
        await pause(20)
        if (ends) {
          const all = text.data
          text.data = ''; text.data = all
          editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
        }
        await pause(ends ? 100 : 600)
      }
    }, [EDITOR, letters, ends, late])
    await page.waitForSelector(`${SEND}[data-composer-action="send"]:not(:disabled)`)
  }
  // Two touches in quick succession. A driver's own tap waits for its target first, longer than the pause.
  const sendAndTouch = async (page, selector) => {
    const points = await page.evaluate(selectors => selectors.map(selector => {
      const box = [...document.querySelectorAll(selector)].find(element => element.getClientRects().length).getBoundingClientRect()
      return [box.x + box.width / 2, box.y + box.height / 2]
    }), [SEND, selector])
    const height = () => page.$eval('.foxwarm-chat-composer-form', form => form.offsetHeight), before = await height()
    await page.touchscreen.tap(...points[0])
    assert(await height() <= before, 'the message box does not grow')
    await page.touchscreen.tap(...points[1])
  }
  const ended = page => page.evaluate(() => window.endComposition())
  const received = async words => {
    const find = async () => (await host.api('GET', '/api/sessions/ledger/history')).body.messages.filter(message => message.role === 'user').map(message => JSON.stringify(message)).filter(message => message.includes(words))
    await until(async () => (await find()).length, `${words} to arrive`)
    const messages = await find()
    assert.equal(messages.length, 1, `${words} arrives once`)
    return messages[0]
  }

  for (const ends of [true, false]) {
    test(`${engine}: what follows a send during a composition stays in the message box (${ends ? 'the composition ends' : 'no end is reported'})`, { skip }, () => phone(async (page, { visible }) => {
      await openLedger(page, visible)
      for (const [step, press] of [['at once', () => sendAndTouch(page, EDITOR)], ['with the keyboard only', () => page.tap(SEND)]]) {
        const letters = `nihao ${engine} ${ends} ${step}.`
        await compose(page, letters, { ends })
        await press()
        await page.keyboard.type('zai')
        await ended(page)
        assert.equal(await typing(page), true)
        await page.keyboard.type('shi'); assert.equal(await text(page), 'zaishi')
        assert.doesNotMatch(await received(letters), /zai/)
        await until(() => page.evaluate(() => document.querySelectorAll('.foxwarm-chat-composer-form .cm-content').length === 1), 'the old editor to go')
        await send(page)
      }
      const letters = `late ${engine} ${ends} ni\u2006hao`
      await compose(page, letters, { ends, late: '\u2006z' })
      await page.tap(SEND); await ended(page)
      await page.keyboard.type('ai')
      // The late letter comes over in the frame after the end, which a headless browser may take 200ms to draw.
      await until(async () => await text(page) === 'zai', 'the late letter')
      assert.doesNotMatch(await received(letters), /z/)
      await send(page)
    }))
  }

  // Sends `letters` while they are composed, with a "z" that still joins that composition, and keeps
  // the editor it went to for longer than drivers need for the next step.
  const sendWithLateLetter = async (page, letters) => {
    await page.evaluate(() => {
      if (window.held) return
      window.held = true
      const timeout = window.setTimeout.bind(window)
      window.setTimeout = (run, ms, ...rest) => timeout(run, ms === 500 ? 5000 : ms, ...rest)
    })
    await compose(page, letters, { ends: false, late: '\u2006z' })
    await page.tap(SEND)
    await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].some(editor => editor.textContent.endsWith('\u2006z')))
  }

  test(`${engine}: the next send takes a letter that joined the sent composition`, { skip }, () => phone(async (page, { visible }) => {
    await openLedger(page, visible)
    await sendWithLateLetter(page, `first ${engine} ni\u2006hao`)
    // A hardware keyboard's Tab doesn't stop at the editor that is on its way out.
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('.cm-editor[aria-hidden]')), false)
    await tapEditor(page); await page.keyboard.type(`ai ${engine} second`)
    await page.tap(SEND)
    await received(`zai ${engine} second`); await received(`first ${engine} ni\u2006hao`)
    await settle(page); assert.equal(await text(page), '')
    assert.equal(await page.evaluate(() => document.querySelectorAll('.foxwarm-chat-composer-form .cm-content').length), 1)
  }))

  test(`${engine}: a recording starts after a letter that joined the sent composition`, { skip }, () => phone(async (page, { visible }) => {
    await openLedger(page, visible)
    await sendWithLateLetter(page, `spoken ${engine} ni\u2006hao`)
    await page.tap('[data-composer-voice]')
    await page.waitForFunction(() => window.speech)
    await page.evaluate(() => window.speech.emit('message', { type: 'ready' }))
    // The recording locks the editor, so the letter must be in it before.
    await until(() => page.evaluate(() => document.querySelectorAll('.foxwarm-chat-composer-form .cm-content').length === 1), 'the old editor to go')
    await page.evaluate(() => window.speech.emit('message', { type: 'final', text: 'recorded speech' }))
    await until(async () => await text(page) === 'zrecorded speech', 'the letter and the recorded words')
    await settle(page); assert.equal(await editable(page), false)
    await send(page)
  }))

  test(`${engine}: leaving right after a send during a composition sends all of it`, { skip }, () => phone(async (page, { visible }) => {
    await openLedger(page, visible)
    await tapEditor(page); await page.keyboard.type(`prefix ${engine}:`)
    await compose(page, 'back nihao')
    await sendAndTouch(page, '.mobile-header-back'); await ended(page)
    await received(`prefix ${engine}:back nihao`)
    assert.equal(await editable(page), false)
    await page.evaluate(() => window.foxwarmTest.switchToSession('ledger')); await visible(EDITOR); await settle(page)
    assert.equal(await text(page), '')
  }))

  test(`${engine}: a recording started right after a send during a composition keeps its words`, { skip }, () => phone(async (page, { visible }) => {
    await openLedger(page, visible)
    await compose(page, `record ${engine} nihao`)
    await sendAndTouch(page, '[data-composer-voice]')
    await page.waitForFunction(() => window.speech)
    await page.evaluate(() => window.speech.emit('message', { type: 'ready' }))
    await ended(page); await received(`record ${engine} nihao`)
    await page.evaluate(() => window.speech.emit('message', { type: 'final', text: 'recorded speech' }))
    await until(async () => await text(page) === 'recorded speech', 'the recorded words')
    await settle(page); assert.equal(await editable(page), false)
    await send(page)
  }))

  test(`${engine}: a send during a composition takes its text and picture from the same draft`, { skip }, () => phone(async (page, { visible, attach }) => {
    await openLedger(page, visible)
    await attach()
    const remove = '[data-attachment-preview-ref] button[aria-label^="Remove"]'
    await page.waitForSelector(remove)
    await compose(page, `picture ${engine} nihao`)
    await sendAndTouch(page, remove)
    assert.equal(await page.evaluate(selector => !!document.querySelector(selector), remove), false, 'nothing of the sent message is left to remove')
    const message = await received(`picture ${engine} nihao`)
    assert.match(message, /receipt\.png/)
    await ended(page); assert.equal(await text(page), '')
  }))

  test(`${engine}: a send during a composition doesn't take focus back from what is opened next`, { skip }, () => phone(async (page, { visible }) => {
    await openLedger(page, visible)
    for (const ends of [true, false]) {
      await compose(page, `picker ${engine} ${ends}`, { ends })
      await sendAndTouch(page, PICKER)
      await visible(FILTER); await ended(page)
      assert.equal(await editable(page), false)
      await page.tap(FILTER); await page.keyboard.type('wi')
      assert.equal(await page.$eval(FILTER, input => input.value), 'wi')
      await page.keyboard.press('Escape'); await page.waitForSelector(FILTER, { hidden: true })
      assert.equal(await text(page), '')
    }
  }))

  test(`${engine}: simple mode's phone layers start below the status bar and end above the keyboard`, { skip }, () => phone(async (page, { visible, resize }) => {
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
    // Neither engine raises a keyboard. With one up, iOS shows a lower part of the page, and
    // main.tsx publishes which.
    const followsKeyboard = async layer => assert.deepEqual(await page.evaluate(layer => {
      const root = document.documentElement.style, box = () => { const { top, bottom } = document.querySelector(layer).getBoundingClientRect(); return [top, bottom] }
      const before = box()
      root.setProperty('--foxwarm-app-height', '300px'); root.setProperty('--foxwarm-app-top-offset', '200px')
      const during = box()
      root.removeProperty('--foxwarm-app-height'); root.setProperty('--foxwarm-app-top-offset', '0px')
      return [during, box().join() === before.join()]
    }, layer), [[200, 500], true], `${layer} keeps to what the keyboard leaves visible`)
    await clear('[data-simple-drawer-open]', '[data-simple-app]'); await followsKeyboard('[data-simple-app]')
    await page.tap('[data-simple-drawer-open]')
    await clear('[data-simple-drawer] [data-simple-sidebar-toggle]', '[data-simple-sidebar="drawer"]')
    await page.tap('[data-simple-account-card]')
    await page.tap('[data-simple-menu-channels]')
    await clear('[data-simple-setup-close]', '[data-simple-setup]'); await followsKeyboard('[data-simple-setup]')
    await page.tap('[data-simple-setup-close]')
    // Finished work folds away once a newer message was sent.
    await visible('[data-progress-finished], [data-progress-card="audit"]')
    if (!await page.evaluate(() => !!document.querySelector('[data-progress-card="audit"]'))) await page.tap('[data-progress-finished]')
    await visible('[data-progress-card="audit"]'); await page.tap('[data-progress-card="audit"]')
    await clear('[data-child-view-close]', '[data-child-view] aside'); await followsKeyboard('[data-child-view]')
    // Beside the page on a wider window, such as a tablet's.
    await resize(1024, 768)
    await page.evaluate(() => document.documentElement.style.setProperty('--foxwarm-safe-area-right', '14px'))
    await page.waitForFunction(() => document.querySelector('[data-child-view]').getBoundingClientRect().left > 0)
    await clear('[data-child-view-close]', '[data-child-view] aside')
    assert(await page.$eval('[data-child-view-close]', close => close.getBoundingClientRect().right) <= 1024 - 14)
  }))
}

let trip
/** A topic whose background work asks two questions and waits for an approval. */
const planTrip = () => trip ??= (async () => {
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'trip' })).status, 200)
  // Simple mode lists a topic once it has a message.
  assert.equal((await host.api('POST', '/api/sessions/trip/message', { text: 'Plan the trip.' })).status, 202)
  for (const kind of ['questions', 'approval']) {
    assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'trip-' + kind, parentSessionId: 'trip' })).status, 200)
    assert.equal((await host.api('POST', `/api/sessions/trip-${kind}/message`, { text: 'TRIP:' + kind })).status, 202)
  }
})()

const DOCK = '[data-question-dock]', BODY = '[data-question-dock-body]', FIELD = `${BODY} textarea`
/** What main.tsx publishes for a keyboard in iOS Safari: 395 of the page's pixels are visible, from the 268th on. */
// A style sheet's !important, so that a headless WebKit's late first `resize` doesn't end it.
const raiseKeyboard = page => page.evaluate(() => {
  const root = document.documentElement, sheet = document.head.appendChild(document.createElement('style'))
  sheet.id = 'test-keyboard'
  sheet.textContent = ':root { --foxwarm-app-height: 395px !important; --foxwarm-app-top-offset: 268px !important }'
  root.setAttribute('data-foxwarm-viewport-pinned', '')
  root.toggleAttribute = () => true
  // WebKit applies the sheet with its next frame.
  return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))))
})
const lowerKeyboard = page => page.evaluate(() => {
  document.getElementById('test-keyboard').remove()
  delete document.documentElement.toggleAttribute
  document.documentElement.removeAttribute('data-foxwarm-viewport-pinned')
  return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))))
})
const boxes = (page, ...selectors) => page.evaluate(selectors => selectors.map(selector => {
  const { top, bottom } = [...document.querySelectorAll(selector)].find(element => element.getClientRects().length).getBoundingClientRect()
  return { top: Math.round(top), bottom: Math.round(bottom) }
}), selectors)

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']]) {
  for (const mode of ['full', 'simple']) {
    const header = mode === 'full' ? '.mobile-chat-floating-header' : '[data-simple-header]', FORM = '.foxwarm-chat-composer-form'
    const start = async (page, visible) => {
      await planTrip()
      assert.equal((await host.api('POST', '/api/webui/settings', { mode })).status, 200)
      await page.goto(host.origin); await waitForWebUiReady(page)
      if (mode === 'full') return
      await page.tap('[data-simple-drawer-open]'); await visible('[data-simple-topic="trip"]'); await page.tap('[data-simple-topic="trip"]')
    }

    test(`${engine}: a question or approval stays between the header and the keyboard (${mode} mode)`, { skip }, () => phone(async (page, { visible }) => {
      await start(page, visible)
      for (const kind of ['questions', 'approval']) {
        if (mode === 'full') await page.evaluate(id => window.foxwarmTest.switchToSession(id), 'trip-' + kind)
        else { const tab = `[data-dock-item-session="trip-${kind}"]`; await visible(tab); await page.tap(tab) }
        await visible(kind === 'questions' ? FIELD : `${BODY} [data-approval-form]`)
        // Simple mode's notice about another topic moves the page down for ten seconds.
        await until(() => page.evaluate(() => !document.querySelector('[data-notice-stack] [role="status"]')), 'no notice')
        // A headless WebKit's late first `resize` still moves things after they show.
        const places = async () => JSON.stringify(await boxes(page, header, DOCK, BODY, FORM))
        let rest
        do { rest = await places(); await new Promise(done => setTimeout(done, 400)) } while (rest !== await places())
        if (kind === 'questions') await page.tap(FIELD)
        await raiseKeyboard(page)
        const above = async () => {
          const [head, dock, body, actions, form] = await boxes(page, header, DOCK, BODY, `${BODY} [data-dock-actions]`, FORM)
          return { fits: dock.top >= head.bottom && body.bottom <= dock.bottom && dock.bottom <= form.top && form.bottom <= 268 + 395, whole: actions.bottom <= body.bottom && actions.top - body.top > 60, from: body.top, to: actions.top }
        }
        await until(async () => { const now = await above(); return now.fits && now.whole }, `the ${kind} to fit`)
        if (kind === 'questions') await until(async () => { const { from, to } = await above(), [field] = await boxes(page, FIELD); return field.top >= from && field.bottom <= to }, 'the field being filled in to show')
        // Everything else is a scroll away: the question and its options, or what is to be approved.
        const parts = kind === 'questions' ? [`${BODY} legend`, ...options.map(option => `${BODY} [data-question-option="${option.label}"]`)] : [`${BODY} [data-approval-form] > *`]
        for (const part of parts) {
          await page.$eval(part, element => element.scrollIntoView({ block: 'nearest' }))
          const { fits, from, to } = await above(), [box] = await boxes(page, part)
          assert(fits && box.top >= from && box.top < to - 20, `${part} can be read: ${JSON.stringify({ box, from, to })}`)
        }
        await page.evaluate(() => document.activeElement.blur())
        await lowerKeyboard(page)
        await until(async () => JSON.stringify(await boxes(page, header, DOCK, BODY, FORM)) === rest, 'everything back in its place')
      }
    }))

    test(`${engine}: a notice stays in its strip above the page over a keyboard (${mode} mode)`, { skip }, () => phone(async page => {
      assert.equal((await host.api('POST', '/api/webui/settings', { mode })).status, 200)
      // A push target that no longer exists says so in a notice, in both modes.
      await page.goto(`${host.origin}/?notice#push=${'0'.repeat(32)}`)
      if (mode === 'full') { await page.waitForFunction(() => window.foxwarmTest?.switchToSession); await page.evaluate(() => window.foxwarmTest.switchToSession('ledger')) }
      const strip = () => page.evaluate(header => {
        const [notice, head] = ['[data-notice-stack] [role="status"]', header].map(selector => [...document.querySelectorAll(selector)].find(element => element.getClientRects().length)?.getBoundingClientRect())
        return notice && head && { notice: Math.round(notice.top), ends: Math.round(notice.bottom), header: Math.round(head.top) }
      }, header)
      let rest
      await until(async () => { rest = await strip(); return rest && rest.notice >= 0 && rest.header >= rest.ends }, 'the notice above the header')
      await raiseKeyboard(page)
      await until(async () => { const up = await strip(); return up && Object.keys(rest).every(key => up[key] === rest[key] + 268) }, 'both to follow what the keyboard leaves visible')
    }))
  }
}
