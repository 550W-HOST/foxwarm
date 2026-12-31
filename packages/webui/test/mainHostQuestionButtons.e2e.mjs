// A question's buttons stay whole and in reach while a long body scrolls behind them: a question
// with options and context, a set of questions, a secret and a request for windows, on a desktop,
// in a low window and on a phone, in full and in simple mode. A real Main, a scripted model and a
// Node that answers the desktop-sharing service.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import WebSocket from 'ws'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR
if (shots) await mkdir(shots, { recursive: true })
const fixture = await createHostFixture('question-buttons')
const long = (topic, count) => Array.from({ length: count }, (_, index) => `${index + 1}. ${topic}: what it changes, who notices it, and how to go back.`).join('\n')
const options = Array.from({ length: 6 }, (_, index) => ({ label: `Plan ${index + 1}`, description: 'What this plan costs, how long it takes and what it leaves for later.' }))
// A ToolScript asks, so no timeline card holds the context and the card shows it itself.
const script = args => ['run_script', { summary: 'Ask', code: `return call_tool("ask_user", ${JSON.stringify(args).replaceAll('true', 'True')})` }]
const CARDS = {
  choice: ['ask_user', { questions: [{ question: 'Which plan should I follow?', options }] }],
  context: script({ context: `## The plans\n\n[Read details](https://example.com/plans)\n\n${long('Plan', 18)}`, questions: [{ question: 'Which plan should I follow?', options: options.slice(0, 3) }, { question: 'And which one next?', options }] }),
  secret: script({ context: `## Where to find the token\n\n${long('Step', 24)}`, questions: [{ question: 'Token for the release page?', secret: { name: 'test.release' } }] }),
  windows: ['desktop_request_access', { node: 'studio', reason: 'Compare the plan with the notes.' }],
}
const failures = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const key = [...raw.matchAll(/CARD\[(\w+)\]/g)].at(-1)?.[1]
    const answered = JSON.parse(raw).input.some(row => row.type === 'function_call_output')
    const output = key && !answered
      ? [{ type: 'function_call', call_id: 'ask-' + key, name: CARDS[key][0], arguments: JSON.stringify(CARDS[key][1]) }]
      : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const VIEWS = {
  desktop: { width: 1440, height: 900 },
  low: { width: 1440, height: 560 },
  phone: { width: 390, height: 844, isMobile: true, hasTouch: true },
}
/** Switching touch on or off reloads the page. */
async function resize(page, size) {
  const reloads = !!page.viewport()?.isMobile !== !!size.isMobile && page.waitForNavigation({ waitUntil: 'networkidle0' })
  await page.setViewport(size)
  await reloads
}
/** What is wrong with the buttons of the card at its current scroll position; empty when nothing is. */
const problems = page => page.evaluate(() => {
  const body = document.querySelector('[data-question-dock-body]'), view = body.getBoundingClientRect()
  const bar = body.querySelector('[data-dock-actions]')
  if (!bar) return ['no button row']
  const row = bar.getBoundingClientRect(), found = []
  if (Math.abs(row.bottom - view.bottom) > 1) found.push(`the row ends ${Math.round(row.bottom - view.bottom)}px below the card's visible part`)
  if (view.bottom > innerHeight) found.push('the card leaves the window')
  for (const button of bar.querySelectorAll('button')) {
    const box = button.getBoundingClientRect(), name = button.textContent
    if (box.top < view.top || box.bottom > view.bottom - 4) found.push(`${name} is cut or touches the edge`)
    if (!button.contains(document.elementFromPoint(box.left + box.width / 2, box.bottom - 2))) found.push(`${name} is covered`)
  }
  return found
})

