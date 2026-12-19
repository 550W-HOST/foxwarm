// Errors and offline sending on a real Main with a scripted Responses provider:
// - a failed model request reads as one card, explained in the interface language, with its
//   next steps (model settings, Retry) and the provider's original text under Details;
// - a send that gets no response keeps the draft and says so beside it until the connection is back;
//   a resend clears the notice, and a send that arrived after all leaves the draft once its
//   message shows up;
// - typing continues while a send is in flight, and only the sent content leaves the draft.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes desktop and phone screenshots in English and Chinese.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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

const sendState = page => page.evaluate(() => ({ sending: !!document.querySelector('.foxwarm-chat-root form[aria-busy="true"]') }))
const composerText = page => page.$eval(EDITOR, element => element.textContent)
const timelineText = page => page.$eval('.foxwarm-chat-messages', element => element.innerText)
async function type(page, text) {
  await page.click(EDITOR)
  await page.keyboard.type(text)
}
// A click that leaves focus in the editor, so typing can go on while the send is in flight.
const send = async page => {
  await page.waitForSelector(`${CHAT} form button[type="submit"]:not(:disabled)`)
  await page.$eval(`${CHAT} form button[type="submit"]`, button => button.click())
}

async function newline(page) {
  await page.keyboard.down('Shift'); await page.keyboard.press('Enter'); await page.keyboard.up('Shift')
}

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

test('a send without a response keeps the draft and says so until the connection is back', async () => {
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

      // Reconnecting reloads the history: the connection notice goes, the draft stays.
      await goOnline(page)
      await until(async () => !(await page.$(alert)), 'the connection notice goes once the connection is back')
      assert.equal(await composerText(page), text)
      assert.ok(!(await timelineText(page)).includes(text))

      // A reload restores the unsent text from the saved draft (the notice was page state).
      await open(fixture, page, { mode, locale, viewport })
      await until(async () => await composerText(page) === text, 'the draft after a reload')

      // Sending again works and clears both.
      await send(page)
      await until(async () => (await timelineText(page)).includes(text), 'the resent message in the conversation')
      await until(async () => !(await sendState(page)).sending, 'the resend answered')
      assert.equal(await composerText(page), '')
      assert.equal(await page.$(alert), null)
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
    await newline(page)
    await page.keyboard.type('second thought')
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
    // While the POST is pending, the optimistic row and the already empty draft would pass
    // both checks. Losing the response can remove that row before the real message arrives.
    await until(async () => !(await sendState(page)).sending, 'the send with the lost response settled')
    await until(async () => (await timelineText(page)).includes('arrived anyway'), 'the message that arrived')
    await until(async () => await composerText(page) === '' && !await page.$(`${CHAT} [data-composer-send-failure]`), 'the draft without the delivered message')
    assert.equal((await timelineText(page)).split('arrived anyway').length - 1, 1)
  })
})

