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
  await writeFile(join(shared, 'broken/template.json'), '{"permissions":"everything"}')
  await writeFile(join(shared, 'broken/en.md'), '---\nname: Broken\n---\n# Broken\n')
  await host.start()
  await host.save('default: local/model-a\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    models: [model-a]\n')
  await host.api('POST', '/api/webui/settings', { mode: 'full' })
  page = await host.openApp()
  await page.setViewport({ width: 1440, height: 900 })
})
after(() => host.cleanup())

test('a missing node is named and Add node opens Nodes', async () => {
  await choose('code-review')
  await visible('[data-agent-template-need="node"][data-ready="false"]')
  await press('[data-agent-template-need="node"] button')
  await visible('[data-node-onboarding-open]')
  assert.equal(await page.$('[data-agent-template-chooser]'), null)
})

test('a template fills in the form and Create makes the Agent, its timer and an unsent first message', async () => {
  await choose('docs-upkeep')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'docs')
  assert.equal(await page.$eval('[data-agent-template-timer]', input => input.checked), false)
  await visible('[data-permission-node-warning]')
  // A required answer is asked for before anything is created.
  await page.type('[data-agent-default-cwd]', '/srv/tidepool')
  await press('form[role="dialog"] button[type="submit"]')
  await visible('form[role="dialog"] [role="alert"]')
  await page.type('[data-agent-template-answer]', 'guide/ and README.md')
  assert.match(await page.$eval('[data-agent-template-memory]', input => input.value), /guide\/ and README\.md/)
  await press('[data-agent-template-timer]')
  await press('form[role="dialog"] button[type="submit"]')
  await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].some(editor => editor.getClientRects().length && editor.textContent.startsWith('Check the docs')))
  const agent = (await host.api('GET', '/api/agents')).body.agents.find(row => row.id === 'docs')
  assert.deepEqual(agent.rules, rules)
  assert.equal(agent.defaultCwd, '/srv/tidepool')
  assert.match(await readFile(join(host.data, 'agents/docs/memory/MEMORY.md'), 'utf8'), /^# Docs upkeep\n[\s\S]*guide\/ and README\.md/)
  const [timer] = await timers()
  assert.deepEqual([timer.sessionId, timer.cron, timer.paused], ['docs/main', '0 16 * * 5', false])
  assert.equal(((await host.api('GET', '/api/sessions/docs%2Fmain/history')).body.history || []).filter(row => row.role === 'user').length, 0, 'nothing is sent')
})

test('an unchecked schedule creates no timer, and a taken ID gets the next number', async () => {
  await choose('docs-upkeep')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'docs-2')
  // Back returns to the same template; nothing was filled in, so it doesn't ask.
  await press('[data-agent-template-back]')
  await visible('[data-agent-template-detail="docs-upkeep"]')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  await page.type('[data-agent-default-cwd]', '/srv/tidepool')
  await page.type('[data-agent-template-answer]', 'docs/')
  await press('form[role="dialog"] button[type="submit"]')
  await until(async () => (await host.api('GET', '/api/agents')).body.agents.some(row => row.id === 'docs-2'), 'docs-2')
  await until(async () => (await composer()).startsWith('Check the docs'), 'the first message')
  assert.equal((await timers()).length, 1)
})

test('an optional question left empty leaves no unfinished line', async () => {
  await choose('code-review')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  const memory = () => page.$eval('[data-agent-template-memory]', input => input.value)
  assert.doesNotMatch(await memory(), /special attention|\{\{/)
  await page.type('[data-agent-template-answer]', 'refunds')
  assert.match(await memory(), /^- Pay special attention to: refunds$/m)
  await page.keyboard.press('Escape')
  await press('[data-confirm-dialog-confirm]')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('a shared template is offered after the built-in ones, and a broken one says why', async () => {
  await choose('shared:topic-watch')
  assert.equal(await page.$$eval('[data-agent-template]', rows => rows.at(-1).dataset.agentTemplate), 'shared:topic-watch')
  assert.match(await page.$eval('[data-agent-template="shared:topic-watch"]', row => row.textContent), /Release watch/)
  assert.match(await page.$eval('[data-agent-template-invalid="broken"]', row => row.textContent), /permissions must be one of/)
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'topic-watch')
})
