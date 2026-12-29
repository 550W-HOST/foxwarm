// Original App with an owned normal Main and a scripted Responses provider, in the Conversation
// view: reply inline code naming a file opens the file viewer at its line; a timer-started turn
// shows its timer line before the reply; a batch of approvals names the call each decision acts
// on, keeps the Session under Waiting until every approval is decided, and its Activity line
// says how they were decided; a question wait reads as waiting for the user's answer; Task
// counts follow a turn's end.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes desktop, phone, Chinese and dark screenshots there.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const SESSION = 'wp'
const CHAT = `.foxwarm-chat-root[data-chat-session-id="${SESSION}"]`
const textOf = item => typeof item.content === 'string' ? item.content : (item.content || []).map(part => part.text || '').join('')
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const CART = ['export function total(items) {', '  let sum = 0', '  for (const item of items) sum += item.price * item.qty', '  return sum', '}', ''].join('\n')

function mockProvider() {
  let sequence = 0
  const failures = []
  const server = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk
      const history = responsesHistory(JSON.parse(raw))
      const latest = history.filter(item => item.role === 'user').map(textOf).at(-1) || ''
      const outputs = new Set(history.filter(item => item.type === 'function_call_output').map(item => item.call_id))
      const complete = output => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'wp-' + (++sequence), output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n'); response.end() }
      if (latest.includes('Check the nightly build')) return complete(final('The nightly build passed.'))
      if (latest.includes('WP:link')) return complete(outputs.has('link-read') ? final('The total is summed at `src/cart.js:3` and returned on line 4; `console.log` is never called.') : [functionCall('link-read', 'read', { filePath: 'src/cart.js' })])
      if (latest.includes('WP:task')) return complete(outputs.has('task-create') ? final('Task created.') : [functionCall('task-create', 'task', { action: 'create', title: 'Write the release notes' })])
      // Set a timer, then wait for it without replying: the timer starts the replying turn.
      if (latest.includes('WP:timer')) return complete(outputs.has('timer-wait') ? [] : outputs.has('timer-create') ? [functionCall('timer-wait', 'wait', { waitForInput: true })] : [functionCall('timer-create', 'create_timer', { at: new Date(Date.now() + 4000).toISOString(), message: 'Check the nightly build' })])
      // A turn that stays busy while a Task notification arrives.
      if (latest.includes('WP:hold')) { await sleep(7000); return complete(final('Held.')) }
      if (latest.includes('WP:batch')) return complete(outputs.has('batch-1') ? final('The first command printed one; the second was rejected.') : [
        functionCall('batch-1', 'exec', { summary: 'Print one', command: 'echo one' }),
        functionCall('batch-2', 'exec', { summary: 'Print two', command: 'echo two' }),
      ])
      if (latest.includes('WP:ask')) return complete(outputs.has('ask-1') ? final('Waiting for your choice.') : [functionCall('ask-1', 'ask_user', { questions: [{ question: 'Which layout should the report use?', options: [{ label: 'Table' }, { label: 'Cards' }] }] })])
      complete(final('OK'))
    } catch (error) { failures.push(String(error.stack || error)); if (!response.headersSent) response.writeHead(500); response.end() }
  })
  return {
    failures,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    stop: () => new Promise(done => server.close(done)),
  }
}

async function shot(page, name, clip) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await page.mouse.move(2, 2)
  await sleep(300)
  await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false, ...(clip ? { clip } : {}) })
}