test('sending moves the text out at once; failures put it back, even after switching away, during Chinese input or an open pasted-text editor', async () => {
  await withHost('send-held', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'other' })).status, 200)
    const held = [], posts = []
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/sessions/main/message')) { posts.push(JSON.parse(request.postData())); held.push(request); return }
      void request.continue()
    })
    const next = async () => { await until(() => held.length > 0, 'a held send'); return held.shift() }
    const succeed = async text => {
      void (await next()).continue()
      await until(async () => (await timelineText(page)).includes(text), `"${text}" in the conversation`)
    }
    // The browser gets no response; a test may hand the captured body to the server later.
    const lose = async () => { await (await next()).abort('internetdisconnected') }
    const saved = () => page.evaluate(() => {
      const value = localStorage.getItem('composer_draft_v1_main')
      return value ? JSON.parse(value).segments.map(segment => segment.type === 'pasted-text' ? `[${segment.text}]` : segment.text ?? '').join('') : ''
    })
    const draftIs = (text, what) => until(async () => await composerText(page) === text.replaceAll('\n', '') && await saved() === text, what)
    const clear = async () => {
      await page.click(EDITOR)
      await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
      await page.keyboard.press('Backspace')
    }
    const sendDisabled = () => page.$eval(`${CHAT} form button[type="submit"]`, button => button.disabled)
    const updateReloadAllowed = () => page.evaluate(() => window.dispatchEvent(new Event('foxwarm-before-update-reload', { cancelable: true })))
    const failureShown = () => page.$(`${CHAT} [data-composer-send-failure]`).then(Boolean)

    // Switching away and back: Send and update reloads wait for the first send; it succeeds and
    // the draft keeps only what was written meanwhile.
    await type(page, 'prefix')
    await send(page)
    assert.equal(await composerText(page), '', 'the sent text leaves the box at once')
    await page.keyboard.type('tail')
    await page.evaluate(() => window.foxwarmTest.switchToSession('other'))
    await page.waitForSelector(`${CHAT}[data-chat-session-id="other"] .cm-content`)
    assert.equal(await updateReloadAllowed(), false, 'a send in flight blocks the update reload from another Session')
    await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await page.waitForSelector(`${CHAT}[data-chat-session-id="main"] .cm-content`)
    await until(async () => await composerText(page) === 'tail', 'the draft after switching back')
    assert.equal(await sendDisabled(), true, 'the first send is still in flight')
    assert.equal(await updateReloadAllowed(), false)
    await page.click(EDITOR)
    await page.keyboard.press('End')
    await page.keyboard.type(' more')
    await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
    await succeed('prefix')
    await draftIs('tail more', 'the text written meanwhile')
    assert.equal(posts.length, 1, 'no second send while the first was in flight')
    assert.equal(await updateReloadAllowed(), true)

    // A failure after switching away goes back into that Session's saved draft.
    await clear()
    await type(page, 'away')
    await send(page)
    await page.evaluate(() => window.foxwarmTest.switchToSession('other'))
    await page.waitForSelector(`${CHAT}[data-chat-session-id="other"] .cm-content`)
    await lose()
    await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await page.waitForSelector(`${CHAT}[data-chat-session-id="main"] .cm-content`)
    await draftIs('away', 'the failed send back in the draft')
    assert.ok(await failureShown())

    // Resending the same text: the earlier attempt arriving late removes nothing written since.
    await send(page)
    assert.equal(await failureShown(), false, 'a new send replaces the old notice')
    await type(page, 'awayday')
    assert.ok((await fixture.api('POST', '/api/sessions/main/message', posts.at(-2))).status < 300, 'the first attempt arrives late')
    await succeed('away')
    await sleep(300)
    await draftIs('awayday', 'the text written after the resend')

    // A failed send without a response that arrives later: the restored text leaves again,
    // the text written after it stays.
    await clear()
    await type(page, 'yes')
    await send(page)
    await lose()
    await draftIs('yes', 'the failed send back')
    await page.click(EDITOR)
    await page.keyboard.press('End')
    await newline(page)
    await page.keyboard.type('yesterday')
    assert.ok((await fixture.api('POST', '/api/sessions/main/message', posts.at(-1))).status < 300, 'it arrives after all')
    await until(async () => (await timelineText(page)).includes('yes'), 'the message that arrived')
    await draftIs('yesterday', 'only the arrived text leaves the draft')
    assert.equal(await failureShown(), false)

    // Chinese input while the send fails: the text comes back once the character is chosen.
    await clear()
    await type(page, 'first')
    await send(page)
    const cdp = await page.createCDPSession()
    await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
    await lose()
    await sleep(300)
    assert.equal(await composerText(page), 'ni', 'the composition is left alone')
    await cdp.send('Input.insertText', { text: '你' })
    await draftIs('first\n你', 'the failed send in front of the chosen character')
    // And while it succeeds: nothing changes.
    await clear()
    await type(page, 'second')
    await send(page)
    await cdp.send('Input.imeSetComposition', { text: 'hao', selectionStart: 3, selectionEnd: 3 })
    await succeed('second')
    await cdp.send('Input.insertText', { text: '好' })
    await draftIs('好', 'only the chosen character')

    // A pasted block open for editing when the send fails keeps its unsaved edit.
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
    await lose()
    await sleep(300)
    assert.equal(await page.$eval(textarea, element => element.value), 'newly edited', 'the editor stays open with its edit')
    await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find(button => button.textContent === 'Save').click())
    await until(async () => !await page.$(textarea), 'the pasted-text editor closed')
    await until(async () => await saved() === 'p1\n[newly edited]', 'the failed send in front of the saved block')
  })
})

