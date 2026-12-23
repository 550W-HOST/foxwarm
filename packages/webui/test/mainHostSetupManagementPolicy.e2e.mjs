// The first-policy template of Setup > Authorization against a real Main server: it only drafts, it
// never replaces unsaved edits or a policy installed meanwhile, and the saved rules leave
// configuration changes to the chosen Agents, including for Agents created later.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import YAML from 'yaml'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { functionCall } from './ctlModelCalls.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const fixture = await createHostFixture('setup-management-policy')
const policyPath = join(fixture.data, 'state/tool-authorization.yaml')
const own = join(fixture.data, 'agents/main')
const peerToken = 'synthetic-management-policy-peer'
const exists = file => access(file).then(() => true, () => false)
const textOf = item => (item.content || []).map(part => part.text || '').join('')
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const scripts = new Map(), failures = []
const provider = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const key = [...body.input.filter(item => item.role === 'user').map(textOf).join('\n').matchAll(/POLICY-TASK:([a-z0-9-]+)/g)].at(-1)?.[1]
    const calls = scripts.get(key) || []
    const answered = calls.every(call => body.input.some(item => item.type === 'function_call_output' && item.call_id === call.call_id))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'policy-' + Date.now(), output: answered ? final('DONE-' + key) : calls, usage: { input_tokens: 40, output_tokens: 5 } } }) + '\n\n')
  } catch (error) { failures.push(String(error.stack || error)); if (!response.headersSent) response.writeHead(500); response.end() }
})
provider.listen(0, '127.0.0.1'); await once(provider, 'listening')

const history = async id => (await fixture.api('GET', '/api/sessions/' + encodeURIComponent(id) + '/history')).body
async function run(id, key, call) {
  scripts.set(key, [call])
  assert.equal((await fixture.api('POST', '/api/sessions/' + encodeURIComponent(id) + '/message', { text: 'POLICY-TASK:' + key })).status, 202)
  await until(async () => (await history(id)).messages.some(row => row.parts?.some(part => part.text === 'DONE-' + key)), key + ' final')
  await until(async () => !(await history(id)).session.busy, key + ' idle')
  return (await history(id)).messages.flatMap(row => row.parts || []).find(part => part.functionResponse?.tool_use_id === call.call_id)?.functionResponse.response
}
async function addAgent(agentId, displayName) {
  const created = await fixture.api('POST', '/api/agents', { agentId, ...(displayName ? { displayName } : {}) })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  return addSession(agentId)
}
async function addSession(agentId) {
  const session = await fixture.api('POST', '/api/sessions', { agentId, sessionId: 'probe' })
  assert.equal(session.status, 200, JSON.stringify(session.body))
  return session.body.sessionId
}

const shots = screenshotDir(import.meta.url)
const editorBox = '[aria-label="Tool authorization YAML editor"]'
const editor = editorBox + ' [role="textbox"]'
const open = '[data-authorization-management]'
const dialog = '[data-management-agents-dialog]'
const submit = dialog + ' [data-form-dialog-submit]'
let page, client
const capture = async name => { if (shots) await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) }
const readEditor = () => page.$$eval(editorBox + ' .cm-line', lines => lines.map(line => line.textContent).join('\n').replaceAll('\u00a0', ' '))
const enabled = (selector, value = true) => page.waitForFunction((target, expected) => { const node = document.querySelector(target); return !!node && !node.disabled === expected }, {}, selector, value)
const help = () => page.$eval('[data-authorization-management-help]', node => node.textContent)
async function toggle(...agents) {
  await page.click('[data-management-agents] button:not([data-multi-select-remove])')
  for (const agent of agents) { await page.waitForSelector(`[data-multi-select-option="${agent}"]`, { visible: true }); await page.click(`[data-multi-select-option="${agent}"]`) }
}
async function closeList() {
  if (await page.$('[data-multi-select-done]')) await page.click('[data-multi-select-done]')
  else await page.keyboard.press('Escape')
  await page.waitForSelector('[data-multi-select-option]', { hidden: true })
}

