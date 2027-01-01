// From sending an answer or a decision until its form leaves the dock, on a real Main with a
// scripted Responses provider. The page holds the request on its way, its reply and the lists read
// after it, and records everything the dock shows: only the form as it was sent, then the next
// request or nothing, never the form's initial state. Covers sets, Skip, a failed send, a failed
// list, a list that arrives before the reply, a queue, secrets, tool approvals and their notes, a
// form shown again while sending, drafts edited in another browser tab meanwhile, the timeline's card, the Tasks page and Simple mode's background
// work.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'

const choice = (question, ...labels) => ({ question, options: labels.map(label => ({ label })) })
const SET = [choice('Which colour?', 'Red', 'Blue'), choice('Which size?', 'Small', 'Large')]
const SECRET = 'synthetic-typed-value'
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const ask = (id, questions, afterAsk = 'wait') => call(id, 'ask_user', { afterAsk, questions })
const TURNS = {
  set: [ask('set', SET)], listFirst: [ask('list-first', SET)], skip: [ask('skip', SET)], failed: [ask('failed', SET)], task: [ask('task', SET)], child: [ask('child', SET)],
  tabs: [ask('tabs', SET)], other: [ask('other', SET)],
  queue: [ask('queue-1', SET, 'continue'), ask('queue-2', [choice('Which shape?', 'Round', 'Square')], 'continue')],
  secret: [ask('secret', [SET[0], { question: 'Which token?', secret: { name: 'test.sending' } }])],
  approval: [call('approval', 'exec', { summary: 'List files', command: 'true' })],
}
const failures = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    const turn = /TURN\[(\w+)\]/.exec(JSON.stringify(input.filter(row => row.role === 'user')))?.[1]
    const output = turn && !input.some(row => row.type === 'function_call_output') ? TURNS[turn] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

// Before the app loads: `__hold` names what waits ('request', 'reply', 'lists'), `__fail` what
// fails ('request', 'lists'), and `__shown` lists each different state of the dock's form.
function instrument() {
  window.__hold = new Set(); window.__fail = new Set(); window.__sent = 0; window.__reached = []; window.__shown = []
  const real = window.fetch.bind(window)
  const pass = async name => { window.__reached.push(name); while (window.__hold.has(name)) await new Promise(done => setTimeout(done, 10)) }
  const failed = () => new Response(JSON.stringify({ error: 'Synthetic failure' }), { status: 500, headers: { 'content-type': 'application/json' } })
  window.fetch = async (input, init) => {
    const path = new URL(String(input instanceof Request ? input.url : input), location.href).pathname
    if (init?.method === 'POST' && /\/(questions\/q-\w+\/answer|approvals\/ap-\w+)$/.test(path)) {
      window.__sent++
      await pass('request')
      if (window.__fail.has('request')) return failed()
      const response = await real(input, init)
      await pass('reply')
      return response
    }
    if (/\/sessions\/[^/]+\/(questions|subtree)$/.test(path)) {
      await pass('lists')
      if (window.__fail.has('lists')) return failed()
    }
    return real(input, init)
  }
  const look = () => {
    const form = document.querySelector('[data-question-dock] :is([data-question-form], [data-approval-form])')
    const state = JSON.stringify(form && {
      id: form.getAttribute('data-question-form') ?? form.getAttribute('data-approval-form'),
      question: form.querySelector('legend')?.textContent ?? null,
      chosen: [...form.querySelectorAll('[aria-checked="true"]')].map(item => item.dataset.questionOption),
      text: [...form.querySelectorAll('textarea:not([data-secret-input])')].map(item => item.value),
      secret: form.querySelector('[data-secret-input]')?.value.length ?? null,
      sending: [...form.querySelectorAll('[data-dock-actions] button')].some(button => button.textContent === 'Sending…'),
      enabled: [...form.querySelectorAll('[data-dock-actions] button')].filter(button => !button.disabled).length,
    })
    if (window.__shown.at(-1) !== state) window.__shown.push(state)
  }
  const frame = () => { look(); requestAnimationFrame(frame) }
  document.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(look).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
    frame()
  })
}

