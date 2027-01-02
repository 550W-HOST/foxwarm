// Reading a conversation on a phone, going elsewhere and coming back, against a real Main.
// FOXWARM_WEBKIT names a module exporting Playwright's `webkit` and `devices`; with it the same
// steps also run in WebKit. All data is fictional.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, restingBox, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const host = await createHostFixture('phone-reading')
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const SCROLLER = '.foxwarm-chat-messages', NEW_REPLY = '[data-chat-new-reply] button', ARROW = '[data-chat-scroll-button="bottom"]'
const errors = []
let chromium

// What the model answers next: a text, `{ text, phase, call }`, or a function that waits first.
// With `written`, a promise, the text streams at once and the answer ends when that resolves.
const answers = []
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  let answer = answers.shift() ?? 'Noted.'
  if (typeof answer === 'function') answer = await answer()
  const { text, phase, call, written } = typeof answer === 'string' ? { text: answer } : answer
  const output = []
  if (text) output.push({ type: 'message', role: 'assistant', ...(phase ? { phase } : {}), content: [{ type: 'output_text', text }] })
  if (call) output.push({ type: 'function_call', call_id: 'call-' + Math.random(), name: call[0], arguments: JSON.stringify(call[1]) })
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  if (written) {
    for (const event of [{ type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', phase, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }]) response.write('data: ' + JSON.stringify(event) + '\n\n')
    await written
    response.write('data: ' + JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: output[0] }) + '\n\n')
  }
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 4, output_tokens: 2 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

const long = name => `${name} begins here.\n\n` + Array.from({ length: 9 }, (_, index) => `${name}, paragraph ${index + 1}: the refund counts the exact time left in the month, and only the amount is rounded to cents.`).join('\n\n')
const idle = id => until(async () => (await host.api('GET', `/api/sessions/${id}/history?tail=1`)).body?.session?.busy === false && !answers.length, `${id} to finish`)
/** A message sent from elsewhere, and everything the model answers to it. */
async function say(id, text, ...replies) {
  answers.push(...replies)
  assert.equal((await host.api('POST', `/api/sessions/${id}/message`, { text })).status, 202)
}

before(async () => {
  await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire', 'other'] } } }))
  await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')
  await host.start()
  for (const sessionId of ['refunds', 'deploy', 'invoices']) assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId })).status, 200)
  for (let turn = 1; turn <= 8; turn++) { await say('refunds', `Question ${turn}`, long(`Answer ${turn}`)); await sleep(50); await idle('refunds') }
  await say('deploy', 'Is the build ready?', 'The build is ready.'); await sleep(50); await idle('deploy')
  await say('invoices', 'Any overdue invoices?', 'None this month.'); await sleep(50); await idle('invoices')
  chromium = await host.openApp()
  chromium.on('pageerror', error => errors.push(error.message))
})
after(async () => { model.close(); await host.cleanup(); assert.deepEqual(errors, []) })

async function phoneInChromium(run) {
  const page = await chromium.browserContext().newPage()
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.bringToFront(); await page.setViewport(PHONE)
    await run(page)
  } finally { await page.close() }
}
async function phoneInWebKit(run) {
  const { webkit, devices } = await import(process.env.FOXWARM_WEBKIT)
  const browser = await webkit.launch()
  try {
    const page = await (await browser.newContext(devices['iPhone 15'])).newPage()
    // WebKit also reports the requests that a navigation ends.
    page.on('pageerror', error => { if (!error.message.endsWith('due to access control checks.')) errors.push(error.message) })
    const waitForSelector = page.waitForSelector.bind(page), waitForFunction = page.waitForFunction.bind(page)
    const evaluate = page.evaluate.bind(page)
    page.evaluate = (run, ...values) => values.length > 1 ? evaluate(`(${run})(...${JSON.stringify(values)})`) : evaluate(run, ...values)
    page.waitForSelector = (selector, { hidden, visible, ...options } = {}) => waitForSelector(selector, { ...options, state: hidden ? 'hidden' : visible ? 'visible' : 'attached' })
    page.waitForFunction = (check, options, argument) => waitForFunction(check, argument, options)
    page.evaluateOnNewDocument = page.addInitScript.bind(page)
    page.setViewport = ({ width, height }) => page.setViewportSize({ width, height })
    await page.goto(host.origin)
    await page.fill('input[type="password"]', host.token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page)
    await run(page)
  } finally { await browser.close() }
}

