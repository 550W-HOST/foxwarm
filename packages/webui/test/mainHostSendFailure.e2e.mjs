// Errors and offline sending on a real Main with a scripted Responses provider:
// - a failed model request reads as one card, explained in the interface language, with its
//   next steps (model settings, Retry) and the provider's original text under Details;
// - ordinary messages live in a local FIFO, isolated from typing and other tabs;
// - only recent sends from the current page resume automatically, after reconciliation.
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

const DESKTOP = { width: 1440, height: 900 }
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const CHAT = '.foxwarm-chat-root'
const EDITOR = `${CHAT} form .cm-content`
const PENDING = `${CHAT} [data-pending-messages]`
const URL = '/api/sessions/main/message'
const full = { mode: 'full', locale: 'en', viewport: DESKTOP }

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
const send = async page => {
  await page.waitForSelector(`${CHAT} form button[type="submit"]:not(:disabled)`)
  await page.$eval(`${CHAT} form button[type="submit"]`, button => button.click())
}

const enqueue = async (page, text) => {
  await type(page, text)
  await send(page)
  await until(async () => await composerText(page) === '', 'the editor cleared after saving')
}
const settled = page => until(async () => !await page.$(PENDING), 'pending sends settled')
const pasteFile = page => page.$eval(EDITOR, element => {
  const data = new DataTransfer()
  data.items.add(new File(['notes'], 'plan.txt', { type: 'text/plain' }))
  element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
})

async function goOffline(page) {
  await page.setOfflineMode(true)
  await page.waitForFunction(() => !navigator.onLine)
  await page.evaluate(() => window.__fixtureSockets.forEach(socket => socket.close()))
}
async function goOnline(page) {
  await page.setOfflineMode(false)
  await page.waitForFunction(() => navigator.onLine)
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

test('normal Enter keeps focus and the next keystrokes, without a pending flash even if storage and scope stall', async () => {
  await withHost('send-fast', 'wire', async ({ fixture, page }) => {
    await page.evaluateOnNewDocument(() => {
      const request = window.fetch
      window.fetch = (url, init) => String(url).endsWith('/message-scope') ? new Promise(() => {}) : request(url, init)
      IDBFactory.prototype.open = () => new EventTarget()
    })
    await open(fixture, page, full)
    const cdp = await page.createCDPSession()
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 })
    await page.click(EDITOR)
    await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
    await cdp.send('Input.insertText', { text: '你好' })
    await page.$eval(EDITOR, editor => {
      window.glitches = []
      editor.addEventListener('blur', () => window.glitches.push('blurred'))
      new MutationObserver(changes => {
        for (const change of changes) for (const node of change.addedNodes) {
          if (node.matches?.('[data-pending-messages]')) window.glitches.push('pending visible')
        }
      }).observe(editor.closest('.foxwarm-chat-root'), { subtree: true, childList: true })
    })
    const posted = page.waitForResponse(response => response.url().endsWith(URL) && response.status() === 202)
    await page.keyboard.press('Enter')
    await page.keyboard.type('abcdefgh')
    const response = await posted
    assert.equal(JSON.parse(response.request().postData()).parts[0].text, '你好')
    assert.ok((await response.json()).sendScope)
    assert.equal(await composerText(page), 'abcdefgh')
    assert.deepEqual(await page.evaluate(() => window.glitches), [])
  })
})

test('a late scope can check a lost first attempt but cannot release an automatic retry', async () => {
  await withHost('send-unbound', 'wire', async ({ fixture, page }) => {
    await page.evaluateOnNewDocument(() => {
      const request = window.fetch
      const gate = new Promise(resolve => { window.releaseScope = resolve })
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/message-scope')) await gate
        return request(url, init)
      }
    })
    await open(fixture, page, full)
    const posts = []
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith(URL)) {
        posts.push(JSON.parse(request.postData()))
        if (posts.length === 1) { void request.abort('connectionreset'); return }
      }
      void request.continue()
    })
    await enqueue(page, 'before scope')
    await page.waitForSelector('[data-pending-row="uncertain"]')
    await page.evaluate(() => window.releaseScope())
    await page.waitForSelector('[data-pending-row="failed"]')
    await sleep(1500)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].sendScope, undefined)
    await page.click('[data-pending-retry]')
    await until(() => posts.length === 2, 'manual second attempt')
    assert.ok(posts[1].sendScope)
    assert.equal(posts[1].attempt, 2)
  })
})

