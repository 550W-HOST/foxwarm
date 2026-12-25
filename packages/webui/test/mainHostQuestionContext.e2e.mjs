// The Markdown context of an ask_user call on a real Main with a scripted Responses provider:
// above the questions in the timeline card while pending, after the answer, after a reload and in
// Conversation; in full, with no scroll of its own; sanitized; absent when not given. The dock
// shows only the question form for the Session's own asks.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence directory for card screenshots.
const shots = screenshotDir(import.meta.url)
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
// Resolved cards show the options as the form did.
const OUTCOME_QUESTIONS = [
  { question: 'Which region hosts the archive?', options: [{ label: 'North', description: 'Closest to the build farm', recommended: true }, { label: 'South', description: 'Cheapest storage tier' }, { label: 'West', description: 'Shares the backup site' }] },
  { question: 'Which reports should run nightly?', multiSelect: true, options: [{ label: 'Usage', description: 'Token and cost totals' }, { label: 'Errors', description: 'Failed calls by tool' }, { label: 'Latency', description: 'Slowest requests' }] },
]
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const text = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    const outputs = new Set(input.filter(row => row.type === 'function_call_output').map(row => row.call_id))
    const users = input.filter(row => row.role === 'user').map(row => JSON.stringify(row.content)).join('\n')
    const last = JSON.stringify(input.filter(row => row.role === 'user').at(-1)?.content ?? '')
    const output = last.includes('OUTCOME-ASK')
      ? outputs.has('ask-outcome') ? text('OUTCOME-DONE') : [call('ask-outcome', 'ask_user', { afterAsk: 'continue', questions: OUTCOME_QUESTIONS })]
      : last.includes('PARTIAL-ASK')
        ? outputs.has('ask-partial') ? text('PARTIAL-DONE') : [call('ask-partial', 'ask_user', { afterAsk: 'continue', questions: OUTCOME_QUESTIONS })]
      : last.includes('SKIP-ASK')
        ? outputs.has('ask-skip') ? text('SKIP-DONE') : [call('ask-skip', 'ask_user', { afterAsk: 'continue', questions: [OUTCOME_QUESTIONS[0]] })]
      : users.includes('PLAIN-ASK')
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
      scrolls: context.scrollHeight > context.clientHeight + 1 || ['auto', 'scroll'].includes(getComputedStyle(context).overflowY) || ['auto', 'scroll'].includes(getComputedStyle(element).overflowY),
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
  assert.equal(seen.context.scrolls, false, label + ': the context reads in full, without a scroll of its own')
  assert.equal(seen.context.label, 'Background', label)
  assert.equal(seen.context.first, true, label + ': above the questions')
}