const fixture = await createHostFixture('question-sending', { onPage: page => page.evaluateOnNewDocument(instrument) })
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
const FORM = '[data-question-dock] [data-question-form]'
let failed = false, page
try {
  await fixture.start()
  await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    reason: Commands need a decision.\n    tool: {source: node, name: exec}\n')
  const api = async (method, path, body) => {
    const response = await fixture.api(method, path, body)
    assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${JSON.stringify(response.body)}`)
    return response.body
  }
  const session = async (sessionId, parentSessionId) => (await api('POST', '/api/sessions', { agentId: 'main', sessionId, ...(parentSessionId ? { parentSessionId } : {}) })).sessionId
  const say = (id, text) => api('POST', `/api/sessions/${encodeURIComponent(id)}/message`, { text })
  page = await fixture.openApp()
  page.setDefaultTimeout(15_000)
  await page.setViewport({ width: 1200, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)

  const shown = question => page.waitForFunction((form, question) => document.querySelector(form + ' legend')?.textContent === question, {}, FORM, question)
  const press = label => page.evaluate((form, label) => {
    const button = [...document.querySelectorAll(form + ' button')].find(item => item.textContent === label)
    if (!button || button.disabled) throw new Error('no enabled button ' + label)
    button.click()
  }, FORM, label)
  const pick = async label => {
    const option = `${FORM} [data-question-option="${label}"]`
    await page.click(option)
    await page.waitForSelector(option + '[aria-checked="true"]')
  }
  const hold = (...names) => page.evaluate(names => { window.__reached = []; for (const name of names) window.__hold.add(name) }, names)
  const release = name => page.evaluate(name => { window.__hold.delete(name) }, name)
  const reached = name => page.waitForFunction(name => window.__reached.includes(name), {}, name)
  const fail = names => page.evaluate(names => { window.__fail = new Set(names) }, names)
  const now = () => page.evaluate(() => JSON.parse(window.__shown.at(-1)))
  const states = () => page.evaluate(() => window.__shown.map(state => JSON.parse(state)))
  const open = async name => {
    const id = await session('sending-' + name)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    await say(id, `TURN[${name}]`)
    return id
  }
  // To the set's last question, with an answer and a note there.
  const fill = async () => {
    await shown('Which colour?'); await pick('Blue'); await press('Next')
    await shown('Which size?'); await pick('Large')
    await press('Add a note')
    await page.type(FORM + ' textarea[placeholder="Add context for your answer"]', 'As agreed')
  }
  /**
   * Sends with `act` and lets the request, its reply and the lists through one after the other.
   * Until the reply the dock shows only `filled` as sent; after it, only `next` (null: nothing),
   * with the lists still held. `listFirst` lets the lists through before the reply instead, so the
   * page learns from them that the question is answered.
   */
  const sends = async (label, act, filled, next = null, meanwhile, listFirst = false) => {
    await hold('request', 'reply', ...(listFirst ? [] : ['lists']))
    const before = await page.evaluate(() => { window.__sent = 0; window.__shown = []; return null })
    assert.equal(before, null)
    await act()
    await reached('request')
    await sleep(250)
    if (meanwhile) await meanwhile()
    await release('request')
    await reached('reply')
    // The server has settled it, and its event asks for the list again.
    if (listFirst) await page.waitForFunction(() => !document.querySelector('[data-question-dock] :is([data-question-form], [data-approval-form])'))
    await sleep(400)
    const during = await states()
    assert.ok(during.length > 0, label)
    // The first look can still be from before the press.
    const sent = during.filter((state, index) => state && !(index === 0 && !state.sending))
    assert.ok(sent.length > 0, label)
    for (const state of sent) assert.deepEqual(state, { ...filled, id: state.id, sending: true, enabled: 0 }, label)
    await page.evaluate(() => { window.__shown = [] })
    await release('reply')
    if (!listFirst) await page.waitForFunction(id => { const last = window.__shown.at(-1); return last && JSON.parse(last)?.id !== id }, {}, sent[0].id)
    await sleep(400)
    const after = (await states()).filter(state => state?.id !== sent[0].id || !state.sending)
    assert.ok((listFirst || after.length > 0) && after.every(state => (state?.question ?? null) === next && state?.id !== sent[0].id), `${label}: ${JSON.stringify(after)}`)
    assert.equal(await page.evaluate(() => window.__sent), 1, label)
    await page.evaluate(() => { window.__shown = [] })
    await release('lists')
    await sleep(700)
    assert.ok((await states()).every(state => state === null || state.id !== sent[0].id), label)
  }
  const last = { question: 'Which size?', chosen: ['Large'], text: ['', 'As agreed'], secret: null }

  const refold = async () => {
    const toggle = '[data-question-dock] > button', form = '[data-question-dock] :is([data-question-form], [data-approval-form])'
    await page.click(toggle)
    await page.waitForFunction(form => !document.querySelector(form), {}, form)
    await page.click(toggle)
    await page.waitForSelector(form)
  }

  // A set of questions. Folding the dock while it sends and opening it again shows the same, also
  // when the list with the answer arrives before the reply.
  const set = await open('set')
  await fill()
  await sends('set', () => press('Submit'), last, null, refold)
  await open('listFirst')
  await fill()
  await sends('list first', () => press('Submit'), last, null, refold, true)
  const answered = (await api('GET', `/api/sessions/${encodeURIComponent(set)}/questions`)).questions[0]
  assert.deepEqual(answered.answer, { answers: [{ selected: ['Blue'] }, { selected: ['Large'] }], note: 'As agreed' })

  // Skip on the last question sends the others.
  await open('skip')
  await fill()
  await sends('skip', () => press('Skip'), { ...last, chosen: [] })

  // A failed send keeps the answer and its question; then a failed list doesn't bring it back.
  await open('failed')
  await fill()
  await fail(['request'])
  await press('Submit')
  await page.waitForSelector(FORM + ' [role="alert"]')
  await refold()
  await page.waitForSelector(FORM + ' [role="alert"]')
  const kept = await now()
  assert.deepEqual(kept, { ...last, id: kept.id, sending: false, enabled: 3 })
  await fail(['lists'])
  const answerBelow = `[data-chat-timeline="committed"] [data-question-answer-open="${kept.id}"]`
  assert.ok(await page.$(answerBelow))
  await sends('failed list', () => press('Submit'), last)
  // The timeline's card no longer asks for an answer, and names no outcome it doesn't know yet.
  const card = await page.$eval(`[data-ask-user-card="${kept.id}"]`, card => ({ status: card.dataset.questionStatus, text: card.innerText }))
  assert.equal(card.status, 'accepted')
  assert.doesNotMatch(card.text, /Answer below|Waiting for your answer|Answered|Skipped/)
  await fail([])

  // Another tab of the browser edits drafts while an answer that will fail is under way: neither the
  // same question's newer draft nor another Session's is lost, also when this tab shows no form.
  const both = await open('tabs')
  await fill()
  const tab = await page.browser().newPage()
  tab.setDefaultTimeout(15_000)
  await tab.setViewport({ width: 1200, height: 900 })
  await tab.goto(fixture.origin, { waitUntil: 'networkidle0' })
  await waitForWebUiReady(tab)
  await tab.evaluate(id => window.foxwarmTest.switchToSession(id), both)
  const noteField2 = FORM + ' textarea[placeholder="Add context for your answer"]'
  const note = target => target.$eval(noteField2, field => field.value)
  await tab.waitForSelector(noteField2)
  assert.equal(await note(tab), 'As agreed')
  await page.bringToFront()
  const failing = async meanwhile => {
    await fail(['request'])
    await hold('request')
    await press('Submit')
    await reached('request')
    await meanwhile()
    await release('request')
  }
  await failing(async () => {
    await tab.bringToFront()
    await tab.focus(noteField2)
    await tab.keyboard.press('End')
    await tab.keyboard.type(' and Friday')
    await page.bringToFront()
    await sleep(200)
    assert.equal(await note(page), 'As agreed', 'this tab shows what it sent')
  })
  await page.waitForSelector(FORM + ' [role="alert"]')
  await sleep(300)
  assert.deepEqual([await note(page), await note(tab)], ['As agreed and Friday', 'As agreed and Friday'])

  const elsewhere = await session('sending-other')
  await say(elsewhere, 'TURN[other]')
  await tab.bringToFront()
  await tab.evaluate(id => window.foxwarmTest.switchToSession(id), elsewhere)
  await tab.waitForFunction(form => document.querySelector(form + ' legend')?.textContent === 'Which colour?', {}, FORM)
  const red = `${FORM} [data-question-option="Red"][aria-checked="true"]`
  await page.bringToFront()
  await failing(async () => {
    await page.click('[data-question-dock] > button')
    await page.waitForFunction(form => !document.querySelector(form), {}, FORM)
    await tab.bringToFront()
    await tab.click(`${FORM} [data-question-option="Red"]`)
    await tab.waitForSelector(red)
    await page.bringToFront()
  })
  await sleep(500)
  assert.ok(await tab.$(red), 'the other tab keeps its choice')
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('foxwarm_question_drafts_v1')).drafts.map(draft => draft.sessionId).sort()), [elsewhere, both].sort())
  await page.click('[data-question-dock] > button')
  await page.waitForSelector(FORM + ' [role="alert"]')
  assert.equal(await note(page), 'As agreed and Friday')
  await tab.close()
  await fail([])
  await sends('tabs', () => press('Submit'), { ...last, text: ['', 'As agreed and Friday'] })

  // Two requests: the dock moves on to the other one.
  await open('queue')
  await page.waitForFunction(() => document.querySelector('[data-question-dock]'))
  if (!await page.$(FORM)) await page.click('[data-question-dock] > button')
  await page.waitForFunction(() => document.querySelectorAll('[data-question-dock] [data-dock-item]').length === 2)
  await fill()
  await sends('queue', () => press('Submit'), last, 'Which shape?', async () => {
    // Looking at the other request and coming back keeps this one as sent.
    await page.click('[data-question-dock] [data-dock-item]:nth-child(2)')
    await shown('Which shape?')
    await page.click('[data-question-dock] [data-dock-item]:nth-child(1)')
    await shown('Which size?')
    await page.evaluate(() => { window.__shown = window.__shown.filter(state => !state?.includes('Which shape?')) })
  })

  // A secret stays filled in while it is sent, and nowhere else.
  await open('secret')
  await shown('Which colour?'); await pick('Red'); await press('Next')
  await shown('Which token?'); await page.type(FORM + ' [data-secret-input]', SECRET)
  await sends('secret', () => press('Submit'), { question: 'Which token?', chosen: [], text: [], secret: SECRET.length })
  assert.ok(!(await page.evaluate(() => document.documentElement.outerHTML + JSON.stringify(localStorage))).includes(SECRET))

  // A tool approval keeps its note and says why it couldn't be sent, also after folding.
  await open('approval')
  const approve = '[data-question-dock] [data-approval-decision="approve"]:not(:disabled)', noteField = '[data-approval-form] textarea'
  await page.waitForSelector(approve)
  await page.type(noteField, 'Approved for Friday')
  await refold()
  assert.equal(await page.$eval(noteField, field => field.value), 'Approved for Friday')
  await fail(['request'])
  await hold('request')
  await page.waitForSelector(approve)
  await page.click(approve)
  await reached('request')
  await refold()
  assert.equal(await page.$eval(noteField, field => field.value), 'Approved for Friday')
  await release('request')
  await page.waitForSelector('[data-approval-form] [role="alert"]')
  await refold()
  assert.match(await page.$eval('[data-approval-form] [role="alert"]', alert => alert.textContent), /Synthetic failure/)
  await fail([])
  await page.waitForSelector(approve)
  await sends('approval', () => page.click(approve), { question: null, chosen: [], text: ['Approved for Friday'], secret: null }, null, refold)

  // The Tasks page.
  const owner = await session('sending-task')
  const task = (await api('POST', '/api/tasks', { title: 'Choose the look', ownerSessionId: owner, notifySession: false })).task
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'tasks')
  await say(owner, 'TURN[task]')
  await page.waitForSelector(`[data-task-row="${task.id}"] [data-task-needs-answer]`)
  await page.click(`[data-task-row="${task.id}"] .tasks-title-button`)
  await page.waitForSelector('[data-task-questions] [data-question-form]')
  await fill()
  await sends('task', () => press('Submit'), last)

  // Simple mode: a question of the topic's background work.
  const topic = await session('sending-topic')
  await say(topic, 'Hello')
  const child = await session('sending-child', topic)
  await say(child, 'TURN[child]')
  await until(async () => (await api('GET', `/api/sessions/${encodeURIComponent(child)}/questions`)).questions?.length === 1, 'the background question')
  await api('POST', '/api/webui/settings', { mode: 'simple' })
  await page.evaluate(() => { location.hash = '' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  // The dock can be there before the entry splash has gone, which takes the clicks until then.
  await waitForWebUiReady(page)
  await page.waitForSelector(`[data-simple-app] .foxwarm-chat-root[data-chat-session-id="${topic}"]`)
  await fill()
  await sends('simple', () => press('Submit'), last)

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'A sent answer or decision shows as sent until it leaves the dock, and never its initial form.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? '').slice(-3000))
  if (page) console.error('Shown: ' + await page.evaluate(() => JSON.stringify({ shown: window.__shown?.slice(-6), reached: window.__reached, sent: window.__sent, dock: document.querySelector('[data-question-dock]')?.innerText.slice(0, 500) })).catch(String))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