test('one lost request is checked before an automatic retry, even with no socket transition', async () => {
  await withHost('send-retry', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    const events = []
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith(URL + '-close')) events.push('check')
      if (request.url().endsWith(URL)) {
        events.push(JSON.parse(request.postData()).attempt)
        if (events.length === 1) { void request.abort('connectionreset'); return }
      }
      void request.continue()
    })
    await enqueue(page, 'send me once')
    await until(() => events.length === 3, 'automatic retry')
    assert.deepEqual(events, [1, 'check', 2])
  })
})

test('recent messages resume in order on reconnect, with the next draft kept separate', async () => {
  await withHost('send-failed', 'wire', async ({ fixture, page }) => {
    const posts = []
    page.on('request', request => { if (request.url().endsWith(URL)) posts.push(JSON.parse(request.postData())) })
    for (const [locale, viewport, mode, colorMode] of [['en', PHONE, 'simple', 'light'], ['zh-CN', PHONE, 'full', 'dark'], ['zh-CN', DESKTOP, 'full', 'light'], ['en', DESKTOP, 'full', 'dark']]) {
      await page.evaluate(colorMode => localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode })), colorMode)
      await open(fixture, page, { mode, locale, viewport })
      const first = locale === 'en' ? 'Summarize the release notes' : '请先整理发布说明'
      const second = locale === 'en' ? 'Show me the short version first' : '先给我看精简版'
      const next = locale === 'en' ? 'One more thing' : '还有一件事'
      const before = posts.length
      await goOffline(page)
      await enqueue(page, first)
      await enqueue(page, second)
      await page.click('[data-pending-toggle]')
      await type(page, next)
      await page.waitForSelector('form [data-composer-action="send"]:not(:disabled)')
      assert.deepEqual(await page.$$eval('[data-pending-row]', rows => rows.map(row => row.querySelector('[title]').title)), [first, second])
      assert.equal(posts.length, before)
      assert.ok(await page.$eval(PENDING, node => node.scrollWidth <= node.clientWidth))
      await shot(page, { journey: 'J03', step: 'send-failed', caption: 'Pending messages stay separate from the next draft', name: `send-failed-${locale === 'en' ? 'en' : 'zh'}-${viewport === PHONE ? 'phone' : 'desktop'}` })
      await goOnline(page)
      await until(() => posts.length === before + 2, `both ${mode}/${locale} requests after reconnect`)
      await settled(page)
      assert.deepEqual(posts.slice(before).map(body => body.parts[0].text), [first, second])
      assert.equal(await composerText(page), next)
      await page.click(EDITOR)
      await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace')
    }
  })
})

test('a slow send blocks overtaking, and a lost reply is reconciled before the next post', async () => {
  await withHost('send-in-flight', 'wire', async ({ fixture, page, provider }) => {
    await open(fixture, page, full)
    const posts = [], events = []
    let first
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith(URL + '-close')) events.push('check')
      if (!request.url().endsWith(URL)) { void request.continue(); return }
      const body = JSON.parse(request.postData())
      posts.push(body); events.push(body.parts[0].text)
      if (posts.length === 1) { first = request; return }
      void request.continue()
    })
    await enqueue(page, 'first message')
    await until(() => !!first, 'the first request started')
    assert.equal(await page.$(PENDING), null)
    await enqueue(page, 'second thought')
    await page.waitForSelector('[data-pending-row="queued"]')
    assert.equal(posts.length, 1)
    assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('foxwarm-before-update-reload', { cancelable: true }))), false)
    assert.equal((await fixture.api('POST', URL, posts[0])).status, 202)
    await first.abort('internetdisconnected')
    await until(() => posts.length === 2, 'second POST after reconciliation')
    await settled(page)
    assert.deepEqual(events, ['first message', 'check', 'second thought'])
    await until(async () => (await timelineText(page)).includes('second thought'), 'second entered the timeline')
    assert.equal((await timelineText(page)).split('first message').length - 1, 1)
    assert.equal((await fixture.api('POST', URL, posts[0])).status, 202)
    await until(() => provider.requests.length >= 1, 'the accepted input woke the model')
    const history = await fixture.api('GET', '/api/sessions/main/history')
    assert.equal(history.body.messages.filter(row => row.__meta?.clientMessageId === posts[0].clientMessageId).length, 1)
  })
})