const open = async (page, id) => {
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`[data-chat-session-id="${id}"] [data-conversation-body]`, { visible: true })
  await restingBox(page, `[data-chat-session-id="${id}"] .foxwarm-chat-composer-form`)
}
const start = async (page, mode = 'full') => {
  assert.equal((await host.api('POST', '/api/webui/settings', { mode })).status, 200)
  // Chromium's tests share one browser, which keeps the places the ones before read.
  await page.goto(`${host.origin}/api/webui/settings`); await page.evaluate(() => localStorage.removeItem('foxwarm_reading_places_v1'))
  await page.goto(host.origin); await waitForWebUiReady(page)
}
/** The reader's own scroll: no headless phone browser has momentum, so the gesture and the move are given. */
const scroll = async (page, distance) => {
  await page.evaluate(async ([selector, distance]) => {
    const scroller = [...document.querySelectorAll(selector)].find(element => element.clientHeight)
    for (let left = Math.abs(distance); left > 0; left -= 200) {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: Math.sign(distance) * 200 }))
      scroller.scrollTop += Math.sign(distance) * Math.min(200, left)
      await new Promise(requestAnimationFrame)
    }
  }, [SCROLLER, distance])
  await page.evaluate(() => new Promise(done => setTimeout(done, 250)))
}
/** Where a text is, from the bottom of the header. */
const below = (page, text) => page.evaluate(text => {
  const walker = document.createTreeWalker([...document.querySelectorAll('.foxwarm-chat-messages')].find(element => element.clientHeight), NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) if (walker.currentNode.data.includes(text)) {
    const range = document.createRange(); range.selectNodeContents(walker.currentNode)
    return Math.round(range.getBoundingClientRect().top - document.querySelector('[data-mobile-chat-header], [data-simple-header]').getBoundingClientRect().bottom)
  }
  return null
}, text)
/** A paragraph in the middle of the screen, as its first words. */
const reading = page => page.evaluate(() => [...document.querySelectorAll('.foxwarm-assistant-message-card p')].find(element => element.getBoundingClientRect().top > 250).textContent.split(':')[0])
const shown = (page, selector) => page.evaluate(selector => [...document.querySelectorAll(selector)].filter(element => element.getClientRects().length).length, selector)

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']]) {
  test(`${engine}: a reply that arrives while reading back is offered, and opens at its beginning`, { skip }, () => phone(async page => {
    await start(page); await open(page, 'refunds')
    assert.deepEqual([await shown(page, NEW_REPLY), await shown(page, ARROW)], [0, 0], 'at the end')
    await scroll(page, -1600)
    await page.waitForSelector(ARROW)
    const arrow = await restingBox(page, ARROW)
    assert(arrow.width >= 44 && arrow.height >= 44, 'a touch target')
    const last = (await host.api('GET', '/api/sessions/refunds/history?tail=1')).body.latestSeq
    const text = await reading(page), place = await below(page, text)

    // A note beside a tool call isn't a reply.
    let answer
    await say('refunds', 'And a leap year?', { text: 'Checking February first.', call: ['exec', { command: 'echo 29', summary: 'Count days' }] }, () => new Promise(done => { answer = done }))
    await until(() => answer, 'the tool result to reach the model')
    await sleep(1500)
    assert.equal(await shown(page, NEW_REPLY), 0, 'no offer for a note')
    answer(long(`${engine} leap`))
    await page.waitForSelector(NEW_REPLY)
    assert.equal(await shown(page, ARROW), 0, 'one button at a time')
    await say('refunds', 'And a refund on the last day?', long(`${engine} last day`))
    await sleep(50); await idle('refunds')
    assert.equal(await below(page, text), place, 'the text being read stays')

    // Still offered after a visit elsewhere.
    await open(page, 'deploy')
    assert.equal(await shown(page, NEW_REPLY), 0)
    await open(page, 'refunds')
    await page.waitForSelector(NEW_REPLY)
    assert(Math.abs(await below(page, text) - place) <= 1, 'and the place is kept')

    await restingBox(page, NEW_REPLY)
    await page.tap(NEW_REPLY)
    await page.waitForSelector(NEW_REPLY, { hidden: true })
    await until(async () => { const y = await below(page, `${engine} leap begins here`); return y !== null && y >= 0 && y < 60 }, 'the first new reply under the header')
    await page.waitForSelector(ARROW)
    assert(last > 0)

    // Scrolling to the beginning of a new reply is the same as opening it.
    await say('refunds', 'Thanks', long(`${engine} closing`))
    await page.waitForSelector(NEW_REPLY)
    for (let step = 0; step < 30 && await shown(page, NEW_REPLY); step++) await scroll(page, 300)
    assert.equal(await shown(page, NEW_REPLY), 0)
    const beginning = await below(page, `${engine} closing begins here`)
    assert(beginning > 0 && beginning < 700, `its beginning is in view: ${beginning}`)
    await page.waitForSelector(ARROW); await restingBox(page, ARROW); await page.tap(ARROW)
    await page.waitForSelector(ARROW, { hidden: true })

    // A reply the model marks as one is offered while it is still being written.
    await scroll(page, -1600)
    let finish
    await say('refunds', 'One more', { text: long(`${engine} live`), phase: 'final_answer', written: new Promise(done => { finish = done }) })
    await page.waitForSelector(NEW_REPLY)
    await restingBox(page, NEW_REPLY); await page.tap(NEW_REPLY)
    await until(async () => { const y = await below(page, `${engine} live begins here`); return y !== null && y >= 0 && y < 60 }, 'the reply being written under the header')
    finish(); await sleep(50); await idle('refunds')
    await sleep(600)
    assert.equal(await shown(page, NEW_REPLY), 0, 'a reply opened while it was written is not new again')
  }))
}

