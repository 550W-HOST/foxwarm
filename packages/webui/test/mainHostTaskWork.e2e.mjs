// The Tasks page: a Task whose Session asks something is marked, filtered and answered in place;
// a completed Task shows what it delivered and the files changed while it was worked on.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { chooseSelectOption } from './selectDriver.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR ? join(process.env.FOXWARM_SCREENSHOT_DIR, 'task-work') : null
if (shots) await mkdir(shots, { recursive: true })
const say = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
let calls = 0
const model = createServer(async (request, response) => {
  let raw = ''
  for await (const chunk of request) raw += chunk
  const last = JSON.stringify(responsesHistory(JSON.parse(raw)).at(-1))
  const id = name => `${name}${++calls}`
  const output = last.includes('ASK-COLOUR')
    ? [functionCall(id('ask'), 'ask_user', { context: 'Both colours pass the contrast check.', questions: [{ question: 'Which colour for the main button?', options: [{ label: 'Orange', description: 'As on the home page', recommended: true }, { label: 'Deep blue', description: 'As on the billing page' }] }] })]
    : last.includes('WRITE-NOTES')
      ? ['docs/release.md', 'docs/upgrade.md', 'src/price.ts', 'src/refund.ts'].map(filePath => functionCall(id('w'), 'write', { filePath, content: `// ${filePath}\n`, createDirs: true }))
      : last.includes('SEND-NOTES') ? [functionCall(id('s'), 'ctl', { command: 'file send docs/release.md', summary: 'Send the notes' })]
        : last.includes('WRITE-CHILD') ? [functionCall(id('c'), 'write', { filePath: 'docs/faq.md', content: '# FAQ\n', createDirs: true })]
          : last.includes('WRITE-LATER') ? [functionCall(id('l'), 'write', { filePath: 'docs/later.md', content: 'later\n', createDirs: true })]
            : [say('Done.')]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r' + ++calls, output, usage: { input_tokens: 10, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

const fixture = await createHostFixture('task-work')
let page
try {
  await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${model.address().port}\n    apiKey: synthetic\n    models: [wire]\n`)
  await appendFile(join(fixture.data, 'state/config.yaml'), 'access:\n  identities:\n    member: {token: synthetic-member, surfaces: {webui: {role: member, agents: [main]}}}\n    outsider: {token: synthetic-outsider, surfaces: {webui: {role: member, agents: [elsewhere]}}}\n')
  await fixture.start()
  const api = async (method, path, body) => {
    const response = await fixture.api(method, path, body)
    assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${JSON.stringify(response.body)}`)
    return response.body
  }
  const session = async (sessionId, name, parent) => {
    const id = parent ? (await api('POST', `/api/sessions/${encodeURIComponent(parent)}/children`, { suffix: sessionId })).sessionId
      : (await api('POST', '/api/sessions', { agentId: 'main', sessionId })).sessionId
    await api('POST', `/api/sessions/${encodeURIComponent(id)}/name`, { name })
    return id
  }
  const state = async id => (await api('GET', `/api/sessions/${encodeURIComponent(id)}/state`)).session
  const run = async (id, text) => {
    const before = (await state(id)).messageCount
    await api('POST', `/api/sessions/${encodeURIComponent(id)}/message`, { text })
    await until(async () => { const now = await state(id); return !now.busy && now.messageCount >= before + 3 }, `${text} in ${id}`)
  }
  const task = async (title, ownerSessionId, more = {}) => (await api('POST', '/api/tasks', { title, ownerSessionId, notifySession: false, ...more })).task

  const pricing = await session('pricing', 'Pricing page')
  const notes = await session('notes', 'Release notes')
  const faq = await session('faq', 'FAQ', notes)
  const asking = await task('Redesign the pricing page', pricing, { description: 'Follow the new billing rules.' })
  await run(notes, 'WRITE-LATER')
  const done = await task('Write the 0.5.0 release notes', notes, { description: 'For customers.' })
  await task('Translate the release notes', null, { parentTaskId: done.id })
  await run(notes, 'WRITE-NOTES')
  await run(notes, 'SEND-NOTES')
  await run(faq, 'WRITE-CHILD')
  const commit = 'a1b2c3d4e5f6'.padEnd(40, '0')
  await api('POST', `/api/tasks/${done.id}/complete`, { result: `The notes are ready, with the upgrade steps.\n<foxwarm-commit node="master" path="/work/website" id="${commit}" />` })
  const newest = await task('Pick the release date', notes)

  page = await fixture.openApp()
  page.setDefaultTimeout(12_000)
  await page.setViewport({ width: 1440, height: 900 })
  const shot = async name => { if (shots) { await sleep(300); await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) } }
  const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector) }
  const rows = () => page.$$eval('[data-task-row]', rows => rows.map(row => row.dataset.taskRow))
  const open = async item => { await click(`[data-task-row="${item.id}"] .tasks-title-button`); await page.waitForFunction(title => document.querySelector('.tasks-detail-title')?.textContent === title, {}, item.title) }

  await click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'tasks')
  await page.waitForSelector(`[data-task-row="${newest.id}"]`)
  assert.equal(await page.$('[data-task-needs-answer]'), null)
  // The question arrives while the list is open: its Task is marked and moves to the top.
  await api('POST', `/api/sessions/${encodeURIComponent(pricing)}/message`, { text: 'ASK-COLOUR' })
  await page.waitForSelector(`[data-task-row="${asking.id}"] [data-task-needs-answer]`)
  assert.equal((await rows())[0], asking.id)
  assert.equal((await rows()).length, 3)
  await click('[data-task-answer-filter]')
  await page.waitForFunction(() => document.querySelectorAll('[data-task-row]').length === 1)
  await click('[data-task-answer-filter]')
  await page.waitForFunction(() => document.querySelectorAll('[data-task-row]').length === 3)
  await open(asking)
  await page.waitForFunction(() => document.querySelector('[data-task-questions]')?.textContent.includes('Which colour for the main button?'))
  assert.match(await page.$eval('[data-task-questions]', node => node.textContent), /Pricing page/)
  await shot('answer-en-light')

  const look = async (name, locale, colorMode, viewport, item) => {
    const context = await page.browser().createBrowserContext()
    await context.setCookie({ name: 'foxwarm_token', value: fixture.token, url: fixture.origin, path: '/' })
    const other = await context.newPage()
    await other.evaluateOnNewDocument((locale, theme) => { localStorage.setItem('foxwarm_locale_v1', locale); localStorage.setItem('foxwarm_theme_selection_v3', theme) }, locale, JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode }))
    await other.setViewport(viewport)
    await other.goto(fixture.origin + '/', { waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(other)
    if (viewport.isMobile) { await other.waitForSelector('#mobile-tab-manage', { visible: true }); await other.click('#mobile-tab-manage'); await other.waitForSelector('[data-management-nav="tasks"]', { visible: true }); await other.click('[data-management-nav="tasks"]') }
    else { await other.waitForSelector('[data-sidebar-nav="management"]', { visible: true }); await other.click('[data-sidebar-nav="management"]'); await chooseManagementSection(other, 'tasks') }
    await other.waitForSelector('[data-task-row]')
    await sleep(700)
    if (item.scope) {
      if (viewport.isMobile) { await other.click('button.mobile-header-circle[aria-haspopup="menu"][aria-label="任务显示选项"]'); await other.waitForSelector('[data-context-menu-key="scope-history"]', { visible: true }); await sleep(400); await other.click('[data-context-menu-key="scope-history"]') }
      else await other.click('[data-task-scope="history"]')
    }
    await other.waitForSelector(`[data-task-row="${item.id}"] .tasks-title-button`, { visible: true })
    if (shots) await other.screenshot({ path: join(shots, `${name}-list.png`), captureBeyondViewport: false })
    await sleep(400)
    await other.click(`[data-task-row="${item.id}"] .tasks-title-button`)
    await other.waitForSelector(item.scope ? '[data-task-changed]' : '[data-task-questions] button', { visible: true })
    assert.ok(await other.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await sleep(400)
    if (shots) await other.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false })
    await context.close()
  }
  const phone = { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
  if (shots) {
    await look('answer-zh-CN-dark', 'zh-CN', 'dark', { width: 1440, height: 900 }, asking)
    await look('answer-phone-zh-CN-light', 'zh-CN', 'light', phone, asking)
    await look('done-zh-CN-dark', 'zh-CN', 'dark', { width: 1440, height: 900 }, { ...done, scope: true })
  }
  await look('done-phone-zh-CN-light', 'zh-CN', 'light', phone, { ...done, scope: true })
  await page.bringToFront()

  // Answered in place; the mark and the dock go away by themselves.
  await page.evaluate(() => [...document.querySelectorAll('[data-task-questions] button, [data-task-questions] label, [data-task-questions] [role="radio"]')].find(node => node.textContent.includes('Deep blue')).click())
  await page.evaluate(() => [...document.querySelectorAll('[data-task-questions] button')].find(node => /^(Submit|Send)/.test(node.textContent.trim())).click())
  await page.waitForSelector('[data-task-needs-answer]', { hidden: true })
  await page.waitForFunction(() => !document.querySelector('[data-task-questions]')?.textContent.trim())
  const answered = (await api('GET', `/api/sessions/${encodeURIComponent(pricing)}/questions`)).questions[0]
  assert.deepEqual([answered.status, answered.answer.answers[0].selected], ['answered', ['Deep blue']])

  // A completed Task: result without markup, unfinished subtask, delivery, then the changed files.
  await click('[data-task-scope="history"]')
  await open(done)
  await page.waitForSelector('[data-task-changed]')
  const text = await page.$eval('[data-task-details]', panel => panel.textContent)
  assert.ok(!text.includes('<foxwarm-commit'))
  assert.ok(text.indexOf('The notes are ready') < text.indexOf('For customers.'))
  assert.equal(await page.$('[data-task-owner-save]'), null)
  assert.match(await page.$eval('[data-task-open-children]', node => node.textContent), /Translate the release notes/)
  const files = section => page.$$eval(`${section} [data-turn-file]`, rows => rows.map(row => row.dataset.turnFile.split('/').slice(-2).join('/')))
  assert.deepEqual([await files('[data-task-delivery]'), await files('[data-task-sent]')], [[], ['docs/release.md']])
  assert.match(await page.$eval('[data-task-delivery]', node => node.textContent), /a1b2c3d4e5f6.*website/)
  // The sent file isn't repeated; the child's is there, what was written before isn't, code is folded.
  assert.deepEqual((await files('[data-task-changed]')).sort(), ['docs/faq.md', 'docs/upgrade.md'])
  await click('[data-task-changed] [data-turn-files-code]')
  assert.deepEqual((await files('[data-task-changed]')).sort(), ['docs/faq.md', 'docs/upgrade.md', 'src/price.ts', 'src/refund.ts'])
  await shot('done-en-light')
  await page.click('[data-task-changed] [data-turn-file$="faq.md"] button')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-rendered]')?.textContent.includes('FAQ'))
  // A member of the same Agent reads the Task, not its files.
  const asMember = path => fetch(fixture.origin + path, { headers: { authorization: 'Bearer synthetic-member' } }).then(response => response.status)
  assert.deepEqual([await asMember(`/api/tasks/${done.id}`), await asMember(`/api/tasks/${done.id}/files`)], [200, 403])
  // The Task that waits is found behind more than a window of newer ones.
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer-rendered]'))
  const ask = async id => { await api('POST', `/api/sessions/${encodeURIComponent(id)}/message`, { text: 'ASK-COLOUR' }); await until(async () => (await api('GET', `/api/sessions/${encodeURIComponent(id)}/questions`)).questions.some(item => item.status === 'open'), `a question in ${id}`) }
  const openQuestion = async id => (await api('GET', `/api/sessions/${encodeURIComponent(id)}/questions`)).questions.find(item => item.status === 'open')
  const assign = (item, ownerSessionId) => api('POST', `/api/tasks/${item.id}/assign`, { ownerSessionId, notifySession: false })
  const billing = await session('billing', 'Billing page')
  const [first, second] = [await task('Oldest of all', billing), await task('Second oldest', billing)]
  for (let index = 0; index < 51; index++) await task(`Later ${index}`, notes)
  await click('[data-task-scope="work"]')
  await click('button[aria-label="Refresh"]')
  await page.waitForFunction(id => document.querySelectorAll('[data-task-row]').length >= 50 && !document.querySelector(`[data-task-row="${id}"]`), {}, first.id)
  // It joins the open list by itself.
  await ask(billing)
  await page.waitForSelector(`[data-task-row="${first.id}"] [data-task-needs-answer]`)
  assert.deepEqual((await rows()).slice(0, 2).sort(), [first.id, second.id].sort())
  assert.match(await page.$eval('[data-task-answer-filter]', node => node.textContent), /2$/)

  // A member finds those of the Sessions in its scope the same way.
  const waitingFor = token => fetch(`${fixture.origin}/api/tasks/waiting`, { headers: { authorization: `Bearer ${token}` } }).then(response => response.json()).then(body => body.tasks.length)
  assert.deepEqual([await waitingFor('synthetic-member'), await waitingFor('synthetic-outsider')], [2, 0])

  // Another client gives the open Task to someone else. The answer isn't sent for it, and the row follows.
  const owner = item => page.$eval(`[data-task-row="${item.id}"]`, row => row.textContent)
  // Its row stays under the Agent's filter while the details are open.
  await chooseSelectOption(page, '[data-task-agent-filter]', 'main')
  await open(first)
  await page.waitForFunction(() => document.querySelector('[data-task-questions]')?.textContent.includes('Deep blue'))
  await assign(first, notes)
  assert.match(await owner(first), /Billing page/)
  await page.evaluate(() => [...document.querySelectorAll('[data-task-questions] button, [data-task-questions] label, [data-task-questions] [role="radio"]')].find(node => node.textContent.includes('Deep blue')).click())
  await page.evaluate(() => [...document.querySelectorAll('[data-task-questions] button')].find(node => /^(Submit|Send)/.test(node.textContent.trim())).click())
  await page.waitForSelector(`[data-task-row="${first.id}"] [data-task-needs-answer]`, { hidden: true })
  assert.match(await owner(first), /Release notes/)
  assert.ok(await openQuestion(billing))
  assert.match(await page.$eval('[data-task-warning="header"]', node => node.textContent), /wasn’t sent/)
  assert.match(await page.$eval('[data-task-answer-filter]', node => node.textContent), /1$/)

  // The other one's owner is read again when the questions change.
  await open(second)
  await page.waitForFunction(() => document.querySelector('[data-task-questions]')?.textContent.includes('Deep blue'))
  await assign(second, notes)
  const question = await openQuestion(billing)
  await api('POST', `/api/sessions/${encodeURIComponent(billing)}/questions/${question.id}/answer`, { skip: true })
  await page.waitForFunction(id => document.querySelector(`[data-task-row="${id}"]`).textContent.includes('Release notes'), {}, second.id)
  assert.equal(await page.$('[data-task-answer-filter]'), null)
  console.log('Task work browser test passed.')
} catch (error) {
  if (shots) await page?.screenshot({ path: join(shots, 'failure.png'), captureBeyondViewport: false }).catch(() => {})
  await fixture.retainDiagnostics?.()
  throw error
} finally {
  await fixture.cleanup()
  model.close()
}