test('editing a refused message does not replace IME or pasted text', async () => {
  await withHost('send-held', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    const posts = []
    let held
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (!request.url().endsWith(URL)) { void request.continue(); return }
      posts.push(JSON.parse(request.postData()))
      if (posts.length === 1) held = request
      else void request.continue()
    })
    await enqueue(page, 'first')
    await until(() => !!held, 'the first POST')
    await page.click(EDITOR)
    const cdp = await page.createCDPSession()
    await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
    await held.respond({ status: 413, contentType: 'application/json', body: JSON.stringify({ error: 'Too large.' }) })
    await page.waitForSelector('[data-pending-row="failed"]')
    assert.equal(await composerText(page), 'ni')
    await cdp.send('Input.insertText', { text: '你' })
    await until(async () => await composerText(page) === '你', 'the IME commit')
    assert.match(await page.$eval('[data-pending-messages] details', detail => detail.textContent), /Too large/)
    await page.click('[data-pending-menu]')
    await page.click('[data-context-menu-key="edit"]')
    await page.waitForSelector('[data-pending-edit] .cm-content')
    await page.click('[data-pending-edit] .cm-content')
    await page.keyboard.press('End'); await page.keyboard.type(' revised')
    await page.click('[data-pending-edit] .fw-button-primary')
    await until(() => posts.length === 2, 'the edited message resumes')
    assert.equal(await composerText(page), '你')
    await page.click(EDITOR)
    await page.$eval(EDITOR, element => {
      const data = new DataTransfer(); data.setData('text/plain', 'long pasted line\n'.repeat(80))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await settled(page)
    assert.ok(await page.$('form [data-composer-block-open]'))
    assert.equal(posts[1].parts[0].text, 'first revised')
    assert.equal(posts[1].attempt, 1)
    assert.notEqual(posts[1].clientMessageId, posts[0].clientMessageId)
  })
})

test('a reload checks an unfinished POST, waits for a click, and a second tab observes the same queue', async () => {
  await withHost('send-reload', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    const posts = []
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (!request.url().endsWith(URL)) { void request.continue(); return }
      posts.push(JSON.parse(request.postData()))
      if (posts.length > 1) void request.continue()
    })
    await enqueue(page, 'before reload')
    await until(() => posts.length === 1, 'unfinished request')
    await enqueue(page, 'also waiting')
    await type(page, 'written meanwhile')
    await open(fixture, page, full)
    await page.click('[data-pending-toggle]')
    await page.waitForSelector('[data-pending-row="failed"]')
    const other = await page.browser().newPage()
    await other.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await waitForWebUiReady(other)
    await other.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await other.waitForSelector('[data-pending-toggle]')
    assert.equal(posts.length, 1)
    await page.bringToFront()
    await page.click('[data-pending-retry]')
    await until(() => posts.length === 3, 'both reviewed messages sent')
    await settled(page)
    await settled(other)
    assert.equal(posts.length, 3)
    assert.equal(posts[1].clientMessageId, posts[0].clientMessageId)
    assert.equal(posts[1].attempt, 2)
    assert.equal(await composerText(page), 'written meanwhile')
    await other.close()
  })
})