const BACK = { full: '[data-mobile-chat-header] .mobile-header-back', simple: '[data-simple-back]' }
const NEW_TOPIC = '[data-simple-new-topic]'
const DRAFT = '.foxwarm-chat-composer-form .cm-content', SUMMARY = '[data-composer-summary]', FORM = '.foxwarm-chat-composer-form', SEND = '.foxwarm-composer-send-button'
/** Opens the message box as a finger does, and waits until it takes text. */
const write = async (page, text) => {
  await page.tap(SUMMARY)
  await page.waitForFunction(selector => document.activeElement === document.querySelector(selector) && !document.querySelector('[data-composer-summary]'), {}, DRAFT)
  if (text) await page.keyboard.type(text)
}
/** A tap on a notification about \`session\`, as the push worker passes it on. The server part is given. */
const notification = (page, arrival) => page.evaluate(arrival => {
  const target = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  const arrivals = window.arrivals ??= new Map()
  arrivals.set(target, arrival)
  if (!window.pushFetch) {
    window.pushFetch = window.fetch
    window.fetch = (input, init) => String(input).endsWith('/push/resolve') ? Promise.resolve(Response.json(window.arrivals.get(JSON.parse(init.body).target))) : window.pushFetch.call(window, input, init)
  }
  const worker = Object.create(ServiceWorker.prototype, { scriptURL: { value: new URL('./push/worker.js', location.href).href } })
  const event = Object.defineProperties(new Event('message'), { data: { value: { type: 'foxwarm-open-push', target } }, origin: { value: location.origin }, source: { value: worker }, ports: { value: [] } })
  navigator.serviceWorker.dispatchEvent(event)
}, { topic: arrival.session, kind: 'result', request: null, seen: false, ...arrival })
/** Waits for a Session to be the one on screen. */
const showing = (page, id) => page.waitForFunction(id => {
  const chat = document.querySelector(`[data-chat-session-id="${id}"]`), box = chat?.getBoundingClientRect()
  return !!box?.width && chat.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
}, {}, id)

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']])
  for (const mode of ['full', 'simple']) test(`${engine}, ${mode} mode: Back from a notification returns to the place and draft it was tapped in`, { skip }, () => phone(async page => {
    const back = BACK[mode]
    await start(page, mode)
    const go = async id => {
      if (mode === 'full') { await open(page, id); return }
      await page.waitForSelector('[data-simple-drawer-open]', { visible: true })
      await page.tap('[data-simple-drawer-open]')
      await page.waitForSelector(`[data-simple-topic="${id}"]`, { visible: true }); await restingBox(page, `[data-simple-topic="${id}"]`)
      await page.tap(`[data-simple-topic="${id}"]`)
      await showing(page, id)
    }
    await go('refunds')
    await page.waitForSelector('[data-chat-session-id="refunds"] [data-conversation-body]', { visible: true })
    if (!await page.$eval(DRAFT, element => element.textContent)) await write(page, 'half a thought')
    await page.evaluate(() => document.activeElement.blur())
    await scroll(page, -1500)
    const text = await reading(page), before = await below(page, text)
    const returned = async what => {
      await showing(page, 'refunds')
      await until(async () => Math.abs(await below(page, text) - before) <= 1, what)
      assert.equal(await page.$eval(DRAFT, element => element.textContent), 'half a thought')
    }

    // Already handled elsewhere: the notice floats, so nothing under it moves, and goes by itself.
    const input = '.foxwarm-chat-composer-form', resting = (await restingBox(page, input)).top
    await notification(page, { session: 'deploy', kind: 'question' })
    await showing(page, 'deploy')
    await page.waitForSelector('[data-notice-stack="over"] [role="status"]', { visible: true })
    const [notice, head] = await page.evaluate(mode => ['[data-notice-stack="over"] [role="status"]', mode === 'full' ? '[data-mobile-chat-header]' : '[data-simple-header]'].map(selector => {
      const { top, bottom } = document.querySelector(selector).getBoundingClientRect(); return { top, bottom } }), mode)
    assert(notice.top >= head.bottom - 12 && notice.top < head.bottom + 30, `under the header: ${JSON.stringify([notice, head])}`)
    if (mode === 'simple') assert.equal(await shown(page, '[data-simple-drawer-open]'), 0, 'Back stands in for the menu')
    else assert.equal((await restingBox(page, input)).top, resting, 'the page stays')
    await page.waitForSelector(back, { visible: true })
    await page.tap(back)
    await returned('the paragraph, after Back')
    if (mode === 'simple') await page.waitForSelector('[data-simple-drawer-open]', { visible: true })
    await page.waitForSelector('[data-notice-stack="over"] [role="status"]', { hidden: true })

    // The system's Back does the same, one notification after another.
    await notification(page, { session: 'deploy' }); await showing(page, 'deploy')
    await notification(page, { session: 'invoices' }); await showing(page, 'invoices')
    await page.evaluate(() => history.back()); await showing(page, 'deploy')
    await page.evaluate(() => history.back()); await returned('the paragraph, after the system Back')

    if (mode === 'full') {
      await page.tap(back)
      await page.waitForSelector('[data-mobile-chat-header]', { hidden: true })
      // From a page that isn't a conversation, Back leads to that page.
      await page.tap('#mobile-tab-manage')
      await page.waitForSelector('[data-management-nav="tasks"]', { visible: true })
      await notification(page, { session: 'deploy' }); await showing(page, 'deploy')
      await page.tap(back)
      await page.waitForSelector('[data-management-nav="tasks"]', { visible: true })
    } else {
      // Forward opens it again. A topic the user starts there is a place of its own: the menu is
      // back, and the system's Back doesn't leave it.
      await notification(page, { session: 'deploy' }); await showing(page, 'deploy')
      await page.evaluate(() => history.back()); await returned('the paragraph, before Forward')
      await page.evaluate(() => history.forward()); await showing(page, 'deploy')
      await page.waitForSelector(back, { visible: true })
      await page.tap('[data-simple-new-topic]')
      await page.waitForSelector('[data-simple-drawer-open]', { visible: true })
      const topic = await page.$eval('[data-chat-session-id]', element => element.dataset.chatSessionId)
      assert(!['deploy', 'refunds', 'invoices'].includes(topic))
      await page.evaluate(() => history.back()); await sleep(300)
      assert.equal(await page.$eval('[data-chat-session-id]', element => element.dataset.chatSessionId), topic)
    }
  }))

let planned
/** Two Sessions that wait for an answer: one below `plan`, which has a Task and a file, and one elsewhere. */
const family = () => planned ??= (async () => {
  for (const [sessionId, parentSessionId] of [['plan'], ['plan-check', 'plan'], ['release']]) {
    assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId, ...(parentSessionId ? { parentSessionId } : {}) })).status, 200)
    if (sessionId === 'plan') {
      await say('plan', 'Plan the move.', { call: ['write', { filePath: 'move.md', content: '# The move\n\nThree steps.\n' }] }, { call: ['task', { action: 'create', title: 'Book the van', description: 'For Friday morning.' }] }, long('The plan'))
      await sleep(50); await idle('plan')
    } else await say(sessionId, 'Ask me.', { call: ['ask_user', { questions: [{ question: 'Go on?', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] }] })
  }
})()

