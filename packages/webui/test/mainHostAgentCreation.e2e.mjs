// Original App with an owned normal Main: New agent's memory, skills and permission choices reach
// the created Agent, Settings summarises and replaces an Agent's permissions, and finished
// temporary Agents fold together and are cleaned up without typing IDs.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes screenshots of each state in both languages, both
// themes and on a phone.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { catalog } from './i18nCatalog.mjs'
import { chooseSelectOption, closeMultiSelect, readSelectOptions, toggleMultiSelectOption } from './selectDriver.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const host = await createHostFixture('agent-creation', { env: {} })
const screenshots = screenshotDir(import.meta.url)
const agentsDir = join(host.data, 'agents')
const template = async name => JSON.parse(await readFile(new URL(`../../../skills/agent-management/references/memory-templates/${name}.rules.json`, import.meta.url), 'utf8'))
const [workerRules, chatRules] = [await template('restricted-worker'), await template('channel-assistant')]
const coordinatorRules = [{ id: 'no-host-commands', action: 'deny', tool: { source: 'node', name: 'exec' }, node: { exact: 'master' } }]
const reviewerRules = [
  { id: 'read-only', action: 'allow', tool: { source: 'node', name: 'read' } },
  { id: 'rest', action: 'deny', reason: 'Reviews only read.' },
]
const texts = await catalog('agentCreation')
const agentTexts = await catalog('systemAgents')
const errors = []
let page

const PRESET = '[data-agent-permission-preset]'
const SOURCE = '[data-agent-permission-source]'
const dialog = 'form[role="dialog"]'
const text = selector => page.$eval(selector, element => element.textContent.trim())
const visible = selector => page.waitForSelector(selector, { visible: true })
const gone = selector => page.waitForSelector(selector, { hidden: true })
const listed = async () => (await host.api('GET', '/api/agents')).body.agents
const agent = async id => (await listed()).find(item => item.id === id)
const exists = path => access(path).then(() => true, () => false)