test('a stale tab cannot overwrite an edit; a reopened phone sends only the reviewed batch in order', async () => {
  await withHost('send-tabs', 'wire', async ({ fixture, page }) => {
    const mobile = { mode: 'full', locale: 'zh-CN', viewport: PHONE }
    await open(fixture, page, mobile)
    await goOffline(page)
    await enqueue(page, '请先整理发布说明')
    await enqueue(page, '只写重要改动')
    await page.goto('about:blank')
    await page.setOfflineMode(false)
    await page.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await open(fixture, page, mobile)
    await page.waitForSelector('[data-pending-retry]')
    await page.click('[data-pending-toggle]')
    await shot(page, { journey: 'J03', step: 'send-failed', caption: 'Review the pending batch after reopening', name: 'send-failed-resume-zh-phone' })
    const startEdit = async target => {
      await target.click('[data-pending-menu]')
      await target.waitForSelector('[data-context-menu-key="edit"]')
      await target.click('[data-context-menu-key="edit"]')
      await target.waitForSelector('[data-pending-edit] .cm-content')
      await target.click('[data-pending-edit] .cm-content')
      await target.keyboard.press('End')
    }
    await startEdit(page)
    await page.keyboard.type('，按日期排序')
    await shot(page, { journey: 'J03', step: 'send-failed', caption: 'Edit a pending item without replacing the main draft', name: 'send-failed-edit-zh-phone' })
    const other = await page.browser().newPage()
    await other.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await waitForWebUiReady(other)
    await other.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await other.waitForSelector('[data-pending-toggle]')
    await other.click('[data-pending-toggle]')
    await startEdit(other)
    await other.keyboard.type('，按模块分组')
    await other.setOfflineMode(true)
    await other.waitForFunction(() => !navigator.onLine)
    await other.click('[data-pending-edit] .fw-button-primary')
    await other.waitForSelector('[data-pending-edit]', { hidden: true })
    await page.bringToFront()
    await page.click('[data-pending-edit] .fw-button-primary')
    await page.waitForSelector('[data-pending-edit] [role="alert"]')
    await page.click('[data-pending-edit] .fw-button-secondary')
    const posts = []
    page.on('request', request => { if (request.url().endsWith(URL)) posts.push(JSON.parse(request.postData()).parts[0].text) })
    await page.click('[data-pending-retry]')
    await until(() => posts.length === 2, 'both messages sent in order')
    await settled(page)
    await settled(other)
    assert.deepEqual(posts, ['请先整理发布说明，按模块分组', '只写重要改动'])
    await other.close()
  })
})

test('an interrupted attachment POST is closed before a fresh upload, even when the old POST arrives late', async () => {
  await withHost('send-reconcile', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, { mode: 'full', locale: 'zh-CN', viewport: PHONE })
    const posts = [], events = []
    let held
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith('/api/upload')) events.push('upload')
      if (request.url().endsWith(URL + '-close')) events.push('check')
      if (request.url().endsWith(URL)) {
        events.push('post'); posts.push(JSON.parse(request.postData()))
        if (posts.length === 1) { held = request; return }
      }
      void request.continue()
    })
    await type(page, '请检查附件'); await pasteFile(page); await send(page)
    await until(() => !!held, 'first attachment POST')
    await page.setOfflineMode(true)
    await page.waitForFunction(() => !navigator.onLine)
    await held.abort('internetdisconnected')
    await page.waitForSelector('[data-pending-row="uncertain"]')
    await page.click('[data-pending-menu]')
    await page.waitForSelector('[data-context-menu-key="copy"]')
    assert.equal(await page.$('[data-context-menu-key="edit"], [data-context-menu-key="delete"]'), null)
    await page.keyboard.press('Escape')
    const accepted = page.waitForResponse(response => response.url().endsWith(URL) && response.status() === 202)
    await page.setOfflineMode(false)
    await accepted
    await settled(page)
    assert.deepEqual(events, ['upload', 'post', 'check', 'upload', 'post'])
    assert.equal(posts[0].clientMessageId, posts[1].clientMessageId)
    assert.notEqual(posts[0].uploadedFiles[0].path, posts[1].uploadedFiles[0].path)
    assert.equal((await fixture.api('POST', URL, posts[0])).status, 202, 'a late replay sees the one accepted receipt')
    await until(async () => (await fixture.api('GET', '/api/sessions/main/history')).body.messages.filter(row => row.__meta?.clientMessageId === posts[0].clientMessageId).length === 1, 'one admitted message')
  })
})