/** What one row of the message box holds, left to right, and how high it is. */
const row = page => page.evaluate(([form, summary]) => {
  const box = document.querySelector(form).getBoundingClientRect()
  const shown = [...document.querySelectorAll(`${form} button, ${summary}`)].filter(element => element.getClientRects().length && element.getBoundingClientRect().width > 1)
  return { height: Math.round(box.height), text: document.querySelector(summary)?.textContent,
    parts: shown.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left).map(element => element.matches(summary) ? 'text' : element.dataset.composerAction ?? (element.hasAttribute('data-composer-side-stop') ? 'stop' : element.hasAttribute('data-composer-voice') ? 'voice' : element.getAttribute('aria-label'))) }
}, [FORM, SUMMARY])
const typing = page => page.evaluate(selector => document.activeElement === document.querySelector(selector), DRAFT)
const content = page => page.$eval(DRAFT, element => element.textContent)

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']]) {
  test(`${engine}: the message box is one row until it is written in, and stays the same editor`, { skip }, () => phone(async page => {
    await start(page); await open(page, 'deploy')
    assert.deepEqual(await row(page), { height: 56, text: 'Message', parts: ['Attach files', 'text', 'send'] })
    assert.equal(await typing(page), false)
    await page.evaluate(selector => { window.editorThen = document.querySelector(selector) }, DRAFT)

    await write(page, 'hold the release')
    await restingBox(page, FORM)
    assert((await restingBox(page, FORM)).height > 80, 'open')
    await scroll(page, -200)
    assert.equal(await typing(page), true, 'scrolling the conversation keeps it open')
    await page.tap('[data-conversation-body]')
    await page.waitForSelector(SUMMARY)
    await restingBox(page, FORM)
    assert.deepEqual(await row(page), { height: 56, text: 'Drafthold the release', parts: ['Attach files', 'text', 'send'] })
    assert.equal(await typing(page), false)

    // iOS makes no click of a tap on plain text.
    await write(page)
    await page.evaluate(() => { for (const type of ['pointerdown', 'pointerup']) document.querySelector('[data-conversation-body] p').dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 90, clientY: 200 })) })
    await page.waitForSelector(SUMMARY); await restingBox(page, FORM)

    // The same editor: its undo history is still there.
    await write(page)
    assert.equal(await page.evaluate(selector => window.editorThen === document.querySelector(selector), DRAFT), true)
    await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control')
    await until(async () => await content(page) === '', 'the typing to be undone')
    await page.keyboard.type('ship it')
    await page.evaluate(() => document.activeElement.blur()); await page.waitForSelector(SUMMARY)

    // Sent from the row, it stays a row, with no keyboard. Meanwhile Stop is there.
    let answer
    answers.push(() => new Promise(done => { answer = done }))
    await restingBox(page, SEND); await page.tap(SEND)
    await page.waitForSelector('[data-composer-action="stop"]')
    await until(async () => JSON.stringify(await row(page)) === JSON.stringify({ height: 56, text: 'Message', parts: ['Attach files', 'text', 'stop'] }), 'an empty row with Stop')
    assert.equal(await typing(page), false)
    await write(page, 'and tell me'); await page.evaluate(() => document.activeElement.blur()); await page.waitForSelector(SUMMARY)
    assert.deepEqual((await row(page)).parts, ['Attach files', 'text', 'stop', 'send'])
    await until(() => answer, 'the request'); answer('Shipped.')
    await page.waitForSelector('[data-composer-side-stop]', { hidden: true }); await idle('deploy')
    // Sent while typing, it stays open for the next one.
    await write(page, ' more'); await page.waitForSelector(`${SEND}[data-composer-action="send"]:not(:disabled)`); await page.tap(SEND)
    await until(async () => await content(page) === '', 'the draft to leave')
    await sleep(600)
    assert.deepEqual([await typing(page), await shown(page, SUMMARY)], [true, 0])
    await idle('deploy')
  }))

  test(`${engine}: the header names the Agent and model, changes the model and counts who waits elsewhere`, { skip }, () => phone(async page => {
    await family()
    await start(page); await open(page, 'plan')
    const trigger = '[data-mobile-chat-header] .foxwarm-model-selector-trigger'
    await until(async () => /^main\s*·\s*(wire|other)/.test(await page.$eval(trigger, element => element.textContent).catch(() => '')), 'the Agent and model')
    assert.equal(await shown(page, '[data-composer-toolbar] .foxwarm-model-selector-trigger'), 0, 'the model is named once')
    assert.equal(await shown(page, '[data-mobile-chat-header] [aria-label="Start a new session"]'), 0)
    const model = await page.$eval(trigger, element => element.querySelector('[data-model-trigger-name]').textContent), other = model === 'wire' ? 'other' : 'wire'
    await page.tap(trigger)
    await page.waitForSelector(`[data-bottom-sheet] [data-model-option-key="local/${other}"]`, { visible: true })
    assert.equal(await page.evaluate(() => document.activeElement.matches('input')), false, 'no keyboard for the filter')
    await restingBox(page, `[data-bottom-sheet] [data-model-option-key="local/${other}"]`)
    await page.tap(`[data-bottom-sheet] [data-model-option-key="local/${other}"]`)
    await page.waitForSelector('[data-bottom-sheet]', { hidden: true })
    await until(async () => await page.$eval(trigger, element => element.querySelector('[data-model-trigger-name]').textContent) === other, 'the chosen model')

    const count = selector => page.evaluate(selector => document.querySelector(selector)?.querySelector('[data-header-count]')?.textContent ?? '', selector)
    await until(async () => await count(BACK.full) === '1', 'Back to count the other Session only')
    assert.equal(await page.$eval(BACK.full, element => element.getAttribute('aria-label')), 'Back, 1 other session waits for you')
    await open(page, 'deploy').catch(() => {})
    await until(async () => await count(BACK.full) === '2', 'both from a third Session')
  }))
}

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']])
  test(`${engine}: the Session panel opens child Sessions, Tasks and files, and Back closes one layer at a time`, { skip }, () => phone(async page => {
    await family()
    const TOGGLE = '[data-session-panel-toggle]', SHEET = '[data-session-panel-sheet]', CHILD = '[data-session-panel-child="plan-check"]', tap = async selector => { await page.waitForSelector(selector, { visible: true }); await restingBox(page, selector); await page.tap(selector) }
    const back = () => page.evaluate(() => history.back()), gone = selector => page.waitForSelector(selector, { hidden: true })
    await start(page); await open(page, 'plan')
    await scroll(page, -500)
    const text = await reading(page), place = await below(page, text)
    await until(async () => await page.$eval(TOGGLE, element => element.querySelector('[data-header-count]')?.textContent) === '1', 'the child that waits')
    assert.equal(await page.$eval(TOGGLE, element => element.getAttribute('aria-label')), 'Show Session panel, 1 child session waits for you')
    await tap(TOGGLE); await page.waitForSelector(CHILD, { visible: true }); await restingBox(page, SHEET)
    const short = await page.$$eval(`${SHEET} button, ${SHEET} li > *`, elements => elements.filter(element => element.getClientRects().length && Math.round(element.getBoundingClientRect().height) < 44).map(element => element.outerHTML.slice(0, 120)))
    assert.deepEqual(short, [], 'everything in it can be hit')

    // A child Session, and back to the open panel by the header's button.
    await tap(CHILD); await showing(page, 'plan-check'); await gone(SHEET)
    await tap(BACK.full); await page.waitForSelector(CHILD, { visible: true })

    await tap('[data-session-panel-task]')
    await page.waitForFunction(() => document.querySelector('[data-session-panel-task-details]')?.textContent.includes('For Friday morning.'))
    await tap('[data-session-panel-back]'); await page.waitForSelector(CHILD, { visible: true })
    assert.equal(await shown(page, '[data-session-panel-task-details]'), 0)

    // A file shows at once, without a menu.
    await tap('[data-session-panel-file] a')
    await page.waitForFunction(() => document.querySelector('[data-file-viewer]')?.textContent.includes('Three steps.'))
    assert.equal(await page.evaluate(() => document.activeElement.isContentEditable), false, 'reading a file raises no keyboard')
    await back(); await gone('[data-file-viewer]'); await page.waitForSelector(CHILD, { visible: true })
    await back(); await gone(SHEET)
    await showing(page, 'plan')
    assert(Math.abs(await below(page, text) - place) <= 1, 'the paragraph is where it was')
    await tap(TOGGLE); await tap('[data-session-panel-close]'); await gone(SHEET)
    await showing(page, 'plan')

    await open(page, 'invoices'); await tap(TOGGLE)
    await page.waitForSelector('[data-session-panel-empty]', { visible: true })
  }))

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']])
  test(`${engine}: a reload, as after the phone dropped the page, opens at the paragraph and still offers what is new`, { skip }, () => phone(async page => {
    const places = () => page.evaluate(() => JSON.parse(localStorage.getItem('foxwarm_reading_places_v1') ?? '[]').map(place => place.session))
    const reopen = async () => { await page.reload(); await waitForWebUiReady(page); await showing(page, 'refunds'); await page.waitForSelector('[data-chat-session-id="refunds"] [data-conversation-body]', { visible: true }); await restingBox(page, FORM) }
    await start(page); await open(page, 'refunds')
    await scroll(page, -2200)
    const text = await reading(page), place = await below(page, text)
    await reopen()
    await until(async () => Math.abs((await below(page, text) ?? 9999) - place) <= 1, 'the paragraph after a reload')
    assert.equal(await shown(page, NEW_REPLY), 0)
    // Dropped while away, with a reply in between.
    await page.goto(host.origin + '/api/webui/settings')
    await say('refunds', 'Anything else?', long(`${engine} away`)); await sleep(50); await idle('refunds')
    await page.goto(host.origin + '/#chat/refunds'); await waitForWebUiReady(page)
    await page.evaluate(() => window.foxwarmTest.switchToSession('refunds')); await showing(page, 'refunds')
    await until(async () => Math.abs((await below(page, text) ?? 9999) - place) <= 1, 'the paragraph after coming back')
    await page.waitForSelector(NEW_REPLY); await restingBox(page, NEW_REPLY); await page.tap(NEW_REPLY)
    await until(async () => { const y = await below(page, `${engine} away begins here`); return y !== null && y >= 0 && y < 60 }, 'the new reply')
    // At the end there is nothing to remember.
    await page.waitForSelector(ARROW); await restingBox(page, ARROW); await page.tap(ARROW); await page.waitForSelector(ARROW, { hidden: true })
    await until(async () => !(await places()).includes('refunds'), 'the place to be forgotten')
    await reopen()
    assert.equal(await shown(page, ARROW), 0, 'at the latest message')
  }))