async function skill(agentId, name, description) {
  const directory = join(agentsDir, agentId, 'skills', name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`)
}

async function shoot(name, selector) {
  if (!screenshots) return
  await mkdir(screenshots, { recursive: true })
  const viewport = page.viewport()
  const box = selector ? await (await page.$(selector)).boundingBox() : { x: 0, y: 0, width: viewport.width, height: viewport.height }
  const x = Math.max(0, box.x), y = Math.max(0, box.y)
  await page.screenshot({ path: join(screenshots, name), captureBeyondViewport: false, clip: { x, y, width: Math.min(box.width, viewport.width - x), height: Math.min(box.height, viewport.height - y) } })
}

/**
 * Clicks a control in a pane with a sticky button bar. Focus scrolls it clear of the bar; a click
 * alone doesn't scroll when the control is inside the pane but behind the bar.
 */
async function press(selector) {
  await visible(selector)
  await page.focus(selector)
  await page.click(selector)
}

async function openAgents() {
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await visible('[data-architecture-agent-id="main"]')
}

async function openNewAgent(id) {
  await page.click('[data-management-actions] button[aria-haspopup="dialog"]')
  await press('[data-agent-template-blank]')
  await visible('[data-agent-id]')
  if (id) await page.type('[data-agent-id]', id)
}

/** Submits New agent and waits until it is done; the App then shows the new Agent's main Session. */
/** Closing New agent with something filled in asks first. */
async function discard() {
  await visible('[data-confirm-dialog-confirm]')
  await page.click('[data-confirm-dialog-confirm]')
  await gone(dialog)
}

async function submit(id) {
  await page.click(`${dialog} button[type="submit"]`)
  await gone(dialog)
  await until(() => agent(id), `Agent ${id}`)
  await openAgents()
}

/** Makes the lists read the Agents again, as a change elsewhere does. */
async function refreshAgents() {
  const refreshed = page.waitForResponse(response => response.url().endsWith('/api/agents') && response.request().method() === 'GET')
  await page.evaluate(() => window.dispatchEvent(new Event('foxwarm:agents-changed')))
  await refreshed
  await new Promise(done => setTimeout(done, 200))
}

async function inspect(id, tab) {
  await page.click(`[data-architecture-agent-id="${id}"]`)
  await visible(`[data-architecture-agent-inspector-id="${id}"]`)
  await page.click(`[data-architecture-agent-inspector-id="${id}"] [data-agent-tab="${tab}"]`)
  await visible(`[data-agent-tab-panel="${tab}"]`)
}

before(async () => {
  await mkdir(join(host.data, 'state'), { recursive: true })
  await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'], contextLimit: 100000 } } }))
  await writeFile(join(host.data, 'state/tool-authorization.yaml'), JSON.stringify({ version: 1, rules: [
    { id: 'reviewer-no-push', action: 'deny', agent: 'reviewer', tool: 'send_file' },
    { id: 'both', action: 'deny', agent: ['reviewer', 'reviewer-3'], tool: 'send_file' },
    { id: 'everyone', action: 'deny', tool: 'export_agent' },
  ] }))
  // Only delegated work creates temporary Agents, so their records are written before the start.
  const temporary = (createdBy, displayName) => ({ createdBy, displayName, temporary: true })
  const records = {
    coordinator: { displayName: 'Release coordinator', description: 'Plans releases and hands out the work.', rules: coordinatorRules },
    reviewer: { displayName: 'Reviewer', createdBy: 'coordinator', rules: reviewerRules },
    'docs-draft': temporary('coordinator', 'Docs draft'),
    'eval-july': temporary('coordinator', 'July evaluation'),
    'eval-july-data': temporary('eval-july', 'July evaluation data'),
    // Its child Session was never created.
    'empty-start': temporary('coordinator', 'Empty start'),
    'cloud-walkthrough': temporary('coordinator', 'Cloud walkthrough'),
  }
  for (const id of Object.keys(records)) await mkdir(join(agentsDir, id, 'memory'), { recursive: true })
  await writeFile(join(host.data, 'state/agents.json'), JSON.stringify(records))
  await writeFile(join(agentsDir, 'coordinator/memory/MEMORY.md'), '# Releases\n\nShip on Tuesdays.\n')
  await skill('coordinator', 'changelog', 'Writes the changelog of a release.')
  await skill('coordinator', 'release-checklist', 'Walks through the steps before a release.')
  await skill('reviewer', 'changelog', 'Checks a changelog against the commits.')
  await host.start()
  const created = []
  for (const [agentId, sessionId] of [['docs-draft', 'outline'], ['eval-july', 'run'], ['eval-july', 'report'], ['eval-july-data', 'prepare'], ['cloud-walkthrough', 'walk']]) {
    const response = await host.api('POST', '/api/sessions', { agentId, sessionId })
    assert.equal(response.status, 200, JSON.stringify(response))
    if (agentId !== 'docs-draft') created.push(response.body.sessionId)
  }
  assert.equal((await host.api('POST', '/api/session-list/archive', { sessionIds: created, archived: true })).status, 200)
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1440, height: 900 })
  await openAgents()
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup() }
})

test('New agent needs only an ID', async () => {
  await openNewAgent('plain')
  // Session defaults stay folded and nothing asks for a choice.
  assert.equal(await page.$eval('[data-agent-session-defaults]', element => element.open), false)
  assert.equal(await page.$('[data-permission-abilities]'), null)
  await shoot('new-agent-default-en-light.png')
  await submit('plain')
  const created = await agent('plain')
  assert.deepEqual([created.rules, created.inherit, created.createdBy, created.temporary], [[], null, null, false])
})

test('each preset creates exactly its template and explains it', async () => {
  for (const [id, preset, rules] of [['worker-1', 'restrictedWorker', workerRules], ['chat-1', 'channelAssistant', chatRules]]) {
    await openNewAgent(id)
    await chooseSelectOption(page, PRESET, preset)
    await visible(`[data-permission-abilities="${preset}"]`)
    // It would start on master, where the template refuses everything: the Node choice opens.
    await visible('[data-permission-node-warning]')
    assert.equal(await page.$eval('[data-agent-session-defaults]', element => element.open), true)
    assert.equal(await page.$('[data-rule-list]'), null)
    await shoot(`new-agent-${preset}-en-light.png`)
    await press('[data-permission-rules] summary')
    await visible('[data-permission-rules] [data-rule-list]')
    assert.equal(await page.$$eval('[data-permission-rules] [data-rule-id]', rows => rows.length), rules.length)
    await submit(id)
    assert.deepEqual((await agent(id)).rules, rules)
  }
})

test('the button bar never covers what has keyboard focus', async () => {
  try {
    // The rules line sits at a fixed offset, so these heights move the bar across it.
    for (const height of [700, 780, 820, 850, 880, 910, 940]) {
      await page.setViewport({ width: 1440, height })
      await openNewAgent('keyboard')
      await chooseSelectOption(page, PRESET, 'restrictedWorker')
      await visible('[data-permission-node-warning]')
      await page.$eval(dialog, form => { form.scrollTop = 0 })
      await page.focus(PRESET)
      await page.keyboard.press('Tab')
      await page.waitForFunction(() => {
        const summary = document.querySelector('[data-permission-rules] summary')
        const box = summary.getBoundingClientRect()
        return document.activeElement === summary && summary.contains(document.elementFromPoint(box.left + box.width / 2, box.bottom - 2))
      }, { timeout: 5000 })
      await page.keyboard.press('Enter')
      await visible('[data-permission-rules] [data-rule-list]')
      await page.click(`${dialog} button[aria-label="Close"]`)
      await discard()
    }
  } finally {
    await page.setViewport({ width: 1440, height: 900 })
  }
})

test('copying permissions names what is not copied, only when something is missing', async () => {
  await openNewAgent('reviewer-2')
  await chooseSelectOption(page, PRESET, 'agent')
  await page.click(`${dialog} button[type="submit"]`)
  await page.waitForFunction((selector, message) => [...document.querySelectorAll(`${selector} [role="alert"]`)].some(item => item.textContent === message), {}, dialog, texts.text('agentCreation.error.permissionSource'))
  await chooseSelectOption(page, SOURCE, 'reviewer')
  await visible('[data-permission-gap="installation"]')
  assert.equal(await page.$(`${dialog} [role="alert"]`), null)
  assert.match(await text('[data-permission-gap="ancestors"]'), /Release coordinator/)
  assert.match(await text('[data-permission-gap="installation"]'), /reviewer-no-push/)
  assert.doesNotMatch(await text('[data-permission-gap="installation"]'), /everyone/)
  await shoot('new-agent-same-as-agent-en-light.png')
  // A top-level Agent that no installation rule names is copied completely.
  const checked = page.waitForResponse(response => response.url().endsWith('/api/setup/authorization'))
  await chooseSelectOption(page, SOURCE, 'coordinator')
  await checked
  await gone('[data-permission-gaps]')
  await chooseSelectOption(page, SOURCE, 'reviewer')
  await visible('[data-permission-gaps]')
  await submit('reviewer-2')
  assert.deepEqual((await agent('reviewer-2')).rules, reviewerRules)
})

test('Custom creates the Agent and opens its Rules', async () => {
  await openNewAgent('custom-1')
  await chooseSelectOption(page, PRESET, 'custom')
  await shoot('new-agent-custom-en-light.png')
  await page.click(`${dialog} button[type="submit"]`)
  await visible('[data-architecture-agent-inspector-id="custom-1"] [data-agent-tab-panel="rules"]')
  assert.equal(await page.$(dialog), null)
  assert.deepEqual((await agent('custom-1')).rules, [])
})

test('memory can be copied once or shared, and chosen skills are copied', async () => {
  await openNewAgent('planner')
  await press('[data-agent-memory-choice="copy"]')
  await chooseSelectOption(page, '[data-agent-memory-copy]', 'coordinator')
  await press('[data-agent-copy-skills]')
  await chooseSelectOption(page, '[data-agent-skill-source]', 'coordinator')
  await toggleMultiSelectOption(page, '#agent-skill-copies', 'coordinator/changelog')
  await toggleMultiSelectOption(page, '#agent-skill-copies', 'coordinator/release-checklist')
  await closeMultiSelect(page, '#agent-skill-copies')
  // Escape closed only the list. A same-named skill of another Agent can't be added too.
  await visible(dialog)
  await chooseSelectOption(page, '[data-agent-skill-source]', 'reviewer')
  await press('#agent-skill-copies')
  await visible('[data-multi-select-option="reviewer/changelog"][aria-disabled="true"]')
  await closeMultiSelect(page, '#agent-skill-copies')
  await shoot('new-agent-memory-skills-en-light.png')
  await submit('planner')
  assert.equal((await agent('planner')).inherit, null)
  assert.match(await readFile(join(agentsDir, 'planner/memory/MEMORY.md'), 'utf8'), /Ship on Tuesdays/)
  for (const name of ['changelog', 'release-checklist']) assert.ok(await exists(join(agentsDir, 'planner/skills', name, 'SKILL.md')), name)
  assert.match(await readFile(join(agentsDir, 'planner/skills/changelog/SKILL.md'), 'utf8'), /Writes the changelog/)

  await openNewAgent('reader')
  await press('[data-agent-memory-choice="share"]')
  await chooseSelectOption(page, '[data-agent-settings-inherit]', 'coordinator')
  await submit('reader')
  assert.equal((await agent('reader')).inherit, 'coordinator')
})

test('an Agent whose creation stopped halfway is reported as created', async () => {
  await page.setRequestInterception(true)
  const intercept = request => {
    if (request.method() !== 'POST' || !request.url().endsWith('/api/agents')) return void request.continue()
    void host.api('POST', '/api/agents', { agentId: 'halfway' }).then(() => request.respond({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: "Agent 'halfway' was created, but its main Session creation did not complete: disk full", sessionId: null, agentCreated: true }) }))
  }
  page.on('request', intercept)
  await openNewAgent('halfway')
  await page.click(`${dialog} button[type="submit"]`)
  await visible('[data-agent-partly-created="halfway"]')
  page.off('request', intercept)
  await page.setRequestInterception(false)
  assert.equal(await page.$(`${dialog} button[type="submit"]`), null)
  assert.match(await text('[data-agent-partly-created]'), /disk full/)
  await shoot('new-agent-partly-created-en-light.png', dialog)
  await page.click('[data-agent-view-created]')
  await visible('[data-architecture-agent-inspector-id="halfway"]')
})

test('a source keeps the rules it had when chosen, and rules naming both Agents are not reported', async () => {
  await openNewAgent('reviewer-3')
  await chooseSelectOption(page, PRESET, 'agent')
  await chooseSelectOption(page, SOURCE, 'reviewer')
  // `both` names reviewer and this ID; only the rule for reviewer alone is missing here.
  await visible('[data-permission-gap="installation"]')
  assert.match(await text('[data-permission-gap="installation"]'), /reviewer-no-push/)
  assert.doesNotMatch(await text('[data-permission-gap="installation"]'), /both/)
  const summary = await text('[data-permission-source-summary]')
  const later = [...reviewerRules.slice(0, 1), { id: 'more', action: 'allow', tool: { source: 'node', name: 'write' } }, reviewerRules[1]]
  assert.equal((await host.api('PUT', '/api/agents/reviewer', { rules: later })).status, 200)
  await refreshAgents()
  assert.equal(await text('[data-permission-source-summary]'), summary)
  await submit('reviewer-3')
  assert.deepEqual((await agent('reviewer-3')).rules, reviewerRules)
  assert.equal((await host.api('PUT', '/api/agents/reviewer', { rules: reviewerRules })).status, 200)
  await refreshAgents()
})

test('Settings summarises permissions and skills and replaces the whole layer', async () => {
  await inspect('reviewer', 'settings')
  await visible('[data-agent-skill-counts]')
  const summary = await text('[data-agent-permission-summary]')
  assert.ok(summary.startsWith(texts.text('agentCreation.permissions.summary.allowlist', { count: 2 })), summary)
  assert.match(summary, /coordinator/)
  await shoot('inspector-settings-en-light.png')
  await press('[data-agent-change-permissions]')
  await visible('[data-change-permissions]')
  assert.deepEqual((await readSelectOptions(page, `[data-change-permissions] ${PRESET}`)).map(option => option.value), ['none', 'readOnly', 'restrictedWorker', 'channelAssistant', 'agent'])
  assert.equal(await page.$eval('[data-form-dialog-submit]', button => button.disabled), true)
  await chooseSelectOption(page, `[data-change-permissions] ${PRESET}`, 'channelAssistant')
  await shoot('inspector-change-permissions-en-light.png')
  // Someone saves other rules while the dialog is open: Main refuses, and the dialog shows them.
  const theirs = [...reviewerRules, { id: 'extra', action: 'deny' }]
  assert.equal((await host.api('PUT', '/api/agents/reviewer', { rules: theirs })).status, 200)
  await page.click('[data-form-dialog-submit]')
  await page.waitForFunction(message => document.querySelector('[data-change-permissions] [role="alert"]')?.textContent === message, {}, texts.text('agentCreation.permissions.changedMeanwhile'))
  await page.waitForFunction(message => document.querySelector('[data-change-permissions]').textContent.includes(message), {}, texts.text('agentCreation.permissions.replaceDescription', { agent: 'Reviewer', count: 3 }))
  assert.deepEqual((await agent('reviewer')).rules, theirs)
  await shoot('inspector-permissions-changed-en-light.png')
  await page.click('[data-form-dialog-submit]')
  await gone('[data-change-permissions]')
  assert.deepEqual((await agent('reviewer')).rules, chatRules)
  await until(async () => (await text('[data-agent-permission-summary]')).startsWith(texts.text('agentCreation.permissions.summary.template', { preset: texts.text('agentCreation.permissions.channelAssistant') })), 'summary names the preset')
  await press('[data-agent-view-rules]')
  await visible('[data-agent-tab-panel="rules"]')
  await inspect('reviewer', 'settings')
  await press('[data-agent-view-skills]')
  await visible('[data-agent-tab-panel="skills"] [data-skill-name="changelog"]')
})

test('finished temporary Agents fold together and are not offered for a new Session', async () => {
  // A running one stays in the creator tree, under its creator.
  assert.ok(await page.$('[data-system-agent-list] [data-architecture-agent-id="docs-draft"][data-agent-depth="1"] [data-agent-temporary]'))
  assert.equal(await page.$('[data-architecture-agent-id="eval-july"]'), null)
  assert.equal(await text('[data-finished-temporary-toggle]'), agentTexts.text('systemAgents.temporary.finishedGroup', { count: 4 }))
  await page.click('[data-finished-temporary-toggle]')
  for (const id of ['eval-july', 'eval-july-data', 'cloud-walkthrough']) await visible(`[data-finished-temporary-agents] [data-architecture-agent-id="${id}"] [data-agent-last-activity]`)
  await shoot('temporary-agents-en-light.png')
  await page.click('.foxwarm-sidebar-frame button[aria-haspopup="dialog"][aria-label="New session"]')
  await visible('[data-creation-agent="docs-draft"]')
  assert.equal(await page.$('[data-creation-agent="eval-july"]'), null)
  await page.keyboard.press('Escape')
  await gone(dialog)
})

/** One pass of the screens for a language, theme and viewport. */
async function tour(suffix, locale, mode, phone) {
  await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1440, height: 900 })
  await page.evaluate((locale, theme) => { localStorage.setItem('foxwarm_locale_v1', locale); localStorage.setItem('foxwarm_theme_selection_v3', theme) }, locale,
    JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode }))
  await page.goto('about:blank')
  await page.goto(host.origin + '/', { waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
  if (phone) {
    await page.click('#mobile-tab-manage')
    await (await visible('[data-management-index] [data-management-nav="agents"]')).click()
    await visible('[data-architecture-agent-id="main"]')
  } else await openAgents()
  const fits = async name => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} fits the width`)
  const bottom = () => page.$eval(dialog, element => { element.scrollTop = element.scrollHeight })
  const settle = () => new Promise(done => setTimeout(done, 300))
  const toggle = await visible('[data-finished-temporary-toggle]')
  // On a phone the floating navigation covers the end of the list until it is scrolled.
  await toggle.evaluate((element, block) => element.closest('section').scrollIntoView({ block }), phone ? 'center' : 'end')
  if (await toggle.evaluate(element => element.getAttribute('aria-expanded') !== 'true')) await toggle.click()
  await toggle.evaluate((element, block) => element.closest('section').scrollIntoView({ block }), phone ? 'center' : 'end')
  await settle(); await fits('list'); await shoot(`temporary-agents-${suffix}.png`)
  await page.click('[data-finished-temporary-cleanup]')
  await visible('[data-temporary-cleanup]'); await settle()
  await shoot(`cleanup-confirm-${suffix}.png`)
  await page.click('[data-confirm-dialog-cancel]')
  const open = async () => { await page.click(phone ? '[data-management-actions] button[aria-haspopup="dialog"], .mobile-page-header button[aria-haspopup="dialog"]' : '[data-management-actions] button[aria-haspopup="dialog"]'); await press('[data-agent-template-blank]'); await visible('[data-agent-id]') }
  await open(); await settle(); await fits('dialog'); await shoot(`new-agent-default-${suffix}.png`)
  if (!phone) {
    for (const preset of ['restrictedWorker', 'channelAssistant', 'custom', 'agent']) {
      await chooseSelectOption(page, PRESET, preset)
      if (preset === 'agent') { await chooseSelectOption(page, SOURCE, 'reviewer-2'); await chooseSelectOption(page, SOURCE, 'reviewer'); await visible('[data-permission-gaps]') }
      await bottom(); await settle(); await shoot(`new-agent-${preset}-${suffix}.png`)
    }
  } else {
    // A coarse pointer uses the platform's own list for short choices.
    await page.select(PRESET, 'restrictedWorker')
    await visible('[data-permission-abilities]')
    await page.$eval('[data-agent-permissions]', element => element.scrollIntoView({ block: 'start' })); await settle()
    await fits('preset'); await shoot(`new-agent-restrictedWorker-${suffix}.png`)
  }
  await page.keyboard.press('Escape'); await discard()
  await page.$eval('[data-architecture-agent-id="reviewer"]', element => element.scrollIntoView({ block: 'center' }))
  await inspect('reviewer', 'settings'); await visible('[data-agent-skill-counts]')
  await page.$eval('[data-agent-permission-summary]', element => element.scrollIntoView({ block: 'center' })); await settle()
  await fits('inspector'); await shoot(`inspector-settings-${suffix}.png`)
  if (phone) {
    // Nothing is chosen yet, so the platform's list must not claim its first option.
    await press('[data-agent-change-permissions]'); await visible('[data-change-permissions]')
    assert.equal(await page.$eval(`[data-change-permissions] ${PRESET}`, select => select.value), '')
    await page.select(`[data-change-permissions] ${PRESET}`, 'none')
    await page.waitForFunction(() => !document.querySelector('[data-form-dialog-submit]').disabled)
    await page.keyboard.press('Escape'); await gone('[data-change-permissions]')
  }
}

