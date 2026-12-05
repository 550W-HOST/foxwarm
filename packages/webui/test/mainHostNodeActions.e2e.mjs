// Production System Nodes with administrator HTTP, official clients and disposable state.
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
testEnvironment.initializeTestEnvironment()
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'

const options = {}
const fixture = await createHostFixture('node-actions', options)
const prefix = '/node-actions-proof', host = fixture.origin + prefix
options.publicRoot = host
const target = join(fixture.root, 'provider'); await mkdir(target)
await writeFile(join(fixture.data, 'state/config.yaml'), JSON.stringify({ url: host, bot: { httpPort: fixture.port, enableTrigger: false }, vector: false,
  nodeProviders: { fixture: { type: 'executable', command: 'python3', args: [resolve('dotnet/Foxwarm.Tests/Tools/Fixtures/node-provider.py'), target], timeoutSeconds: 3 } } }))
await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    models: [wire]\n')
const api = (method, path, body) => fixture.api(method, prefix + path, body)
const nodes = async () => (await api('GET', '/api/nodes')).body.nodes
const clients = [], requests = [], errors = []
let page, holdReissue = false, held
const RECONNECT = 'section[aria-labelledby="node-onboarding-title"]'
async function screenshot(name) {
  if (!process.env.FOXWARM_E2E_SCREENSHOT_DIR) return
  await mkdir(process.env.FOXWARM_E2E_SCREENSHOT_DIR, { recursive: true })
  await (await page.$(RECONNECT)).screenshot({ path: join(process.env.FOXWARM_E2E_SCREENSHOT_DIR, name), captureBeyondViewport: false })
}
async function click(text, selector = RECONNECT) {
  await page.waitForFunction((text, selector) => [...document.querySelectorAll(`${selector} button`)].some(button => (button.textContent.trim() === text || button.getAttribute('aria-label') === text) && !button.disabled), {}, text, selector)
  const button = await page.evaluateHandle((text, selector) => [...document.querySelectorAll(`${selector} button`)].find(button => (button.textContent.trim() === text || button.getAttribute('aria-label') === text) && !button.disabled), text, selector)
  await button.asElement().click(); await button.dispose()
}
async function open(id, action = 'Reconnect…') {
  await page.click(`[data-system-node-id="${id}"] [data-node-menu]`)
  const item = await page.waitForSelector(`::-p-xpath(//*[@role="menuitem"][normalize-space(.)="${action}"])`)
  await item.click(); await item.dispose()
  if (action === 'Delete') await page.waitForFunction(() => document.querySelector('[data-node-actions]')?.open && !document.querySelector('[data-node-actions] [role="status"]'))
  else await page.waitForSelector(`${RECONNECT} [data-node-reconnect], ${RECONNECT} [data-node-reconnect-unsupported]`)
}
async function close() { await click('Close Reconnect'); await page.waitForSelector(RECONNECT, { hidden: true }) }
async function pressed(platform, method) {
  await page.waitForSelector(`${RECONNECT} [data-node-platform="${platform}"][aria-pressed="true"]`)
  await page.waitForSelector(`${RECONNECT} [data-node-method="${method}"][aria-pressed="true"]`)
}
const checkbox = label => page.evaluate((selector, label) => [...document.querySelectorAll(`${selector} label`)].find(element => element.textContent.trim() === label)?.querySelector('input').checked, RECONNECT, label)
async function replace(label, value) {
  await page.$eval(`${RECONNECT} input[aria-label="${label}"]`, input => { input.focus(); input.select() })
  await page.keyboard.type(value)
}
async function create(id, parentNode) { const result = await api('POST', '/api/nodes/onboarding/create', { nodeId: id, baseUrl: host, parentNode }); assert.equal(result.status, 200); return result.body.authToken }
async function client(id, auth, native, method = 'bareMetalBackground', directory) {
  const root = join(fixture.root, id + (directory ? '-client' : '')); await mkdir(root)
  const command = native ? join(process.env.DOTNET_ROOT, 'dotnet') : process.execPath
  const entry = resolve(native ? 'dotnet/Foxwarm.CliNode/bin/Debug/net10.0/Foxwarm.CliNode.dll' : 'packages/cli-node/dist/client.js')
  const child = spawn(command, [entry, '--host', host, '--id', id, '--auth-token', auth, '--credentials-file', join(root, 'credentials.json'), '--no-local-trigger'], {
    cwd: root, env: { ...testEnvironment.isolatedApplicationEnv(root), FOXWARM_NODE_LAUNCH_METHOD: method, FOXWARM_NODE_LAUNCH_DIR: directory || root }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.output = ''; child.stdout.on('data', bytes => { child.output += bytes }); child.stderr.on('data', bytes => { child.output += bytes }); clients.push(child)
  await until(async () => { if (child.exitCode !== null) throw new Error(child.output); return (await nodes()).find(node => node.id === id && node.online && node.launchInfo?.method === method && node.launchInfo?.installDir === (directory || root)) }, id + ' reports launch facts')
  return root
}
const sockets = []
// The Foxwarm Node desktop app is an ordinary WebSocket Node that reports launch method `app`.
async function appNode(id, auth) {
  const socket = new WebSocket(host.replace(/^http/, 'ws') + '/node_ws?id=' + encodeURIComponent(id) + '&auth=' + auth); sockets.push(socket)
  const closed = new Promise(resolve => socket.addEventListener('close', resolve))
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject) })
  socket.send(JSON.stringify({ type: 'node_register', nodeType: 'cli-node', capabilities: { tools: [] }, launchInfo: { method: 'app', platform: 'win32', version: '0.9.8' } }))
  await until(async () => (await nodes()).find(node => node.id === id && node.online && node.launch?.method === 'app'), id + ' reports the app launch method')
  return { socket, closed }
}
try {
  await fixture.start()
  await api('POST', '/api/sessions', { agentId: 'main', sessionId: 'node-actions' })
  const oldToken = await create('saved-cli'), shellToken = await create('shell'), nativeToken = await create('native-cli')
  await create('parent'); await create('child', 'parent'); await create('offline')
  const installDir = await client('saved-cli', oldToken, false)
  await client('native-cli', nativeToken, true)
  const shell = await fetch(host + '/node/shell/register', { method: 'POST', headers: { authorization: 'Bearer ' + shellToken, 'X-Foxwarm-Node': 'shell', 'X-Foxwarm-Shell-Dialect': 'powershell', 'Content-Type': 'application/octet-stream' }, body: 'C:\\Node' })
  assert.equal(shell.status, 204)
  page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 1300 })
  await page.evaluate(() => {
    window.copiedText = ''; window.failCopy = false
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { if (window.failCopy) throw new Error('Copy denied'); window.copiedText = text } } })
    location.hash = 'nodes'
  })
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => requests.push({ url: request.url(), method: request.method() }))
  await page.setRequestInterception(true)
  page.on('request', request => {
    if (holdReissue && request.url().endsWith('/reissue-token')) {
      holdReissue = false
      void fetch(request.url(), { method: 'POST', headers: { authorization: 'Bearer ' + fixture.token, 'content-type': 'application/json' }, body: request.postData() })
        .then(async response => { held = { request, status: response.status, body: await response.text() } })
    } else void request.continue()
  })
  await page.waitForSelector('[data-system-node-id="saved-cli"]')
  // Only Nodes with managed credentials have actions.
  assert.equal(await page.$('[data-system-node-id="master"] [data-node-menu]'), null)
  assert.equal(await page.$('[data-system-node-id="fixture/target"] [data-node-menu]'), null)
  assert.ok(await page.$('[data-system-node-id="saved-cli"] button[aria-label="More actions for saved-cli"]'))
  assert.equal(requests.filter(request => request.url.includes('restart-command') || request.url.includes('reissue-token')).length, 0)
  const reissues = () => requests.filter(request => request.url.endsWith('/reissue-token')).length
  // Reconnect preselects the Node's platform, method and options and offers its saved-credential command.
  await open('saved-cli')
  assert.equal(await page.$eval(RECONNECT, element => element.querySelector('h2').textContent), 'Reconnect saved-cli')
  await pressed('linux', 'bareMetal')
  assert.ok(await page.$(`${RECONNECT} [data-node-method="bareMetal"] [data-node-method-current]`))
  assert.equal(await page.$(`${RECONNECT} [data-node-pending-count], ${RECONNECT} [aria-label="Refresh pending approvals"]`), null, 'reconnect mode lists no approvals')
  assert.equal(await checkbox('Run in the background'), true)
  assert.equal(await page.$eval('[aria-label="Installation directory"]', input => input.value), installDir)
  let command = await page.$eval('[data-node-start-command]', element => element.textContent)
  assert(command.includes(host)); assert(command.includes(installDir)); assert(command.endsWith(' -d'))
  assert(!command.includes(oldToken)); assert(!command.includes('--pairing')); assert(!command.includes('--auth-token'))
  await click('Copy command'); assert.equal(await page.evaluate(() => window.copiedText), command)
  await page.evaluate(() => { window.failCopy = true }); await click('Copied')
  await page.waitForSelector(`${RECONNECT} [role="alert"]`)
  await page.evaluate(() => { window.failCopy = false })
  await screenshot('reconnect-cli-desktop.png')
  // Cancel and close revoke nothing.
  await click('Replace connection…'); await click('Cancel')
  await close()
  assert.equal(reissues(), 0)
  assert((await nodes()).find(node => node.id === 'saved-cli').online, 'the CLI stays connected')
  // CLI → app on the same ID.
  await open('saved-cli')
  await page.click(`${RECONNECT} [data-node-platform="windows"]`)
  await pressed('windows', 'windowsApp')
  await page.waitForSelector(`${RECONNECT} [data-node-reconnect="app"] [data-node-app-install]`)
  assert.equal(await page.$(`${RECONNECT} [data-node-saved-credentials]`), null, 'the CLI\'s saved credentials don\'t start the app')
  await click('Replace connection…'); await click('Replace and show pairing code')
  await page.waitForSelector(`${RECONNECT} [data-node-app-open]`)
  assert.equal(reissues(), 1)
  assert.equal(await page.$eval(`${RECONNECT} [data-node-platform="linux"]`, button => button.disabled), true, 'the issued method stays fixed')
  let link = await page.$eval('[data-node-app-open]', anchor => anchor.getAttribute('href'))
  let pairing = JSON.parse(Buffer.from(new URL(link).searchParams.get('p'), 'base64url').toString('utf8'))
  assert.deepEqual(pairing, { type: 'foxwarm-node', version: 1, baseUrl: host, nodeId: 'saved-cli', authToken: pairing.authToken })
  assert.notEqual(pairing.authToken, oldToken)
  assert.match(await page.$eval('[data-node-previous-setup]', element => element.textContent), /Previous setup: Linux CLI.*stop command it printed/)
  assert((await page.$eval('[data-node-previous-setup]', element => element.textContent)).includes(installDir))
  // The old CLI is disconnected and its token rejected; the app's replacement authenticates.
  await until(async () => !(await nodes()).find(node => node.id === 'saved-cli').online, 'the old CLI socket disconnects')
  const savedApp = await appNode('saved-cli', pairing.authToken)
  await page.waitForSelector(`${RECONNECT} [data-node-reconnect-status="connected"]`, { timeout: 30_000 })
  assert.equal(await page.$eval(`${RECONNECT} [data-node-reconnect-status]`, element => element.textContent), 'saved-cli is connected.')
  await screenshot('reconnect-cli-to-app-desktop.png')
  await close()
  await page.waitForFunction(() => document.querySelector('[data-system-node-id="saved-cli"]')?.textContent.includes('Foxwarm Node app · Windows'))
  assert(!(await nodes()).find(node => node.id === 'saved-cli').launchInfo?.installDir, 'launch facts follow the new client')
  assert(!clients[0].output.includes(pairing.authToken))
  // App → CLI on the same ID.
  const appToken = await create('app-pc')
  const app = await appNode('app-pc', appToken)
  await page.waitForFunction(() => document.querySelector('[data-system-node-id="app-pc"]')?.textContent.includes('Foxwarm Node app · Windows'))
  await open('app-pc')
  await pressed('windows', 'windowsApp')
  assert.equal(await page.$(`${RECONNECT} [data-node-start-command]`), null)
  assert.equal(await page.$eval(`${RECONNECT} [aria-label="Main server address"]`, input => input.value), host)
  await screenshot('reconnect-app-desktop.png')
  await page.click(`${RECONNECT} [data-node-platform="linux"]`)
  await pressed('linux', 'bareMetal')
  assert.equal(await page.$eval('[aria-label="Installation directory"]', input => input.value), '/opt/foxwarm-node', 'another method starts from its own defaults')
  const appCliDir = join(fixture.root, 'app-pc'); await mkdir(appCliDir)
  await replace('Installation directory', appCliDir)
  await click('Replace connection…'); await click('Replace and show command')
  await page.waitForSelector(`${RECONNECT} [data-node-command]`)
  const cliToken = await page.$eval('[aria-label="New Node token"]', input => input.value)
  command = await page.$eval(`${RECONNECT} [data-node-command]`, element => element.textContent)
  assert(command.includes(`--auth-token='${cliToken}'`)); assert(command.includes("--node-id='app-pc'")); assert(command.includes(`--dir='${appCliDir}'`))
  await click('Copy token'); assert.equal(await page.evaluate(() => window.copiedText), cliToken)
  assert.match(await page.$eval('[data-node-previous-setup]', element => element.textContent), /Foxwarm Node app · Windows.*Settings › Apps/)
  await app.closed
  await client('app-pc', cliToken, false, 'bareMetal', appCliDir)
  await page.waitForSelector(`${RECONNECT} [data-node-reconnect-status="connected"]`, { timeout: 30_000 })
  await screenshot('reconnect-app-to-cli-desktop.png')
  await close()
  await page.waitForFunction(() => !document.querySelector('[data-system-node-id="app-pc"]')?.textContent.includes('Foxwarm Node app'))
  assert.equal((await nodes()).find(node => node.id === 'app-pc').launchInfo.method, 'bareMetal')
  assert(!requests.some(request => request.url.includes(pairing.authToken) || request.url.includes(cliToken)))
  await open('app-pc')
  assert.equal(await page.$('[aria-label="New Node token"]'), null, 'the replacement is discarded on close')
  await close()
  savedApp.socket.close()
  // A Shell Node.
  await open('shell')
  await pressed('windows', 'windowsShell')
  assert.equal(await page.$(`${RECONNECT} [data-node-saved-credentials]`), null)
  await click('Replace connection…'); await click('Replace and show command')
  await page.waitForSelector('[aria-label="New Node token"]')
  assert((await page.$eval(`${RECONNECT} [data-node-command]`, element => element.textContent)).includes('run-shell.ps1'))
  const shellReplacement = await page.$eval('[aria-label="New Node token"]', input => input.value)
  for (const [credential, status] of [[shellToken, 401], [shellReplacement, 204]]) {
    const registration = await fetch(host + '/node/shell/register', { method: 'POST', headers: { authorization: 'Bearer ' + credential, 'X-Foxwarm-Node': 'shell', 'X-Foxwarm-Shell-Dialect': 'powershell', 'Content-Type': 'application/octet-stream' }, body: 'C:\\Node' })
    assert.equal(registration.status, status)
  }
  await close()
  // Android and Browser can't take over an existing Node.
  await open('offline')
  await pressed('linux', 'bareMetal')
  await page.click(`${RECONNECT} [data-node-platform="android"]`)
  await page.waitForSelector(`${RECONNECT} [data-node-reconnect-unsupported]`)
  await page.click(`${RECONNECT} [data-node-platform="browser"]`)
  await page.waitForSelector(`${RECONNECT} [data-node-reconnect-unsupported]`)
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/browser')).length, 0)
  await page.click(`${RECONNECT} [data-node-platform="linux"]`)
  await page.waitForSelector('[aria-label="Installation directory"]')
  await replace('Installation directory', '/srv/edited-node')
  assert.equal(await page.$('[data-node-start-command]'), null)
  await click('Update command'); await page.waitForSelector('[data-node-start-command]')
  assert((await page.$eval('[data-node-start-command]', element => element.textContent)).includes('/srv/edited-node'))
  await click('Replace connection…'); holdReissue = true; await click('Replace and show command')
  await until(() => held, 'accepted reissue response held')
  await close(); await held.request.respond({ status: held.status, contentType: 'application/json', body: held.body }).catch(() => {})
  await open('offline'); assert.equal(await page.$('[aria-label="New Node token"]'), null)
  await close()
  await open('parent', 'Delete')
  assert.equal(await page.$$eval('[data-node-actions] button', elements => elements.find(element => element.textContent.trim() === 'Delete Node').disabled), true)
  assert((await page.$eval('[data-node-actions]', element => element.textContent)).includes('child'))
  await page.click('[data-node-actions] input[type="checkbox"]'); await click('Delete Node', '[data-node-actions]')
  await page.waitForSelector('[data-system-node-id="parent"]', { hidden: true })
  assert(!(await nodes()).some(node => node.id === 'child'))
  await open('offline', 'Delete'); await click('Cancel', '[data-node-actions]'); assert((await nodes()).some(node => node.id === 'offline'))
  await open('offline', 'Delete'); await click('Delete Node', '[data-node-actions]'); await page.waitForSelector('[data-system-node-id="offline"]', { hidden: true })
  // Escape closes Reconnect and discards its state.
  await open('saved-cli')
  await page.keyboard.press('Escape'); await page.waitForSelector(RECONNECT, { hidden: true })
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))
  for (const secret of [pairing.authToken, cliToken, shellReplacement]) { assert(!stored.includes(secret)); assert(!requests.some(request => request.url.includes(secret))) }
  const persisted = await readFile(join(fixture.data, 'state/nodes.json'), 'utf8')
  for (const secret of [pairing.authToken, cliToken, shellReplacement, oldToken]) assert(!persisted.includes(secret))
  assert.deepEqual(errors, [])
  console.log('System Nodes: Reconnect… preselection from real launch facts, saved-credential command and copy, cancel and close without revocation, CLI → app and app → CLI on the same ID with old-socket disconnect and replacement authentication, Shell reissue, Android/Browser refusal, delayed-response discard, secret disposal, delete/cascade, Provider exclusion passed.')
} finally {
  for (const socket of sockets) socket.close()
  for (const child of clients) if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, 'exit'); child.kill('SIGTERM'); await stopped }
  await fixture.cleanup()
}
