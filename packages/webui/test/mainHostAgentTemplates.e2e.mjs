// New agent from a purpose template with an owned Main: what is missing is named with a way to set
// it up, the form is filled in from the template, and Create makes the Agent with the template's
// memory and permissions, its timer only when chosen, and leaves the first message unsent.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'

const host = await createHostFixture('agent-templates')
const rules = JSON.parse(await readFile(new URL('../../../skills/agent-management/references/memory-templates/restricted-worker.rules.json', import.meta.url), 'utf8'))
let page

const visible = selector => page.waitForSelector(selector, { visible: true })
const press = async selector => { await visible(selector); await page.focus(selector); await page.click(selector) }
const timers = async () => (await host.api('GET', '/api/timers')).body.timers
const composer = () => page.evaluate(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].find(editor => editor.getClientRects().length)?.textContent || '')

async function choose(template) {
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await press('[data-management-actions] button[aria-haspopup="dialog"]')
  await press(`[data-agent-template="${template}"]`)
  await visible(`[data-agent-template-detail="${template}"]`)
}

before(async () => {
  // The installation's own templates: one like a built-in one, one that can't be read.
  const shared = join(host.data, 'agents/@skills/agent-templates')
  await mkdir(join(shared, 'broken'), { recursive: true })
  await cp(new URL('../../../skills/agent-management/references/agent-templates/topic-watch', import.meta.url), join(shared, 'topic-watch'), { recursive: true })
  await writeFile(join(shared, 'topic-watch/en.md'), (await readFile(join(shared, 'topic-watch/en.md'), 'utf8')).replace(/^name: .*$/m, 'name: Release watch'))
  await writeFile(join(shared, 'topic-watch/template.json'), (await readFile(join(shared, 'topic-watch/template.json'), 'utf8')).replace('"newspaper"', '"git-pull-request"'))
  await writeFile(join(shared, 'broken/template.json'), '{"permissions":"everything"}')
  await writeFile(join(shared, 'broken/en.md'), '---\nname: Broken\n---\n# Broken\n')
  await mkdir(join(shared, 'schedule'))
  for (const name of ['template.json', 'en.md']) await writeFile(join(shared, 'schedule', name), (await readFile(join(shared, 'topic-watch', name), 'utf8')).replace('30 8 * * 1-5', 'weekdays'))
  await host.start()
  await host.save('default: local/model-a\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    models: [model-a]\n')
  await host.api('POST', '/api/webui/settings', { mode: 'full' })
  page = await host.openApp()
  await page.setViewport({ width: 1440, height: 900 })
})
after(() => host.cleanup())

