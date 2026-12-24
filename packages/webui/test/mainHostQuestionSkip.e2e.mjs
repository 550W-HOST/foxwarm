// Skip in a set of several questions on a real Main with a scripted Responses provider: it leaves
// only the shown question unanswered, the last one sends the other answers, and nothing at all
// answered skips the set. Checks what the WebUI sends, what the model receives and the bubble.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, until } from './mainHostFixture.mjs'

const fixture = await createHostFixture('question-skip')
const choice = (question, ...labels) => ({ question, options: labels.map(label => ({ label })) })
const THREE = [choice('Which colour?', 'Red', 'Blue'), choice('Which size?', 'Small', 'Large'), choice('Which shape?', 'Round', 'Square')]
const secret = name => ({ question: `Token for ${name}?`, secret: { name } })
const ASKS = {
  middle: THREE, tail: THREE, none: THREE, back: THREE,
  single: [THREE[0]],
  'secret-first': [secret('test.first'), THREE[0]],
  'secret-last': [THREE[0], secret('test.last')],
  'secret-only': [THREE[0], secret('test.only')],
}
const SECRET = 'synthetic-typed-value'
const failures = [], received = [], requests = []
const text = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    requests.push(raw)
    const input = JSON.parse(raw).input
    const outputs = new Set(input.filter(row => row.type === 'function_call_output').map(row => row.call_id))
    const users = input.filter(row => row.role === 'user').map(row => [row.content].flat().map(part => part.text ?? part).join('\n'))
    const asked = users.map(value => value.match(/ASK\[([\w-]+)\]/)?.[1]).findLast(Boolean)
    const last = users.at(-1) ?? ''
    if (/(Answer to|I skipped) question q-/.test(last)) received.push({ name: asked, text: last })
    const output = asked && !outputs.has('ask-' + asked)
      ? [{ type: 'function_call', call_id: 'ask-' + asked, name: 'ask_user', arguments: JSON.stringify({ afterAsk: 'wait', questions: ASKS[asked] }) }]
      : text('OK')
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const FORM = '[data-question-dock] [data-question-form]'
let failed = false
try {
  await fixture.start()
  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  const sent = []
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/answer')) sent.push(JSON.parse(request.postData())) })

  const press = label => page.evaluate((form, label) => {
    const button = [...document.querySelectorAll(form + ' button')].find(item => item.textContent === label)
    if (!button || button.disabled) throw new Error('no enabled button ' + label)
    button.click()
  }, FORM, label)
  // Waits for the given question, so each step acts on what is shown.
  const shown = question => page.waitForFunction((form, question) => document.querySelector(form + ' legend')?.textContent === question, {}, FORM, question)
  const pick = label => page.click(`${FORM} [data-question-option="${label}"]`)
  const checked = () => page.$$eval(FORM + ' [aria-checked="true"]', items => items.map(item => item.getAttribute('data-question-option')))
  const note = async value => { await press('Add a note'); await page.type(FORM + ' textarea[placeholder="Add context for your answer"]', value) }
  const password = () => page.$eval(FORM + ' input[type="password"]', input => input.value)

  async function ask(name) {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'skip-' + name })
    assert.equal(created.status, 200)
    const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
    assert((await fixture.api('POST', route + '/message', { text: `ASK[${name}]` })).status < 300)
    await shown(ASKS[name][0].question)
  }
  // The request body the form sent, the answer the model got and the timeline bubble.
  async function resolved(name) {
    const answer = await until(() => received.find(item => item.name === name), name + ' answer to the model')
    await page.waitForSelector('[data-question-answer-bubble]')
    const bubble = await page.$eval('[data-question-answer-bubble]', element => ({ status: element.getAttribute('data-question-answer-bubble'), text: element.textContent }))
    assert.equal(sent.length, 1, name + ': one submission')
    return { body: sent.pop(), model: answer.text, bubble }
  }
  const count = (value, part) => value.split(part).length - 1

  // A question in the middle: what was chosen there is dropped, the others are sent.
  await ask('middle')
  await pick('Red'); await press('Next')
  await shown('Which size?'); await pick('Large'); await press('Skip')
  await shown('Which shape?'); assert.equal(sent.length, 0); await pick('Round'); await press('Submit')
  let result = await resolved('middle')
  assert.deepEqual(result.body, { answers: [{ selected: ['Red'] }, {}, { selected: ['Round'] }] })
  assert.match(result.model, /Which size\?\nA: \(no answer\)/)
  assert.equal(count(result.model, '(no answer)'), 1)
  assert.equal(result.bubble.status, 'answered')
  assert.equal(count(result.bubble.text, 'No answer'), 1)

  // Skip on the last question keeps the earlier answers and the note.
  await ask('tail')
  await pick('Blue'); await press('Next')
  await shown('Which size?'); await pick('Small'); await press('Next')
  await shown('Which shape?'); await note('Decide the shape later'); await pick('Square'); await press('Skip')
  result = await resolved('tail')
  assert.deepEqual(result.body, { answers: [{ selected: ['Blue'] }, { selected: ['Small'] }, {}], note: 'Decide the shape later' })
  assert.match(result.model, /Which shape\?\nA: \(no answer\)/)
  assert.match(result.model, /Note: Decide the shape later/)
  assert.equal(result.bubble.status, 'answered')
  assert.equal(count(result.bubble.text, 'No answer'), 1)
  assert(result.bubble.text.includes('Decide the shape later'))

  // Skip on every question skips the set, with the note.
  await ask('none')
  await note('Not now'); await press('Skip')
  await shown('Which size?'); await press('Skip')
  await shown('Which shape?'); assert.equal(sent.length, 0); await press('Skip')
  result = await resolved('none')
  assert.deepEqual(result.body, { skip: true, note: 'Not now' })
  assert.match(result.model, /^I skipped question q-/m)
  assert.match(result.model, /Note: Not now/)
  assert.equal(result.bubble.status, 'skipped')

  // A skipped question can still be answered after going back.
  await ask('back')
  await pick('Red'); await press('Skip')
  await shown('Which size?'); await press('Back')
  await shown('Which colour?'); assert.deepEqual(await checked(), []); await pick('Blue'); await press('Next')
  await shown('Which size?'); await press('Skip')
  await shown('Which shape?'); await press('Skip')
  result = await resolved('back')
  assert.deepEqual(result.body, { answers: [{ selected: ['Blue'] }, {}, {}] })
  assert.equal(count(result.model, '(no answer)'), 2)

  // A single question is skipped as before.
  await ask('single')
  await pick('Red'); await press('Skip')
  result = await resolved('single')
  assert.deepEqual(result.body, { skip: true })
  assert.equal(result.bubble.status, 'skipped')

  // A skipped secret keeps no typed value, in the form or in what is sent.
  await ask('secret-first')
  await page.type(FORM + ' input[type="password"]', SECRET); await press('Skip')
  await shown('Which colour?'); await press('Back')
  await shown('Token for test.first?'); assert.equal(await password(), ''); await press('Next')
  await shown('Which colour?'); await pick('Red'); await press('Submit')
  result = await resolved('secret-first')
  assert.deepEqual(result.body, { answers: [{}, { selected: ['Red'] }] })
  assert.match(result.model, /Token for test\.first\?\nA: \(no answer\)/)

  await ask('secret-last')
  await pick('Blue'); await press('Next')
  await shown('Token for test.last?'); await page.type(FORM + ' input[type="password"]', SECRET); await press('Skip')
  result = await resolved('secret-last')
  assert.deepEqual(result.body, { answers: [{ selected: ['Blue'] }, {}] })
  assert.match(result.model, /Token for test\.last\?\nA: \(no answer\)/)

  await ask('secret-only')
  await press('Skip')
  await shown('Token for test.only?'); await page.type(FORM + ' input[type="password"]', SECRET); await press('Skip')
  result = await resolved('secret-only')
  assert.deepEqual(result.body, { skip: true })

  assert(!requests.some(raw => raw.includes(SECRET)), 'the model never sees the typed value')
  assert(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(SECRET), 'no typed value in browser storage')
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'Skip leaves one question of a set unanswered; the last sends the other answers or skips the set; secrets and notes are handled.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
