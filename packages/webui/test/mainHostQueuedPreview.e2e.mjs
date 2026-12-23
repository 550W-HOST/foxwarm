// A queued message keeps its look on the way into history, on a real Main with a scripted model
// whose requests are held so that input waits in the queue: an image while it is sent, queued and
// committed; an ask_user answer; and a second sender's name. FOXWARM_SCREENSHOT_DIR keeps the
// queued and committed pictures; FOXWARM_QUEUE_OBSERVE=1 only takes them.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateSync, crc32 } from 'node:zlib'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR
const observe = process.env.FOXWARM_QUEUE_OBSERVE === '1'
const check = (value, message) => { if (!observe) assert.ok(value, message) }

function png(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), head = Buffer.alloc(4), tail = Buffer.alloc(4)
    head.writeUInt32BE(data.length); tail.writeUInt32BE(crc32(body))
    return Buffer.concat([head, body, tail])
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, (_, x) => [x * 255 / width, y * 255 / height, 160]).flat())])))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

const gates = new Map()
const gate = name => {
  if (!gates.has(name)) { let release; const wait = new Promise(done => { release = done }); gates.set(name, { wait, release, entered: false }) }
  return gates.get(name)
}
// Resolves a held request's answer once released; `entered` says the model has the request.
const hold = name => { gate(name).entered = true; return gate(name).wait }
const held = name => until(() => gate(name).entered, 'held model request ' + name)
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const reply = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const input = JSON.parse(raw).input
  const all = JSON.stringify(input)
  const asked = input.some(row => row.type === 'function_call_output' && row.call_id === 'ask')
  let output
  if (all.includes('ASK-NOW') && !asked) output = [call('ask', 'ask_user', { afterAsk: 'continue', questions: [{ question: 'Which colour should the report use?', options: [{ label: 'Blue' }, { label: 'Green' }] }] })]
  else if (all.includes('ASK-NOW') && !input.some(row => row.role === 'user' && JSON.stringify(row.content).includes('Blue'))) { await hold('answer'); output = reply('Noted.') }
  else if (all.includes('HOLD-NAMES') && !all.includes('hello from Alice')) { await hold('names'); output = reply('First done.') }
  else if (all.includes('HOLD-SEND') && !all.includes('see this picture')) { await hold('send'); output = reply('First done.') }
  else output = reply('All done.')
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

const fixture = await createHostFixture('queued-preview')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const queued = '[data-queued-preview]', committed = '[data-chat-timeline="committed"]'
// The last user row holding the text, as the viewer sees it, in one timeline.
const row = (page, scope, text) => page.evaluate((scope, text) => {
  const bubbles = [...document.querySelectorAll(`${scope} .foxwarm-user-message-bubble`)].filter(item => item.textContent.includes(text))
  const bubble = bubbles.at(-1)
  if (!bubble) return null
  let message = bubble
  while (message.parentElement && message.parentElement.querySelectorAll('.foxwarm-user-message-bubble').length === 1 && !message.parentElement.matches(scope)) message = message.parentElement
  const image = message.querySelector('.foxwarm-history-attachment img')
  const tile = message.querySelector('.foxwarm-history-attachment')?.getBoundingClientRect()
  const box = bubble.getBoundingClientRect()
  return {
    count: bubbles.length, text: bubble.innerText.trim(), width: Math.round(box.width), height: Math.round(box.height),
    source: message.querySelector('[data-user-message-source]')?.innerText.trim() ?? null,
    answer: !!bubble.querySelector('[data-question-answer-bubble]'),
    image: image ? { loaded: image.complete && image.naturalWidth > 0, src: image.src } : null,
    tile: tile ? [Math.round(tile.width), Math.round(tile.height)] : null,
  }
}, scope, text)
const same = (before, after, label) => {
  for (const key of ['text', 'width', 'height', 'source', 'answer', 'tile']) {
    if (!observe) assert.deepEqual(after[key], before[key], `${label}: ${key} changed between the queue and history`)
  }
}

async function capture(page, name) {
  if (!shots) return
  for (const [suffix, size] of [['desktop', { width: 1100, height: 820 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true }]]) {
    await page.setViewport(size)
    await sleep(900)
    await page.evaluate(() => { for (const element of document.querySelectorAll('*')) if (element.scrollHeight > element.clientHeight + 4 && getComputedStyle(element).overflowY === 'auto') element.scrollTop = element.scrollHeight })
    await sleep(300)
    await page.screenshot({ path: join(shots, `${name}-${suffix}.png`), captureBeyondViewport: false })
  }
  await page.setViewport({ width: 1100, height: 820 })
  await sleep(600)
}