let failed = false, socket
try {
  await fixture.start()
  await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
  const credentials = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'studio' })).body
  socket = new WebSocket(`${fixture.origin.replace(/^http/, 'ws')}/node_ws?id=${credentials.nodeId}&auth=${credentials.authToken}`)
  const windows = Array.from({ length: 14 }, (_, index) => ({ id: `w1-${index}`, application: 'Preview', title: `Plan ${index + 1}.pdf`, canShareApp: true, appId: 'org.example.Preview' }))
  socket.on('message', data => {
    const message = JSON.parse(data)
    if (message.type !== 'node_service_request') return
    const result = message.operation === 'windows' ? { windows } : message.operation === 'mode' ? { mode: 'selected' } : { mode: 'selected', windows: [], apps: [] }
    socket.send(JSON.stringify({ type: 'node_service_response', requestId: message.requestId, result }))
  })
  await once(socket, 'open')
  socket.send(JSON.stringify({ type: 'node_register', nodeType: 'cli-node', nodeProtocol: { min: 1, max: 3 }, capabilities: { tools: [{ name: 'desktop_status', description: 'Status.', parameters: { type: 'object', properties: {} } }], services: { 'desktop-sharing': 1 }, features: { remoteExecBackgroundRegistration: true, externalExecOwner: true } } }))
  await until(async () => (await fixture.api('GET', '/api/nodes')).body.nodes.find(node => node.id === 'studio' && node.online && node.services['desktop-sharing'] === 1), 'the Node')

  const sessions = {}
  for (const key of Object.keys(CARDS)) {
    sessions[key] = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'card-' + key })).body.sessionId
    const route = `/api/sessions/${encodeURIComponent(sessions[key])}`
    assert((await fixture.api('POST', route + '/message', { text: `CARD[${key}]` })).status < 300)
    await until(async () => (await fixture.api('GET', route + '/questions')).body.questions?.some(item => item.status === 'open'), key + ' asked')
  }

  const page = await fixture.openApp()
  const found = {}
  for (const mode of ['full', 'simple']) {
    if (mode === 'simple') {
      await fixture.api('POST', '/api/webui/settings', { mode })
      await page.reload({ waitUntil: 'networkidle0' })
    }
    for (const [key, session] of Object.entries(sessions)) {
      await resize(page, VIEWS.desktop)
      if (mode === 'full') {
        await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
        await page.evaluate(id => window.foxwarmTest.switchToSession(id), session)
      } else {
        const topic = `[data-simple-topic="${session}"]`
        await page.waitForSelector(topic)
        await page.$eval(topic, element => (element.closest('button') ?? element.querySelector('button') ?? element).click())
      }
      await page.waitForFunction(id => document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId === id, {}, session)
      for (const [view, size] of Object.entries(VIEWS)) {
        const name = `${mode}-${key}-${view}`
        await resize(page, size)
        if (mode === 'full' && view === 'phone') {
          await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
          await page.evaluate(id => window.foxwarmTest.switchToSession(id), session)
        }
        await page.waitForSelector(key === 'windows' ? '[data-desktop-window="w1-13"]' : '[data-question-dock-body] [data-question-form]')
        await sleep(300)
        const at = async position => {
          const scrolls = await page.$eval('[data-question-dock-body]', (body, position) => { body.scrollTop = body.scrollHeight * position; return body.scrollHeight > body.clientHeight + 1 }, position)
          await sleep(100)
          if (shots && position !== 0.4) await page.screenshot({ path: join(shots, `${name}-${position ? 'end' : 'start'}.png`), captureBeyondViewport: false })
          const wrong = await problems(page)
          if (!scrolls) wrong.push('the body is too short to test scrolling')
          if (wrong.length) found[`${name} at ${position}`] = wrong
        }
        for (const position of [0, 0.4, 1]) await at(position)
      }
    }
  }
  assert.equal(Object.entries(found).map(([name, wrong]) => `${name}: ${wrong.join(', ')}`).join('\n'), '')

  // Keys pressed in the context stay there: its link opens, and the form neither moves on nor answers.
  await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
  await resize(page, VIEWS.desktop)
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessions.context)
  const answers = []
  page.on('request', request => { if (request.url().endsWith('/answer')) answers.push(request.postData()) })
  const form = '[data-question-dock-body] [data-question-form]', link = `${form} [data-question-context] a`
  await page.waitForSelector(link)
  await page.evaluate(selector => {
    window.opened = 0
    // On the document, since the link may be rendered anew. Nothing opens: a new tab would take the foreground.
    document.addEventListener('click', event => { if (event.target.closest(selector)) { event.preventDefault(); event.stopPropagation(); window.opened += 1 } }, true)
  }, link)
  const state = () => page.$eval(form, element => ({ question: element.querySelector('legend').textContent, chosen: [...element.querySelectorAll('[aria-checked="true"]')].map(item => item.dataset.questionOption) }))
  const inLink = async expected => {
    const opened = await page.evaluate(() => window.opened)
    for (const key of ['2', 'Enter']) { await page.focus(link); await page.keyboard.press(key) }
    await sleep(200)
    assert.deepEqual(await state(), expected)
    assert.equal(await page.evaluate(() => window.opened), opened + 1, 'Enter opens the link')
  }
  await inLink({ question: 'Which plan should I follow?', chosen: [] })
  // The form's own keys still work, and on the last question an answer is ready to be sent.
  await page.focus(form); await page.keyboard.press('1'); await page.keyboard.press('Enter')
  await page.waitForFunction(selector => document.querySelector(selector + ' legend').textContent === 'And which one next?', {}, form)
  await page.focus(form); await page.keyboard.press('3')
  await inLink({ question: 'And which one next?', chosen: ['Plan 3'] })
  assert.deepEqual(answers, [], 'nothing was sent from the context')
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'The buttons of every question card stay whole at every size and scroll position.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  socket?.close()
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
