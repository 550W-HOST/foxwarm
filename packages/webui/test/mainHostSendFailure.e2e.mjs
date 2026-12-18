// Errors and offline sending on a real Main with a scripted Responses provider:
// - a failed model request reads as one card, explained in the interface language, with its
//   next steps (model settings, Retry) and the provider's original text under Details;
// - a send that gets no response keeps the draft and says so beside it, also after reconnecting;
//   a resend clears the notice, and a send that arrived after all leaves the draft once its
//   message shows up;
// - typing continues while a send is in flight, and only the sent content leaves the draft.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes desktop and phone screenshots in English and Chinese.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'
import { shot } from './screenshots.mjs'

const DESKTOP = { width: 1280, height: 800 }
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const CHAT = '.foxwarm-chat-root'
const EDITOR = `${CHAT} .cm-content`

function mockProvider() {
  const requests = []
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body.model)
    if (body.model === 'denied') {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Access denied for this model.', type: 'permission_error' } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r' + requests.length, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted.' }] }], usage: { input_tokens: 4, output_tokens: 2 } } }) + '\n\n')
    response.end()
  })
  return {
    requests,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    stop: () => new Promise(done => server.close(done)),
  }
}

const modelsYaml = (baseUrl, model) => `default: local/${model}\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic\n    models: [wire, denied]\n`

