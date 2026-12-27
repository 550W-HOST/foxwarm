// Conversation says what is queued, on a real Main with a scripted model: Session messages, a Task
// completion and a finished command wait while one Session's request is held.
// FOXWARM_SCREENSHOT_DIR keeps pictures on desktop and phone, light and dark, in both languages.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR
const NAME = '优化会话目录锁', LONG = 'Rework how the session catalog takes its directory lock when many children start at once'

// `CALLS:[…]` in the latest user input makes the model call those tools, then answer.
// A Session told HOLD-<name> gets no answer until that gate opens.
const gates = new Map()
const gate = name => {
  if (!gates.has(name)) { let release; const wait = new Promise(done => { release = done }); gates.set(name, { wait, release, entered: false }) }
  return gates.get(name)
}
let calls = 0
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const input = JSON.parse(raw).input
  const last = input.findLastIndex(row => row.role === 'user' && /CALLS:|HOLD-/.test(JSON.stringify(row.content)))
  const text = last < 0 ? '' : input[last].content.map?.(part => part.text ?? '').join('\n') ?? String(input[last].content)
  const answered = input.slice(last + 1).some(row => row.type === 'function_call_output')
  const script = text.match(/CALLS:(\[.*\])/)?.[1]
  const held = text.match(/HOLD-(\w+)/)?.[1]
  let output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All done.' }] }]
  if (script && !answered) output = JSON.parse(script).map(([name, args]) => ({ type: 'function_call', call_id: `call-${++calls}`, name, arguments: JSON.stringify(args) }))
  else if (held) { gate(held).entered = true; await gate(held).wait }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