test('screens in Chinese, dark and on a phone', { skip: !screenshots }, async () => {
  await tour('zh-dark', 'zh-CN', 'dark', false)
  await tour('zh-light', 'zh-CN', 'light', false)
  await tour('en-phone-dark', 'en', 'dark', true)
  await tour('zh-phone-light', 'zh-CN', 'light', true)
  await page.setViewport({ width: 1440, height: 900 })
  await page.evaluate(() => { localStorage.setItem('foxwarm_locale_v1', 'en') })
  await page.goto(host.origin + '/', { waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
  await openAgents()
})

test('cleanup says what goes, reports what remains and finishes on a second try', async () => {
  await page.click('[data-finished-temporary-cleanup]')
  await visible('[data-temporary-cleanup]')
  const body = await text('[data-temporary-cleanup]')
  assert.match(body, /4 sessions/)
  const order = await page.$$eval('[data-cleanup-agent]', rows => rows.map(row => row.dataset.cleanupAgent))
  assert.equal(order.length, 4)
  assert.deepEqual(await page.$$eval('[data-cleanup-agent]', rows => rows.map(row => row.dataset.cleanupAgent)), ['eval-july-data', 'eval-july', 'empty-start', 'cloud-walkthrough'].sort((a, b) => order.indexOf(a) - order.indexOf(b)))
  assert.ok(order.indexOf('eval-july-data') < order.indexOf('eval-july'))
  assert.match(await text('[data-cleanup-agent="eval-july"]'), /agents\/eval-july\//)
  assert.equal(await page.$('[data-temporary-cleanup] input'), null)
  await shoot('cleanup-confirm-en-light.png')
  // Another one's memory gets shared, so Main refuses to delete it.
  assert.equal((await host.api('PUT', '/api/agents/plain', { inheritAgent: 'cloud-walkthrough' })).status, 200)
  // While the first Agent is being deleted, another one gets a new Session.
  await page.setRequestInterception(true)
  let deletions = 0
  const intercept = async request => {
    if (request.method() === 'DELETE' && ++deletions === 1) assert.equal((await host.api('POST', '/api/sessions', { agentId: 'eval-july', sessionId: 'again' })).status, 200)
    void request.continue()
  }
  page.on('request', intercept)
  await page.click('[data-confirm-dialog-confirm]')
  await visible('[data-cleanup-failed]')
  page.off('request', intercept)
  await page.setRequestInterception(false)
  await visible('[data-confirm-dialog] [role="alert"]')
  assert.deepEqual(await page.$$eval('[data-cleanup-agent]', rows => rows.map(row => row.dataset.cleanupAgent)), ['eval-july', 'cloud-walkthrough'].sort((a, b) => order.indexOf(a) - order.indexOf(b)))
  assert.match(await text('[data-cleanup-agent="eval-july"]'), new RegExp(agentTexts.text('systemAgents.temporary.inUse')))
  // The counts are current, so a second try says what it deletes.
  assert.match(await text('[data-cleanup-agent="eval-july"]'), /3 sessions/)
  assert.match(await text('[data-cleanup-agent="cloud-walkthrough"]'), /inherited by: plain/)
  assert.equal(await text('[data-confirm-dialog] [role="alert"]'), agentTexts.text('systemAgents.temporary.partial', { deleted: 2, total: 4, count: 2 }))
  await shoot('cleanup-partly-failed-en-light.png')
  assert.deepEqual([await agent('empty-start'), await agent('eval-july-data')], [undefined, undefined])
  assert.equal(await exists(join(agentsDir, 'eval-july-data')), false)
  assert.equal(await exists(join(agentsDir, 'eval-july')), true)
  assert.equal(await exists(join(agentsDir, 'cloud-walkthrough')), true)
  assert.equal((await host.api('PUT', '/api/agents/plain', { inheritAgent: null })).status, 200)
  assert.equal((await host.api('POST', '/api/session-list/archive', { sessionIds: ['eval-july/again'], archived: true })).status, 200)
  await page.click('[data-confirm-dialog-confirm]')
  await gone('[data-confirm-dialog]')
  assert.equal(await agent('cloud-walkthrough'), undefined)
  await gone('[data-finished-temporary-agents]')
})

test('a temporary Agent is deleted from Settings without its ID; an ordinary one still needs it', async () => {
  await inspect('docs-draft', 'settings')
  await press('[data-agent-delete]')
  await visible('[data-temporary-cleanup]')
  await page.click('[data-confirm-dialog-confirm]')
  await gone('[data-confirm-dialog]')
  assert.equal(await agent('docs-draft'), undefined)
  await gone('[data-architecture-agent-id="docs-draft"]')
  await inspect('plain', 'settings')
  await press('[data-agent-delete]')
  await visible('[data-agent-delete-name]')
  assert.equal(await page.$eval('[data-confirm-dialog-confirm]', button => button.disabled), true)
  await page.click('[data-confirm-dialog-cancel]')
  assert.deepEqual(errors, [])
})

test('the embedded sidebar opens the page of a Custom Agent and of one created halfway', async () => {
  const nonce = '0123456789abcdef0123456789abcdef'
  await page.goto(`${host.origin}/api/setup/status`)
  // Stands in for the Code extension: relays an Agent page from the sidebar to the Agents editor.
  await page.evaluate(nonce => {
    document.body.replaceChildren()
    const frame = kind => {
      const element = document.createElement('iframe')
      element.name = kind
      element.src = `/?foxwarmEmbed=${kind}&foxwarmEmbedNonce=${nonce}`
      element.style.cssText = 'width:48vw;height:95vh;border:0'
      document.body.append(element)
      return element
    }
    const [sidebar, agents] = [frame('sidebar'), frame('agents')]
    window.addEventListener('message', event => {
      if (event.source !== sidebar.contentWindow || event.data.type !== 'open-agents') return
      const { agent, tab } = event.data
      agents.contentWindow.postMessage({ channel: 'foxwarm-webui-host', version: 1, nonce, type: 'show-agent', agent, tab }, location.origin)
    })
  }, nonce)
  const frame = async name => (await page.waitForSelector(`iframe[name="${name}"]`)).contentFrame()
  const [sidebar, agents] = [await frame('sidebar'), await frame('agents')]
  await agents.waitForSelector('[data-management-nav="agents"]')
  const create = async id => {
    await (await sidebar.waitForSelector('button[aria-haspopup="dialog"][aria-label="New session"]', { visible: true })).click()
    await (await sidebar.waitForSelector('[data-creation-new-agent]', { visible: true })).click()
    await (await sidebar.waitForSelector('[data-agent-template-blank]', { visible: true })).click()
    await sidebar.waitForSelector('[data-agent-id]')
    await sidebar.type('[data-agent-id]', id)
  }
  await create('embedded-custom')
  await chooseSelectOption(sidebar, PRESET, 'custom')
  await sidebar.click(`${dialog} button[type="submit"]`)
  await agents.waitForSelector('[data-architecture-agent-inspector-id="embedded-custom"] [data-agent-tab-panel="rules"]', { visible: true })

  await page.setRequestInterception(true)
  const intercept = async request => {
    if (request.method() !== 'POST' || !request.url().endsWith('/api/agents')) return void request.continue()
    // The Agent exists by the time a later step fails.
    assert.equal((await host.api('POST', '/api/agents', { agentId: 'embedded-half' })).status, 201)
    await request.respond({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'disk full', sessionId: null, agentCreated: true }) })
  }
  page.on('request', intercept)
  await create('embedded-half')
  await sidebar.click(`${dialog} button[type="submit"]`)
  await (await sidebar.waitForSelector('[data-agent-view-created]', { visible: true })).click()
  await agents.waitForSelector('[data-architecture-agent-inspector-id="embedded-half"] [data-agent-tab-panel="overview"]', { visible: true })
  page.off('request', intercept)
  await page.setRequestInterception(false)
  assert.deepEqual(errors, [])
})