async function withHost(name, model, run) {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture(name)
  try {
    await fixture.start()
    await fixture.save(modelsYaml(baseUrl, model))
    const page = await fixture.openApp()
    // Offline tests close the realtime socket the way a lost connection does.
    await page.evaluateOnNewDocument(() => {
      const Native = window.WebSocket
      window.__fixtureSockets = []
      window.WebSocket = class extends Native { constructor(...args) { super(...args); window.__fixtureSockets.push(this) } }
    })
    await run({ fixture, page, provider })
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
}

/** Reloads into one mode, language and viewport with the main conversation open. */
async function open(fixture, page, { mode, locale, viewport }) {
  assert.equal((await fixture.api('POST', '/api/webui/settings', { mode })).status, 200)
  await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
  await page.setViewport(viewport)
  await page.reload({ waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
  if (mode === 'full') await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
  await page.waitForSelector(`${CHAT}[data-chat-connection-state="connected"] .cm-content`, { timeout: 20000 })
}

const composerText = page => page.$eval(EDITOR, element => element.textContent)
const timelineText = page => page.$eval('.foxwarm-chat-messages', element => element.innerText)
async function type(page, text) {
  await page.click(EDITOR)
  await page.keyboard.type(text)
}
// A click that leaves focus in the editor, so typing can go on while the send is in flight.
const send = page => page.$eval(`${CHAT} form button[type="submit"]`, button => button.click())

async function goOffline(page) {
  await page.setOfflineMode(true)
  // Close whatever socket is current until the Chat reports the lost connection.
  await until(() => page.evaluate(() => {
    window.__fixtureSockets.forEach(socket => socket.close())
    return document.querySelector('.foxwarm-chat-root')?.dataset.chatConnectionState === 'reconnecting'
  }), 'the Chat reconnecting')
}
async function goOnline(page) {
  await page.setOfflineMode(false)
  await page.waitForSelector(`${CHAT}[data-chat-connection-state="connected"]`, { timeout: 20000 })
}

test('a failed model request is one card with next steps in the interface language', async () => {
  await withHost('request-failed', 'denied', async ({ fixture, page, provider }) => {
    const en = await catalog('timeline'), zh = await catalog('timeline', 'zh-CN')
    const common = await catalog('common')
    await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    await type(page, 'Hello')
    await send(page)
    const card = '[data-system-event][data-event-severity="error"]'
    await page.waitForSelector(card, { timeout: 20000 })
    await until(() => page.$(`${card} [data-event-action="retry"]`), 'Retry on the failure card')
    const view = () => page.evaluate(selector => {
      const cards = [...document.querySelectorAll(selector)]
      const last = cards.at(-1)
      return {
        cards: cards.length,
        heading: last.querySelector('h3').textContent,
        details: last.querySelector('[data-event-details] pre')?.textContent,
        actions: [...last.querySelectorAll('[data-event-action]')].map(button => button.dataset.eventAction),
        retries: document.querySelectorAll('[data-event-action="retry"]').length,
        statusError: !!document.querySelector('[data-processing-status-slot] [data-runtime-presentation="error"]'),
      }
    }, card)
    let state = await view()
    assert.equal(state.heading, `Request failed: ${en.text('timeline.notice.cause.permission', { model: 'local/denied' })}`)
    assert.match(state.details, /Provider response: 403/, 'the provider text stays under Details')
    assert.deepEqual(state.actions, ['open-model-settings', 'retry'])
    assert.equal(state.statusError, false, 'the status row does not repeat the failure')
    assert.equal(await page.$eval(`${card} [data-event-action="retry"]`, button => button.textContent), common.text('common.retry'))
    await shot(page, { journey: 'J15', step: 'errors', caption: 'A failed request: one card with model settings and Retry', name: 'request-failed-en-desktop' })

    // Retry continues the turn: the provider is asked again. The earlier failure folds into the
    // turn's activity, and the new card is the one with Retry.
    const before = provider.requests.length
    const firstCard = await page.$(card)
    await page.click(`${card} [data-event-action="retry"]`)
    await until(() => provider.requests.length > before, 'the provider asked again')
    await until(() => page.evaluate((selector, first) => {
      const button = document.querySelector(`${selector} [data-event-action="retry"]`)
      return !!button && !button.disabled && button.closest(selector) !== first
    }, card, firstCard), 'Retry on the new card')
    state = await view()
    assert.equal(state.retries, 1)
    assert.equal(state.statusError, false)

    await open(fixture, page, { mode: 'full', locale: 'zh-CN', viewport: DESKTOP })
    await page.waitForSelector(`${card} [data-event-action="retry"]`)
    assert.equal((await view()).heading, `请求失败：${zh.text('timeline.notice.cause.permission', { model: 'local/denied' })}`)
    await shot(page, { journey: 'J15', step: 'errors', caption: 'A failed request: one card with model settings and Retry', name: 'request-failed-zh-desktop' })

    // Simple mode on a phone shows the same card.
    for (const locale of ['zh-CN', 'en']) {
      await open(fixture, page, { mode: 'simple', locale, viewport: PHONE })
      await page.waitForSelector(`[data-simple-app] ${card} [data-event-action="retry"]`, { timeout: 20000 })
      assert.equal((await view()).statusError, false)
      await page.$eval(card, element => element.scrollIntoView({ block: 'center' }))
      await shot(page, { journey: 'J15', step: 'errors', caption: 'A failed request on a phone', name: `request-failed-${locale === 'en' ? 'en' : 'zh'}-phone` })
    }
  })
})

test('a send without a response keeps the draft and says so, also after reconnecting', async () => {
  await withHost('send-failed', 'wire', async ({ fixture, page }) => {
    const alert = `${CHAT} [data-composer-send-failure]`
    const shots = [['en', PHONE, 'simple'], ['zh-CN', PHONE, 'simple'], ['en', DESKTOP, 'full'], ['zh-CN', DESKTOP, 'full']]
    for (const [locale, viewport, mode] of shots) {
      const composer = await catalog('composer', locale)
      await open(fixture, page, { mode, locale, viewport })
      await goOffline(page)
      const text = `Remind me to bring an umbrella (${locale}, ${mode}).`
      await type(page, text)
      await send(page)
      await page.waitForSelector(alert)
      assert.equal(await page.$eval(alert, element => element.dataset.composerSendFailure), 'network')
      assert.equal(await page.$eval(alert, element => element.textContent), composer.text('composer.sendFailed.network'))
      assert.equal(await composerText(page), text, 'the text stays in the box')
      assert.equal(await page.$(`${CHAT} [data-system-event]`), null, 'no timeline notice repeats it')
      await shot(page, { journey: 'J03', step: 'send-failed', caption: 'A message that could not be sent stays in the box', name: `send-failed-${locale === 'en' ? 'en' : 'zh'}-${viewport === PHONE ? 'phone' : 'desktop'}` })

      // Reconnecting reloads the history; the notice and the draft stay.
      await goOnline(page)
      await sleep(500)
      assert.equal(await composerText(page), text)
      assert.ok(await page.$(alert), 'the notice outlives the reconnect')
      assert.ok(!(await timelineText(page)).includes(text))

      // A reload restores the unsent text from the saved draft (the notice was page state).
      await open(fixture, page, { mode, locale, viewport })
      await until(async () => await composerText(page) === text, 'the draft after a reload')

      // Sending again works and clears both.
      await send(page)
      await until(async () => (await timelineText(page)).includes(text), 'the resent message in the conversation')
      await until(async () => await composerText(page) === '' && !await page.$(alert), 'an empty box without the notice')
    }
  })
})

test('typing goes on during a slow send, and a send that arrived anyway leaves the draft', async () => {
  await withHost('send-in-flight', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    let behavior = 'delay'
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.method() !== 'POST' || !request.url().endsWith('/api/sessions/main/message')) { void request.continue(); return }
      if (behavior === 'delay') { setTimeout(() => void request.continue(), 1500); return }
      // The server takes the message, but the browser never sees the response.
      void fixture.api('POST', '/api/sessions/main/message', JSON.parse(request.postData()))
        .then(response => { assert.ok(response.status < 300, String(response.status)); return request.abort('internetdisconnected') })
    })

    await type(page, 'first message')
    await send(page)
    await page.keyboard.type('\nsecond thought')
    assert.equal(await page.$eval(`${CHAT} form button[type="submit"]`, button => button.disabled), true, 'Send waits for the request')
    await until(async () => (await timelineText(page)).includes('first message'), 'the first message in the conversation')
    await until(async () => await composerText(page) === 'second thought', 'only the sent text leaves the box')

    // Clear the box, then a send whose response is lost.
    await page.click(EDITOR)
    await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    behavior = 'lost-response'
    await type(page, 'arrived anyway')
    await send(page)
    // The notice may already be gone when the message shows up quickly; either way the draft clears.
    await until(async () => (await timelineText(page)).includes('arrived anyway'), 'the message that arrived')
    await until(async () => await composerText(page) === '' && !await page.$(`${CHAT} [data-composer-send-failure]`), 'the draft without the delivered message')
    assert.equal((await timelineText(page)).split('arrived anyway').length - 1, 1)
  })
})