test('a page reloaded during a send: an undelivered message comes back with a notice, a delivered one does not', async () => {
  await withHost('send-reload', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    const composer = await catalog('composer')
    const alert = `${CHAT} [data-composer-send-failure]`
    let deliver = false, delivered = 0
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.method() !== 'POST' || !request.url().endsWith('/api/sessions/main/message')) { void request.continue(); return }
      // The request never gets a response before the reload; with `deliver`, the server has it.
      if (deliver) void fixture.api('POST', '/api/sessions/main/message', JSON.parse(request.postData())).then(response => { delivered = response.status })
    })
    const sentAndReloaded = async text => {
      await type(page, text)
      await send(page)
      await until(async () => await composerText(page) === '', 'the sent text out of the box')
      await page.keyboard.type('written meanwhile')
      if (deliver) await until(() => delivered > 0, 'the message on the server').then(() => assert.ok(delivered < 300, String(delivered)))
      await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    }

    await sentAndReloaded('lost in the reload')
    await until(async () => await composerText(page) === 'lost in the reloadwritten meanwhile', 'the message back in front of the draft')
    assert.equal(await page.$eval(alert, element => element.dataset.composerSendFailure), 'unconfirmed')
    assert.equal(await page.$eval(alert, element => element.textContent), composer.text('composer.sendFailed.unconfirmed'))
    assert.equal(await page.evaluate(() => localStorage.getItem('composer_pending_v1_main')), null)

    await page.click(EDITOR)
    await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    deliver = true
    await sentAndReloaded('delivered before the reload')
    await until(async () => (await timelineText(page)).includes('delivered before the reload'), 'the delivered message in the conversation')
    await sleep(500)
    assert.equal(await composerText(page), 'written meanwhile', 'not put back')
    assert.equal(await page.$(alert), null)
    assert.equal(await page.evaluate(() => localStorage.getItem('composer_pending_v1_main')), null)
  })
})

test('a file removed after a reload keeps its name: undo cannot pair it with a newer file', async () => {
  await withHost('send-refs', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    const paste = (name, body) => page.$eval(EDITOR, (element, name, body) => {
      const data = new DataTransfer()
      data.items.add(new File([body], name, { type: 'text/plain' }))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, name, body)
    const refs = () => page.$$eval(`${CHAT} [data-composer-attachment-ref]`, chips => chips.map(chip => chip.dataset.composerAttachmentRef))
    await type(page, 'intro ')
    await paste('public.txt', 'public')
    await until(async () => (await refs()).join() === 'attachment1', 'the first file')
    await open(fixture, page, { mode: 'full', locale: 'en', viewport: DESKTOP })
    await until(async () => (await refs()).join() === 'attachment1', 'the saved chip after the reload')
    await page.$$eval(`${CHAT} [data-attachment-preview-ref="attachment1"] button`, buttons => buttons.at(-1).click())
    await until(async () => (await refs()).length === 0, 'the chip removed')
    await page.click(EDITOR)
    await paste('private.txt', 'private body')
    await until(async () => (await refs()).join() === 'attachment2', 'the new file gets a ref of its own')
    await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.press('z'); await page.keyboard.up('Control')
    await until(async () => (await refs()).join() === 'attachment1', 'undo brings back the removed chip')
    const uploads = []
    page.on('request', request => { if (request.url().includes('/api/upload')) uploads.push(request.url()) })
    await send(page)
    await sleep(500)
    assert.equal(uploads.length, 0, 'the restored chip has no file, so nothing is sent with the wrong one')
    assert.equal((await refs()).join(), 'attachment1')
  })
})

