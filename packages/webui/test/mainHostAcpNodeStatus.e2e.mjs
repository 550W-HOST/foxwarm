import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
import { functionCall } from './ctlModelCalls.mjs'
import { createHostFixture, until } from './mainHostFixture.mjs'

// An editor's project is a Node of its own Sessions only, outside the page directory. The
// workbench must report it as the Session's choices do, through the real stdio bridge.
const f = await createHostFixture('acp-node-status')
const cwd = join(f.root, 'project'), token = 'synthetic-editor-access'
const shots = process.env.FOXWARM_E2E_SCREENSHOT_DIR
const turns = []
const model = createServer(async (req, res) => {
  for await (const part of req) void part
  const output = turns.shift() ?? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Project read.' }] }]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 30, output_tokens: 12 } } }) + '\n\n')
})
let bridge
const messages = []
const cli = args => {
  const native = process.env.FOXWARM_CLI_EXECUTABLE
  const child = spawn(native || join(process.env.DOTNET_ROOT, 'dotnet'), [
    ...native ? [] : [resolve('dotnet/Foxwarm.CliNode/bin/Debug/net10.0/Foxwarm.CliNode.dll')], 'acp', ...args,
  ], { cwd, env: { ...testEnvironment.isolatedApplicationEnv(f.data), HOME: f.root, USERPROFILE: f.root, LOCALAPPDATA: f.root, XDG_DATA_HOME: f.root } })
  createInterface({ input: child.stdout }).on('line', line => messages.push(JSON.parse(line)))
  child.stderr.resume()
  return child
}
let next = 0
const rpc = (method, params) => {
  const id = ++next
  bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return until(() => messages.find(frame => frame.id === id), method)
}

try {
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  await mkdir(cwd)
  await writeFile(f.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await writeFile(join(f.data, 'state/config.yaml'), JSON.stringify({
    bot: { httpHost: '127.0.0.1', httpPort: f.port }, vector: false, sessionAutoTitle: false,
    access: { identities: { editor: { token, surfaces: { acp: { grantId: 'device', agents: ['main'] } } } } },
  }))
  await f.start()
  const login = cli(['login', '--url', f.origin]); login.stdin.end(token + '\n')
  assert.equal((await once(login, 'exit'))[0], 0)
  bridge = cli([])
  await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
  const { sessionId: project } = (await rpc('session/new', { cwd, mcpServers: [] })).result
  turns.push([functionCall('pwd', 'call_tool', { toolId: 'node:current/get_default_cwd', args: {} })])
  assert.equal((await rpc('session/prompt', { sessionId: project, prompt: [{ type: 'text', text: 'Where is this project?' }] })).result.stopReason, 'end_turn')
  const node = 'acp-workspace/' + project
  const session = (await f.api('GET', '/api/sessions')).body.sessions.find(row => row.currentNode === node)
  assert(session, 'bound Session in WebUI')

  const page = await f.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'en'))
  const chat = `[data-chat-session-id="${session.id}"]`
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), session.id)
  const chip = `${chat} [data-session-header-node="${node}"]`
  const picker = '.foxwarm-node-picker-trigger'
  await page.waitForSelector(chip, { visible: true })
  await page.waitForSelector(picker, { visible: true })
  // Both the page directory and the Session's own choices have answered once this settles.
  await page.waitForNetworkIdle({ idleTime: 1000 })
  const header = () => page.$eval(chip, element => ({ status: element.dataset.nodeStatus ?? null, text: element.innerText, tag: element.tagName }))
  const shot = async name => { if (shots) await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) }
  await shot('connected')
  assert.deepEqual(await header(), { status: null, text: node, tag: 'SPAN' })
  assert.doesNotMatch(await page.$eval(picker, element => element.getAttribute('aria-label')), /Unavailable/)

  // The sidebar's Nodes menu and Management don't report the project as a missing Node either.
  await page.click('[data-sidebar-nav="nodes"]')
  await page.waitForSelector('[data-nodes-popover] [data-nodes-row="master"]', { visible: true })
  assert.equal(await page.$(`[data-nodes-row="${node}"]`), null)
  await page.keyboard.press('Escape')
  // An installation without the ACP endpoint still has its normal Nodes page.
  await page.setRequestInterception(true)
  const unavailable = request => request.url().endsWith('/api/acp/editors')
    ? request.respond({ status: 404 }) : request.continue()
  page.on('request', unavailable)
  const hidden = page.waitForResponse(response => response.url().endsWith('/api/acp/editors'))
  await page.evaluate(() => { location.hash = '#nodes' })
  assert.equal((await hidden).status(), 404)
  await page.waitForSelector('[data-management-section-content="nodes"]', { visible: true })
  await page.waitForNetworkIdle({ idleTime: 1000 })
  assert.equal(await page.$('[data-system-node-missing]'), null)
  assert.equal(await page.$('[data-acp-editors], [data-acp-editors-load-failed]'), null)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), session.id)
  await page.waitForSelector(chip, { visible: true })
  // The page is already open and empty when a CLI starts pairing. Use the Nodes
  // directory's normal visibility refresh without navigating away or reloading.
  let pending = []
  const pairing = request => request.url().endsWith('/api/acp/editors')
    ? request.respond({ contentType: 'application/json', body: JSON.stringify({ pending, editors: [], agents: ['main'] }) }) : request.continue()
  page.off('request', unavailable)
  page.on('request', pairing)
  const empty = page.waitForResponse(response => response.url().endsWith('/api/acp/editors'))
  await page.evaluate(() => { location.hash = '#nodes' })
  await empty
  await page.waitForNetworkIdle({ idleTime: 500 })
  assert.equal(await page.$('[data-acp-editors], [data-acp-editors-load-failed]'), null)
  pending = [{ id: 'new', device: 'Editor', code: '004321' }]
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.waitForSelector('[data-acp-pending-code="new"]', { visible: true })
  page.off('request', pairing)
  await page.setRequestInterception(false)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), session.id)
  await page.waitForSelector(chip, { visible: true })

  const exited = once(bridge, 'exit')
  bridge.stdin.end()
  await exited
  // The Session's choices are read again with the page directory, every 30 seconds.
  await page.waitForSelector(`${chip}[data-node-status="problem"]`, { visible: true, timeout: 45000 })
  assert.equal((await header()).text.replace(/\s+/g, ' '), `${node} Unavailable`)
  assert.match(await page.$eval(picker, element => element.getAttribute('aria-label')), /Unavailable/)
  await shot('disconnected')
  console.log('Editor project Node status: connected and disconnected passed')
} catch (error) {
  console.error(f.output, messages.slice(-4))
  throw error
} finally {
  bridge?.kill()
  model.close(); model.closeAllConnections()
  await f.cleanup()
}