test('Conversation shows timer sources, approval outcomes and file links; the status bar counts waits', async () => {
  const provider = mockProvider()
  const baseUrl = await provider.start()
  const fixture = await createHostFixture('status-timeline')
  const send = async text => assert.equal((await fixture.api('POST', `/api/sessions/${SESSION}/message`, { text })).status, 202)
  const history = async () => (await fixture.api('GET', `/api/sessions/${SESSION}/history`)).body.messages || []
  const said = text => until(async () => (await history()).some(row => row.parts?.some(part => typeof part.text === 'string' && part.text.includes(text))), 'reply ' + text, 30_000)
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-status-timeline\n    models: [wire]\n`)
    await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    reason: Commands need a decision.\n    tool: {source: node, name: exec}\n')
    await mkdir(join(fixture.root, 'project/src'), { recursive: true })
    await writeFile(join(fixture.root, 'project/src/cart.js'), CART)
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: SESSION })).status, 200)
    assert.equal((await fixture.api('POST', `/api/sessions/${SESSION}/cwd`, { cwd: join(fixture.root, 'project') })).status, 200)
    assert.equal((await fixture.api('POST', `/api/sessions/${SESSION}/name`, { name: 'Release checks' })).status, 200)

    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(() => localStorage.setItem('foxwarm_timeline_view_v1', 'conversation'))
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), SESSION)
    await page.waitForSelector(CHAT)

    // path:line inline code is a file link; other inline code stays code.
    await send('WP:link Where is the total computed?')
    await said('summed at')
    const link = `${CHAT} a.foxwarm-code-link[data-code-label="src/cart.js:3"]`
    await page.waitForSelector(link)
    assert.equal(await page.$eval(link, anchor => anchor.querySelector('code')?.textContent), 'src/cart.js:3')
    assert.equal(await page.$eval(link, anchor => anchor.dataset.codeStartLine), '3')
    assert.equal(await page.$$eval(`${CHAT} code`, codes => codes.filter(code => code.textContent === 'console.log' && !code.closest('a')).length), 1)
    await page.click(link)
    await page.waitForSelector('[role="menu"] [data-context-menu-key="view"]:not([disabled]):not([aria-disabled="true"])')
    await page.click('[role="menu"] [data-context-menu-key="view"]')
    await page.waitForSelector('[data-file-viewer] .cm-activeLine')
    await page.waitForFunction(() => document.querySelector('[data-file-viewer] .cm-activeLine')?.textContent.includes('item.price * item.qty'))
    await shot(page, 'file-link-viewer-line')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-file-viewer]', { hidden: true })

    // A Task created during a turn shows in the status bar once the turn ends, without the
    // once-a-minute poll.
    assert.equal(await page.$eval('[data-status-task-counts]', element => element.textContent), '0 active · 0 open')
    await send('WP:task Track the release notes.')
    await said('Task created.')
    await page.waitForFunction(() => document.querySelector('[data-status-task-counts]')?.textContent === '0 active · 1 open', { timeout: 8000 })
    // A Task assigned with a notification while the Session is busy shows before its turn ends.
    await send('WP:hold Keep working.')
    await page.waitForFunction(() => document.querySelector('[data-status-running]')?.textContent === 'Running1')
    await sleep(1500)
    const assigned = await fixture.api('POST', '/api/tasks', { title: 'Review the changelog', ownerSessionId: SESSION, notifySession: true })
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body))
    await page.waitForFunction(() => document.querySelector('[data-status-task-counts]')?.textContent === '1 active · 1 open', { timeout: 6000 })
    assert.equal((await history()).some(row => row.parts?.some(part => part.text === 'Held.')), false, 'counted before the turn ended')
    await said('Held.')

    // A timer-started turn: its timer line leads the reply and opens the Activity.
    await send('WP:timer Remind me to check the nightly build.')
    await said('The nightly build passed.')
    const timer = `${CHAT} [data-activity-trigger-toggle]`
    await page.waitForSelector(timer)
    assert.equal(await page.$eval(timer, element => element.textContent), 'One-time timer · Check the nightly build')
    const activity = `${CHAT} [data-timeline-activity]:has([data-activity-trigger])`
    assert.equal(await page.$eval(activity, element => element.dataset.activityExpanded), 'false')
    await page.click(timer)
    await page.waitForFunction(selector => document.querySelector(selector)?.dataset.activityExpanded === 'true', {}, activity)
    await page.click(timer)
    await page.waitForFunction(selector => document.querySelector(selector)?.dataset.activityExpanded === 'false', {}, activity)

    // Two approvals: the buttons act on the shown one; the Session waits until both are decided.
    await send('WP:batch Print one and two.')
    const decision = kind => `[data-question-dock] [data-approval-decision="${kind}"]`
    await page.waitForSelector(decision('approve'))
    await page.waitForFunction(() => document.querySelectorAll('[data-question-dock] [data-dock-item="approval"]').length === 2)
    assert.equal(await page.$eval(decision('reject'), button => button.textContent), 'Reject this call')
    assert.equal(await page.$eval(decision('approve'), button => button.textContent), 'Approve this call (1 left after this)')
    const counts = () => page.$eval('[data-workbench-status-bar]', bar => ({
      running: bar.querySelector('[data-status-running]')?.textContent,
      waiting: [...bar.querySelectorAll('button')].find(button => button.getAttribute('aria-label')?.startsWith('Waiting in loaded sessions'))?.textContent,
    }))
    // The running count comes from a summary that can arrive after the Session's own row.
    await until(async () => { const { running, waiting } = await counts(); return running === 'Running0' && waiting === 'Waiting1' }, 'one Session waits for approval and none runs')
    await page.click('[data-question-dock] [data-dock-item="approval"]:nth-of-type(2)')
    await page.waitForSelector('[data-question-dock] [data-dock-item="approval"]:nth-of-type(2)[aria-selected="true"]')
    await shot(page, 'approval-batch-second')
    await page.waitForSelector(decision('reject') + ':enabled')
    await page.click(decision('reject'))
    await page.waitForFunction(() => document.querySelectorAll('[data-question-dock] [data-dock-item="approval"]').length === 0 && document.querySelector('[data-question-dock] [data-approval-decision="approve"]')?.textContent === 'Approve once')
    await sleep(1500)
    // One approval left: still waiting, not running.
    assert.deepEqual(await counts(), { running: 'Running0', waiting: 'Waiting1' })
    await shot(page, 'approval-one-left-status')
    await page.click(decision('approve'))
    await said('the second was rejected')
    const marks = `${CHAT} [data-timeline-activity] [data-activity-approval]`
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, {}, marks)
    assert.deepEqual(await page.$$eval(marks, items => items.map(item => [item.dataset.activityApproval, item.textContent])), [['approved', 'Approved'], ['rejected', 'Rejected']])
    await shot(page, 'conversation-desktop')

    // Chinese, dark and phone.
    await page.evaluate(() => {
      localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
      localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'dark' }))
    })
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), SESSION)
    await page.waitForSelector(timer)
    assert.equal(await page.$eval(timer, element => element.textContent), '一次性定时器 · Check the nightly build')
    assert.deepEqual(await page.$$eval(marks, items => items.map(item => item.textContent)), ['已批准 1 项', '已驳回 1 项'])
    await shot(page, 'conversation-desktop-zh-dark')
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), SESSION)
    await page.waitForSelector(timer, { visible: true })
    await page.$eval(timer, element => element.scrollIntoView({ block: 'center' }))
    await shot(page, 'conversation-phone-zh-dark')
    await page.evaluate(() => localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'light' })))
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), SESSION)
    await page.waitForSelector(marks, { visible: true })
    await page.$eval(marks, element => element.scrollIntoView({ block: 'center' }))
    await shot(page, 'conversation-phone-zh-light')
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'en'))
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), SESSION)
    await page.waitForSelector(CHAT)
    // Back to English on the desktop: a question wait reads as waiting for the user's answer in the Waiting popover.
    await send('WP:ask Pick a layout.')
    await page.waitForSelector('[data-question-dock]')
    await until(async () => (await counts()).waiting === 'Waiting1', 'the question wait counts')
    await page.evaluate(() => [...document.querySelectorAll('[data-workbench-status-bar] button')].find(button => button.getAttribute('aria-label')?.startsWith('Waiting in loaded sessions')).click())
    await page.waitForSelector('[data-workbench-status-popup] [data-status-wait-summary]')
    assert.equal(await page.$eval('[data-workbench-status-popup] [data-status-wait-summary]', element => element.textContent), 'Waiting for your answer')
    await shot(page, 'status-waiting-question')
    await page.keyboard.press('Escape')

    assert.deepEqual(provider.failures, [])
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})