test('Project lead comes first and creates an Agent without rules, needs or a directory', async () => {
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await press('[data-management-actions] button[aria-haspopup="dialog"]')
  // Shown without choosing anything.
  await visible('[data-agent-template-detail="project-lead"]')
  assert.equal(await page.$eval('[data-agent-template]', row => row.dataset.agentTemplate), 'project-lead')
  assert.equal(await page.$('[data-agent-template-detail] [data-agent-template-need]'), null)
  assert.match(await page.$eval('[data-agent-template-detail]', detail => detail.textContent), /Permissions: No extra limits/)
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.match(await page.$eval('label:has([data-agent-default-cwd])', label => label.textContent), /Project directory \(optional\)/)
  assert.equal(await page.$('[data-permission-node-warning]'), null)
  await page.type('[data-agent-template-answer]', 'A recipe site')
  await press('form[role="dialog"] button[type="submit"]')
  await until(async () => (await composer()).startsWith('Look through the project directory'), 'the first message')
  const agent = (await host.api('GET', '/api/agents')).body.agents.find(row => row.id === 'project-lead')
  assert.deepEqual([agent.rules ?? [], agent.defaultCwd ?? null, agent.defaultNode ?? null], [[], null, null])
  assert.match(await readFile(join(host.data, 'agents/project-lead/memory/MEMORY.md'), 'utf8'), /^# Project lead\n[\s\S]*Project: A recipe site/)
})

test('a missing node is named and Add node opens Nodes', async () => {
  await choose('weekly-check')
  await visible('[data-agent-template-need="node"][data-ready="false"]')
  await press('[data-agent-template-need="node"] button')
  await visible('[data-node-onboarding-open]')
  assert.equal(await page.$('[data-agent-template-chooser]'), null)
})

test('a template fills in the form and Create makes the Agent, its timer and an unsent first message', async () => {
  await choose('weekly-check')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'weekly-check')
  assert.equal(await page.$eval('[data-agent-template-timer]', input => input.checked), false)
  await visible('[data-permission-node-warning]')
  // What the timer will do is shown before it is turned on.
  assert.match(await page.$eval('[data-agent-template-timer-message]', message => message.textContent), /compare with the previous result/)
  await page.type('[data-agent-default-cwd]', '/srv/tidepool')
  await page.type('[data-agent-template-answer]', 'nginx must be running')
  assert.match(await page.$eval('[data-agent-template-memory]', input => input.value), /nginx must be running/)
  await press('[data-agent-template-timer]')
  await press('form[role="dialog"] button[type="submit"]')
  await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].some(editor => editor.getClientRects().length && editor.textContent.startsWith('Check this machine')))
  const agent = (await host.api('GET', '/api/agents')).body.agents.find(row => row.id === 'weekly-check')
  assert.deepEqual(agent.rules, rules)
  assert.equal(agent.defaultCwd, '/srv/tidepool')
  assert.match(await readFile(join(host.data, 'agents/weekly-check/memory/MEMORY.md'), 'utf8'), /^# Weekly check\n[\s\S]*nginx must be running/)
  const [timer] = await timers()
  assert.deepEqual([timer.sessionId, timer.cron, timer.paused], ['weekly-check/main', '0 9 * * 1', false])
  assert.equal(((await host.api('GET', '/api/sessions/weekly-check%2Fmain/history')).body.history || []).filter(row => row.role === 'user').length, 0, 'nothing is sent')
})

test('an unchecked schedule creates no timer, and a taken ID gets the next number', async () => {
  await choose('weekly-check')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'weekly-check-2')
  // Back returns to the same template; nothing was filled in, so it doesn't ask.
  await press('[data-agent-template-back]')
  await visible('[data-agent-template-detail="weekly-check"]')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  await press('form[role="dialog"] button[type="submit"]')
  await until(async () => (await host.api('GET', '/api/agents')).body.agents.some(row => row.id === 'weekly-check-2'), 'weekly-check-2')
  await until(async () => (await composer()).startsWith('Check this machine'), 'the first message')
  assert.equal((await timers()).length, 1)
})

