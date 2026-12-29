// A real turn held for a tool approval reads as waiting everywhere at once: the browser title, the
// status bar, the Session list, Management › Sessions with its counts and filters, and the
// waterfall, where the wait is its own bar. After the decision the recorded wait stays apart.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { shot } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const locale = process.env.FOXWARM_SCREENSHOT_LOCALE || 'en'
const host = await createHostFixture('approval-waiting', {
  onPage: page => page.evaluateOnNewDocument(locale => {
    localStorage.setItem('foxwarm_locale_v1', locale)
    localStorage.setItem('foxwarm.timeline.view', 'waterfall')
  }, locale),
})
const text = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const input = JSON.parse(raw).input
  const id = JSON.stringify(input).includes('Deploy again') ? 'again' : 'deploy'
  const done = input.some(row => row.type === 'function_call_output' && row.call_id === id)
  const output = done ? text(id === 'again' ? 'Not deployed.' : 'Staging runs 0.9.2.') : [{ type: 'function_call', call_id: id, name: 'exec', arguments: JSON.stringify({ summary: 'Deploy 0.9.2 to staging', command: 'true' }) }]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
await writeFile(join(host.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    tool: {source: node, name: exec}\n')

let page, route, sessionId
const errors = []
const stat = index => page.$$eval('[data-waterfall-stat]', (items, index) => items[index].children[1].textContent, index)
const approvalRow = () => page.$$eval('[data-waterfall-row="call"]', rows => rows.map(row => row.getAttribute('aria-label')).find(label => /^(Waiting for approval|等待审批)/.test(label)))

before(async () => {
  await host.start()
  const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'deploy' })
  sessionId = created.body.sessionId; route = '/api/sessions/' + encodeURIComponent(sessionId)
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1440, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  assert((await host.api('POST', route + '/message', { text: 'Deploy 0.9.2 to staging.' })).status < 300)
  await until(async () => (await host.api('GET', route + '/questions')).body.approvals?.some(item => item.status === 'pending'), 'pending approval')
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup(); await new Promise(done => model.close(done)) }
})

test('the title, status bar and Session list count the held turn as waiting', async () => {
  await page.waitForFunction(() => /1$/.test(document.querySelector('[data-status-running] + button')?.textContent || '') && /0$/.test(document.querySelector('[data-status-running]').textContent))
  assert.doesNotMatch(await page.title(), /busy/)
  await shot(page, { journey: 'J03', step: 'approval', caption: 'A held turn counts as waiting in the list and status bar', name: `13-chat-${locale}` })
})

test('Management › Sessions counts and filters it as waiting', async () => {
  await page.evaluate(() => { location.hash = '#nodes' })
  await chooseManagementSection(page, 'agents')
  await page.waitForFunction(() => /1 waiting|1 个等待中/.test(document.querySelector('[data-architecture-agent-id="main"]')?.innerText || ''))
  assert.doesNotMatch(await page.$eval('[data-architecture-agent-id="main"]', row => row.innerText), /1 active|1 个正在运行/)
  await chooseManagementSection(page, 'sessions')
  const architecture = (await host.api('GET', '/api/session-list/architecture?limit=20&childLimit=5')).body
  assert.equal(architecture.summary.busy, 0)
  await page.waitForFunction(() => /Waiting for approval|等待审批/.test(document.querySelector('[data-management-section-content="sessions"]').innerText))
  assert.doesNotMatch(await page.$eval('[data-management-nav="sessions"]', item => item.textContent), /1/, 'no running badge')
  await shot(page, { journey: 'J03', step: 'approval', caption: 'Management sessions', name: `13-management-${locale}` })
})

test('the waterfall draws the wait apart, live and after the decision', async () => {
  await chooseManagementSection(page, 'timeline')
  await (await page.waitForSelector(`[data-waterfall-key="session|${sessionId}"][aria-expanded="false"] button`)).click()
  await page.waitForSelector('[data-waterfall-row="call"]')
  await until(approvalRow, 'the approval row')
  await sleep(3000)
  assert.equal(await stat(4), '0', 'a call that has not started is no tool call')
  assert.equal(await page.$('[data-waterfall-slowest]'), null)
  await shot(page, { journey: 'J03', step: 'approval', caption: 'Waterfall while waiting', name: `13-waterfall-pending-${locale}` })
  await page.click('[data-waterfall-row="call"]')
  await page.waitForSelector('[data-session-waterfall]', { hidden: true })
  await page.click('[data-tab-id="system:agents"]')
  await page.waitForSelector(`[data-waterfall-key="session|${sessionId}"][aria-expanded="true"]`)
  const [pending] = (await host.api('GET', route + '/questions')).body.approvals
  assert((await host.api('POST', `${route}/approvals/${encodeURIComponent(pending.id)}`, { decision: 'approve' })).status < 300)
  await until(async () => !(await host.api('GET', route + '/history')).body.session?.busy, 'the turn ends')
  await page.waitForFunction(() => [...document.querySelectorAll('[data-waterfall-stat]')][4]?.children[1].textContent === '1', { timeout: 40_000 })
  assert.ok(await approvalRow(), 'the recorded wait keeps its bar')
  await shot(page, { journey: 'J03', step: 'approval', caption: 'Waterfall after the decision', name: `13-waterfall-decided-${locale}` })
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  // Switching to mobile emulation reloads the app. Rows can mount behind the boot splash.
  await waitForWebUiReady(page)
  await chooseManagementSection(page, 'timeline')
  await (await page.waitForSelector(`[data-waterfall-key="session|${sessionId}"][aria-expanded="false"] button`)).click()
  await page.waitForSelector('[data-waterfall-row="call"]')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await shot(page, { journey: 'J03', step: 'approval', caption: 'Waterfall after the decision, phone', name: `13-waterfall-phone-${locale}` })
  assert.deepEqual(errors, [])
})

test('a rejected call still lists its wait apart from the work', async () => {
  await page.setViewport({ width: 1440, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  assert((await host.api('POST', route + '/message', { text: 'Deploy again.' })).status < 300)
  const pending = await until(async () => (await host.api('GET', route + '/questions')).body.approvals?.find(item => item.status === 'pending'), 'the second approval')
  await sleep(3500)
  assert((await host.api('POST', `${route}/approvals/${encodeURIComponent(pending.id)}`, { decision: 'reject' })).status < 300)
  await until(async () => !(await host.api('GET', route + '/history')).body.session?.busy, 'the turn ends')
  await page.waitForFunction(() => document.body.innerText.includes('Not deployed.'))
  // Both approvals were held for at least three seconds. Opening Management can take longer.
  const waits = await until(async () => {
    const seconds = await page.evaluate(() => [...document.body.innerText.matchAll(/^(?:Worked|工作) .*(?:Waited|等待) (\d+)(?:s| 秒)/gm)].map(match => Number(match[1])))
    return seconds.length === 2 && seconds
  }, 'both waits listed')
  assert.ok(waits.every(seconds => seconds >= 3), `approval waits in seconds: ${waits}`)
  assert.deepEqual(errors, [])
})