test('a failed upload keeps the File on this page; reloading keeps only a chip and blocks submission', async () => {
  await withHost('send-files', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    let uploads = 0, posts = 0
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith('/api/upload') && ++uploads === 1) { void request.abort(); return }
      if (request.url().endsWith(URL)) posts++
      void request.continue()
    })
    await type(page, 'with file'); await pasteFile(page); await send(page)
    await page.waitForSelector('[data-pending-row="failed"]')
    assert.equal(posts, 0)
    await page.click('[data-pending-retry]')
    await until(() => posts === 1, 'the retried attachment POST')
    await settled(page)
    assert.equal(uploads, 2); assert.equal(posts, 1)
    await page.setOfflineMode(true)
    await page.waitForFunction(() => !navigator.onLine)
    await type(page, 'another file'); await pasteFile(page); await send(page)
    await page.waitForSelector('[data-pending-row="queued"]')
    await page.goto('about:blank')
    await page.setOfflineMode(false)
    await page.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await open(fixture, page, full)
    await page.waitForSelector('[data-pending-row="queued"]')
    assert.equal(await page.$('[data-pending-retry]'), null)
    assert.match(await page.$eval(PENDING, element => element.innerText), /plan\.txt/)
    assert.equal(posts, 1)
  })
})

test('after two minutes reconnect pauses; commands cannot jump ahead and deleting the head frees recent input', async () => {
  await withHost('send-paused', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    const posts = []
    page.on('request', request => { if (request.url().endsWith(URL)) posts.push(JSON.parse(request.postData())) })
    await goOffline(page)
    await enqueue(page, 'old message')
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 120001 })
    await enqueue(page, 'newer message')
    await goOnline(page)
    await page.waitForSelector('[data-pending-retry]')
    await type(page, '/status'); await send(page)
    await page.waitForSelector('form [role="alert"]')
    assert.equal(await composerText(page), '/status')
    assert.equal(posts.length, 0)
    await page.click('[data-pending-toggle]')
    await page.click('[data-pending-menu]')
    await page.click('[data-context-menu-key="delete"]')
    await page.click('dialog .fw-button-danger')
    await until(() => posts.length === 1, 'recent message after removal')
    await settled(page)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].parts[0].text, 'newer message')
  })
})

test('a local queue expires by age, without removing a more recent draft or extending the first row', async () => {
  await withHost('send-expiry', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    await goOffline(page)
    await enqueue(page, 'old input')
    await page.evaluate(() => {
      const now = Date.now.bind(Date)
      window.advance = hours => { Date.now = () => now() + hours * 3600000 }
      window.advance(167)
    })
    await enqueue(page, 'recent input')
    await page.click('[data-pending-toggle]')
    await page.waitForSelector('[data-pending-row] .text-fw-warning')
    await page.evaluate(() => window.advance(169))
    await enqueue(page, 'last input')
    const titles = await page.$$eval('[data-pending-row] [title]', rows => rows.map(row => row.title))
    assert.deepEqual(titles, ['recent input', 'last input'])
  })
})

test('losing Session access hides pending text and blocks later sends', async () => {
  await withHost('send-access', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    let posts = 0
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (!request.url().endsWith(URL)) { void request.continue(); return }
      posts++
      void request.respond({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'WEBUI_SESSION_NOT_ALLOWED' }) })
    })
    await page.setOfflineMode(true)
    await page.waitForFunction(() => !navigator.onLine)
    await enqueue(page, 'private first')
    await enqueue(page, 'private second')
    await page.setOfflineMode(false)
    await page.waitForSelector(`${CHAT} [role="alert"]`)
    await page.waitForSelector(`${CHAT} form [data-composer-action="send"]:disabled`)
    assert.equal(posts, 1)
    assert.equal(await page.$(PENDING), null)
    assert.doesNotMatch(await page.$eval(CHAT, node => node.innerText), /private first|private second/)
  })
})

