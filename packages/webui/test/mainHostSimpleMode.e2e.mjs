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

function mockProvider() {
  const requests = [], held = [], failures = []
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
      if (key === 'ask') {
        if (!outputs.has('ask-colour')) return complete([functionCall('ask-colour', 'ask_user', { context: '**Brand guide:** blue is the house colour.', questions: [{ question: 'Which colour should the report use?', options: [{ label: 'Blue', recommended: true }, { label: 'Green' }] }] })])
        if (users.includes('Blue')) return complete(final('DONE-ask Blue'))
        return complete(final('waiting'))
      }
      if (key === 'approve') {
        if (!outputs.has('approve-exec')) return complete([functionCall('approve-exec', 'exec', { summary: 'Remove old drafts', command: 'echo cleaned' })])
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
    async stop() { this.release(); await new Promise(done => server.close(done)) },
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
    await page.click('[data-simple-menu-trigger]')
    await page.waitForSelector('[data-simple-menu]')
    await page.click('[data-simple-menu-full]')
    await page.waitForFunction(() => !document.querySelector('[data-simple-app]') && document.querySelector('button[aria-label="Open UI settings"]') && document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId === 'main', { timeout: 15_000 })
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
    // Full → simple from the UI settings menu.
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
  const said = async (id, text) => until(async () => (await history(id)).messages?.some(row => row.parts?.some(part => typeof part.text === 'string' && part.text.includes(text))), id + ' says ' + text)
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
      expanded: form.querySelector('[data-approval-details]')?.getAttribute('aria-expanded'),
      details: form.querySelector('[data-approval-details-body]')?.textContent ?? null,
      note: form.querySelector('label')?.childNodes[0]?.textContent,
      decisions: [...form.querySelectorAll('[data-approval-decision]')].map(button => button.textContent),
      owner: !!document.querySelector('[data-question-dock] [data-dock-item-owner]'),
      tab: document.querySelector('[data-question-dock] [data-dock-item="approval"]')?.textContent,
    }))
    assert.deepEqual(await plainApproval(), {
      presentation: 'simple', lead: '“Clean up old drafts” needs your approval', summary: 'Remove old drafts', expanded: 'false', details: null,
      note: 'Note (optional)', decisions: ['Reject', 'Approve'], owner: false, tab: '● 1. Clean up old drafts: Remove old drafts',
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
      await shot(page, 'zh-CN-simple-approval-collapsed')
      await page.click('[data-question-dock] [data-approval-details]')
      await shot(page, 'zh-CN-simple-approval-expanded')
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
    assert.deepEqual(await page.$eval(`[data-child-view="${research}"]`, view => ({
      composer: !!view.querySelector('.foxwarm-chat-composer, [contenteditable="true"], textarea'),
      dock: !!view.querySelector('[data-question-dock]'),
      stop: [...view.querySelectorAll('button')].some(button => /stop|continue/i.test(button.getAttribute('aria-label') || button.textContent || '')),
      state: view.querySelector('[data-child-view-state]')?.textContent,
    })), { composer: false, dock: false, stop: false, state: 'Running' })
    await shot(page, 'en-child-view')
    await page.click('[data-child-view-close]')
    await page.waitForFunction(() => !document.querySelector('[data-child-view]'))
    // A waiting child's view shows its question and approval, but answers come only from the dock.
    for (const [id, selector] of [[colour, '[data-ask-user-card]'], [cleanup, '[data-tool-approval-review], [data-tool-call-id], .foxwarm-chat-messages']]) {
      await page.click(`[data-progress-card="${id}"]`)
      await page.waitForSelector(`[data-child-view="${id}"] ${selector}`, { timeout: 15_000 })
      assert.deepEqual(await page.$eval(`[data-child-view="${id}"]`, view => ({
        answer: !!view.querySelector('[data-question-answer-open], [data-question-option], [data-approval-decision], [data-tool-approval-review]'),
        composer: !!view.querySelector('.foxwarm-chat-composer'),
        state: view.querySelector('[data-child-view-state]')?.textContent,
      })), { answer: false, composer: false, state: 'Waiting for you' })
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
    await page.click('[data-simple-menu-trigger]')
    await page.waitForSelector(`[data-simple-topic="${topic}"]`)
    await shot(page, 'en-topic-list-menu')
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
    await page.click('[data-simple-menu-trigger]')
    await page.waitForSelector('[data-simple-topics]')
    await shot(page, 'zh-CN-topic-list-menu')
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
