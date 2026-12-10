// The Markdown context of an ask_user call on a real Main with a scripted Responses provider:
// above the questions in the timeline card and the dock while pending, after the answer, after a
// reload and in Conversation; sanitized, scrolling within its own bounds, absent when not given.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

// Optional evidence directory for card screenshots.
const shots = process.env.QUESTION_CONTEXT_SCREENSHOTS
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const fixture = await createHostFixture('question-context', {
  onPage: page => page.evaluateOnNewDocument(light => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'detailed')
    if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
  }, theme('light')),
})

const CONTEXT = [
  '## Migration plan',
  '',
  'The report job reads **12 tables**; two layouts fit:',
  '',
  '| Layout | Cost | Risk |',
  '| --- | --- | --- |',
  '| Blue | 2 days | low |',
  '| Green | 1 day | medium |',
  '',
  'Evidence from `jobs/report.log`:',
  '',
  ...Array.from({ length: 24 }, (_, index) => `- Run ${index + 1}: finished in ${40 + index} s`),
  '',
  '<img src="x" onerror="window.__contextInjected = true"><script>window.__contextInjected = true</script>',
].join('\n')
const failures = []
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const text = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    const outputs = new Set(input.filter(row => row.type === 'function_call_output').map(row => row.call_id))
    const users = input.filter(row => row.role === 'user').map(row => JSON.stringify(row.content)).join('\n')
    const output = users.includes('PLAIN-ASK')
      ? outputs.has('ask-plain') ? text('PLAIN-DONE') : [call('ask-plain', 'ask_user', { afterAsk: 'continue', questions: [{ question: 'Any naming preference?' }] })]
      : !outputs.has('ask-context')
        ? [call('ask-context', 'ask_user', { context: CONTEXT, questions: [{ question: 'Which layout should the report use?', options: [{ label: 'Blue', description: 'Two days, low risk', recommended: true }, { label: 'Green' }] }] })]
        : users.includes('Blue') ? text('CONTEXT-DONE') : text('still waiting')
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const CARD = '[data-chat-timeline="committed"] [data-ask-user-card]'
// The context card of the asking call and what it shows.
const card = page => page.evaluate(selector => {
  const element = [...document.querySelectorAll(selector)].find(item => /Which layout|Migration plan/.test(item.textContent))
  const context = element?.querySelector('[data-question-context]')
  const question = [...(element?.querySelectorAll('div') || [])].find(item => item.textContent === 'Which layout should the report use?')
  return element && {
    status: element.getAttribute('data-question-status'),
    context: context && {
      heading: context.querySelector('h2')?.textContent,
      table: context.querySelectorAll('table tr').length,
      code: context.querySelector('code')?.textContent,
      items: context.querySelectorAll('li').length,
      unsafe: !!context.querySelector('script, [onerror]'),
      scrolls: context.scrollHeight > context.clientHeight + 4,
      height: context.clientHeight,
      label: context.getAttribute('aria-label'),
      // The context precedes the questions or the outcome.
      first: !question || !!(context.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING),
    },
    outcome: element.textContent.includes('Answered'),
  }
}, CARD)

function assertContext(seen, status, label) {
  assert(seen, label + ': card present')
  assert.equal(seen.status, status, label)
  assert(seen.context, label + ': context shown')
  assert.equal(seen.context.heading, 'Migration plan', label)
  assert.equal(seen.context.table, 3, label)
  assert.equal(seen.context.code, 'jobs/report.log', label)
  assert.equal(seen.context.items, 24, label)
  assert.equal(seen.context.unsafe, false, label + ': sanitized')
  assert.equal(seen.context.scrolls, true, label + ': long context scrolls within its bounds')
  assert(seen.context.height <= 24 * 16 + 1, label + ': bounded height ' + seen.context.height)
  assert.equal(seen.context.label, 'Background', label)
  assert.equal(seen.context.first, true, label + ': above the questions')
}

// A card is shot in a taller viewport, clear of the dock above the composer.
async function screenshot(page, name, selector) {
  if (!shots) return
  await page.mouse.move(0, 0)
  const tall = selector === CARD
  if (tall) { await page.setViewport({ width: 1100, height: 1600 }); await sleep(300) }
  const handle = await page.evaluateHandle(value => [...document.querySelectorAll(value)].find(item => /Which layout|Migration plan/.test(item.textContent)) || document.querySelector(value), selector)
  if (tall) await handle.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await sleep(200)
  const box = await handle.boundingBox()
  await page.screenshot({ path: join(shots, name + '.png'), clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 8), width: box.width + 16, height: box.height + 16 } })
  if (tall) { await page.setViewport({ width: 1100, height: 900 }); await sleep(300) }
}