for (const edit of [false, true]) test(edit
  ? 'editing a stale queued copy after storage loss admits the revised text as new input'
  : 'a queued row left on disk when storage breaks replays with its original receipt', async () => {
  await withHost('send-receipt', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    const posts = []
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (value, ...args) {
        if (this.name === 'queues' && value.rows.length === 2) this.transaction.addEventListener('complete', () => {
          const transaction = IDBDatabase.prototype.transaction
          IDBDatabase.prototype.transaction = function (name, ...rest) {
            if (name === 'queues') throw new DOMException('Connection lost', 'UnknownError')
            return transaction.call(this, name, ...rest)
          }
          window.storedBoth = true
        })
        return put.call(this, value, ...args)
      }
    })
    let held
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith(URL)) {
        posts.push(JSON.parse(request.postData()))
        if (posts.length === 1) { held = request; return }
      }
      void request.continue()
    })
    await enqueue(page, 'one'); await enqueue(page, 'two')
    await page.waitForFunction(() => window.storedBoth)
    await held.continue()
    const copies = async () => (await fixture.api('GET', '/api/sessions/main/history')).body.messages.filter(row => row.__meta?.clientMessageId === posts[1]?.clientMessageId && posts[1]).length
    await until(async () => await copies() === 1, 'memory delivery')
    await open(fixture, page, full)
    await page.waitForSelector('[data-pending-retry]')
    const accepted = page.waitForResponse(response => response.url().endsWith(URL) && response.status() === 202)
    if (edit) {
      await page.click('[data-pending-menu]')
      await page.click('[data-context-menu-key="edit"]')
      await page.click('[data-pending-edit] .cm-content')
      await page.keyboard.press('End'); await page.keyboard.type(' revised')
      await page.click('[data-pending-edit] .fw-button-primary')
    } else await page.click('[data-pending-retry]')
    await accepted
    if (edit) {
      assert.notEqual(posts[2].clientMessageId, posts[1].clientMessageId)
      assert.equal(posts[2].attempt, 1)
      assert.equal(posts[2].parts[0].text, 'two revised')
      await until(async () => (await fixture.api('GET', '/api/sessions/main/history')).body.messages.some(row =>
        row.__meta?.clientMessageId === posts[2].clientMessageId && row.parts.some(part => (part.text ?? part.system)?.includes('two revised'))), 'edited input committed')
    } else assert.equal(posts[2].clientMessageId, posts[1].clientMessageId)
    assert.equal(await copies(), 1)
  })
})

test('a pending Session recovers after a twenty-second Main outage even after switching Chats', async () => {
  await withHost('send-restart', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'elsewhere' })
    await fixture.crash()
    await enqueue(page, 'resend after restart')
    await page.waitForSelector('[data-pending-row="uncertain"]')
    await page.evaluate(() => window.foxwarmTest.switchToSession('elsewhere'))
    await page.waitForSelector('[data-chat-session-id="elsewhere"]')
    await sleep(20000)
    const accepted = page.waitForResponse(response => response.url().endsWith(URL) && response.status() === 202, { timeout: 12000 })
    await fixture.start()
    const response = await accepted
    assert.equal(JSON.parse(response.request().postData()).attempt, 2)
  })
})

test('a second tab without Web Locks observes a slow POST without closing it', async () => {
  await withHost('send-lockless', 'wire', async ({ fixture, page }) => {
    const noLocks = () => Object.defineProperty(navigator, 'locks', { value: undefined })
    await page.evaluateOnNewDocument(noLocks)
    await open(fixture, page, full)
    const other = await page.browser().newPage()
    await other.evaluateOnNewDocument(noLocks)
    await other.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await waitForWebUiReady(other)
    await other.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await other.waitForSelector(EDITOR)
    await page.bringToFront()
    let closes = 0, posts = 0
    for (const tab of [page, other]) tab.on('request', request => { if (request.url().endsWith(URL + '-close')) closes++ })
    await page.setRequestInterception(true)
    page.on('request', async request => {
      if (request.url().endsWith(URL)) { posts++; await sleep(700) }
      await request.continue()
    })
    const accepted = page.waitForResponse(response => response.url().endsWith(URL))
    await enqueue(page, 'only one')
    assert.equal((await accepted).status(), 202)
    assert.deepEqual({ posts, closes }, { posts: 1, closes: 0 })
    await other.close()
  })
})