test('a send in flight survives switching away, clearing, Chinese input and an open pasted-text editor', async () => {
  await withHost('send-held', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'other' })).status, 200)
    const held = [], posts = []
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/sessions/main/message')) { posts.push(request.postData()); held.push(request); return }
      void request.continue()
    })
    const release = async text => {
      await until(() => held.length > 0, 'a held send')
      void held.shift().continue()
      await until(async () => (await timelineText(page)).includes(text), `"${text}" in the conversation`)
    }
    const saved = () => page.evaluate(() => {
      const value = localStorage.getItem('composer_draft_v1_main')
      return value ? JSON.parse(value).segments.map(segment => segment.text ?? '').join('') : ''
    })
    const clear = async () => {
      await page.click(EDITOR)
      await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
      await page.keyboard.press('Backspace')
    }
    const sendDisabled = () => page.$eval(`${CHAT} form button[type="submit"]`, button => button.disabled)

    // Switching away and back: Send stays disabled until the first send is answered, and the
    // answer edits the draft of the composer that is mounted then.
    await type(page, 'prefix')
    await send(page)
    await page.keyboard.type(' tail')
    await page.evaluate(() => window.foxwarmTest.switchToSession('other'))
    await page.waitForSelector(`${CHAT}[data-chat-session-id="other"] .cm-content`)
    await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await page.waitForSelector(`${CHAT}[data-chat-session-id="main"] .cm-content`)
    await until(async () => await composerText(page) === 'prefix tail', 'the draft after switching back')
    assert.equal(await sendDisabled(), true, 'the first send is still in flight')
    await page.click(EDITOR)
    await page.keyboard.press('End')
    await page.keyboard.type(' more')
    await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
    await release('prefix')
    await until(async () => await composerText(page) === 'tail more' && await saved() === 'tail more', 'only the sent prefix leaves the draft')
    assert.equal(posts.length, 1, 'no second send while the first was in flight')

    // Cleared during the send and typed again with the same start: nothing is taken off.
    await clear()
    await type(page, 'yes')
    await send(page)
    await clear()
    await page.keyboard.type('yesterday')
    await release('yes')
    await sleep(300)
    assert.equal(await composerText(page), 'yesterday')
    assert.equal(await saved(), 'yesterday')

    // Chinese input still composing when the answer arrives: the sent text goes once it is committed.
    await clear()
    await type(page, 'first')
    await send(page)
    const cdp = await page.createCDPSession()
    await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
    await release('first')
    await sleep(300)
    assert.equal(await composerText(page), 'firstni', 'the composition is left alone')
    await cdp.send('Input.insertText', { text: '你' })
    await until(async () => await composerText(page) === '你' && await saved() === '你', 'the committed character without the sent text')

    // A pasted block open for editing when the answer arrives keeps its unsaved edit.
    await clear()
    await type(page, 'p1')
    await send(page)
    await page.$eval(EDITOR, (element, text) => {
      const data = new DataTransfer()
      data.setData('text/plain', text)
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, 'long pasted line\n'.repeat(80))
    await page.click(`${CHAT} [data-composer-block-open]`)
    const textarea = '[role="dialog"] textarea'
    await page.waitForSelector(textarea)
    await page.$eval(textarea, element => { element.select() })
    await page.keyboard.type('newly edited')
    await release('p1')
    await sleep(300)
    assert.equal(await page.$eval(textarea, element => element.value), 'newly edited', 'the editor stays open with its edit')
    await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find(button => button.textContent === 'Save').click())
    await until(async () => !await page.$(textarea), 'the pasted-text editor closed')
    await until(async () => (await saved()).trim() === 'newly edited', 'the saved block without the sent text')
  })
})