test('in an ACP Session, a send that arrived is confirmed once an earlier page of its history is loaded', async () => {
  const host = await createHostFixture('send-acp-pages')
  try {
    await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({
      bot: { httpPort: host.port }, channels: { webui: {} }, acpRuntimes: { peer: { profile: 'antigravity', executable: process.execPath } },
    }))
    await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
    await host.start()
    const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'acp-pages', runtime: 'peer' })
    assert.equal(created.status, 200)
    const { sessionId } = created.body
    await host.stop()
    // The send that the browser saw fail is the oldest message; 150 more follow it.
    const clientMessageId = 'acp-arrived-early'
    const history = Array.from({ length: 150 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'model',
      parts: [{ text: index === 0 ? 'arrival-early' : `entry-${String(index + 1).padStart(4, '0')}` }],
      __meta: { seq: index + 1, timestamp: 1700000000000 + index * 1000, ...(index === 0 ? { clientMessageId } : {}) },
    }))
    const path = join(host.data, 'state/sessions', sessionId + '.json')
    const session = JSON.parse(await readFile(path, 'utf8'))
    session.history = history
    session.meta.messageCount = history.length
    session.nextMessageSeq = history.length + 1
    session.externalRuntime = { ...session.externalRuntime, status: 'complete', contextId: randomUUID(), cwd: host.work, submittedThroughSeq: 149, lastUserSeq: 149 }
    await writeFile(path, JSON.stringify(session))
    execFileSync('python3', ['-c', `
import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany('insert into archive_messages(session_id,agent,seq,timestamp,role,message_json) values(?,?,?,?,?,?)',
        [(sys.argv[2],'main',m['__meta']['seq'],m['__meta']['timestamp'],m['role'],json.dumps(m)) for m in json.load(sys.stdin)])
`, join(host.data, 'state/archive-store.sqlite'), sessionId], { input: JSON.stringify(history) })
    await host.start()

    const page = await host.openApp()
    await page.waitForFunction(() => !!window.foxwarmTest)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
    const root = `.foxwarm-chat-root[data-chat-session-id="${sessionId}"]`
    await page.waitForFunction(root => document.querySelector(root)?.innerText.includes('entry-0150'), {}, root)
    assert.ok(!(await page.$eval(root, element => element.innerText)).includes('arrival-early'), 'the first page is not loaded yet')

    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith(`/api/sessions/${encodeURIComponent(sessionId)}/message`)) void request.abort('internetdisconnected')
      else void request.continue()
    })
    await page.evaluate(id => { const original = crypto.randomUUID.bind(crypto); crypto.randomUUID = () => { crypto.randomUUID = original; return id } }, clientMessageId)
    await page.click(`${root} .cm-content`)
    await page.keyboard.type('arrival-early')
    await page.$eval(`${root} form button[type="submit"]`, button => button.click())
    await page.waitForSelector(`${root} [data-composer-send-failure="network"]`)
    assert.equal(await page.$eval(`${root} .cm-content`, element => element.textContent), 'arrival-early')

    // Reading back to the start loads the page that holds the message: it arrived.
    await page.hover(`${root} .foxwarm-chat-messages`)
    await until(async () => {
      await page.mouse.wheel({ deltaY: -2000 })
      return page.$eval(root, element => element.querySelector('[data-chat-timeline=committed]')?.innerText.includes('arrival-early'))
    }, 'the earliest page', 15000)
    await until(async () => !await page.$(`${root} [data-composer-send-failure]`)
      && await page.$eval(`${root} .cm-content`, element => element.textContent) === '', 'the notice and the arrived text gone')
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
  }
})