let failed = false
try {
  if (shots) await mkdir(shots, { recursive: true })
  await appendFile(join(fixture.data, 'state/config.yaml'), `access:
  identities:
    alice: {token: synthetic-alice, surfaces: {webui: {sessions: [queued-senders]}}}
`)
  await fixture.start()
  const create = async name => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
    assert.equal(created.status, 200)
    return { id: created.body.sessionId, route: '/api/sessions/' + encodeURIComponent(created.body.sessionId) }
  }
  const page = await fixture.openApp()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1100, height: 820 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  const open = async session => {
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), session.id)
    await page.waitForSelector('[aria-label="Attach files"]', { visible: true })
    await sleep(400)
  }
  const send = async (session, text) => assert((await fixture.api('POST', session.route + '/message', { text })).status < 300)

  // An image sent while the Session works.
  const images = await create('queued-images')
  await open(images)
  await send(images, 'HOLD-SEND')
  await held('send')
  const file = join(fixture.root, 'chart.png')
  await writeFile(file, png(240, 160))
  const [chooser] = await Promise.all([page.waitForFileChooser(), page.click('[aria-label="Attach files"]')])
  await chooser.accept([file])
  await page.waitForSelector('[data-composer-attachment-ref]')
  await page.click('.cm-content')
  await page.keyboard.type(' see this picture')
  // Hold the message request, so the browser's own pending row can be read.
  await page.setRequestInterception(true)
  let message
  const intercept = request => { if (request.method() === 'POST' && request.url().endsWith('/message')) message = request; else void request.continue() }
  page.on('request', intercept)
  await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
  await until(() => message, 'message request')
  const sending = await until(async () => { const seen = await row(page, queued, 'see this picture'); return seen && (observe || seen.image?.loaded) && seen }, 'pending send row')
  await message.continue()
  page.off('request', intercept)
  await page.setRequestInterception(false)
  const waiting = await until(async () => { const seen = await row(page, queued, 'see this picture'); return seen && (observe || seen.image?.loaded && !seen.image.src.startsWith('data:')) && seen }, 'queued image')
  check(waiting.count === 1, 'one queued row')
  check(JSON.stringify(sending.tile) === JSON.stringify(waiting.tile), 'the tile keeps its size from sending to queued')
  check(sending.height === waiting.height, 'the bubble keeps its height from sending to queued')
  await capture(page, 'image-queued')
  if (!observe) {
    await page.click(`${queued} .foxwarm-history-attachment button`)
    await page.waitForSelector('dialog[data-image-preview][open] img')
    await page.keyboard.press('Escape')
    await page.waitForSelector('dialog[data-image-preview][open] img', { hidden: true })
  }
  check(await page.$(queued), 'still queued while the Session works')
  gate('send').release()
  const done = await until(async () => { const seen = await row(page, committed, 'see this picture'); return seen && (observe || seen.image?.loaded) && !(await page.$(queued)) && seen }, 'committed image')
  check(done.count === 1, 'one committed row')
  same(waiting, done, 'image')
  await capture(page, 'image-history')

  // A second sender's message, then the administrator's own.
  const senders = await create('queued-senders')
  await open(senders)
  await send(senders, 'HOLD-NAMES')
  await held('names')
  const posted = await fetch(fixture.origin + senders.route + '/message', { method: 'POST', headers: { authorization: 'Bearer synthetic-alice', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello from Alice' }) })
  assert(posted.status < 300)
  const theirs = await until(() => row(page, queued, 'hello from Alice'), 'queued message of another sender')
  check(theirs.source === 'alice', 'the queued row names its sender: ' + theirs.source)
  await capture(page, 'sender-queued')
  const scoped = await (await fetch(fixture.origin + senders.route + '/history', { headers: { authorization: 'Bearer synthetic-alice' } })).json()
  check(!JSON.stringify(scoped).includes('"sender"'), 'a scoped viewer gets no sender fields')
  check(await page.$(queued), 'still queued while the Session works')
  gate('names').release()
  const theirsDone = await until(async () => { const seen = await row(page, committed, 'hello from Alice'); return seen && !(await page.$(queued)) && seen }, 'committed message of another sender')
  check(theirsDone.count === 1, 'one committed row')
  same(theirs, theirsDone, 'sender')
  await capture(page, 'sender-history')

  // An answer to ask_user while the Session still works.
  const answers = await create('queued-answer')
  await open(answers)
  await send(answers, 'ASK-NOW')
  const question = await until(async () => (await fixture.api('GET', answers.route + '/questions')).body.questions?.[0], 'open question')
  await held('answer')
  assert((await fixture.api('POST', answers.route + '/questions/' + question.id + '/answer', { answers: [{ selected: ['Blue'] }] })).status < 300)
  const answered = await until(() => row(page, queued, 'Blue'), 'queued answer')
  check(answered.answer && answered.text.includes('Which colour should the report use?'), 'the queued answer reads as question and answer: ' + answered.text)
  await capture(page, 'answer-queued')
  check(await page.$(queued), 'still queued while the Session works')
  gate('answer').release()
  const answeredDone = await until(async () => { const seen = await row(page, committed, 'Blue'); return seen && !(await page.$(queued)) && seen }, 'committed answer')
  check(answeredDone.count === 1, 'one committed answer')
  same(answered, answeredDone, 'answer')
  await capture(page, 'answer-history')
  assert.deepEqual(errors, [])
} catch (error) {
  failed = true
  console.error(fixture.output?.slice(-4000))
  await fixture.retainDiagnostics()
  throw error
} finally {
  for (const value of gates.values()) value.release()
  await fixture.cleanup()
  model.closeAllConnections()
  await new Promise(done => model.close(done))
}
