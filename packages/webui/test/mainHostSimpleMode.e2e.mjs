import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clickSaveModels, createHostFixture, openModelsYaml, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { functionCall, responsesHistory, responsesSystemPrompt } from './ctlModelCalls.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

// Simple mode on a real Main with a scripted Responses provider: the first-run choice, switching
// modes both ways, topics, progress cards through their states with a read-only view, and a
// child's question and approval answered from the topic's dock, and finished work collapsing.
// Screenshots go to FOXWARM_SCREENSHOT_DIR when it is set.

const SIMPLE_SECTION = '--- SIMPLE MODE ---'
const shots = screenshotDir(import.meta.url)
const textOf = item => (item.content || []).map(part => part.text || '').join('')
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]

// Background work a topic delegates with a Task each: two that keep working, one that hands back.
const DELEGATED = [
  { suffix: 'prices', title: 'Check train prices', description: 'SM-TASK:child-hold Check Saturday train prices.' },
  { suffix: 'hotel', title: 'Find a hotel', description: 'SM-TASK:child-hold Find a hotel near the lake.' },
  { suffix: 'itinerary', title: 'Build the itinerary', description: 'SM-TASK:child-done Build a two-day itinerary.' },
  { suffix: 'dates', title: 'Ask about the dates', description: 'SM-TASK:child-ask Ask which weekend suits.' },
]
const ITINERARY = 'Itinerary ready: two days, about $370 each.'
const REMINDERS = [
  { cron: '0 19 * * 0', message: 'Call Mum' },
  { cron: '0 9 1 * *', message: 'Pay the rent' },
  { cron: '0 21 * * *', message: 'Note what you spent today' },
  { cron: '*/30 * * * *', message: 'Stretch' },
]

function mockProvider() {
  const requests = [], held = [], childHeld = [], failures = []
  let sequence = 0
  const server = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk
      const body = JSON.parse(raw), history = responsesHistory(body)
      const users = history.filter(item => item.role === 'user').map(textOf).join('\n')
      const key = [...users.matchAll(/SM-TASK:([a-z-]+)/g)].at(-1)?.[1] || 'none'
      const outputs = new Set(history.filter(item => item.type === 'function_call_output').map(item => item.call_id))
      requests.push({ key, prompt: responsesSystemPrompt(body), users })
      const complete = output => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'simple-' + (++sequence), output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n'); response.end() }
      if (key === 'fail') { response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'Synthetic invalid request.', type: 'invalid_request_error' } })); return }
      if (key === 'hold' && !held.released) { held.push(() => complete(final('DONE-hold'))); return }
      const output = id => JSON.stringify(history.find(item => item.type === 'function_call_output' && item.call_id === id)?.output ?? '')
      if (key === 'delegate') {
        for (const [index, work] of DELEGATED.entries()) {
          if (!outputs.has(`dg-t${index}`)) return complete([functionCall(`dg-t${index}`, 'task', { action: 'create', title: work.title, description: work.description })])
          const taskId = /task_[0-9a-f]+/.exec(output(`dg-t${index}`))?.[0]
          if (!outputs.has(`dg-c${index}`)) return complete([functionCall(`dg-c${index}`, 'create_child_session', { suffix: work.suffix, displayName: work.title, taskId, message: work.description })])
        }
        return complete(final('DONE-delegate'))
      }
      if (key === 'child-hold') { childHeld.push(() => complete(final('DONE-child'))); return }
      if (key === 'child-ask') return complete(outputs.has('child-ask') ? final('waiting') : [functionCall('child-ask', 'ask_user', { questions: [{ question: 'Which weekend suits you?', options: [{ label: 'This one' }, { label: 'The next one' }] }] })])
      if (key === 'child-done' && !outputs.has('child-done')) return complete([functionCall('child-done', 'task', { action: 'complete', taskId: /task_[0-9a-f]+/.exec(users)?.[0], result: ITINERARY, currentSessionTurnAction: 'end_turn' })])
      if (key === 'remind') {
        const missing = REMINDERS.map((reminder, index) => ['remind-' + index, reminder]).filter(([id]) => !outputs.has(id))
        if (missing.length) return complete(missing.map(([id, reminder]) => functionCall(id, 'create_timer', reminder)))
      }
      if (key === 'ask') {
        if (!outputs.has('ask-colour')) return complete([functionCall('ask-colour', 'ask_user', { context: '**Brand guide:** blue is the house colour.', questions: [{ question: 'Which colour should the report use?', options: [{ label: 'Blue', recommended: true }, { label: 'Green' }] }] })])
        if (users.includes('Blue')) return complete(final('DONE-ask Blue'))
        return complete(final('waiting'))
      }
      if (key === 'approve') {
        if (!outputs.has('approve-exec')) return complete([functionCall('approve-exec', 'exec', { summary: 'Remove old drafts', command: 'echo cleaned', secretEnv: { DRAFTS_TOKEN: 'drafts-token', STORAGE_KEY: 'storage-key' } })])
        return complete(final('DONE-approve'))
      }
      const task = /TASK=(task_[a-z0-9]+)/.exec(users)?.[1]
      if (key === 'finish' && task && !outputs.has('finish-task')) return complete([functionCall('finish-task', 'task', { action: 'complete', taskId: task, result: 'Summary written.' })])
      complete(final('DONE-' + key))
    } catch (error) { failures.push(String(error.stack || error)); if (!response.headersSent) response.writeHead(500); response.end() }
  })
  return {
    server, requests, failures,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    release() { held.released = true; while (held.length) held.shift()() },
    async stop() { this.release(); while (childHeld.length) childHeld.shift()(); await new Promise(done => server.close(done)) },
  }
}

const modelsYaml = baseUrl => `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-simple-provider\n    models: [wire]\n`

async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await sleep(250)
  await page.screenshot({ path: join(shots, name + '.png') })
}