for (const locks of [true, false]) test(`a closed sending tab leaves a checkable head (${locks ? 'automatic with a lock' : 'manual without locks'})`, async () => {
  await withHost('send-peer-closed', 'wire', async ({ fixture, page }) => {
    const noLocks = () => Object.defineProperty(navigator, 'locks', { value: undefined })
    if (!locks) await page.evaluateOnNewDocument(noLocks)
    await open(fixture, page, full)
    const sender = await page.browser().newPage()
    if (!locks) await sender.evaluateOnNewDocument(noLocks)
    await sender.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await waitForWebUiReady(sender)
    await sender.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await sender.waitForSelector(EDITOR)
    let first
    await sender.setRequestInterception(true)
    sender.on('request', request => {
      if (request.url().endsWith(URL)) first = JSON.parse(request.postData())
      else void request.continue()
    })
    const events = []
    page.on('request', request => {
      if (request.url().endsWith(URL + '-close')) events.push('check')
      if (request.url().endsWith(URL)) events.push(JSON.parse(request.postData()).parts[0].text)
    })
    await enqueue(sender, 'original')
    await until(() => !!first, 'first tab posting')
    await page.waitForSelector('[data-pending-retry]')
    assert.equal((await fixture.api('POST', URL, first)).status, 202)
    await sender.close()
    await page.bringToFront()
    await enqueue(page, 'later')
    if (!locks) {
      await page.waitForSelector('[data-pending-toggle]')
      assert.deepEqual(events, [])
      await page.click('[data-pending-retry]')
    }
    await until(() => events.length >= 2, 'accepted head checked before next send')
    assert.deepEqual(events, ['check', 'later'])
  })
})

test('offline save, cancel edit and cancel deletion all preserve ordered automatic delivery', async () => {
  await withHost('send-edit', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    const posts = []
    page.on('request', request => { if (request.url().endsWith(URL)) posts.push(JSON.parse(request.postData()).parts[0].text) })
    await goOffline(page)
    for (const text of ['one', 'two', 'three']) await enqueue(page, text)
    await page.click('[data-pending-toggle]')
    for (const [i, action] of ['edit', 'edit', 'delete'].entries()) {
      await page.waitForSelector('[data-pending-menu]')
      await (await page.$$('[data-pending-menu]'))[i].click()
      await page.click(`[data-context-menu-key="${action}"]`)
      if (i === 2) await page.click('[data-confirm-dialog-cancel]')
      else {
        await page.click('[data-pending-edit] .cm-content')
        await page.keyboard.press('End'); await page.keyboard.type(' revised')
        await page.click(`[data-pending-edit] .fw-button-${i === 0 ? 'primary' : 'secondary'}`)
      }
    }
    await goOnline(page)
    await until(() => posts.length === 3, 'edited queue drained')
    assert.deepEqual(posts, ['one revised', 'two', 'three'])
  })
})

test('a failed write to browser storage leaves sending available in memory', async () => {
  await withHost('send-storage', 'wire', async ({ fixture, page }) => {
    await open(fixture, page, full)
    const posts = []
    page.on('request', request => { if (request.url().endsWith(URL)) posts.push(request.url()) })
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'queues') { this.transaction.abort(); return }
        return put.apply(this, args)
      }
    })
    await enqueue(page, 'send from memory')
    await until(() => posts.length === 1, 'POST without storage')
    await settled(page)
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

test('an older page’s saved send can still be confirmed beyond the loaded ACP history', async () => {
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

    // An older WebUI saved this unconfirmed send with no server-side receipt.
    await page.evaluate(({ sessionId, clientMessageId }) => localStorage.setItem('composer_pending_v1_' + sessionId, JSON.stringify({
      clientMessageId, draft: { version: 1, segments: [{ type: 'text', text: 'arrival-early' }] },
    })), { sessionId, clientMessageId })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
    await page.waitForFunction(id => !localStorage.getItem('composer_pending_v1_' + id), {}, sessionId)
    // The opening tail can already confirm it. Paging back also has to leave the draft empty.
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