// A card is shot in a taller viewport, clear of the dock above the composer.
async function screenshot(page, name, selector) {
  if (!shots) return
  await page.mouse.move(0, 0)
  const tall = selector.startsWith(CARD)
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
  // The card's answer button expands the dock on its question, which shows only the form: the
  // context is in the card.
  await page.$eval(CARD + ' [data-question-answer-open]', button => button.click())
  await page.waitForSelector('[data-question-dock][data-question-dock-expanded="true"] [data-question-form]')
  assert.equal(await page.$('[data-question-dock] [data-question-context]'), null, 'no dock context for an own ask')
  await screenshot(page, 'pending-light', CARD)
  await screenshot(page, 'dock-pending-light', '[data-question-dock]')

  // Pending after a reload, dark.
  await open(page, sessionId, 'detailed', 'dark')
  await until(async () => (await card(page))?.context, 'reloaded pending context')
  assertContext(await card(page), 'open', 'pending reload')
  await page.waitForSelector('[data-question-dock] [data-question-form]')
  assert.equal(await page.$('[data-question-dock] [data-question-context]'), null)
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
  // On a phone the form's controls take taps from at least 44px around their centers, and none
  // of those areas reaches into another control: every point of a control's own box hits it.
  const phone = await page.browser().newPage()
  try {
    await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await phone.goto(page.url(), { waitUntil: 'domcontentloaded' }); await waitForWebUiReady(phone)
    await phone.waitForFunction(() => window.foxwarmTest?.switchToSession && matchMedia('(pointer: coarse)').matches)
    await phone.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
    await phone.waitForSelector('[data-question-dock]')
    // The question doesn't hold the turn, so the dock starts collapsed.
    if (await phone.$('[data-question-dock][data-question-dock-expanded="false"]')) await phone.click('[data-question-dock] > button')
    await phone.waitForSelector('[data-question-dock] [data-question-form] textarea, [data-question-dock] [data-question-form] input', { visible: true })
    const touch = await phone.evaluate(() => {
      const form = document.querySelector('[data-question-dock] [data-question-form]')
      form.scrollIntoView({ block: 'center' })
      const controls = [...form.querySelectorAll('button, textarea, input:not([type="hidden"])')].filter(element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden')
      const owner = hit => controls.find(control => control === hit || control.contains(hit))
      const name = element => (element.getAttribute('aria-label') || element.textContent || element.getAttribute('placeholder') || element.tagName).trim().slice(0, 30)
      const covered = []
      for (const control of controls) {
        const box = control.getBoundingClientRect()
        for (const fx of [0.1, 0.5, 0.9]) for (const fy of [0.1, 0.5, 0.9]) {
          const x = box.left + box.width * fx, y = box.top + box.height * fy
          if (y < 0 || y > innerHeight) continue
          const hit = document.elementFromPoint(x, y)
          if (owner(hit) !== control) covered.push({ control: name(control), x: Math.round(x), y: Math.round(y), hit: hit && name(hit) })
        }
      }
      // The buttons and the Add a note link reach 44px tall around their centers.
      const short = []
      for (const control of controls.filter(element => element.tagName === 'BUTTON' && !element.closest('[role="radiogroup"], [role="group"]'))) {
        const box = control.getBoundingClientRect()
        const x = box.left + box.width / 2, y = box.top + box.height / 2
        for (const dy of [-21, 21]) { const hit = document.elementFromPoint(x, y + dy); if (owner(hit) !== control) short.push({ control: name(control), dy, hit: hit && name(hit) }) }
      }
      return { controls: controls.map(name), covered, short }
    })
    assert.deepEqual(touch.covered, [], 'a control box taken by another control: ' + JSON.stringify(touch))
    assert.deepEqual(touch.short, [], 'a control without a 44px tap area: ' + JSON.stringify(touch))
    assert(touch.controls.includes('Add a note') && touch.controls.includes('Skip'), JSON.stringify(touch.controls))
  } finally { await phone.close() }
  // Skipped while its card is in view, a plain-text question (no options) keeps its question
  // and the skip's note.
  const plain = (await fixture.api('GET', route + '/questions')).body.questions.find(item => item.questions[0].question === 'Any naming preference?' && item.status === 'open')
  assert(plain, 'the plain question is open')
  assert((await fixture.api('POST', route + '/questions/' + plain.id + '/answer', { skip: true, note: 'Decide later' })).status < 300)
  const skippedPlain = await until(() => page.evaluate(selector => {
    const element = document.querySelector(selector)
    return element?.getAttribute('data-question-status') === 'skipped' && element.textContent
  }, `${CARD}[data-ask-user-card="${plain.id}"]`), 'skipped plain card')
  assert(skippedPlain.includes('Any naming preference?'), 'the skipped card keeps its question')
  assert(skippedPlain.includes('Decide later'), 'the skipped card keeps its note')

  // Expanded resolved cards show every option as the form did, read-only, with exactly the
  // chosen ones marked: an answered single- and multi-select question, then a skipped one.
  const ask = async (prompt, done, question) => {
    assert((await fixture.api('POST', route + '/message', { text: prompt })).status < 300)
    await until(async () => {
      const history = (await fixture.api('GET', route + '/history')).body
      return !history.session?.busy && JSON.stringify(history.messages).includes(done)
    }, prompt + ' turn')
    const record = (await fixture.api('GET', route + '/questions')).body.questions.find(item => item.questions[0].question === question && item.status === 'open')
    assert(record, prompt + ' record')
    return record.id
  }
  const resolve = async (id, body) => {
    assert((await fixture.api('POST', route + '/questions/' + id + '/answer', body)).status < 300)
    await until(async () => (await fixture.api('GET', route + '/questions')).body.questions.find(item => item.id === id)?.status !== 'open', 'resolved ' + id)
  }
  const answeredId = await ask('OUTCOME-ASK', 'OUTCOME-DONE', OUTCOME_QUESTIONS[0].question)
  await resolve(answeredId, { answers: [{ selected: ['South'] }, { selected: ['Usage', 'Latency'], text: 'Weekly digest too' }] })
  const skippedId = await ask('SKIP-ASK', 'SKIP-DONE', OUTCOME_QUESTIONS[0].question)
  await resolve(skippedId, { skip: true })
  const outcomeCard = id => `${CARD}[data-ask-user-card="${id}"]`
  const outcome = (id, status) => page.evaluate((selector, status) => {
    const element = document.querySelector(selector)
    if (element?.getAttribute('data-question-status') !== status) return null
    // The header's usage badge is a disclosure button too; the outcome toggle is the other one.
    const toggle = element.querySelector('button[aria-expanded]:not([data-usage-badge])')
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click()
    const rows = [...element.querySelectorAll('[data-question-option]')]
    return {
      rows: rows.map(row => ({ label: row.getAttribute('data-question-option'), role: row.getAttribute('role'), checked: row.getAttribute('aria-checked') === 'true', description: row.textContent.replace(row.getAttribute('data-question-option'), '').replace('Recommended', '').trim(), recommended: row.textContent.includes('Recommended'), tag: row.tagName })),
      interactive: element.querySelectorAll('button:not([data-usage-badge]), input, textarea, [tabindex]').length,
      text: element.textContent,
    }
  }, outcomeCard(id), status)
  const answered = await until(async () => { const value = await outcome(answeredId, 'answered'); return value?.rows.length && value }, 'expanded answered card')
  assert.deepEqual(answered.rows.map(row => [row.label, row.checked]), [['North', false], ['South', true], ['West', false], ['Usage', true], ['Errors', false], ['Latency', true]])
  for (const [index, row] of answered.rows.entries()) {
    const option = OUTCOME_QUESTIONS[Math.floor(index / 3)].options[index % 3]
    assert.equal(row.description, option.description, row.label + ' description')
    assert.equal(row.recommended, !!option.recommended, row.label + ' recommended')
    assert.equal(row.role, index < 3 ? 'radio' : 'checkbox')
    assert.equal(row.tag, 'DIV', 'read-only rows')
  }
  assert.equal(answered.interactive, 1, 'besides the usage badge, only the collapse toggle is interactive')
  assert(answered.text.includes('Weekly digest too'), 'the Other text')
  const skipped = await until(async () => { const value = await outcome(skippedId, 'skipped'); return value?.rows.length && value }, 'expanded skipped card')
  assert.deepEqual(skipped.rows.map(row => [row.label, row.checked]), [['North', false], ['South', false], ['West', false]])
  assert(skipped.rows.every(row => row.description), 'skipped descriptions')
  // Shots of the expanded answered card: expanded in the tall viewport, then measured.
  for (const mode of shots ? ['light', 'dark'] : []) {
    await page.setViewport({ width: 1100, height: 1600 })
    await open(page, sessionId, 'detailed', mode)
    await page.mouse.move(0, 0)
    await sleep(500)
    await until(async () => { const value = await outcome(answeredId, 'answered'); return value?.rows.length && value }, 'expanded answered card, ' + mode)
    await sleep(500)
    await until(async () => { const value = await outcome(answeredId, 'answered'); return value?.rows.length && value }, 'still expanded, ' + mode)
    await page.$eval(outcomeCard(answeredId), element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await sleep(300)
    const box = await (await page.$(outcomeCard(answeredId))).boundingBox()
    // Capturing beyond the viewport would resize the page, which remounts the timeline rows.
    await page.screenshot({ path: join(shots, `outcome-expanded-${mode}.png`), captureBeyondViewport: false, clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 8), width: box.width + 16, height: box.height + 16 } })
    await page.setViewport({ width: 1100, height: 900 })
  }

  // Answered after a reload, light; then Conversation's question row.
  await open(page, sessionId, 'detailed', 'light')
  await until(async () => (await card(page))?.status === 'answered', 'reloaded answered card')
  assertContext(await card(page), 'answered', 'answered reload')
  await screenshot(page, 'answered-light', CARD)
  await open(page, sessionId, 'conversation', 'light')
  await until(async () => (await card(page))?.context, 'conversation context').catch(async error => {
    // Tells a card that never mounted from one whose record came without its context.
    console.error('conversation context: ' + JSON.stringify(await page.evaluate(() => {
      const keys = [...document.querySelectorAll('[data-chat-message-anchor-key]')].map(row => row.dataset.chatMessageAnchorKey)
      return {
        view: localStorage.getItem('foxwarm_timeline_view_v1'),
        loaded: [keys.length, keys[0], keys.at(-1)],
        cards: [...document.querySelectorAll('[data-ask-user-card]')].map(element => ({ id: element.dataset.askUserCard,
          status: element.dataset.questionStatus, context: !!element.querySelector('[data-question-context]'),
          timeline: element.closest('[data-chat-timeline]')?.dataset.chatTimeline })),
      }
    })))
    throw error
  })
  assertContext(await card(page), 'answered', 'conversation')
  await screenshot(page, 'answered-conversation-light', CARD)

  // (Last, so the context card above stays within the mounted rows.) A submitted set that leaves a choice question unanswered says so under its options.
  const partialId = await ask('PARTIAL-ASK', 'PARTIAL-DONE', OUTCOME_QUESTIONS[0].question)
  await resolve(partialId, { answers: [{}, { selected: ['Errors'] }] })
  const partial = await until(async () => { const value = await outcome(partialId, 'answered'); return value?.rows.length && value }, 'expanded partial card')
  assert.deepEqual(partial.rows.filter(row => row.checked).map(row => row.label), ['Errors'])
  assert.equal(partial.text.split('No answer').length - 1, 1, 'No answer under the unanswered choice question only')
  assert.equal(answered.text.includes('No answer'), false)
  assert.equal(await page.evaluate(() => window.__contextInjected), undefined)
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'ask_user context shows in full above the questions in the card, pending, answered, reloaded and in Conversation; the dock shows only the form. Expanded resolved cards show every option read-only with the choice marked.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