const fixture = await createHostFixture('queued-events')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const box = '[data-queued-events]', summary = '[data-queued-summary]', rows = '[data-queued-event]', card = '[data-queued-card]'
try {
  if (shots) await mkdir(shots, { recursive: true })
  await fixture.start()
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const create = async name => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
    assert.equal(created.status, 200)
    return created.body.sessionId
  }
  const send = async (id, text) => { const sent = await fixture.api('POST', route(id) + '/message', { text }); assert(sent.status < 300, JSON.stringify(sent)) }
  const run = (id, list, after = '') => send(id, `CALLS:${JSON.stringify(list)}${after ? '\n' + after : ''}`)
  const root = await create('root')
  const child = async (suffix, displayName) => {
    const created = await fixture.api('POST', route(root) + '/children', { suffix, displayName })
    assert.equal(created.status, 200, JSON.stringify(created)); return created.body.sessionId
  }
  const worker = await child('locks', NAME), other = await child('catalog', LONG)
  const message = (target, text, delivery) => ['send_to_session', { sessionId: target, message: text, ...(delivery ? { delivery } : {}) }]
  const history = async id => (await fixture.api('GET', route(id) + '/history')).body
  const queue = (id, count) => until(async () => (await history(id)).queueLength === count, `${count} queued in ${id}`)

  const page = await fixture.openApp()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1100, height: 820 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  const open = async id => {
    await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    await page.waitForSelector('.foxwarm-chat-root .cm-content', { visible: true })
    await sleep(400)
  }
  const text = selector => page.$eval(selector, element => element.innerText.replace(/\s+/g, ' ').trim()).catch(() => null)
  const reads = (selector, expected) => until(async () => (await text(selector)) === expected, expected).catch(async error => { throw new Error(`${error.message}; shown: ${await text(selector)}`) })
  const listed = () => page.$$eval(rows, items => items.map(item => item.getAttribute('data-queued-event')))
  const expanded = () => page.$eval(summary, element => element.getAttribute('aria-expanded'))

  const capture = async (id, name, prepare) => {
    if (!shots) return
    for (const locale of ['zh-CN', 'en']) for (const mode of ['light', 'dark']) for (const phone of [false, true]) {
      await page.evaluate(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale)
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: mode }])
      await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1440, height: 900 })
      await page.reload({ waitUntil: 'networkidle0' })
      await open(id)
      await page.waitForSelector(summary)
      await prepare()
      await sleep(500)
      const width = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth])
      assert(width[0] <= width[1], `${name}: no sideways scroll`)
      await page.screenshot({ path: join(shots, `${name}-${phone ? 'phone' : 'desktop'}-${mode}-${locale}.png`), captureBeyondViewport: false })
    }
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'en'))
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
    await page.setViewport({ width: 1100, height: 820 })
    await page.reload({ waitUntil: 'networkidle0' })
    await open(id)
  }
  const openTask = async () => { await page.click(summary); await sleep(400); await page.click('[data-queued-event="taskDone"] > button'); await sleep(400) }
  // Every text the queue line shows from now on, sampled each frame.
  const watch = () => page.evaluate(() => {
    window.queueSeen = []
    const tick = () => {
      const value = [...document.querySelectorAll('[data-queued-summary], [data-processing-queue-status]')].map(element => element.textContent).join('|')
      if (window.queueSeen.at(-1) !== value) window.queueSeen.push(value)
      window.queueWatch = requestAnimationFrame(tick)
    }
    tick()
  })
  const seen = () => page.evaluate(() => { cancelAnimationFrame(window.queueWatch); return window.queueSeen })

  // One item says what it is and opens straight to its card.
  const one = await create('one')
  await open(one)
  await send(one, 'HOLD-one')
  await until(() => gate('one').entered, 'held request')
  await run(worker, [message(one, 'The lock is **ready** for review.\n\nEvery check passes, including the slow ones.')])
  await reads(summary, `Queued: ${NAME} sent a message`)
  assert.equal(await expanded(), 'false')
  assert.equal(await page.$$eval('[data-queued-preview] [data-session-communication]', cards => cards.length), 0, 'no card until it is opened')
  await capture(one, 'single', async () => {})
  await page.focus(summary)
  await page.keyboard.press('Enter')
  await page.waitForSelector(`${box} [data-session-communication="received"] strong`)
  assert((await text(box)).includes('including the slow ones'), 'the whole message shows')
  assert.equal(await page.$eval(`${box} [data-session-communication] [aria-expanded]`, button => button.getAttribute('aria-expanded')), 'true')
  await capture(one, 'single-open', async () => { await page.click(summary) })
  if (shots) await page.click(summary)
  // More input arriving leaves the open message open.
  await page.waitForSelector(`${box} [data-session-communication]`)
  await page.$eval(`${box} [data-session-communication]`, element => { element.kept = true })
  await run(other, [message(one, 'Second message')])
  await reads(summary, '2 queued: 2 session messages')
  assert.deepEqual(await listed(), ['session', 'session'])
  assert.equal(await page.$$eval(card, items => items.length), 1)
  assert((await text(card)).includes('including the slow ones'))
  await watch()
  gate('one').release()
  await page.waitForSelector(box, { hidden: true })
  await sleep(800)
  assert.deepEqual(await seen(), ['2 queued: 2 session messages', ''], 'the line goes once, without an intermediate state')

  // Several kinds, with input held for the end of the turn and input that starts nothing.
  const many = await create('many')
  await open(many)
  await run(many, [
    ['task', { action: 'create', title: 'Fix the directory lock', description: 'Fix it.', ownerSessionId: worker }],
    ['exec', { command: 'sleep 2; echo built', summary: 'Build the site', timeout: 1 }],
  ], 'HOLD-many')
  await until(() => gate('many').entered, 'held request')
  const taskId = JSON.stringify(await history(many)).match(/task_[0-9a-f]+/)[0]
  await queue(many, 1)
  await run(worker, [message(many, 'Hold this until you are done', 'when_idle')]); await queue(many, 2)
  await run(worker, [['task', { action: 'complete', taskId, result: 'The lock is released on every path.' }]]); await queue(many, 3)
  await run(other, [message(many, '# Catalog notes\nThe directory lock is taken twice.'), message(many, 'For your information', 'no_wake')]); await queue(many, 5)
  const line = '5 queued: 3 session messages, 1 completed task, 1 finished command'
  await reads(summary, line)
  await capture(many, 'many', async () => {})
  await page.click(summary)
  await page.waitForSelector(`${box} [data-queued-list]`)
  assert.deepEqual(await listed(), ['command', 'taskDone', 'session', 'session', 'session'])
  const labels = await page.$$eval(rows, items => items.map(item => item.innerText.replace(/\s+/g, ' ').trim()))
  assert.match(labels[0], /^Command finished Build the site (now|\d+m ago)$/i)
  assert(labels[1].startsWith(`${NAME} Task completed · Fix the directory lock`), labels[1])
  assert(labels[2].includes('Catalog notes'), labels[2])
  assert(labels[3].includes('For your information') && !labels[3].includes("Won't start a turn"), 'a running turn reads no-wake input at its next step: ' + labels[3])
  assert(labels[4].includes('Hold this until you are done') && labels[4].includes('After this turn'), labels[4])
  await capture(many, 'many-list', async () => { await page.click(summary) })
  if (shots) await page.click(summary)
  // A command opens to the card its event has in history.
  await page.click(`${rows} button`)
  await page.waitForSelector(`${card} .foxwarm-system-message-body`)
  assert((await text(card)).includes('built'))
  await sleep(400) // The opening card moves the rows below it.
  await page.click('[data-queued-event="taskDone"] > button')
  await page.waitForSelector(`${card} [data-task-event="completed"]`)
  assert((await text(card)).includes('The lock is released on every path.'))
  await capture(many, 'many-card', async () => { await openTask() })
  if (shots) await openTask()

  // The user's own message stays a bubble and only joins the total.
  await send(many, 'my own words')
  await reads(summary, '6 queued, including 3 session messages, 1 completed task, 1 finished command')
  assert.equal((await listed()).length, 5)
  assert.equal(await page.$$eval('[data-queued-preview] .foxwarm-user-message-bubble', items => items.length), 1)
  assert.equal(await page.$('[data-processing-queue-footer]'), null, 'one queue line')
  assert((await text(card)).includes('The lock is released on every path.'), 'the open message stays open')
  // Other views keep their full cards.
  await page.click('[aria-label="Detailed"]')
  await page.waitForSelector(box, { hidden: true })
  await reads('[data-processing-queue-status]', '6 queued Run queued')
  assert(await page.$$eval('[data-queued-preview] [data-system-message-card]', items => items.length) >= 5)
  await page.click('[aria-label="Conversation"]')
  await page.waitForSelector(box)
  gate('many').release()
  await page.waitForSelector(box, { hidden: true })
  await until(async () => (await history(many)).queueLength === 0, 'empty queue')

  // A finished background script reads as what it was run for.
  const script = await create('script')
  await open(script)
  await run(script, [['run_script', { code: `call_tool('exec', {'command': 'sleep 2', 'summary': 'Wait', 'timeout': 10})\ncall_tool('send_to_session', {'sessionId': '${worker}', 'message': 'Invoices are counted'})\nreturn 3`, mode: 'background', timeoutSecs: 1, summary: 'Count the invoices' }]], 'HOLD-script')
  await until(() => gate('script').entered, 'held request')
  await reads(summary, 'Queued: Script finished · Count the invoices')
  await page.click(summary)
  await page.waitForSelector(`${box} [data-session-communication="sent"]`)
  assert((await text(`${box} [data-session-communication="sent"]`)).includes('Invoices are counted'), 'the message the script sent')
  gate('script').release()
  await page.waitForSelector(box, { hidden: true })

  // A notice to a Task's previous owner has no Session message card, but still opens.
  const former = await create('former')
  await open(former)
  await run(worker, [['task', { action: 'create', title: 'Old job', description: 'Do it.', ownerSessionId: former }]])
  const oldTask = await until(async () => JSON.stringify((await history(worker)).messages.slice(-2)).match(/task_[0-9a-f]+/)?.[0], 'created task')
  await send(former, 'HOLD-former')
  await until(() => gate('former').entered, 'held request')
  await run(worker, [['task', { action: 'assign', taskId: oldTask, ownerSessionId: other, notifySession: true }]])
  await page.waitForSelector(summary)
  await page.click(summary)
  await page.waitForSelector(`${box} .foxwarm-system-message-body`)
  assert((await text(`${box} .foxwarm-system-message-body`)).includes('Task ownership transferred'))
  gate('former').release()

  // No-wake input to an idle Session waits until something else starts a turn.
  const idle = await create('idle')
  await open(idle)
  await run(worker, [message(idle, 'Read this when you are next at work', 'no_wake')])
  await reads(summary, `Queued: ${NAME} sent a message Won't start a turn`)
  await capture(idle, 'idle-no-wake', async () => {})

  // Only the user's own messages: the count under the bubble, as before.
  const own = await create('own')
  await open(own)
  await send(own, 'HOLD-own')
  await until(() => gate('own').entered, 'held request')
  await send(own, 'one more thing')
  await reads('[data-processing-queue-status]', '1 queued Run queued')
  assert.equal(await page.$(box), null)
  // One held item says when it runs; then more than the preview holds.
  const full = await create('full')
  await open(full)
  await send(full, 'HOLD-full')
  await until(() => gate('full').entered, 'held request')
  await run(other, [message(full, 'later', 'when_idle')])
  await reads(summary, `Queued: ${LONG} sent a message After this turn`)
  // A phone keeps room for the name beside the rest of the line.
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await sleep(500)
  assert(await page.$eval(`${summary} .truncate`, element => element.clientWidth) > 60, 'the name stays readable')
  await page.setViewport({ width: 1100, height: 820 })
  await sleep(500)
  await capture(full, 'single-held-long-name', async () => {})
  await run(worker, Array.from({ length: 22 }, (_, index) => message(full, `note ${index + 1}`)))
  await reads(summary, '23 queued: 20 session messages, 3 more')
  await page.click(summary)
  await reads('[data-queued-omitted]', '3 more not shown')
  // Releasing the held replies lets Main send the queued input, including a separate
  // when-idle turn. Finish those requests before cleanup kills the fixture's Main.
  gate('own').release()
  gate('full').release()
  await Promise.all([own, full, worker].map(id => until(async () => {
    const { session, queueLength } = await history(id)
    return !session.busy && queueLength === 0
  }, `${id} finished its queued work`)))
  assert.deepEqual(errors, [])
} catch (error) {
  console.error(fixture.output?.slice(-3000))
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
  for (const value of gates.values()) value.release()
  model.closeAllConnections()
  await new Promise(done => model.close(done))
}