test('focus stays in the field being typed in when the form has just opened', async () => {
  // The form focuses Agent ID on a timer, which a busy page runs late.
  await page.evaluate(() => { const real = window.setTimeout; window.restoreTimeout = () => { window.setTimeout = real }; window.setTimeout = (run, delay, ...rest) => real(run, delay || 300, ...rest) })
  await choose('project-lead')
  await page.evaluate(() => {
    const seen = new MutationObserver(() => { const field = document.querySelector('[data-agent-default-cwd]'); if (field) { seen.disconnect(); field.focus() } })
    seen.observe(document.body, { childList: true, subtree: true })
  })
  await press('[data-agent-template-use]')
  await visible('[data-agent-default-cwd]')
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(await page.evaluate(() => document.activeElement.hasAttribute('data-agent-default-cwd')), true)
  await page.evaluate(() => window.restoreTimeout())
  await page.keyboard.press('Escape')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('templates that cannot be loaded say so and can be retried', async () => {
  await page.evaluate(() => { const real = window.fetch; window.fetch = (url, init) => { if (!String(url).includes('/agent-templates')) return real(url, init); window.fetch = real; return Promise.resolve(new Response('{"error":"Templates are unavailable."}', { status: 500 })) } })
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await press('[data-management-actions] button[aria-haspopup="dialog"]')
  await visible('[data-setup-load-error]')
  await visible('[data-agent-template-blank]')
  await press('[data-setup-load-retry]')
  await visible('[data-agent-template="project-lead"]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-agent-template-chooser]', { hidden: true })
})

test('an optional question left empty leaves no unfinished line', async () => {
  await choose('weekly-check')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  const memory = () => page.$eval('[data-agent-template-memory]', input => input.value)
  assert.doesNotMatch(await memory(), /^- Also|\{\{/m)
  await page.type('[data-agent-template-answer]', 'certificates')
  assert.match(await memory(), /^- Also: certificates$/m)
  await page.keyboard.press('Escape')
  await press('[data-confirm-dialog-confirm]')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('the question goes away once it no longer changes the memory', async () => {
  await choose('channel-assistant')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  // A required answer is asked for before anything is created.
  await page.type('[data-agent-default-cwd]', '/srv/tidepool')
  await press('form[role="dialog"] button[type="submit"]')
  assert.match(await page.$eval('form[role="dialog"] [role="alert"]', alert => alert.textContent), /What it helps with/)
  await page.$eval('[data-agent-default-cwd]', input => input.select())
  await page.keyboard.press('Backspace')
  await press('[data-agent-memory-choice="copy"]')
  await page.waitForSelector('[data-agent-template-answer]', { hidden: true })
  await press('[data-agent-memory-choice="template"]')
  await visible('[data-agent-template-answer]')
  await page.type('[data-agent-template-memory]', '- Extra')
  await page.waitForSelector('[data-agent-template-answer]', { hidden: true })
  // Nor is an answer asked for: only the directory is still missing.
  await press('form[role="dialog"] button[type="submit"]')
  assert.match(await page.$eval('form[role="dialog"] [role="alert"]', alert => alert.textContent), /Reference files/)
  await page.keyboard.press('Escape')
  await press('[data-confirm-dialog-confirm]')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('web search follows the default model, not its provider', async () => {
  const search = () => page.$eval('[data-agent-template-need="webSearchModel"]', need => need.dataset.ready)
  const configure = model => host.save(`default: local/model-a\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    webSearch: true\n    models: [${model}]\n`)
  for (const [model, ready] of [['model-a', 'true'], ['{ id: model-a, webSearch: false }', 'false']]) {
    await configure(model)
    await choose('topic-watch')
    await visible('[data-agent-template-need="webSearchModel"][data-ready]')
    assert.equal(await search(), ready, model)
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-agent-template-chooser]', { hidden: true })
  }
})

test('without master and without any node, a node is named as missing', async () => {
  const other = await page.browser().newPage()
  await other.setViewport({ width: 1440, height: 900 })
  await other.setRequestInterception(true)
  other.on('request', request => new URL(request.url()).pathname === '/api/nodes' && request.method() === 'GET'
    ? request.respond({ contentType: 'application/json', body: JSON.stringify({ nodes: [], masterNode: false }) }) : request.continue())
  await other.goto(host.origin)
  await other.waitForSelector('[data-sidebar-nav="management"]', { visible: true })
  const main = page
  page = other
  try {
    await choose('weekly-check')
    await visible('[data-agent-template-need="node"][data-ready="false"] button')
  } finally { page = main; await other.close() }
})

test('a shared template is offered after the built-in ones, and a broken one says why', async () => {
  await choose('shared:topic-watch')
  assert.equal(await page.$$eval('[data-agent-template]', rows => rows.at(-1).dataset.agentTemplate), 'shared:topic-watch')
  assert.match(await page.$eval('[data-agent-template="shared:topic-watch"]', row => row.textContent), /Release watch/)
  assert.ok(await page.$('[data-agent-template="shared:topic-watch"] .lucide-git-pull-request'))
  assert.match(await page.$eval('[data-agent-template-invalid="broken"]', row => row.textContent), /permissions in template\.json must be one of/)
  assert.match(await page.$eval('[data-agent-template-invalid="schedule"]', row => row.textContent), /timer\.cron in template\.json isn’t a valid schedule: weekdays/)
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'topic-watch')
})