async function setLocale(page, locale) {
  await page.evaluate(value => value ? localStorage.setItem('foxwarm_locale_v1', value) : localStorage.removeItem('foxwarm_locale_v1'), locale)
  await page.reload({ waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
}

// Switching between touch and desktop emulation reloads the page. The finished list starts
// collapsed again, and the entry splash takes clicks until it has gone.
const MOBILE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
async function switchViewport(page, viewport) {
  await page.setViewport(viewport)
  await waitForWebUiReady(page)
}

const settingsFile = async fixture => JSON.parse(await readFile(join(fixture.data, 'state/webui.json'), 'utf8').catch(() => '{}'))

async function openUiSettings(page) {
  await page.click('[data-global-ui-settings-split] button[aria-haspopup="dialog"]')
  await page.waitForSelector('[data-switch-simple-mode]')
}

test('first run offers the mode choice, and the menu switches modes both ways', async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('simple-first-run')
  try {
    await fixture.start()
    assert.equal((await fixture.api('GET', '/api/webui/settings')).body.settings.mode, 'full')
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    // Readiness means the workbench has mounted; it shows the first-run surface once its own
    // Setup status arrives (an accepted limit of the first-run surface).
    assert.equal(await page.evaluate(() => typeof window.foxwarmTest?.switchToSession), 'function', 'the workbench is mounted at readiness')
    await page.waitForSelector('[data-first-run-surface] [data-setup-first-run]')
    assert.equal(await page.$('[data-mode-choice]'), null, 'the choice follows the existing first-run step')
    await openModelsYaml(page)
    const editor = '[aria-label="Models YAML editor"] [role="textbox"]'
    await page.waitForSelector(editor); await page.focus(editor)
    await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
    await page.keyboard.sendCharacter(modelsYaml(baseUrl))
    await clickSaveModels(page)

    // After the first save: the choice, with Simple preselected. The choice creates the first topic.
    await page.waitForSelector('[data-mode-choice]', { timeout: 15_000 })
    assert.deepEqual((await fixture.api('GET', '/api/session-list/topics')).body.sessions, [])
    assert.equal(await page.$eval('[data-mode-option="simple"]', element => element.getAttribute('aria-checked')), 'true')
    assert.equal((await fixture.api('GET', '/api/webui/settings')).body.settings.modeChoicePending, true)
    await shot(page, 'en-first-run-choice')
    await setLocale(page, 'zh-CN')
    await page.waitForSelector('[data-mode-choice]')
    await shot(page, 'zh-CN-first-run-choice')

    // Chosen in Chinese: the first topic opens with the simple welcome in Chinese.
    await page.click('[data-mode-choice-continue]')
    await page.waitForSelector('[data-simple-app] .foxwarm-chat-root[data-chat-surface="simple"]', { timeout: 15_000 })
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages')?.textContent.includes('你好，我是 Foxwarm'), { timeout: 15_000 })
    assert.match(await page.$eval('.foxwarm-chat-messages', element => element.textContent), /新话题/)
    await shot(page, 'zh-CN-simple-welcome')
    await setLocale(page, null)
    await page.waitForSelector('[data-simple-app] .foxwarm-chat-root[data-chat-surface="simple"]')
    assert.equal(await page.$('[data-mode-choice]'), null)
    assert.equal((await settingsFile(fixture)).mode, 'simple')
    assert.equal((await fixture.api('GET', '/api/webui/settings')).body.settings.modeChoicePending, false)
    // The welcome is the first topic, and nothing of the workbench is mounted.
    assert.equal(await page.$eval('.foxwarm-chat-root', element => element.dataset.chatSessionId), 'main')
    assert.equal(await page.$('[data-tab-id]'), null)
    assert.equal(await page.$('.foxwarm-sidebar-frame, .foxwarm-sidebar-panel'), null)

    // Simple → full lands on the same conversation in the workbench.
    await page.click('[data-simple-account-card]')
    await page.waitForSelector('[data-simple-menu]')
    await page.click('[data-simple-menu-full]')
    await page.waitForFunction(() => !document.querySelector('[data-simple-app]') && document.querySelector('button[aria-label="Open settings"]') && document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId === 'main', { timeout: 15_000 })
      .catch(async error => { console.error(await page.evaluate(() => ({ hash: location.hash, simple: !!document.querySelector('[data-simple-app]'), roots: [...document.querySelectorAll('.foxwarm-chat-root')].map(root => root.dataset.chatSessionId), text: document.body.innerText.slice(0, 600) }))); throw error })
    assert.equal((await settingsFile(fixture)).mode, 'full')
    await openUiSettings(page)
    await shot(page, 'en-full-menu-switch')
    if (shots) {
      await setLocale(page, 'zh-CN')
      await page.waitForSelector('[data-global-ui-settings-split]')
      await openUiSettings(page)
      await shot(page, 'zh-CN-full-menu-switch')
      await setLocale(page, null)
      await page.waitForSelector('[data-global-ui-settings-split]')
      await openUiSettings(page)
    }
    // Full → simple from the settings menu.
    await page.click('[data-switch-simple-mode]')
    await page.waitForSelector('[data-simple-app]', { timeout: 15_000 })
    assert.equal((await settingsFile(fixture)).mode, 'simple')
    // The choice is not offered again, also after a reload; simple mode is mounted at readiness.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    assert.ok(await page.$('[data-simple-app]'), 'simple mode mounted at readiness')
    assert.equal(await page.$('[data-mode-choice]'), null)

    // On a phone, full mode's workspace tools menu switches back to simple mode too.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    const sidebar = await catalog('sidebar')
    const toolsSelector = `[data-mobile-session-home] button[aria-label="${sidebar.text('sidebar.mobile.tools')}"]`
    // The page may reopen the last conversation over the Sessions home; Back returns to it.
    const shown = await page.waitForFunction(tools => {
      const visible = selector => [...document.querySelectorAll(selector)].some(element => element.getClientRects().length > 0)
      return visible(tools) ? 'home' : visible('.mobile-header-back') ? 'chat' : false
    }, {}, toolsSelector)
    if (await shown.jsonValue() === 'chat') await page.click('.mobile-header-back')
    const tools = await page.waitForSelector(toolsSelector, { visible: true })
    await tools.click()
    await page.waitForSelector('[role="menu"] [data-switch-simple-mode]', { visible: true })
    await shot(page, 'en-phone-tools-switch')
    await page.click('[role="menu"] [data-switch-simple-mode]')
    await page.waitForSelector('[data-simple-app]', { timeout: 15_000 })
    assert.equal((await settingsFile(fixture)).mode, 'simple')
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

test('a pending choice without a models save creates the first topic with the simple welcome', async () => {
  // Hosted tenants with platform models never save models; they record the pending choice.
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('simple-no-save')
  try {
    await writeFile(fixture.modelPath, modelsYaml(baseUrl))
    await writeFile(join(fixture.data, 'state/webui.json'), JSON.stringify({ modeChoice: 'pending' }))
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    // At readiness both the workbench under the choice and the choice itself are mounted.
    assert.deepEqual(await page.evaluate(() => ({ choice: !!document.querySelector('[data-mode-choice]'), app: typeof window.foxwarmTest?.switchToSession })), { choice: true, app: 'function' })
    assert.deepEqual((await fixture.api('GET', '/api/session-list/topics')).body.sessions, [])
    await page.click('[data-mode-choice-continue]')
    await page.waitForSelector('[data-simple-app] .foxwarm-chat-root[data-chat-surface="simple"]', { timeout: 15_000 })
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages')?.textContent.includes("Just tell me what you need"), { timeout: 15_000 })
    assert.equal(await page.$eval('.foxwarm-chat-root', element => element.dataset.chatSessionId), 'main')
    assert.deepEqual((await fixture.api('GET', '/api/session-list/topics')).body.sessions.map(row => row.id), ['main'])
    await shot(page, 'en-simple-welcome')
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await sleep(400)
    await shot(page, 'en-simple-welcome-mobile')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

test('topics, progress cards and one dock for the whole topic', async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('simple-topics')
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const history = async id => (await fixture.api('GET', route(id) + '/history')).body
  const said = async (id, text) => until(async () => (await history(id)).messages?.some(row => row.parts?.some(part => [part.text, part.system].some(value => typeof value === 'string' && value.includes(text)))), id + ' says ' + text)
  const send = async (id, text) => assert.equal((await fixture.api('POST', route(id) + '/message', { text })).status, 202)
  async function child(parent, name, displayName) {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name, parentSessionId: parent })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name: displayName })).status, 200)
    return created.body.sessionId
  }
  const card = (page, id) => page.evaluate(id => document.querySelector(`[data-progress-card="${CSS.escape(id)}"]`)?.dataset.progressState ?? null, id)
  const cardState = (page, id, state) => page.waitForFunction((id, state) => document.querySelector(`[data-progress-card="${CSS.escape(id)}"]`)?.dataset.progressState === state, { timeout: 20_000 }, id, state)
  try {
    await writeFile(fixture.modelPath, modelsYaml(baseUrl))
    await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    reason: Commands need a decision.\n    tool: {source: node, name: exec}\n')
    await fixture.start()
    for (const name of ['drafts-token', 'storage-key']) assert.equal((await fixture.api('PUT', '/api/setup/secrets/' + name, { value: 'synthetic-value-' + name })).status, 200)
    // An existing installation: Sessions and no recorded mode, so full mode and no first-run choice.
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'trip' })
    const topic = created.body.sessionId
    await send(topic, 'SM-TASK:topic-before Plan the trip')
    await said(topic, 'DONE-topic-before')
    assert(!provider.requests.find(item => item.key === 'topic-before').prompt.includes(SIMPLE_SECTION), 'full mode adds no section')
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    assert.equal(await page.evaluate(() => typeof window.foxwarmTest?.switchToSession), 'function', 'the workbench is mounted at readiness')
    await page.waitForSelector('[data-tab-id], .foxwarm-sidebar-frame, .foxwarm-sidebar-panel')
    assert.equal(await page.$('[data-mode-choice]'), null)
    assert.equal(await page.$('[data-simple-app]'), null)
    await openUiSettings(page)
    await page.click('[data-switch-simple-mode]')
    await page.waitForSelector('[data-simple-app] .foxwarm-chat-root[data-chat-surface="simple"]', { timeout: 15_000 })
    assert.equal(await page.$eval('.foxwarm-chat-root', element => element.dataset.chatSessionId), topic)

    // A mode change never rebuilds the active topic's snapshot: its next turn keeps the
    // full-mode prompt without the section until a natural rebuild.
    await send(topic, 'SM-TASK:topic-after Any update?')
    await said(topic, 'DONE-topic-after')
    const after = provider.requests.find(item => item.key === 'topic-after').prompt
    assert(!after.includes(SIMPLE_SECTION), 'a mode change leaves the active topic prompt unchanged')

    // Background work: children and a grandchild of the topic, one per card state.
    const research = await child(topic, 'research', 'Research prices')
    const colour = await child(topic, 'colour', 'Pick a colour')
    const cleanup = await child(topic, 'cleanup', 'Clean up old drafts')
    const summary = await child(topic, 'summary', 'Write the summary')
    const translate = await child(topic, 'translate', 'Translate the notes')
    const backups = await child(topic, 'backups', 'Check the backups')
    const sources = await child(research, 'sources', 'Collect sources')
    const task = async (owner, title) => {
      const result = await fixture.api('POST', '/api/tasks', { title, ownerSessionId: owner })
      assert.equal(result.status, 201, JSON.stringify(result.body))
      return result.body.task?.id || result.body.taskId || result.body.id
    }
    const summaryTask = await task(summary, 'Write the summary')
    await task(backups, 'Check the backups')
    await send(research, 'SM-TASK:hold Look up prices')
    await send(colour, 'SM-TASK:ask Pick the report colour')
    await send(cleanup, 'SM-TASK:approve Clean up')
    await send(summary, `SM-TASK:finish TASK=${summaryTask}`)
    await send(translate, 'SM-TASK:fail Translate')
    await send(sources, 'SM-TASK:sources Collect')

    await cardState(page, research, 'running')
    await cardState(page, colour, 'waiting')
    await cardState(page, cleanup, 'waiting')
    await cardState(page, summary, 'done')
    await cardState(page, translate, 'failed')
    await cardState(page, backups, 'stopped')
    await cardState(page, sources, 'done')
    // Children keep their ordinary prompts.
    for (const key of ['hold', 'ask', 'approve', 'finish', 'sources']) assert(!provider.requests.find(item => item.key === key).prompt.includes(SIMPLE_SECTION), key + ' has no simple section')

    // One dock holds the child's question and the other child's approval, each labelled.
    await page.waitForFunction(() => document.querySelectorAll('[data-question-dock] [data-dock-item]').length === 2, { timeout: 15_000 })
    // The approval comes first and reads as a plain request; the technical details are collapsed.
    const plainApproval = () => page.$eval('[data-question-dock] [data-approval-form]', form => ({
      presentation: form.dataset.approvalPresentation,
      lead: form.querySelector('[data-approval-lead]')?.textContent,
      summary: form.querySelector('[data-approval-plain-summary]')?.textContent,
      secrets: form.querySelector('[data-approval-secrets]')?.textContent,
      expanded: form.querySelector('[data-approval-details]')?.getAttribute('aria-expanded'),
      details: form.querySelector('[data-approval-details-body]')?.textContent ?? null,
      note: form.querySelector('label')?.childNodes[0]?.textContent,
      decisions: [...form.querySelectorAll('[data-approval-decision]')].map(button => button.textContent),
      owner: !!document.querySelector('[data-question-dock] [data-dock-item-owner]'),
      tab: document.querySelector('[data-question-dock] [data-dock-item="approval"]')?.textContent,
    }))
    assert.deepEqual(await plainApproval(), {
      presentation: 'simple', lead: '“Clean up old drafts” needs your approval', summary: 'Remove old drafts', secrets: 'Will use secrets: drafts-token, storage-key', expanded: 'false', details: null,
      note: 'Note (optional)', decisions: ['Reject', 'Approve once'], owner: false, tab: '● 1. Clean up old drafts: Remove old drafts',
    })
    await shot(page, 'en-simple-approval-collapsed')
    await page.click('[data-question-dock] [data-approval-details]')
    const expanded = await plainApproval()
    assert.equal(expanded.expanded, 'true')
    assert.match(expanded.details, /exec/)
    assert.match(expanded.details, /confirm-exec/)
    await shot(page, 'en-simple-approval-expanded')
    await page.click('[data-question-dock] [data-approval-details]')
    await shot(page, 'en-simple-page-cards-dock')
    if (shots) {
      await setLocale(page, 'zh-CN')
      await page.waitForFunction(() => document.querySelectorAll('[data-question-dock] [data-dock-item]').length === 2, { timeout: 15_000 })
      assert.equal((await plainApproval()).lead, '“Clean up old drafts”需要你的审批')
      assert.equal((await plainApproval()).secrets, '会用到密钥：drafts-token、storage-key')
      await shot(page, 'zh-CN-simple-approval-collapsed')
      await page.click('[data-question-dock] [data-approval-details]')
      await shot(page, 'zh-CN-simple-approval-expanded')
      await switchViewport(page, MOBILE)
      await page.waitForSelector('[data-question-dock] [data-approval-secrets]', { visible: true })
      await shot(page, 'zh-CN-simple-approval-phone')
      await switchViewport(page, { width: 1280, height: 800 })
      await setLocale(page, null)
      await page.waitForFunction(() => document.querySelectorAll('[data-question-dock] [data-dock-item]').length === 2, { timeout: 15_000 })
    }
    await switchViewport(page, MOBILE)
    await sleep(500)
    await shot(page, 'en-simple-page-mobile')
    await switchViewport(page, { width: 1280, height: 800 })
    await sleep(300)

    // A card opens that conversation read-only: no composer, no dock, nothing that acts on it.
    await page.click(`[data-progress-card="${research}"]`)
    await page.waitForSelector(`[data-child-view="${research}"] .foxwarm-chat-root[data-chat-surface="readonly"]`)
    await page.waitForFunction(id => document.querySelector(`[data-child-view="${CSS.escape(id)}"] .foxwarm-chat-messages`)?.textContent.includes('Look up prices'), { timeout: 15_000 }, research)
    // Its header's Stop is the only control that acts on it.
    assert.deepEqual(await page.$eval(`[data-child-view="${research}"]`, view => ({
      composer: !!view.querySelector('.foxwarm-chat-composer, [contenteditable="true"], textarea'),
      dock: !!view.querySelector('[data-question-dock]'),
      stop: [...view.querySelectorAll('button')].filter(button => /stop|continue/i.test(button.getAttribute('aria-label') || button.textContent || '')).map(button => button.hasAttribute('data-child-view-stop')),
      state: view.querySelector('[data-child-view-state]')?.textContent,
    })), { composer: false, dock: false, stop: [true], state: 'Running' })
    await shot(page, 'en-child-view')
    await page.click('[data-child-view-close]')
    await page.waitForFunction(() => !document.querySelector('[data-child-view]'))
    // A waiting child's view shows its question and approval, but answers come only from the dock.
    // Stop is there while a step waits for an approval (still running), not for a mere question.
    for (const [id, selector] of [[colour, '[data-ask-user-card]'], [cleanup, '[data-tool-approval-review], [data-tool-call-id], .foxwarm-chat-messages']]) {
      await page.click(`[data-progress-card="${id}"]`)
      await page.waitForSelector(`[data-child-view="${id}"] ${selector}`, { timeout: 15_000 })
      assert.deepEqual(await page.$eval(`[data-child-view="${id}"]`, view => ({
        answer: !!view.querySelector('[data-question-answer-open], [data-question-option], [data-approval-decision], [data-tool-approval-review]'),
        composer: !!view.querySelector('.foxwarm-chat-composer'),
        state: view.querySelector('[data-child-view-state]')?.textContent,
        stop: !!view.querySelector('[data-child-view-stop]'),
      })), { answer: false, composer: false, state: 'Waiting for you', stop: id === cleanup })
      await page.click('[data-child-view-close]')
      await page.waitForFunction(() => !document.querySelector('[data-child-view]'))
    }

    // Answer the child's question from the topic's dock.
    await page.click(`[data-dock-item="question"][data-dock-item-session="${colour}"]`)
    assert.match(await page.$eval('[data-dock-item-owner]', element => element.textContent), /Asked by Pick a colour/)
    // The child's card is in another Session, so its context stays in the topic's dock.
    assert.match(await page.$eval('[data-question-dock] [data-question-context]', element => element.textContent), /Brand guide: blue is the house colour\./)
    await page.click('[data-question-dock] [data-question-option="Blue"]')
    await page.evaluate(() => [...document.querySelectorAll('[data-question-dock] button')].find(button => button.textContent === 'Submit')?.click())
    await said(colour, 'DONE-ask Blue')
    await cardState(page, colour, 'done')
    // Approve the other child's command from the same dock.
    await page.waitForSelector(`[data-question-dock] [data-approval-form]`)
    await page.click('[data-question-dock] [data-approval-decision="approve"]')
    await said(cleanup, 'DONE-approve')
    await cardState(page, cleanup, 'done')
    await page.waitForFunction(() => !document.querySelector('[data-question-dock]'), { timeout: 15_000 })
    provider.release()
    await cardState(page, research, 'done')
    assert.deepEqual(provider.failures, [])

    // Everything finished after the user's last message, so every card still shows.
    assert.equal(await page.$('[data-progress-finished]'), null)
    // A failed card leaves the strip once it has been opened.
    await page.click(`[data-progress-card="${translate}"]`)
    await page.waitForSelector(`[data-child-view="${translate}"]`)
    await page.click('[data-child-view-close]')
    await page.waitForFunction(id => !document.querySelector(`[data-progress-card="${CSS.escape(id)}"]`) && document.querySelector('[data-progress-finished]')?.dataset.progressFinished === '1', { timeout: 15_000 }, translate)
    // A later user message collapses the rest of the finished work into the chip.
    await send(topic, 'SM-TASK:topic-later Thanks')
    await said(topic, 'DONE-topic-later')
    await page.waitForFunction(() => document.querySelector('[data-progress-finished]')?.dataset.progressFinished === '7' && !document.querySelector('[data-progress-card]'), { timeout: 15_000 })
    await shot(page, 'en-finished-chip')
    // The chip expands the full list in place.
    await page.click('[data-progress-finished]')
    await page.waitForFunction(() => document.querySelectorAll('[data-progress-card]').length === 7 && document.querySelector('[data-progress-finished]').getAttribute('aria-expanded') === 'true')
    await shot(page, 'en-finished-chip-expanded')
    // New background work shows beside the chip.
    const extra = await child(topic, 'extra', 'Sort the photos')
    await send(extra, 'SM-TASK:extra Sort')
    await cardState(page, extra, 'done')
    await page.click('[data-progress-finished]')
    await page.waitForFunction(id => [...document.querySelectorAll('[data-progress-card]')].map(card => card.dataset.progressCard).join() === id, { timeout: 15_000 }, extra)
    if (shots) {
      await setLocale(page, 'zh-CN')
      await page.waitForSelector('[data-progress-finished]', { timeout: 15_000 })
      await shot(page, 'zh-CN-finished-chip')
      await setLocale(page, null)
      await page.waitForSelector('[data-progress-finished]', { timeout: 15_000 })
    }

    // A new topic, then the earlier one from the menu.
    await page.click('[data-simple-new-topic]')
    await page.waitForFunction(id => { const root = document.querySelector('.foxwarm-chat-root'); return root && root.dataset.chatSessionId !== id }, { timeout: 15_000 }, topic)
    const fresh = await page.$eval('.foxwarm-chat-root', element => element.dataset.chatSessionId)
    assert.equal(await page.$eval('[data-simple-topic-title]', element => element.textContent), 'New conversation')
    assert.equal(await page.$('[data-progress-cards]'), null)
    // A new topic builds its snapshot now, so it reads the current mode.
    await send(fresh, 'SM-TASK:fresh-topic Hello')
    await said(fresh, 'DONE-fresh-topic')
    assert(provider.requests.find(item => item.key === 'fresh-topic').prompt.includes(SIMPLE_SECTION), 'a new topic reads simple mode')
    const topics = await fixture.api('GET', '/api/session-list/topics')
    assert.deepEqual(topics.body.sessions.map(row => row.id), [fresh, topic])
    await page.waitForSelector(`[data-simple-topic="${topic}"]`)
    await shot(page, 'en-sidebar-topics')
    await page.click(`[data-simple-topic="${topic}"]`)
    await page.waitForFunction(id => document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId === id, { timeout: 15_000 }, topic)
    await page.waitForSelector('[data-progress-cards]')

    // Chinese screenshots of the same page, menu and read-only view.
    await setLocale(page, 'zh-CN')
    await page.waitForSelector('[data-progress-cards]', { timeout: 15_000 })
    await shot(page, 'zh-CN-simple-page')
    await page.click('[data-progress-finished]')
    await page.click(`[data-progress-card="${translate}"]`)
    await page.waitForSelector(`[data-child-view="${translate}"]`)
    await shot(page, 'zh-CN-child-view')
    await page.click('[data-child-view-close]')
    await page.waitForSelector('[data-simple-topics]')
    await shot(page, 'zh-CN-sidebar-topics')
    await switchViewport(page, MOBILE)
    await page.waitForSelector('[data-progress-finished]', { timeout: 15_000 })
    await sleep(400)
    await shot(page, 'zh-CN-simple-page-mobile')
    if (await page.$eval('[data-progress-finished]', chip => chip.getAttribute('aria-expanded')) !== 'true') await page.click('[data-progress-finished]')
    await page.waitForSelector(`[data-progress-card="${research}"]`, { timeout: 15_000 })
    await page.click(`[data-progress-card="${research}"]`)
    await page.waitForSelector(`[data-child-view="${research}"]`)
    await shot(page, 'zh-CN-child-view-mobile')
    assert.equal(await card(page, research), 'done')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

test('the sidebar: reminders, background work with Stop, the account menu, Settings and the phone drawer', { timeout: 180_000 }, async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('simple-sidebar')
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const history = async id => (await fixture.api('GET', route(id) + '/history')).body
  const said = async (id, text) => until(async () => (await history(id)).messages?.some(row => row.parts?.some(part => [part.text, part.system].some(value => typeof value === 'string' && value.includes(text)))), id + ' says ' + text)
  const send = async (id, text) => assert.equal((await fixture.api('POST', route(id) + '/message', { text })).status, 202)
  const timers = async () => (await fixture.api('GET', '/api/timers')).body.timers
  const texts = (page, selector) => page.$$eval(selector, nodes => nodes.map(node => node.textContent))
  const dialogs = []
  try {
    await writeFile(fixture.modelPath, modelsYaml(baseUrl))
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    const topic = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'weekend' })).body.sessionId
    assert.equal((await fixture.api('POST', route(topic) + '/name', { name: 'Weekend away' })).status, 200)
    await send(topic, 'SM-TASK:topic-start Plan a weekend')
    await said(topic, 'DONE-topic-start')
    const page = await fixture.openApp()
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.accept() })
    await page.setViewport({ width: 1280, height: 800 })
    // The conversation is the centred 880px column even where full mode's Full width is on.
    await page.evaluate(id => { localStorage.setItem('foxwarm_chat_full_width_v1', 'true'); localStorage.setItem('foxwarm_simple_topic_v1', id) }, topic)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    await page.waitForSelector(`[data-simple-app] .foxwarm-chat-root[data-chat-session-id="${topic}"]`)
    assert.deepEqual(await page.$eval('.foxwarm-chat-messages-content', node => ({ full: node.dataset.fullWidth, width: node.getBoundingClientRect().width <= 880 })), { full: 'false', width: true })

    // The sidebar: no Background work while nothing runs, Reminders with an example, the topics.
    await page.waitForSelector('[data-simple-sidebar="panel"] [data-simple-topic-group="today"]')
    await page.waitForSelector('[data-simple-reminders-empty]')
    assert.equal(await page.$('[data-simple-sidebar-section="background"]'), null)
    assert.equal(await page.$('[data-simple-header] [data-simple-search], [data-simple-header] [data-simple-new-topic]'), null, 'the header has only the title')
    await shot(page, 'en-sidebar-empty')
    // Ctrl+B folds it to a rail and back, and the browser remembers it.
    await page.keyboard.down('Control'); await page.keyboard.press('b'); await page.keyboard.up('Control')
    await page.waitForSelector('[data-simple-sidebar="rail"]')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_simple_sidebar_collapsed_v1')), 'true')
    await shot(page, 'en-sidebar-rail')
    await page.click('[data-simple-sidebar="rail"] [data-simple-sidebar-toggle]')
    await page.waitForSelector('[data-simple-sidebar="panel"]')

    // Reminders: the first three, soonest first, then All N; pause, resume and delete.
    await send(topic, 'SM-TASK:remind Set my reminders')
    await said(topic, 'DONE-remind')
    await page.waitForFunction(() => document.querySelectorAll('[data-simple-reminders] [data-simple-reminder]').length === 3, { timeout: 15_000 })
    assert.equal(await page.$eval('[data-simple-reminders-all]', node => node.textContent), 'All 4')
    const rows = await timers()
    // The half-hour reminder can coincide with any of the others. The sidebar breaks
    // ties by ID, independently of the order returned by the timers API.
    const soonest = [...rows].sort((a, b) => a.nextRunAt - b.nextRunAt || a.id.localeCompare(b.id))
    assert.deepEqual(await texts(page, '[data-simple-reminder]'), soonest.slice(0, 3).map(row => row.message))
    await page.click('[data-simple-reminders-all]')
    await page.waitForFunction(() => document.querySelectorAll('[data-simple-reminders] [data-simple-reminder]').length === 4 && !document.querySelector('[data-simple-reminders-all]'))
    const daily = rows.find(row => row.cron === '0 21 * * *')
    const menuItem = async (id, key) => {
      await page.click(`[data-simple-reminder-actions="${id}"]`)
      await page.waitForSelector(`[role="menu"] [data-context-menu-key="${key}"]`)
      await page.click(`[role="menu"] [data-context-menu-key="${key}"]`)
    }
    // The same ⋯ opens the menu and closes it again.
    await page.click(`[data-simple-reminder-actions="${daily.id}"]`)
    await page.waitForSelector('[role="menu"] [data-context-menu-key="pause"]')
    await page.click(`[data-simple-reminder-actions="${daily.id}"]`)
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'), { timeout: 5000 })
    await menuItem(daily.id, 'pause')
    await until(async () => (await timers()).find(row => row.id === daily.id)?.paused === true, 'the reminder is paused')
    await page.waitForFunction(id => document.querySelector(`[data-simple-reminder="${id}"]`)?.parentElement?.textContent.includes('Paused'), { timeout: 15_000 }, daily.id)
    assert.equal(await page.$$eval('[data-simple-reminder]', nodes => nodes.at(-1).dataset.simpleReminder), daily.id, 'paused reminders go last')
    await shot(page, 'en-sidebar-reminders')
    await menuItem(daily.id, 'resume')
    await until(async () => (await timers()).find(row => row.id === daily.id)?.paused === false, 'the reminder is resumed')
    await menuItem(daily.id, 'delete')
    await until(async () => (await timers()).length === 3, 'the reminder is deleted')
    assert.deepEqual(dialogs, ['Delete the reminder “Note what you spent today”?'])
    await page.waitForFunction(() => document.querySelectorAll('[data-simple-reminders] [data-simple-reminder]').length === 3 && !document.querySelector('[data-simple-reminders-all]'), { timeout: 15_000 })

    // Background work of a topic that isn't open: listed with its topic, opened from the sidebar.
    const other = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'notes' })).body.sessionId
    await send(other, 'SM-TASK:topic-notes Hello')
    await said(other, 'DONE-topic-notes')
    await page.waitForSelector(`[data-simple-topic="${other}"]`, { timeout: 20_000 })
    await page.click(`[data-simple-topic="${other}"]`)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${other}"]`)
    await send(topic, 'SM-TASK:delegate Book the weekend')
    await said(topic, 'DONE-delegate')
    const [prices, hotel, itinerary, dates] = DELEGATED.map(work => `${topic}_${work.suffix}`)
    await page.waitForFunction(ids => ids.every(id => document.querySelector(`[data-simple-background-item="${id}"]`)), { timeout: 25_000 }, [prices, hotel])
    assert.match(await page.$eval(`[data-simple-background-item="${prices}"]`, node => node.textContent), /Check train prices.*Weekend away/)
    // The finished one hands back its result to the topic, and isn't listed.
    await said(topic, 'Task completed')
    await page.waitForFunction(id => !document.querySelector(`[data-simple-background-item="${id}"]`), { timeout: 15_000 }, itinerary)
    await page.hover(`[data-simple-background-item="${prices}"]`)
    await shot(page, 'en-sidebar-background')
    await page.click(`[data-simple-background-item="${prices}"]`)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${topic}"]`)
    // Its view: the brief it got, its steps open while it runs, and Stop in the header.
    const view = `[data-child-view="${prices}"]`
    await page.waitForSelector(`${view} [data-plain-communication="brief"]`, { timeout: 15_000 })
    assert.equal(await page.$eval(`${view} [data-plain-communication="brief"]`, node => node.textContent.includes('Check Saturday train prices.') && !node.textContent.includes('Additional instruction') && !node.textContent.includes('task_')), true)
    assert.ok(await page.$(`${view} [data-child-view-stop]`))
    await shot(page, 'en-child-view-running')
    await page.click('[data-child-view-close]')
    // A finished one shows its result, without the usage line, and its steps folded.
    await page.click(`[data-progress-card="${itinerary}"]`)
    const done = `[data-child-view="${itinerary}"]`
    await page.waitForSelector(`${done} [data-plain-communication="result"]`, { timeout: 15_000 })
    assert.deepEqual(await page.$eval(done, (node, expected) => ({
      result: node.querySelector('[data-plain-communication="result"]').textContent.includes(expected),
      usage: node.textContent.includes('Task owner usage'),
      stop: !!node.querySelector('[data-child-view-stop]'),
      steps: !!node.querySelector('[data-plain-steps], [data-plain-step]'),
    }), ITINERARY), { result: true, usage: false, stop: false, steps: false })
    await shot(page, 'en-child-view-done')
    await page.click('[data-child-view-close]')

    // Work that only waits for an answer has no Stop, in the sidebar or its view.
    // (Its turns end once its completion reminders have had their answer.)
    await until(async () => !(await fixture.api('GET', route(dates) + '/state')).body.busy, 'the dates work only waits')
    await page.waitForFunction(id => document.querySelector(`[data-simple-background-item="${id}"]`)?.textContent.includes('Needs your answer')
      && !document.querySelector(`[data-simple-background-stop="${id}"]`), { timeout: 25_000 }, dates)
    await page.click(`[data-simple-background-item="${dates}"]`)
    await page.waitForSelector(`[data-child-view="${dates}"] [data-child-view-state]`)
    assert.equal(await page.$(`[data-child-view="${dates}"] [data-child-view-stop]`), null)
    await page.click('[data-child-view-close]')

    // One Stop per piece of work: the view's Stop shows in its sidebar row too, and doesn't follow
    // the view to other work. Stop requests are held back a little to watch that.
    const stateOf = id => page.$eval(`[data-simple-background-item="${id}"] [data-simple-background-state]`, node => node.textContent)
    const slowStop = request => request.method() === 'POST' && request.url().endsWith('/stop') ? void setTimeout(() => void request.continue(), 1500) : void request.continue()
    await page.setRequestInterception(true)
    page.on('request', slowStop)
    await page.click(`[data-simple-background-item="${prices}"]`)
    await page.waitForSelector(`${view} [data-child-view-stop]`)
    await page.click(`${view} [data-child-view-stop]`)
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Stopping…', { timeout: 5000 }, `${view} [data-child-view-state]`)
    assert.match(await stateOf(prices), /^Stopping…/)
    assert.equal(await page.$eval(`[data-simple-background-stop="${prices}"]`, node => node.disabled), true)
    await page.click(`[data-simple-background-item="${hotel}"]`)
    const hotelView = `[data-child-view="${hotel}"]`
    await page.waitForSelector(`${hotelView} [data-child-view-stop]`)
    assert.deepEqual(await page.$eval(hotelView, node => [node.querySelector('[data-child-view-state]').textContent, node.querySelector('[data-child-view-stop]').disabled]), ['Running', false])
    await page.waitForFunction(id => !document.querySelector(`[data-simple-background-item="${id}"]`), { timeout: 20_000 }, prices)
    // Stop from the sidebar row: the open view says Stopping…, then Stopped.
    await page.hover(`[data-simple-background-item="${hotel}"]`)
    assert.equal(await page.$eval(`[data-simple-background-stop="${hotel}"]`, node => `${node.getAttribute('aria-label')}|${node.hasAttribute('data-tooltip')}`), 'Stop|true')
    await page.click(`[data-simple-background-stop="${hotel}"]`)
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Stopping…', { timeout: 5000 }, `${hotelView} [data-child-view-state]`)
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Stopped', { timeout: 20_000 }, `${hotelView} [data-child-view-state]`)
    assert.equal(await page.$(`${hotelView} [data-child-view-stop]`), null)
    await page.click('[data-child-view-close]')
    await until(async () => !(await fixture.api('GET', route(hotel) + '/state')).body.busy, 'the hotel work stopped')
    page.off('request', slowStop)
    await page.setRequestInterception(false)
    // The same work starting again has its Stop back.
    await send(hotel, 'SM-TASK:child-hold Look again')
    await page.waitForSelector(`[data-simple-background-stop="${hotel}"]`, { timeout: 20_000 })
    assert.deepEqual([await stateOf(hotel), await page.$eval(`[data-simple-background-stop="${hotel}"]`, node => node.disabled)], ['Running · Weekend away', false])
    await page.hover(`[data-simple-background-item="${hotel}"]`)
    await page.click(`[data-simple-background-stop="${hotel}"]`)
    await page.waitForFunction(id => !document.querySelector(`[data-simple-background-item="${id}"]`), { timeout: 20_000 }, hotel)
    assert.deepEqual(await page.$$eval('[data-simple-background-item]', nodes => nodes.map(node => node.dataset.simpleBackgroundItem)), [dates])

    // The account menu lists Model and Chat apps; Settings offer only their whitelist.
    await page.click('[data-simple-account-card]')
    await page.waitForSelector('[data-simple-menu] [data-simple-menu-model]')
    await shot(page, 'en-account-menu')
    await page.click('[data-simple-menu-channels]')
    await page.waitForSelector('[data-simple-setup] [data-setup-section="channels"] [data-channels-destination]', { timeout: 15_000 })
    assert.equal(await page.$eval('[data-channels-destination]', node => node.textContent), 'Each chat becomes a new topic.')
    // Chat apps only: no built-in WebUI row, its own Add wording and empty line.
    assert.deepEqual(await page.$eval('[data-simple-setup] [data-setup-section="channels"]', node => ({
      webui: !!node.querySelector('[data-setup-channel="webui"]'),
      empty: node.querySelector('[data-channels-empty]')?.textContent,
    })), { webui: false, empty: 'No chat apps connected yet.' })
    assert.equal(await page.$eval('[data-simple-setup] [data-channel-add]', node => node.textContent), 'Connect a chat app')
    assert.equal(await page.$('[data-simple-setup] [data-setup-edit-config]'), null)
    assert.deepEqual(await page.$$eval('[data-simple-setup] [data-management-nav]', nodes => nodes.map(node => node.dataset.managementNav)), ['models', 'channels', 'appearance', 'notifications'])
    await shot(page, 'en-settings-chat-apps')
    // More settings: full mode, on the Management Center.
    await page.click('[data-simple-settings-more]')
    await page.waitForSelector('[data-management-center="center"]', { timeout: 15_000 })
    assert.equal(await page.$('[data-simple-app]'), null)
    assert.equal((await fixture.api('GET', '/api/webui/settings')).body.settings.mode, 'full')

    // A phone: ☰, the title and New topic; the drawer and the views close with Back.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    await page.evaluate(() => { location.hash = '' })
    await switchViewport(page, MOBILE)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    await page.waitForSelector('[data-simple-header] [data-simple-drawer-open]')
    assert.ok(await page.$('[data-simple-header] [data-simple-new-topic]'))
    assert.equal(await page.$('[data-simple-sidebar]'), null)
    const back = async () => { await page.evaluate(() => history.back()); await sleep(400) }
    const length = () => page.evaluate(() => history.length)
    const before = await length()
    await page.click('[data-simple-drawer-open]')
    await page.waitForSelector('[data-simple-drawer] [data-simple-sidebar="drawer"]')
    await shot(page, 'en-phone-drawer')
    await back()
    await page.waitForFunction(() => !document.querySelector('[data-simple-drawer]'))
    assert.ok(await page.$('[data-simple-app]'), 'Back closes the drawer and stays on the page')
    // From the drawer to Settings keeps one entry; Back closes Settings.
    await page.click('[data-simple-drawer-open]')
    await page.click('[data-simple-account-card]')
    await page.click('[data-simple-menu-channels]')
    await page.waitForSelector('[data-simple-setup] [data-management-section="channels"]', { timeout: 15_000 })
    assert.equal(await page.$('[data-simple-drawer]'), null)
    await page.click('[data-simple-setup] [data-management-section="channels"] .mobile-header-circle')
    await page.waitForSelector('[data-simple-setup] [data-management-index] [data-management-nav]', { visible: true })
    assert.deepEqual(await page.$$eval('[data-simple-setup] [data-management-index] [data-management-nav]', nodes => nodes.map(node => node.dataset.managementNav)), ['models', 'channels', 'appearance', 'notifications'])
    assert.ok(await page.$('[data-simple-setup] [data-management-index] [data-simple-settings-more]'))
    await shot(page, 'en-phone-settings')
    await back()
    await page.waitForFunction(() => !document.querySelector('[data-simple-setup]'))
    // A drag to the left closes the drawer, and gives its entry back.
    await page.click('[data-simple-drawer-open]')
    await page.waitForSelector('[data-simple-drawer]')
    await page.touchscreen.touchStart(250, 420)
    for (const x of [230, 200, 160, 120, 80]) await page.touchscreen.touchMove(x, 422)
    await page.touchscreen.touchEnd()
    await page.waitForFunction(() => !document.querySelector('[data-simple-drawer]'), { timeout: 5000 })
    await sleep(400)
    assert.deepEqual(await page.evaluate(() => [history.length, history.state?.simpleOverlay === true]), [before + 1, false])
    assert.ok(await page.$('[data-simple-app]'))
    // A wider window gives the entry back without closing Settings or a view. (Only the size
    // changes: switching touch emulation would reload the page.)
    for (const open of [
      async () => { await page.click('[data-simple-drawer-open]'); await page.click('[data-simple-account-card]'); await page.click('[data-simple-menu-channels]'); return '[data-simple-setup]' },
      async () => { await page.click('[data-simple-drawer-open]'); await page.click(`[data-simple-background-item="${dates}"]`); return `[data-child-view="${dates}"]` },
    ]) {
      const selector = await open()
      await page.waitForSelector(selector, { timeout: 15_000 })
      await page.waitForFunction(() => history.state?.simpleOverlay === true)
      await page.setViewport({ ...MOBILE, width: 1280, height: 800 })
      await page.waitForFunction(() => history.state?.simpleOverlay !== true)
      await sleep(400)
      assert.ok(await page.$(selector), `${selector} stays open`)
      await page.click(selector === '[data-simple-setup]' ? '[data-simple-setup-close]' : '[data-child-view-close]')
      await page.waitForFunction(selector => !document.querySelector(selector), {}, selector)
      await page.setViewport(MOBILE)
      await page.waitForSelector('[data-simple-drawer-open]')
    }
    assert.deepEqual(provider.failures, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})