async function open(page, sessionId, view, mode) {
  await page.evaluate((view, selection) => { localStorage.setItem('foxwarm_timeline_view_v1', view); localStorage.setItem('foxwarm_theme_selection_v3', selection) }, view, theme(mode))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), mode === 'dark')
}

let failed = false
try {
  if (shots) await mkdir(shots, { recursive: true })
  await fixture.start()
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'question-context' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForSelector('[data-chat-timeline="committed"]')

  // Pending, live: the record keeps the context and both surfaces show it above the questions.
  assert((await fixture.api('POST', route + '/message', { text: 'Plan the report.' })).status < 300)
  const view = await until(async () => {
    const body = (await fixture.api('GET', route + '/questions')).body
    return body.questions?.length === 1 && body.waitingQuestionIds?.length === 1 && body
  }, 'pending question')
  assert.equal(view.questions[0].context, CONTEXT)
  await until(async () => (await card(page))?.status === 'open', 'live open card')
  assertContext(await card(page), 'open', 'pending live')
  // The card's answer button expands the dock on its question.
  await page.$eval(CARD + ' [data-question-answer-open]', button => button.click())
  await page.waitForSelector('[data-question-dock][data-question-dock-expanded="true"] [data-question-context]')
  const dock = await page.evaluate(() => {
    const element = document.querySelector('[data-question-dock] [data-question-context]')
    const submit = [...document.querySelectorAll('[data-question-dock] button')].find(button => button.textContent === 'Submit')
    const box = submit.getBoundingClientRect(), body = document.querySelector('[data-question-dock-body]').getBoundingClientRect()
    return { scrolls: element.scrollHeight > element.clientHeight + 4, height: element.clientHeight, heading: element.querySelector('h2')?.textContent, submitVisible: box.bottom <= Math.min(innerHeight, body.bottom) && box.top >= body.top }
  })
  assert.equal(dock.heading, 'Migration plan')
  assert.equal(dock.scrolls, true, 'dock context scrolls')
  assert(dock.height <= 11 * 16 + 1, 'dock context height ' + dock.height)
  assert.equal(dock.submitVisible, true, 'the answer controls stay in view ' + JSON.stringify(dock))
  await screenshot(page, 'pending-light', CARD)
  await screenshot(page, 'dock-pending-light', '[data-question-dock]')

  // Pending after a reload, dark.
  await open(page, sessionId, 'detailed', 'dark')
  await until(async () => (await card(page))?.context, 'reloaded pending context')
  assertContext(await card(page), 'open', 'pending reload')
  await page.waitForSelector('[data-question-dock] [data-question-context]')
  await screenshot(page, 'pending-dark', CARD)
  await screenshot(page, 'dock-pending-dark', '[data-question-dock]')

  // Answered from the dock: the card keeps the context above its outcome.
  await page.click('[data-question-dock] [data-question-option="Blue"]')
  assert.equal(await page.$eval('[data-question-dock] [data-question-option="Blue"]', element => element.getAttribute('aria-checked')), 'true')
  await page.evaluate(() => [...document.querySelectorAll('[data-question-dock] button')].find(button => button.textContent === 'Submit')?.click())
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('CONTEXT-DONE')
  }, 'answered turn')
  await until(async () => (await card(page))?.status === 'answered', 'answered card')
  assertContext(await card(page), 'answered', 'answered live')
  assert.equal(await page.$('[data-question-dock]'), null)
  await screenshot(page, 'answered-dark', CARD)

  // A question asked without context shows none.
  assert((await fixture.api('POST', route + '/message', { text: 'PLAIN-ASK' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('PLAIN-DONE')
  }, 'plain turn')
  await page.waitForFunction(selector => [...document.querySelectorAll(selector)].some(item => item.textContent.includes('Any naming preference?')), {}, CARD)
  assert.equal(await page.evaluate(selector => [...document.querySelectorAll(selector)].find(item => item.textContent.includes('Any naming preference?')).querySelector('[data-question-context]'), CARD), null)
  await page.waitForSelector('[data-question-dock]')
  assert.equal(await page.$('[data-question-dock] [data-question-context]'), null)

  // Answered after a reload, light; then Conversation's question row.
  await open(page, sessionId, 'detailed', 'light')
  await until(async () => (await card(page))?.status === 'answered', 'reloaded answered card')
  assertContext(await card(page), 'answered', 'answered reload')
  await screenshot(page, 'answered-light', CARD)
  await open(page, sessionId, 'conversation', 'light')
  await until(async () => (await card(page))?.context, 'conversation context')
  assertContext(await card(page), 'answered', 'conversation')
  await screenshot(page, 'answered-conversation-light', CARD)

  assert.equal(await page.evaluate(() => window.__contextInjected), undefined)
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'ask_user context shows above the questions in the card and dock, pending, answered, reloaded and in Conversation.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