const press = async (page, selector) => { await page.waitForSelector(selector, { visible: true }); await restingBox(page, selector); await page.tap(selector) }
const systemBack = page => page.evaluate(() => history.back())
const gone = (page, selector) => page.waitForSelector(selector, { hidden: true })
const TOGGLE = '[data-session-panel-toggle]', SHEET = '[data-session-panel-sheet]', VIEWER = '[data-file-viewer]', FILE = '[data-session-panel-file] a'
const MENU = '[data-simple-drawer-open]'
const viewed = (page, text) => page.waitForFunction(text => { const viewers = [...document.querySelectorAll('[data-file-viewer]')]; return viewers.at(-1)?.textContent.includes(text) && !document.querySelector('[data-bottom-sheet]') }, {}, text)
/** Shows a topic or Session at a place above its end, and returns a check for being back there. */
const readIn = async (page, mode, id) => {
  if (mode === 'full') await open(page, id)
  else { await press(page, MENU); await press(page, `[data-simple-topic="${id}"]`); await showing(page, id) }
  await page.waitForSelector(`[data-chat-session-id="${id}"] [data-conversation-body]`, { visible: true }); await restingBox(page, FORM)
  await scroll(page, -1500)
  const text = await reading(page), place = await below(page, text)
  return async what => {
    await showing(page, id)
    let now
    // WebKit scrolls by whole pixels, so each return may be one off.
    await until(async () => { now = await below(page, text); return Math.abs((now ?? 9999) - place) <= 3 }, what).catch(error => { throw new Error(`${error.message}: ${text} at ${now}, not ${place}`) })
  }
}