try {
  await writeFile(join(fixture.data, 'state/config.yaml'), `bot:\n  httpPort: ${fixture.port}\naccess:\n  identities:\n    peer:\n      token: ${peerToken}\n      surfaces:\n        mcp: {}\n`)
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:' + provider.address().port, apiKey: 'synthetic-management-policy', models: ['wire'] } } }))
  await fixture.start()
  const main = await addSession('main'), ops = await addAgent('ops', 'Operations'), worker = await addAgent('worker')
  await addAgent('ops-b', 'Operations')

  page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  await page.evaluate(() => { location.hash = 'setup' })
  await chooseManagementSection(page, 'authorization')
  await page.waitForSelector(editor, { visible: true })
  await enabled(open)
  const starter = await readEditor()
  await capture('first-setup')

  // Unsaved edits are never replaced: the template waits until they are cancelled.
  await page.focus(editor)
  await page.keyboard.type('# mine\n')
  await enabled(open, false)
  assert.match(await help(), /cancel your unsaved edits/)
  await capture('unsaved-edits')
  await page.click('#setup-panel-authorization [data-save-bar-cancel]')
  await enabled(open)
  assert.equal(await readEditor(), starter)

  // Closing the dialog changes nothing, and a draft needs at least one Agent.
  await page.click(open)
  await page.waitForSelector(dialog, { visible: true })
  await enabled('[data-management-agents] button')
  await enabled(submit, false)
  await capture('dialog-empty')
  await page.click(dialog + ' .fw-button:not([data-form-dialog-submit])')
  await page.waitForSelector(dialog, { hidden: true })
  assert.equal(await readEditor(), starter)

  // An Agent deleted after it was drafted is no longer chosen, so it can't be the only one.
  assert.equal((await fixture.api('POST', '/api/agents', { agentId: 'gone' })).status, 201)
  await page.click(open)
  await enabled('[data-management-agents] button')
  await toggle('gone'); await closeList()
  await page.click(submit)
  await until(async () => (await readEditor()).includes('agent: ["gone"]'), 'draft of a deleted Agent')
  const removed = await fixture.api('DELETE', '/api/agents/gone', { confirmAgentId: 'gone' })
  assert.equal(removed.status, 200, JSON.stringify(removed.body))
  await page.click(open)
  await enabled('[data-management-agents] button')
  assert.equal(await page.$('[data-multi-select-chip]'), null)
  await enabled(submit, false)
  await capture('dialog-deleted')

  // Agents with the same display name are told apart by ID, also by the remove buttons.
  await toggle('ops', 'ops-b'); await closeList()
  const chips = () => page.$$eval('[data-multi-select-chip]', nodes => nodes.map(node => [node.textContent, node.querySelector('button').getAttribute('aria-label')]))
  assert.deepEqual(await chips(), [['Operations (ops)', 'Remove Operations (ops)'], ['Operations (ops-b)', 'Remove Operations (ops-b)']])
  await capture('dialog-same-name')
  await page.click('[aria-label="Remove Operations (ops-b)"]')
  assert.deepEqual((await chips()).map(([label]) => label), ['Operations (ops)'])
  await page.click(dialog + ' .fw-button:not([data-form-dialog-submit])')
  await page.waitForSelector(dialog, { hidden: true })
  await page.click('#setup-panel-authorization [data-save-bar-cancel]')
  await enabled(open)

  // The draft is ordinary YAML; choosing again replaces only the untouched draft.
  await page.click(open)
  await enabled('[data-management-agents] button')
  await toggle('worker'); await closeList()
  await page.click(submit)
  await until(async () => (await readEditor()).includes('agent: ["worker"]'), 'first draft')
  await page.click(open)
  await page.waitForSelector('[data-multi-select-chip="worker"]')
  await enabled('[data-management-agents] button')
  await toggle('worker', 'main', 'ops')
  await capture('dialog-list')
  await closeList()
  await capture('dialog-chosen')
  await page.click(submit)
  await until(async () => (await readEditor()).includes('agent: ["main", "ops"]'), 'second draft')
  assert.match(await help(), /Review the draft/)
  await capture('draft')
  const draft = await readEditor()
  assert.equal(await exists(policyPath), false, 'a draft installs nothing')
  const parsed = await fixture.api('POST', '/api/setup/authorization/preview', { yaml: draft })
  assert.equal(parsed.status, 200, JSON.stringify(parsed.body))
  assert.equal(parsed.body.defaultAction, 'allow')
  assert.deepEqual(parsed.body.expandedRules.map(rule => [rule.id, rule.action]), [['management-agents-config', 'allow'], ['deny-config-write', 'deny']])

  // A policy installed while the draft is open wins; saving the draft is refused.
  const other = 'version: 1\n# installed meanwhile\n'
  assert.equal((await fixture.api('POST', '/api/setup/authorization', { yaml: other, revision: 'absent' })).status, 200)
  await page.click('#setup-panel-authorization [data-save-bar-save]')
  await page.waitForSelector('[data-authorization-reload]')
  assert.equal(await readFile(policyPath, 'utf8'), other)
  await page.click('[data-authorization-reload]')
  await page.waitForSelector(open, { hidden: true })
  assert.match(await readEditor(), /installed meanwhile/)

  // With a policy in place the template isn't offered. Install the draft and use it.
  const current = (await fixture.api('GET', '/api/setup/authorization')).body
  assert.equal((await fixture.api('POST', '/api/setup/authorization', { yaml: draft, revision: current.revision })).status, 200)
  const candidates = { config: 'state/config.yaml', models: 'state/models.yaml', 'tool-rules': 'state/tool-authorization.yaml' }
  const write = async (session, target, key) => {
    const file = join(own, 'candidate-' + target + '.yaml')
    await writeFile(file, await readFile(join(fixture.data, candidates[target])))
    return run(session, key, functionCall(key, 'set_config', { target, filePath: file }))
  }
  const later = await addAgent('later')
  const made = await run(main, 'create-child', functionCall('create-child', 'create_agent', { agentName: 'child', createMainSession: false }))
  assert.equal(made.error, undefined, JSON.stringify(made))
  const child = await addSession('child')
  for (const target of Object.keys(candidates)) {
    for (const [name, session] of Object.entries({ main, ops })) {
      const result = await write(session, target, `${name}-${target}`)
      assert.equal(result.error, undefined, `${name} ${target}: ${JSON.stringify(result)}`)
    }
    for (const [name, session] of Object.entries({ worker, later, child })) {
      const result = await write(session, target, `${name}-${target}`)
      assert.equal(result.code, 'tool_authorization_denied', `${name} ${target}: ${JSON.stringify(result)}`)
    }
  }

  // Nothing else is decided by the template, including an Agent's own and its descendants' rules.
  const probes = [worker, later, child].flatMap(sessionId => [
    { sessionId, toolId: 'builtin:set_agent_rules', args: { agentName: sessionId.split('/')[0], rules: [] } },
    { sessionId, toolId: 'node:master/exec', args: { command: 'pwd' } },
  ])
  const explained = await run(main, 'explain', functionCall('explain', 'explain_tool_authorization', { probes, compact: true }))
  assert.deepEqual(explained.probes?.map(row => row.decision), probes.map(() => 'allow'), JSON.stringify(explained))

  // Connected clients stay denied by default, for configuration and everything else.
  client = new Client({ name: 'management-policy-peer', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(fixture.origin + '/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + peerToken } } }))
  for (const [toolId, args] of [['builtin:set_config', { target: 'models', filePath: join(own, 'candidate-models.yaml') }], ['node:master/read', { filePath: join(own, 'candidate-models.yaml') }]]) {
    const result = await client.callTool({ name: 'foxwarm_call', arguments: { toolId, args } })
    assert.equal(result.isError, true, toolId + ' ' + JSON.stringify(result))
  }

  // Agents › Rules names everyone who can change a layer.
  await chooseManagementSection(page, 'agents')
  await page.waitForSelector('[data-agent-tab="rules"]', { visible: true })
  await page.waitForSelector('[data-architecture-agent-id="child"]')
  await page.click('[data-architecture-agent-id="child"]')
  await page.waitForSelector('[data-architecture-agent-inspector-id="child"]')
  await page.click('[data-agent-tab="rules"]')
  const agents = await catalog('systemAgents', 'en')
  await page.waitForSelector('[data-rule-management]')
  assert.equal(await page.$eval('[data-rule-management]', node => node.textContent), agents.text('systemAgents.rules.management'))
  assert.match(await page.$eval('[data-rule-layer="own"]', node => node.innerText), /Sessions of main can change these rules/)
  await capture('agent-rules')
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page)
  await chooseManagementSection(page, 'agents')
  await page.waitForSelector('[data-architecture-agent-id="child"]')
  await page.click('[data-architecture-agent-id="child"]')
  await page.click('[data-agent-tab="rules"]')
  await page.waitForSelector('[data-rule-layer="own"]')
  await capture('agent-rules-zh')

  // Chinese, dark, on a phone: the whole flow through Save, which installs the policy.
  await fixture.stop()
  await rm(policyPath)
  await fixture.start()
  const zh = await catalog('toolAuthorization', 'zh-CN')
  await page.evaluate(() => { localStorage.setItem('foxwarm_locale_v1', 'zh-CN'); location.hash = 'tab/manage:authorization' })
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page)
  await chooseManagementSection(page, 'authorization')
  await enabled(open)
  assert.equal(await page.$eval(open, node => node.textContent), zh.text('toolAuthorization.management.open'))
  await capture('phone-zh-first-setup')
  await page.click(open)
  await enabled('[data-management-agents] button')
  await toggle('main'); await closeList()
  await capture('phone-zh-dialog')
  await page.click(submit)
  await page.waitForFunction(() => document.querySelector('#setup-panel-authorization .cm-content')?.textContent.includes('management-agents-config'))
  await capture('phone-zh-draft')
  assert.equal(await exists(policyPath), false)
  await page.click('#setup-panel-authorization [data-save-bar-save]')
  await page.waitForSelector('#setup-panel-authorization [data-save-feedback="authorization"][role="status"]')
  assert.deepEqual(YAML.parse(await readFile(policyPath, 'utf8')).rules[0].agent, ['main'])
  await page.waitForSelector(open, { hidden: true })
  await capture('phone-zh-saved')

  assert.deepEqual(failures, [])
} catch (error) {
  await capture('failure').catch(() => {})
  throw error
} finally {
  await client?.close().catch(() => {})
  await fixture.cleanup()
  provider.closeAllConnections(); await new Promise(done => provider.close(done))
}