let stocked = 0
/** A Session with a child, nine Tasks and two files, the first naming the second; its panel is longer than a phone. */
async function stock() {
  const id = `stock-${++stocked}`
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })).status, 200)
  await say(id, 'Count the stock.', { call: ['write', { filePath: 'shelves.md', content: '# Shelves\n\nTwelve of them.\n', overwrite: true }] }, { call: ['write', { filePath: 'stock.md', content: '# Stock\n\nForty boxes, on [the shelves](./shelves.md).\n', overwrite: true }] },
    ...Array.from({ length: 9 }, (_, index) => ({ call: ['task', { action: 'create', title: `Count aisle ${index + 1}` }] })), 'Counted.')
  await sleep(50); await idle(id)
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: id + '-child', parentSessionId: id })).status, 200)
  await say(id + '-child', 'Ask me.', { call: ['ask_user', { questions: [{ question: 'Go on?', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] }] })
  return id
}

for (const [engine, phone, skip] of [['Chromium', phoneInChromium, false], ['WebKit', phoneInWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']]) {
  test(`${engine}: two replies that came while away are offered from the first, whatever the model calls them`, { skip }, () => phone(async page => {
    await start(page)
    await readIn(page, 'full', 'refunds'); await open(page, 'deploy')
    await say('refunds', 'First?', long(`${engine} plain`)); await sleep(50); await idle('refunds')
    await say('refunds', 'Second?', { text: long(`${engine} final`), phase: 'final_answer' }); await sleep(50); await idle('refunds')
    await open(page, 'refunds')
    await press(page, NEW_REPLY)
    await until(async () => { const y = await below(page, `${engine} plain begins here`); return y !== null && y >= 0 && y < 60 }, 'the first of them under the header')
  }))

  for (const both of [false, true]) test(`${engine}: a failed look for the first reply is made up for at the next message${both ? ', also when a later reply was offered' : ''}`, { skip }, () => phone(async page => {
    const name = `${engine} ${both ? 'both' : 'one'}`
    await start(page)
    await readIn(page, 'full', 'refunds'); await open(page, 'deploy')
    await page.evaluate(() => {
      const request = window.fetch
      window.looks = 0; window.offline = true
      window.fetch = (input, init) => {
        const url = String(input)
        if (!url.includes('/history/conversation?') || !url.includes('commentary=0') || !url.includes('limit=20')) return request(input, init)
        window.looks++
        return window.offline ? Promise.resolve(new Response('', { status: 503 })) : request(input, init)
      }
    })
    const final = async which => { await say('refunds', `${which}?`, { text: long(`${name} ${which}`), phase: 'final_answer' }); await sleep(50); await idle('refunds') }
    await say('refunds', 'First?', long(`${name} plain`)); await sleep(50); await idle('refunds')
    if (both) await final('second')
    await open(page, 'refunds')
    await until(() => page.evaluate(() => window.looks), 'the first look')
    if (both) await page.waitForSelector(NEW_REPLY, { visible: true })
    await sleep(1500)
    assert.equal(await page.evaluate(() => window.looks), 1, 'no further look by itself')
    assert.equal(await shown(page, NEW_REPLY), both ? 1 : 0)
    await page.evaluate(() => { window.offline = false })
    await final('third')
    await until(() => page.evaluate(() => window.looks > 1), 'another look at the next message'); await sleep(300)
    await press(page, NEW_REPLY)
    await until(async () => { const y = await below(page, `${name} plain begins here`); return y !== null && y >= 0 && y < 60 }, 'the first of them under the header')
  }))

  for (const mode of ['full', 'simple']) test(`${engine}, ${mode} mode: a notification that starts the app has nothing to go back to`, { skip }, () => phone(async page => {
    await start(page, mode); await readIn(page, mode, 'refunds')
    await page.goto(host.origin + '/api/webui/settings')
    await page.evaluateOnNewDocument(() => {
      const request = window.fetch
      window.fetch = (input, init) => String(input).endsWith('/push/resolve') ? Promise.resolve(Response.json({ session: 'deploy', topic: 'deploy', kind: 'result', request: null, seen: false })) : request(input, init)
    })
    await page.goto(`${host.origin}/#push=${'a'.repeat(32)}`); await waitForWebUiReady(page)
    await showing(page, 'deploy')
    if (mode === 'simple') { await page.waitForSelector(MENU, { visible: true }); assert.equal(await shown(page, BACK.simple), 0) }
    else { await press(page, BACK.full); await gone(page, '[data-mobile-chat-header]') }
  }))

  for (const mode of ['full', 'simple']) test(`${engine}, ${mode} mode: a reload keeps the way back from a notification`, { skip }, () => phone(async page => {
    const reload = async () => { await page.reload(); await waitForWebUiReady(page) }
    await start(page, mode)
    const returned = await readIn(page, mode, 'refunds')
    await notification(page, { session: 'deploy' }); await showing(page, 'deploy')
    await reload(); await showing(page, 'deploy')
    await press(page, BACK[mode])
    await returned('the paragraph, by the button after a reload')
    if (mode === 'simple') await page.waitForSelector(MENU, { visible: true })

    await notification(page, { session: 'deploy' }); await showing(page, 'deploy')
    await notification(page, { session: 'invoices' }); await showing(page, 'invoices')
    await reload(); await showing(page, 'invoices')
    await systemBack(page); await showing(page, 'deploy')
    await reload(); await showing(page, 'deploy')
    await systemBack(page); await returned('the paragraph, by the system Back after two')
    await reload(); await returned('the paragraph, after another reload')
    if (mode === 'simple') await page.waitForSelector(MENU, { visible: true })
  }))

  test(`${engine}, simple mode: a topic the user starts ends the visits below it, also after a reload`, { skip }, () => phone(async page => {
    const settled = async what => { await sleep(400); assert.deepEqual([await shown(page, BACK.simple), await shown(page, MENU)], [0, 1], what); await showing(page, topic) }
    let topic
    await start(page, 'simple'); await readIn(page, 'simple', 'refunds')
    await notification(page, { session: 'deploy' }); await showing(page, 'deploy')
    await notification(page, { session: 'invoices' }); await showing(page, 'invoices')
    await press(page, NEW_TOPIC); await page.waitForSelector(MENU, { visible: true })
    topic = await until(() => page.evaluate(() => { const id = [...document.querySelectorAll('[data-chat-session-id]')].find(chat => chat.getClientRects().length)?.dataset.chatSessionId; return id !== 'invoices' && id }), 'the new topic')
    await say(topic, 'A topic of my own.', `${engine} has its own.`); await sleep(50); await idle(topic)
    for (const step of ['the second visit', 'the first visit']) {
      await page.reload(); await waitForWebUiReady(page); await settled(`reloaded above ${step}`)
      await systemBack(page); await settled(`Back to the entry of ${step}`)
    }
  }))

  test(`${engine}: a question of the Session on screen shows over its own panel and file, and Back finds them again`, { skip }, () => phone(async page => {
    const id = await stock()
    await start(page); await open(page, id)
    await say(id, 'Ask here.', { call: ['ask_user', { questions: [{ question: 'Order more boxes?', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] }] })
    let request
    await until(async () => { request = (await host.api('GET', `/api/sessions/${id}/questions`)).body.questions.find(question => question.status === 'open')?.id; return request }, 'the question')
    const asked = () => page.waitForFunction(() => {
      const box = document.querySelector('[data-question-dock-body]')?.getBoundingClientRect()
      return box?.width && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('[data-question-dock]')
    })
    await press(page, TOGGLE); await page.waitForSelector(FILE, { visible: true })
    await notification(page, { session: id, kind: 'question', request })
    await gone(page, SHEET); await asked()
    await press(page, BACK.full); await press(page, FILE); await viewed(page, 'Forty boxes')
    await press(page, '[data-file-viewer-more]'); await page.waitForSelector('[data-context-menu-sheet]', { visible: true })
    await notification(page, { session: id, kind: 'question', request })
    await gone(page, VIEWER); await asked()
    assert.equal(await shown(page, '[data-bottom-sheet]'), 0)
    await systemBack(page); await viewed(page, 'Forty boxes')
    await systemBack(page); await gone(page, VIEWER); await page.waitForSelector(SHEET, { visible: true })
    await systemBack(page); await gone(page, SHEET); await asked()
  }))

  test(`${engine}: after a notification over a file opened from the panel's file, one Back is one step`, { skip }, () => phone(async page => {
    const id = await stock()
    await start(page); await open(page, id)
    await press(page, TOGGLE); await press(page, FILE)
    for (const [session, menu] of [[id, false], [id, true], ['deploy', false], ['deploy', true]]) {
      const what = `${session === id ? 'this' : 'another'} Session${menu ? ', with a menu open' : ''}`
      await viewed(page, 'Forty boxes')
      await press(page, '[data-file-viewer-rendered] a'); await press(page, '[data-context-menu-key="view"]'); await viewed(page, 'Twelve of them')
      if (menu) { await press(page, '[data-file-viewer-overlay] ~ [data-file-viewer-overlay] [data-file-viewer-more]'); await page.waitForSelector('[data-context-menu-sheet]', { visible: true }) }
      await notification(page, { session })
      await gone(page, VIEWER); await showing(page, session)
      for (const reload of [false, true]) {
        if (reload) { await notification(page, { session }); await gone(page, VIEWER); await showing(page, session); await page.reload(); await waitForWebUiReady(page); await showing(page, session) }
        await page.evaluate(() => { if (window.pops === undefined) window.addEventListener('popstate', () => window.pops++); window.pops = 0 })
        await press(page, BACK.full); await viewed(page, 'Forty boxes'); await sleep(400)
        assert.equal(await page.evaluate(() => window.pops), 1, what)
        assert.equal(await shown(page, VIEWER), 1, what)
      }
    }
    await systemBack(page); await gone(page, VIEWER); await page.waitForSelector(SHEET, { visible: true })
    await systemBack(page); await gone(page, SHEET); await showing(page, id)
  }))

  test(`${engine}: what opens over the panel's file is the first thing Back closes`, { skip }, () => phone(async page => {
    const id = await stock(), MORE = '[data-file-viewer-more]', ACTIONS = '[data-context-menu-sheet]'
    const onFile = async what => { await gone(page, '[data-bottom-sheet]'); await sleep(300); assert.deepEqual([await shown(page, VIEWER), await shown(page, SHEET)], [1, 0], what) }
    const onPanel = async () => { await gone(page, VIEWER); await page.waitForSelector(FILE, { visible: true }) }
    await start(page); await open(page, id)
    await press(page, TOGGLE); await press(page, FILE); await viewed(page, 'Forty boxes')
    await press(page, MORE); await page.waitForSelector(ACTIONS, { visible: true })
    await systemBack(page); await onFile('only the menu closes')
    await systemBack(page); await onPanel()

    // Closed by other means, it leaves no step behind.
    await press(page, FILE); await viewed(page, 'Forty boxes')
    await press(page, MORE); await press(page, '[data-context-menu-key="wrap"], [data-context-menu-key="source"]'); await onFile('a choice closes the menu')
    await press(page, MORE); await page.waitForSelector(ACTIONS, { visible: true }); await restingBox(page, ACTIONS)
    await page.evaluate(() => document.querySelector('[data-bottom-sheet-backdrop]').click()); await onFile('so does a tap beside it')
    await systemBack(page); await onPanel()

    // A comment, and a file named in the file.
    await press(page, FILE); await viewed(page, 'Forty boxes')
    await press(page, '[data-file-viewer-rendered] a'); await press(page, '[data-context-menu-key="view"]'); await viewed(page, 'Twelve of them')
    await press(page, `[data-file-viewer-overlay] ~ [data-file-viewer-overlay] ${MORE}`); await page.waitForSelector(ACTIONS, { visible: true })
    await systemBack(page); await viewed(page, 'Twelve of them'); await sleep(300)
    await systemBack(page); await viewed(page, 'Forty boxes'); await onFile('the file that named it')
    await press(page, '[data-note-write]'); await press(page, '[data-file-viewer-rendered] p'); await page.waitForSelector('[data-note-editor]', { visible: true })
    await systemBack(page); await onFile('a comment')
    await press(page, '[data-file-viewer-rendered] a'); await press(page, '[data-context-menu-key="view"]'); await viewed(page, 'Twelve of them')
    await press(page, '[data-file-viewer-overlay] ~ [data-file-viewer-overlay] button[aria-label="Close"]'); await viewed(page, 'Forty boxes'); await onFile('a file closed by its button')
    await systemBack(page); await onPanel()

    // After a reload the menu is gone, and so is its step.
    await press(page, FILE); await viewed(page, 'Forty boxes')
    await press(page, MORE); await page.waitForSelector(ACTIONS, { visible: true })
    await page.reload(); await waitForWebUiReady(page); await viewed(page, 'Forty boxes'); await onFile('the file, after a reload')
    await press(page, `${VIEWER} button[aria-label="Close"]`); await onPanel()
    await systemBack(page); await gone(page, SHEET); await showing(page, id)
  }))

  test(`${engine}: a long panel is where it was after a file, a Task and a child Session`, { skip }, () => phone(async page => {
    const id = await stock()
    await page.setViewport({ ...PHONE, height: 667 })
    await start(page); await open(page, id)
    await press(page, TOGGLE)
    await press(page, '[data-session-panel-section="tasks"] [data-session-panel-more]')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-panel-task]').length === 9 && document.querySelector('[data-session-panel-file] a')); await restingBox(page, SHEET)
    const content = `${SHEET} [data-bottom-sheet-content]`
    const place = await page.evaluate(async selector => { const element = document.querySelector(selector); element.scrollTop = 9999; await new Promise(done => setTimeout(done, 200)); return element.scrollTop }, content)
    assert(place > 80, `the panel scrolls: ${place}`)
    const still = async what => { await page.waitForSelector(FILE, { visible: true }); await until(async () => Math.abs(await page.$eval(content, element => element.scrollTop) - place) <= 1, what) }
    await press(page, FILE); await page.waitForSelector(VIEWER, { visible: true }); await systemBack(page); await still('after a file')
    await page.evaluate(() => [...document.querySelectorAll('[data-session-panel-task]')].at(-1).click())
    await page.waitForSelector('[data-session-panel-task-details]', { visible: true }); await press(page, '[data-session-panel-back]'); await still('after a Task')
    await page.evaluate(child => document.querySelector(`[data-session-panel-child="${child}"]`).click(), id + '-child')
    await showing(page, id + '-child'); await press(page, BACK.full); await still('after a child Session')
  }))

  test(`${engine}: the command menu hides with the message box and returns with it`, { skip }, () => phone(async page => {
    const COMMANDS = '[data-slash-command-overlay]'
    await start(page); await open(page, 'deploy')
    await write(page, '/session'); await page.waitForSelector(COMMANDS, { visible: true })
    await page.evaluate(() => document.activeElement.blur())
    await page.waitForSelector(SUMMARY, { visible: true }); await gone(page, COMMANDS)
    await page.reload(); await waitForWebUiReady(page); await page.waitForSelector(SUMMARY, { visible: true }); await restingBox(page, FORM)
    assert.equal(await shown(page, COMMANDS), 0)
    await write(page); await page.waitForSelector(COMMANDS, { visible: true })
    for (let left = 8; left; left--) await page.keyboard.press('Backspace')
  }))
  test(`${engine}: a place whose message is gone opens at the latest message`, { skip }, () => phone(async page => {
    const id = `ledger-${engine.toLowerCase()}`, KEY = 'foxwarm_reading_places_v1'
    assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })).status, 200)
    for (let entry = 1; entry <= 50; entry++) { await say(id, `Entry ${entry}?`, `Entry ${entry} is booked.\n\nNothing else changed.`); await sleep(20); await idle(id) }
    await start(page); await open(page, id); await scroll(page, -900)
    const saved = await until(() => page.evaluate(([key, id]) => JSON.parse(localStorage.getItem(key) ?? '[]').find(place => place.session === id), [KEY, id]), 'the place')
    const messages = (await host.api('GET', `/api/sessions/${id}/history?tail=200`)).body.messages, entry = number => messages.find(message => JSON.stringify(message.parts).includes(`Entry ${number} is booked`)).__meta.seq
    /** Opens the page anew with the reader's place at message `seq`. */
    const reopen = async seq => {
      await page.goto(host.origin + '/api/webui/settings')
      await page.evaluate(([key, place]) => localStorage.setItem(key, JSON.stringify([place])), [KEY, { ...saved, message: saved.message.replace(/\d+$/, seq), offset: 120, seen: undefined }])
      await page.goto(host.origin); await waitForWebUiReady(page); await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
      await page.waitForSelector(`[data-chat-session-id="${id}"] [data-conversation-body]`, { visible: true }); await restingBox(page, FORM)
    }
    const at = async (text, what) => { let now; await until(async () => { now = await below(page, text); return now !== null && now > -20 && now < 600 }, what).catch(error => { throw new Error(`${error.message}: at ${now}`) }) }
    const atEnd = async (text, what) => { await at(text, what); await gone(page, ARROW) }
    await reopen(entry(6)); await at('Entry 6 is booked', 'the place, while it is there')
    const before = entry(6), { historyVersion } = (await host.api('GET', `/api/sessions/${id}/history?tail=1`)).body
    assert.equal((await host.api('POST', `/api/sessions/${id}/history/delete`, { messages: [before], blocks: [], historyVersion })).status, 200)
    await reopen(before); await atEnd('Entry 50 is booked', 'the end, after the message was deleted')
    await reopen(999999); await atEnd('Entry 50 is booked', 'the end, for a message that never was')
    assert.equal((await host.api('POST', `/api/sessions/${id}/message`, { text: '/session clear' })).status, 200)
    await say(id, 'A new page?', 'The page is new.'); await sleep(50); await idle(id)
    await reopen(before); await atEnd('The page is new', 'the end, after the history was cleared')
  }))
}
