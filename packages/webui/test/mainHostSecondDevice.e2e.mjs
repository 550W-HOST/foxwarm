// Original App with an owned loopback-only Main and an official CLI Node asking to pair: the
// steps of connecting a second computer.
// - New nodes lets other devices connect with one switch, without dropping connections, fills in
//   an address they can use and says how to restart when a choice needs it.
// - The app method hands another computer a pairing code, or connects this one with a click.
// - The Nodes menu lists the pending request and approves it in place.
// - The composer's Node button names the current Node, master included, except master in a
//   narrow chat.
// - An Activity whose own Node selection moved the Session says so.
// FOXWARM_SECOND_DEVICE_SHOTS=<dir> also writes desktop and phone screenshots in en and zh-CN.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { createHostFixture, chooseManagementSection, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { functionCall } from './ctlModelCalls.mjs'

// The test runner's proxy refuses everything but loopback. The browser and the other computer's
// Node reach Main at this machine's own addresses, which don't go through it either.
process.env.NO_PROXY = [process.env.NO_PROXY, ...Object.values(networkInterfaces()).flat().filter(item => item.family === 'IPv4' && !item.internal).map(item => item.address)].filter(Boolean).join()
const host = await createHostFixture('second-device')
await writeFile(join(host.data, 'state/config.yaml'), (await readFile(join(host.data, 'state/config.yaml'), 'utf8')).replace('bot:\n', 'bot:\n  httpHost: 127.0.0.1\n'))
const shots = process.env.FOXWARM_SECOND_DEVICE_SHOTS
const scripts = new Map(), rounds = new Map(), errors = [], pageErrors = [], requestBodies = []
let page, client, second, other, sessionId
const pairedId = () => 'windows-pc'

const model = createServer(async (request, response) => {
  try {
    let text = ''; for await (const chunk of request) text += chunk
    requestBodies.push(text)
    const body = JSON.parse(text)
    const prompt = (body.input || []).filter(row => row.role === 'user').flatMap(row => row.content || []).map(part => part.text || '').join('\n')
    const key = [...prompt.matchAll(/KEY:([\w-]+)/g)].at(-1)?.[1] || 'background'
    const round = rounds.get(key) || 0; rounds.set(key, round + 1)
    const output = scripts.get(key)?.[round] || [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'DONE-' + key }] }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 35, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { errors.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const route = id => '/api/sessions/' + encodeURIComponent(id)
const setLocale = async locale => { await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale); await page.reload({ waitUntil: 'networkidle0' }); await page.waitForFunction(() => !!window.foxwarmTest?.switchToSession); await openSession() }
// The phone shell has no test helper; its route opens the Session.
const openSession = async () => { await page.evaluate(id => window.foxwarmTest?.switchToSession ? window.foxwarmTest.switchToSession(id) : (location.hash = '#session/' + encodeURIComponent(id)), sessionId); await page.waitForSelector('.foxwarm-chat-composer-form', { visible: true }) }
const desktop = () => page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
const phone = () => page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
const shot = async name => { if (shots) { await sleep(300); await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) } }
const openNodesMenu = async () => { await page.click('[data-sidebar-nav="nodes"]'); await page.waitForSelector('[data-nodes-popover]', { visible: true }) }
// The dialog's platform and action buttons are disabled while it loads or creates, and a click on
// a disabled button does nothing. They are still enabled on its very first render, before loading
// starts, so a new dialog is ready only once the loaded address shows its notice.
const commandsLoaded = () => page.waitForSelector('[data-node-network],[data-node-address-notice]')
const clickEnabled = async selector => { await page.waitForSelector(selector + ':not(:disabled)'); await page.click(selector) }
const openNewNodes = async () => {
  await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]')
  await commandsLoaded(); await clickEnabled('[data-node-platform="linux"]')
  await commandsLoaded()
}
const enter = (label, value) => page.$eval(`input[aria-label="${label}"]`, (input, next) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, next); input.dispatchEvent(new Event('input', { bubbles: true })) }, value)
// Holds the next POST to a path until released; `answer` replaces Main's.
const hold = async (path, answer) => {
  let waiting
  const intercept = request => { if (!waiting && request.method() === 'POST' && request.url().endsWith(path)) waiting = request; else void request.continue() }
  await page.setRequestInterception(true); page.on('request', intercept)
  const release = async () => {
    if (answer) await waiting.respond(answer); else await waiting.continue()
    page.off('request', intercept); await page.setRequestInterception(false)
  }
  return Object.assign(release, { held: () => !!waiting })
}
const address = () => page.$eval('input[aria-label="Reachable address"]', input => input.value)

before(async () => {
  if (shots) await mkdir(shots, { recursive: true })
  await host.start()
  sessionId = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'second-device' })).body.sessionId
  const pairing = (await readFile(join(host.data, 'state/node_token'), 'utf8')).trim()
  const remote = join(host.root, 'worker-one'); await mkdir(join(remote, 'agents/main'), { recursive: true })
  client = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', host.origin, '--no-local-trigger', '--id', 'worker-one', '--token', pairing, '--credentials-file', join(remote, 'state/credentials.json')], { cwd: remote, stdio: 'ignore', env: { ...process.env, FOXWARM_AGENTS_DIR: join(remote, 'agents') } })
  await until(async () => (await host.api('GET', '/api/nodes/onboarding/pending')).body.items.some(item => item.requestedName === 'worker-one' && item.connected), 'the pairing request', 30000)
  page = await host.openApp()
  page.on('pageerror', error => pageErrors.push(error.message))
  await desktop(); await setLocale('en')
})
after(async () => {
  try {
    for (const child of [client, second, other]) if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited }
    model.close()
    if (page) await host.stop()
  } finally { await host.cleanup() }
  assert.deepEqual(errors, []); assert.deepEqual(pageErrors, [])
})

test('the setup commands describe a loopback-only listener and default to a home directory', async () => {
  const { body } = await host.api('POST', '/api/nodes/onboarding/commands', { fallbackUrl: host.origin })
  assert.equal(body.listener.localOnly, true); assert.equal(body.listener.configurable, true)
  assert.ok(Array.isArray(body.listener.networkAddresses))
  assert.ok(body.listener.networkAddresses.every(address => /^\d+\.\d+\.\d+\.\d+$/.test(address) && !address.startsWith('127.')), JSON.stringify(body.listener))
  assert.deepEqual(body.defaultInstallDirs, { bareMetal: '~/foxwarm-node', macos: '~/foxwarm-node' })
  assert.ok(body.commands.bareMetal.includes("--dir='~/foxwarm-node'"), body.commands.bareMetal)
  assert.ok(body.commands.bareMetalInstall.includes("--dir='~/foxwarm-node'"))
})

test('on a local-only Main, New nodes offers the switch in place of an address warning', async () => {
  await openNewNodes()
  const network = await page.$eval('[data-node-network]', node => node.textContent)
  assert.ok(network.includes('Allow other devices to connect') && network.includes("isn’t encrypted"), network)
  assert.equal(await page.$eval('[data-node-network] [role="switch"]', node => node.getAttribute('aria-checked')), 'false')
  assert.equal(await page.$('[data-node-address-notice]'), null)
  assert.equal(await page.$eval('input[aria-label="Installation directory"]', input => input.value), '~/foxwarm-node')
  assert.ok((await page.$eval('[data-node-command]', node => node.textContent)).includes("--dir='~/foxwarm-node'"))
  await shot('add-node-desktop-en')
  await page.keyboard.press('Escape')
})

test('the Nodes menu approves a pending request in place', async () => {
  await openNodesMenu()
  await page.waitForSelector('[data-node-pending-request]')
  const row = await page.$eval('[data-node-pending-request]', node => node.textContent)
  assert.ok(row.includes('worker-one') && row.includes('Approve'), row)
  assert.equal(await page.$('[data-nodes-pending-all]'), null)
  await shot('nodes-menu-desktop-en')
  await page.click('[data-node-pending-approve]')
  await page.waitForFunction(() => document.querySelector('[data-nodes-pending] [role="status"]')?.textContent === 'worker-one approved.')
  await until(async () => (await host.api('GET', '/api/nodes')).body.nodes.some(node => node.id === 'worker-one' && node.online), 'worker-one online', 30000)
  assert.equal(await page.$('[data-node-pending-request]'), null)
  await page.keyboard.press('Escape')
})

test('the app method connects this computer with one click, and offers an unused Node for removal', async () => {
  await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]')
  await commandsLoaded(); await clickEnabled('[data-node-platform="windows"]')
  // Another computer is the default where Foxwarm runs, and needs the switch first.
  assert.equal(await page.$eval('[data-node-app-where="other"]', node => node.getAttribute('aria-checked') ?? node.getAttribute('aria-pressed')), 'true')
  assert.equal(await page.$eval('[data-node-app-connect]', node => node.disabled), true)
  await page.waitForSelector('[data-node-network-first]')
  await page.click('[data-node-app-where="this"]')
  assert.equal(await page.$('[data-node-network]'), null, 'this computer needs no network access')
  // Headless Chromium would hold the app link's external-protocol request open and swallow the
  // page's later input; the link is recorded instead of opened.
  await page.evaluate(() => { const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.href.startsWith('foxwarm-node:')) window.appLink = this.href; else click.call(this) } })
  await clickEnabled('[data-node-app-connect]')
  await page.waitForFunction(() => window.appLink?.startsWith('foxwarm-node://pair?p='))
  await page.waitForSelector('[data-node-app-status="waiting"]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-node-app-unused]')
  const [, remove] = await page.$$('[data-node-app-unused] button'); await remove.click()
  await page.waitForFunction(() => !document.querySelector('[data-node-app-unused]'))
  assert.ok(!(await host.api('GET', '/api/nodes')).body.nodes.some(node => node.id.startsWith('windows-pc')))
  await openSession()
})

test('an address reached another way needs no switch, and a failed change is explained', async () => {
  await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]')
  await commandsLoaded(); await clickEnabled('[data-node-platform="windows"]'); await page.waitForSelector('[data-node-network="closed"]')
  await page.waitForSelector('[data-node-app-connect]:disabled')
  await enter('Reachable address', 'https://fox.example.com')
  await page.waitForSelector('[data-node-app-connect]:not(:disabled)')
  await enter('Reachable address', host.origin)
  await page.waitForSelector('[data-node-app-connect]:disabled')

  const alert = () => page.waitForSelector('[data-node-network] [role="alert"]').then(node => node.evaluate(element => element.textContent))
  const checked = () => page.$eval('[data-node-network] [role="switch"]', node => node.getAttribute('aria-checked'))
  const state = join(host.data, 'state'), config = await readFile(join(state, 'config.yaml'), 'utf8')
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    await chmod(state, 0o555)
    try {
      await clickEnabled('[data-node-network] [role="switch"]')
      assert.match(await alert(), /couldn’t write its config file/)
    } finally { await chmod(state, 0o755) }
    assert.equal(await checked(), 'false')
    assert.equal(await readFile(join(state, 'config.yaml'), 'utf8'), config)
  }
  // An answer that isn't JSON never shows as a parse error.
  const release = await hold('/onboarding/network-access', { status: 500, body: '' })
  await clickEnabled('[data-node-network] [role="switch"]'); await until(() => release.held(), 'the switch request'); await release()
  await page.waitForFunction(() => document.querySelector('[data-node-network] [role="alert"]')?.textContent.startsWith('Couldn’t change this setting.'))
  assert.equal(await checked(), 'false')
  await page.keyboard.press('Escape')
})

test('the switch opens Main at once, and another computer connects with a pairing code', async t => {
  const lan = (await host.api('GET', '/api/nodes/onboarding/listener')).body.networkAddresses[0]
  if (!lan) return t.skip('this machine has no network address')
  const config = join(host.data, 'state/config.yaml')
  await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]')
  await commandsLoaded(); await clickEnabled('[data-node-platform="windows"]'); await page.waitForSelector('[data-node-network="closed"]')

  // A port in use: told, and nothing changes.
  const before = await readFile(config, 'utf8')
  const blocker = createServer().listen(host.port, lan); await once(blocker, 'listening')
  await page.click('[data-node-network] [role="switch"]')
  await page.waitForSelector('[data-node-network="closed"] [role="alert"]')
  assert.ok((await page.$eval('[data-node-network] [role="alert"]', node => node.textContent)).includes(`${lan}:${host.port}`))
  assert.equal(await readFile(config, 'utf8'), before)
  blocker.close(); await once(blocker, 'close')

  // A connection opened before the switch survives it.
  const socket = connect(host.port, '127.0.0.1'); await once(socket, 'connect')
  const ask = async () => { socket.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${host.port}\r\nAuthorization: Bearer ${host.token}\r\n\r\n`); return String((await once(socket, 'data'))[0]) }
  assert.match(await ask(), /^HTTP\/1\.1 200/)
  // Choosing another platform while the switch works loses neither its result nor the address.
  const release = await hold('/onboarding/network-access')
  await clickEnabled('[data-node-network] [role="switch"]')
  await until(() => release.held(), 'the switch request')
  await page.click('[data-node-platform="linux"]')
  await page.waitForSelector('[data-node-network] [role="switch"]:disabled')
  await release()
  await page.waitForSelector('[data-node-network="open"]:not([data-node-network-waiting])')
  await until(async () => (await page.$eval('[data-node-command]', node => node.textContent).catch(() => '')).includes(`http://${lan}:${host.port}`), 'the command with the network address')
  await clickEnabled('[data-node-platform="windows"]'); await page.waitForSelector('[data-node-network="open"]')
  assert.match(await ask(), /^HTTP\/1\.1 200/)
  socket.destroy()
  assert.equal((await fetch(`http://${lan}:${host.port}/health`, { headers: { authorization: 'Bearer ' + host.token } })).status, 200)
  assert.match(await readFile(config, 'utf8'), /httpHost: "?0\.0\.0\.0"?/)

  await until(async () => await address() === `http://${lan}:${host.port}`, 'the network address')
  await clickEnabled('[data-node-app-connect]'); await page.waitForSelector('[data-node-app-copy]')
  assert.equal(await page.$('[data-node-app-open]'), null, 'nothing to open on this computer')
  const link = await page.$eval('[data-node-app-pairing] input, [data-node-app-pairing] textarea, input[aria-label="Foxwarm Node pairing code"]', node => node.value)
  const pairing = JSON.parse(Buffer.from(new URL(link).searchParams.get('p'), 'base64url'))
  assert.equal(pairing.baseUrl, `http://${lan}:${host.port}`)
  const remote = join(host.root, 'other-pc'); await mkdir(join(remote, 'agents/main'), { recursive: true })
  other = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', pairing.baseUrl, '--no-local-trigger', '--id', pairing.nodeId, '--auth-token', pairing.authToken, '--credentials-file', join(remote, 'state/credentials.json')], { cwd: remote, stdio: 'ignore', env: { ...process.env, FOXWARM_AGENTS_DIR: join(remote, 'agents') } })
  await page.waitForSelector('[data-node-app-status="connected"]', { timeout: 30000 })
  await page.keyboard.press('Escape')
})

test('turning it off waits for a restart, which the open dialog notices', async t => {
  if (!(await host.api('GET', '/api/nodes/onboarding/listener')).body.networkAddresses.length) return t.skip('this machine has no network address')
  await openNewNodes()
  await page.click('[data-node-network] [role="switch"]')
  await page.waitForSelector('[data-node-network="open"][data-node-network-waiting] [data-restart-steps]')
  assert.ok((await host.api('GET', '/api/nodes')).body.nodes.some(node => node.id === pairedId() && node.online), 'connections stay')
  await host.stop(); await host.start()
  await page.waitForSelector('[data-node-network="closed"]:not([data-node-network-waiting])', { timeout: 30000 })
  assert.equal(await page.$('[data-restart-steps]'), null)
  // The address Main chose goes back with it, and so does the command.
  await until(async () => await address() === host.origin, 'the local address')
  await until(async () => (await page.$eval('[data-node-command]', node => node.textContent).catch(() => '')).includes(host.origin), 'the local command')
  // One the user entered stays, whatever the switch does.
  await enter('Reachable address', 'http://my-tunnel.example.com:8080')
  await clickEnabled('[data-node-network] [role="switch"]'); await page.waitForSelector('[data-node-network="open"]:not([data-node-network-waiting])')
  await sleep(300)
  assert.equal(await address(), 'http://my-tunnel.example.com:8080')
  await page.keyboard.press('Escape')

  // Reconnecting a Node follows the switch the same way and keeps the other fields.
  await page.evaluate(() => { location.hash = '#nodes' })
  await page.waitForSelector('[data-node-menu="worker-one"]', { visible: true }); await page.click('[data-node-menu="worker-one"]')
  await page.waitForSelector('[role="menu"] [data-context-menu-key="reconnect"]'); await page.click('[role="menu"] [data-context-menu-key="reconnect"]')
  const main = () => page.$eval('[data-node-reconnect] input[aria-label="Main server address"]', input => input.value).catch(() => '')
  await until(async () => (await main()).startsWith('http://') && await main() !== host.origin, 'the network address for the existing Node')
  await enter('Installation directory', '/srv/kept')
  await clickEnabled('[data-node-network] [role="switch"]'); await page.waitForSelector('[data-node-network-waiting]')
  await host.stop(); await host.start()
  await page.waitForSelector('[data-node-network="closed"]:not([data-node-network-waiting])', { timeout: 30000 })
  await until(async () => await main() === host.origin, 'the local address for the existing Node')
  assert.equal(await page.$eval('[data-node-reconnect] input[aria-label="Installation directory"]', input => input.value), '/srv/kept')
  await page.keyboard.press('Escape')
  await page.reload({ waitUntil: 'networkidle0' }); await openSession()
})

test('a loopback url is replaced for another computer, and Main on a public address gives no code', async t => {
  const lan = (await host.api('GET', '/api/nodes/onboarding/listener')).body.networkAddresses[0]
  if (!lan) return t.skip('this machine has no network address')
  const config = join(host.data, 'state/config.yaml'), original = await readFile(config, 'utf8')
  const local = page, open = `http://${lan}:${host.port}`
  const restart = async text => { await host.stop(); await writeFile(config, text); await host.start() }
  const newNodes = async () => { await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]'); await until(async () => !!await address().catch(() => ''), 'the address'); await clickEnabled('[data-node-platform="windows"]') }
  await restart(`url: ${host.origin}\n${original}`)
  try {
    await page.reload({ waitUntil: 'networkidle0' }); await openSession()
    await newNodes()
    assert.equal(await address(), host.origin)
    await clickEnabled('[data-node-network] [role="switch"]'); await page.waitForSelector('[data-node-network="open"]')
    await until(async () => await address() === open, 'the network address in place of the loopback url')
    await page.waitForSelector('[data-node-app-connect]:not(:disabled)')
    // Entered by hand, the open listener doesn't make loopback useful there.
    await enter('Reachable address', host.origin)
    await page.waitForSelector('[data-node-app-connect]:disabled')
    await page.waitForSelector(`[data-node-network-address="${lan}"], [data-node-network-address="${open}"]`)
    await page.keyboard.press('Escape')

    // Another device's page, open at an address Main reports as this computer's public one.
    page = await local.browser().newPage(); page.on('pageerror', error => pageErrors.push(error.message))
    await desktop(); await page.goto(open, { waitUntil: 'networkidle0' })
    await page.type('input[type="password"]', host.token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page); await setLocale('en')
    const patch = async request => {
      if (request.method() !== 'POST' || !request.url().endsWith('/onboarding/commands')) return request.continue()
      const body = await (await fetch(request.url(), { method: 'POST', headers: { authorization: 'Bearer ' + host.token, 'content-type': 'application/json' }, body: request.postData() })).json()
      assert.equal(body.listener.port, host.port)
      request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...body, listener: { ...body.listener, networkAddresses: [], publicNetwork: true, publicAddresses: [lan], networkAccess: { open: true, saved: true, offOnly: true } } }) })
    }
    await page.setRequestInterception(true); page.on('request', patch)
    await newNodes()
    assert.equal(await address(), open)
    assert.equal(await page.$('[data-node-network]'), null, 'no switch on another device')
    await page.waitForSelector('[data-node-public-address]')
    for (const where of ['other', 'this']) {
      await page.click(`[data-node-app-where="${where}"]`)
      await page.waitForSelector('[data-node-app-connect]:disabled')
    }
    await page.click('[data-node-app-where="other"]')
    await shot('public-elsewhere-desktop-en')
    await enter('Reachable address', `https://${lan}`)
    await page.waitForSelector('[data-node-app-connect]:not(:disabled)')
    assert.equal(await page.$('[data-node-public-address]'), null)

    // Pairing approval sends the Node to the address too: no command and nothing to copy.
    await enter('Reachable address', open); await page.waitForSelector('[data-node-public-address="blocked"]')
    await clickEnabled('[data-node-platform="linux"]'); await page.waitForSelector('[data-node-platform="linux"][aria-pressed="true"]')
    await page.waitForSelector('[data-node-public-address="blocked"]')
    assert.equal(await page.$('[data-node-command]'), null)
    const update = () => page.$$eval('[role="dialog"] button', buttons => buttons.find(button => button.textContent === 'Update command').disabled)
    assert.equal(await update(), true)
    await shot('public-command-desktop-en')
    await enter('Reachable address', `https://${lan}`)
    await until(async () => !await update(), 'the update for the proxy address')
    await page.$$eval('[role="dialog"] button', buttons => buttons.find(button => button.textContent === 'Update command').click())
    await until(async () => (await page.$eval('[data-node-command]', node => node.textContent).catch(() => '')).includes(`https://${lan}`), 'the command with the proxy address')
    await enter('Reachable address', open); await page.waitForSelector('[data-node-public-address="blocked"]')
    await clickEnabled('[data-node-platform="browser"]'); await page.waitForSelector('[aria-label="Copy pairing token"]')
    await page.waitForSelector('[data-node-public-address="blocked"]')
    for (const label of ['Copy Main server address', 'Copy pairing token']) assert.equal(await page.$eval(`[aria-label="${label}"]`, button => button.disabled), true, label)
    await page.keyboard.press('Escape')

    // Reconnecting with the saved credential goes on, with advice; replacing it is refused.
    await page.evaluate(() => { location.hash = '#nodes' })
    await page.waitForSelector('[data-node-menu="worker-one"]', { visible: true }); await page.click('[data-node-menu="worker-one"]')
    await page.waitForSelector('[role="menu"] [data-context-menu-key="reconnect"]'); await page.click('[role="menu"] [data-context-menu-key="reconnect"]')
    await page.waitForSelector('[data-node-reconnect] [data-node-replace-start]')
    await enter('Main server address', 'https://fox.example.com'); await enter('Main server address', open)
    await page.waitForSelector('[data-node-reconnect] [data-node-public-address="advice"]')
    assert.ok((await page.$eval('[data-node-public-address]', node => node.textContent)).startsWith('This address isn’t encrypted'))
    assert.equal(await page.$('[data-node-start-command]'), null)
    await clickEnabled('[data-node-saved-credentials] button')
    await until(async () => (await page.$eval('[data-node-start-command]', node => node.textContent).catch(() => '')).includes(open), 'the command with the saved credential')
    await page.waitForSelector('[data-node-replace-start]:disabled')
    await shot('public-reconnect-desktop-en')
    await enter('Main server address', 'https://fox.example.com')
    await clickEnabled('[data-node-replace-start]'); await page.waitForSelector('[data-node-replace-confirm]:not(:disabled)')
    await enter('Main server address', open)
    await page.waitForSelector('[data-node-replace-start]:disabled')
  } finally {
    if (page !== local) { await page.close(); page = local }
    await restart(original)
    await page.reload({ waitUntil: 'networkidle0' }); await openSession()
  }
})

test('copy buttons work on a page open from another device over HTTP', async t => {
  const lan = (await host.api('GET', '/api/nodes/onboarding/listener')).body.networkAddresses[0]
  if (!lan) return t.skip('this machine has no network address')
  const config = join(host.data, 'state/config.yaml'), original = await readFile(config, 'utf8')
  const local = page, dialog = '[role="dialog"]'
  const restart = async text => { await host.stop(); await writeFile(config, text); await host.start() }
  await restart(original.replace(/httpHost: .*/, 'httpHost: 0.0.0.0'))
  // A real clipboard, read by pasting into a plain page.
  const scratch = await local.browser().newPage(); await scratch.setContent('<textarea></textarea>')
  const clipboard = async () => {
    await scratch.bringToFront(); await scratch.$eval('textarea', element => { element.value = ''; element.focus() })
    await scratch.keyboard.down('Control'); await scratch.keyboard.press('v'); await scratch.keyboard.up('Control')
    const text = await scratch.$eval('textarea', element => element.value)
    await page.bringToFront(); return text
  }
  const position = () => page.evaluate(selector => [document.querySelector(selector).scrollTop, document.scrollingElement.scrollTop, scrollY], dialog)
  // Presses a copy button of the dialog. The dialog stays where it is, and so does focus.
  const press = async find => {
    const button = await page.evaluateHandle(find); await button.evaluate(element => element.scrollIntoView({ block: 'center' }))
    const before = await position(); await button.click(); await sleep(150)
    assert.equal(await button.evaluate(element => document.activeElement === element), true, 'focus stays on the button')
    assert.deepEqual(await position(), before, 'nothing scrolls')
    assert.equal(await page.$('body > textarea, [role="dialog"] textarea'), null)
  }
  const copies = async (find, expected, label) => {
    await press(find)
    assert.equal(await page.$(`${dialog} [role="alert"]`), null, label)
    assert.ok(expected, label); assert.equal(await clipboard(), expected, label)
  }
  const named = name => `[...document.querySelectorAll('[role="dialog"] button')].find(button => (button.getAttribute('aria-label') || button.textContent) === ${JSON.stringify(name)})`
  const text = selector => page.$eval(selector, node => node.value ?? node.textContent)
  try {
    page = await local.browser().newPage(); page.on('pageerror', error => pageErrors.push(error.message))
    await desktop(); await page.goto(`http://${lan}:${host.port}`, { waitUntil: 'networkidle0' })
    // The test before may have signed in at this address already.
    if (await page.$('input[type="password"]')) { await page.type('input[type="password"]', host.token); await page.click('button[type="submit"]') }
    await waitForWebUiReady(page); await setLocale('en')
    assert.deepEqual(await page.evaluate(() => [isSecureContext, typeof navigator.clipboard]), [false, 'undefined'])

    await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]')
    await until(async () => !!await address().catch(() => ''), 'the address')
    await clickEnabled('[data-node-platform="linux"]'); await page.waitForSelector('[data-node-command]')
    await copies(named('Copy command'), await text('[data-node-command]'), 'setup command')
    await clickEnabled('[data-node-platform="browser"]'); await page.waitForSelector('[aria-label="Copy pairing token"]:not(:disabled)')
    await copies(named('Copy Main server address'), await text('#browser-main-address'), 'extension address')
    await copies(named('Copy pairing token'), await text('#browser-pairing-token'), 'extension token')
    await clickEnabled('[data-node-platform="windows"]'); await page.waitForSelector('[data-node-app-download-address]')
    await copies(`document.querySelector('[data-node-app-download-address] [data-copy-line]')`, 'https://foxwarm.net/node/windows', 'download address')
    await clickEnabled('[data-node-app-connect]'); await page.waitForSelector('[data-node-app-copy]')
    await copies(`document.querySelector('[data-node-app-copy]')`, await text('input[aria-label="Foxwarm Node pairing code"]'), 'pairing code')
    await page.keyboard.press('Escape')

    await page.evaluate(() => { location.hash = '#nodes' })
    await page.waitForSelector('[data-node-menu="worker-one"]', { visible: true }); await page.click('[data-node-menu="worker-one"]')
    await page.waitForSelector('[role="menu"] [data-context-menu-key="reconnect"]'); await page.click('[role="menu"] [data-context-menu-key="reconnect"]')
    await page.waitForSelector('[data-node-start-command]')
    const command = await text('[data-node-start-command]')
    await copies(named('Copy command'), command, 'reconnect command')

    // A browser that sends no copy event without a selection gets a temporary field.
    await scratch.bringToFront(); await scratch.$eval('textarea', element => { element.value = 'something else'; element.select() })
    await scratch.keyboard.down('Control'); await scratch.keyboard.press('c'); await scratch.keyboard.up('Control'); await page.bringToFront()
    await page.evaluate(() => { const native = document.execCommand.bind(document); document.execCommand = name => { if (document.activeElement?.tagName !== 'TEXTAREA') return false; window.usedField = true; return native(name) } })
    await copies(named('Copied'), command, 'through a field')
    assert.equal(await page.evaluate(() => window.usedField), true)
    // No way left: said so, with the text there to select.
    await page.evaluate(() => { document.execCommand = () => false })
    await press(named('Copied'))
    assert.equal(await page.$eval(`${dialog} [role="alert"]`, node => node.textContent), 'Copy failed. Select the text and copy it manually.')
    await page.keyboard.press('Escape')
  } finally {
    await scratch.close()
    if (page !== local) { await page.close(); page = local }
    await restart(original)
    await page.bringToFront(); await page.reload({ waitUntil: 'networkidle0' }); await openSession()
  }
})

test('the config file page says how to restart when a saved setting needs it', async () => {
  const { body } = await host.api('GET', '/api/setup/status')
  assert.equal(typeof body.restart.kind, 'string')
  const original = await readFile(join(host.data, 'state/config.yaml'), 'utf8')
  await page.evaluate(() => { location.hash = 'setup' })
  await chooseManagementSection(page, 'config')
  const textbox = '[aria-label="Application config YAML editor"] [role="textbox"]'
  await page.waitForSelector(textbox, { visible: true }); await page.focus(textbox)
  await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
  await page.keyboard.sendCharacter(original.replace(/httpPort: \d+/, 'httpPort: 65001'))
  await page.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Save config')?.click())
  await page.waitForSelector('[data-config-restart] [data-restart-steps]', { visible: true })
  await shot('config-restart-desktop-en')
  assert.equal((await host.api('POST', '/api/setup/config', { yaml: original })).status, 200)
  await page.reload({ waitUntil: 'networkidle0' }); await openSession()
})

test('behind a public address or in a container, the notice points there', async () => {
  // The listener facts come from the deployment; this fixture's are replaced in the response.
  let listener
  const patch = async request => {
    if (request.method() !== 'POST' || !request.url().endsWith('/api/nodes/onboarding/commands') || !listener) return request.continue()
    const response = await fetch(request.url(), { method: 'POST', headers: request.headers(), body: request.postData() })
    const body = await response.json()
    request.respond({ status: response.status, contentType: 'application/json', body: JSON.stringify({ ...body, listener: { ...body.listener, ...listener } }) })
  }
  await page.setRequestInterception(true); page.on('request', patch)
  try {
    listener = { publicAddress: 'https://foxwarm.example.com/app', networkAccess: null }
    await openNewNodes()
    let notice = await page.$eval('[data-node-address-notice]', node => node.textContent)
    assert.ok(notice.includes("Use this server's public address"), notice)
    assert.equal(await page.$('[data-node-network]'), null)
    assert.deepEqual(await page.$$eval('[data-node-network-address]', items => items.map(item => item.getAttribute('data-node-network-address'))), ['https://foxwarm.example.com/app'])
    await page.click('[data-node-network-address]')
    // The public address reaches Main through its proxy, so the local-only listener is fine.
    await until(async () => !(await page.$('[data-node-address-notice]')), 'no notice for the public address')
    await page.keyboard.press('Escape')
    // A computer directly on the internet gets advice, not the switch.
    listener = { networkAccess: null, publicNetwork: true }
    await openNewNodes()
    assert.ok((await page.$eval('[data-node-network="public"]', node => node.textContent)).includes('set up a reverse proxy'))
    assert.equal(await page.$('[data-node-network] [role="switch"]'), null)
    await page.click('[data-node-address-config]')
    await page.waitForSelector('[data-management-section-content="config"]', { visible: true })
    await openSession()
    listener = { localOnly: false, container: true, networkAddresses: [], networkAccess: null }
    await openNewNodes()
    notice = await page.$eval('[data-node-address-notice]', node => node.textContent)
    assert.ok(notice.includes("the computer that runs Foxwarm's container") , notice)
    assert.equal(await page.$('[data-node-network-address]'), null)
    await page.keyboard.press('Escape')
  } finally { page.off('request', patch); await page.setRequestInterception(false) }
})

// Main's answers are fixed here, so this machine's own network doesn't matter.
for (const network of [true, false]) test(`each method starts from the address its Node can use, ${network ? 'with' : 'without'} a network address`, async () => {
  const here = `${host.origin}/fox`, elsewhere = network ? `http://192.0.2.10:${host.port}` : here
  const listener = { localOnly: false, publicAddress: here, publicNetwork: false, publicAddresses: [], networkAddresses: network ? ['192.0.2.10'] : [], networkAccess: { open: true, saved: true, changed: false, offOnly: false } }
  const patch = async request => {
    const path = new URL(request.url()).pathname
    if (path.endsWith('/onboarding/listener')) return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(listener) })
    if (!/\/onboarding\/(commands|browser)$/.test(path)) return request.continue()
    const { fallbackUrl, ...input } = JSON.parse(request.postData())
    const answer = await host.api('POST', path, { ...input, baseUrl: input.baseUrl ?? here })
    request.respond({ status: answer.status, contentType: 'application/json', body: JSON.stringify(path.endsWith('commands') ? { ...answer.body, hereUrl: here, elsewhereUrl: elsewhere, listener: { ...answer.body.listener, ...listener } } : answer.body) })
  }
  const value = label => page.$eval(`input[aria-label="${label}"]`, input => input.value)
  await page.setRequestInterception(true); page.on('request', patch)
  try {
    await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]')
    await clickEnabled('[data-node-platform="linux"]')
    await until(async () => await address().catch(() => '') === here, 'the configured address for a command')
    assert.ok((await page.$eval('[data-node-command]', node => node.textContent)).includes(`${here}/node/run.sh`))
    await clickEnabled('[data-node-platform="windows"]'); await page.waitForSelector('[data-node-app-where="other"]')
    await page.click('[data-node-app-where="other"]')
    await until(async () => await address() === elsewhere, 'the address for another computer')
    await page.waitForSelector(`[data-node-app-connect]${network ? ':not(:disabled)' : ':disabled'}`)
    await page.click('[data-node-app-where="this"]')
    await until(async () => await address() === here, 'the configured address for this computer')
    await clickEnabled('[data-node-platform="android"]'); await page.waitForSelector('[aria-label="Main server address"]')
    assert.equal(await value('Main server address'), elsewhere)
    // The centered dialog moves when the download's QR code arrives.
    await page.waitForSelector('[role="dialog"] img')
    await clickEnabled('[data-node-platform="browser"]'); await page.waitForSelector('[aria-label="Copy pairing token"]:not(:disabled)')
    assert.equal(await page.$eval('#browser-main-address', input => input.value), here)
    // One the user entered goes with every method.
    await page.$eval('#browser-main-address', input => input.select()); await page.type('#browser-main-address', 'https://fox.example.com')
    await clickEnabled('[data-node-platform="windows"]'); await page.waitForSelector('[data-node-app-where="this"]')
    assert.equal(await address(), 'https://fox.example.com')
    await page.keyboard.press('Escape')
  } finally { page.off('request', patch); await page.setRequestInterception(false) }
})

test('on a computer that is now on the internet, the switch only turns off', async () => {
  // Main's interfaces can't change here, so its answers get the facts such a computer has.
  let access = { open: true, saved: true }, turnedOff = 0
  const listener = () => ({ localOnly: !access?.open, publicNetwork: true, publicAddresses: ['203.0.113.9'], networkAddresses: [], networkAccess: access && { ...access, changed: false, offOnly: true } })
  const patch = async request => {
    const path = new URL(request.url()).pathname
    if (!/\/onboarding\/(commands|listener|network-access)$/.test(path)) return request.continue()
    if (path.endsWith('network-access')) {
      assert.deepEqual(JSON.parse(request.postData()), { allow: false })
      turnedOff++; access = { open: true, saved: false }
    }
    const facts = (await host.api('GET', '/api/nodes/onboarding/listener')).body
    if (!path.endsWith('commands')) return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...facts, ...listener(), failure: null }) })
    const response = await fetch(request.url(), { method: 'POST', headers: request.headers(), body: request.postData() })
    const body = await response.json()
    request.respond({ status: response.status, contentType: 'application/json', body: JSON.stringify({ ...body, listener: { ...body.listener, ...listener() } }) })
  }
  const toggle = '[data-node-network] [role="switch"]'
  await page.setRequestInterception(true); page.on('request', patch)
  try {
    await openNewNodes()
    await clickEnabled('[data-node-platform="windows"]')
    assert.match(await page.$eval('[data-node-network-exposed]', node => node.textContent), /directly on the internet.*Turn this off, then restart Foxwarm\.$/)
    assert.equal(await page.$eval(toggle, node => node.getAttribute('aria-checked')), 'true')
    assert.equal(await page.$('[data-node-network-address]'), null)
    // No pairing code with an address that is public or only works here.
    await page.waitForSelector('[data-node-app-connect]:disabled')
    assert.equal(await page.$('[data-node-network-first]'), null)
    await enter('Reachable address', `http://203.0.113.9:${host.port}`)
    await page.waitForSelector('[data-node-app-connect]:disabled')
    await enter('Reachable address', 'https://fox.example.com')
    await page.waitForSelector('[data-node-app-connect]:not(:disabled)')
    await shot('exposed-desktop-en')

    await clickEnabled(toggle)
    await page.waitForSelector('[data-node-network-waiting] [data-restart-steps]')
    assert.ok((await page.$eval('[data-node-network]', node => node.textContent)).includes('Other devices can no longer connect after you restart Foxwarm.'))
    assert.equal(await page.$('[data-node-network-exposed]'), null)
    await page.waitForSelector(toggle + '[aria-checked="false"]:disabled')
    await shot('exposed-off-desktop-en')
    // The restart leaves the advice for a computer on the internet.
    access = null
    await page.waitForSelector('[data-node-network="public"]', { timeout: 10000 })
    assert.equal(await page.$(toggle), null)
    assert.equal(turnedOff, 1)
    // Which addresses a code may carry doesn't depend on the switch.
    await page.waitForSelector('[data-node-app-connect]:not(:disabled)')
    for (const [value, allowed] of [[`http://203.0.113.9:${host.port}`, false], ['https://203.0.113.9', true], [host.origin, false]]) {
      await enter('Reachable address', value)
      await page.waitForSelector(`[data-node-app-connect]${allowed ? ':not(:disabled)' : ':disabled'}`)
    }
    assert.equal(await page.$('[data-node-public-address]'), null, 'the advice above explains it')
    await page.keyboard.press('Escape')
  } finally { page.off('request', patch); await page.setRequestInterception(false) }
})

test('the composer names master, except on a phone, where the Session menu does', async () => {
  assert.equal(await page.$eval('[data-node-picker-name]', node => node.textContent), 'master')
  await phone(); await openSession()
  await page.waitForSelector('.foxwarm-node-picker-trigger', { hidden: true })
  await desktop(); await openSession()
  await page.waitForSelector('[data-node-picker-name]')
})

test("an Activity shows the Node its own selection moved the Session to", async () => {
  scripts.set('switch', [[functionCall('select', 'node', { action: 'select', nodeId: 'worker-one' }), functionCall('pwd', 'exec', { command: 'pwd', summary: 'Print the working directory' })]])
  assert.equal((await host.api('POST', route(sessionId) + '/message', { text: 'Run pwd on the other computer KEY:switch' })).status, 202)
  await page.waitForSelector('[data-activity-node-switch="worker-one"]', { timeout: 30000 })
  assert.equal(await page.$eval('[data-activity-node-switch]', node => node.textContent.trim()), 'Execution node switched to worker-one')
  await page.waitForFunction(() => document.querySelector('[data-node-picker-name]')?.textContent === 'worker-one')
  // Another turn on the same Node doesn't repeat it.
  scripts.set('stay', [[functionCall('again', 'exec', { command: 'pwd', summary: 'Print the working directory' })]])
  assert.equal((await host.api('POST', route(sessionId) + '/message', { text: 'Again KEY:stay' })).status, 202)
  await page.waitForFunction(() => document.querySelectorAll('[data-timeline-activity]').length >= 2 && [...document.querySelectorAll('.foxwarm-chat-root, body')].some(root => root.textContent.includes('DONE-stay')), { timeout: 30000 })
  assert.equal((await page.$$('[data-activity-node-switch]')).length, 1)
  await shot('switch-desktop-en')
})

// Each turn's calls run through the real dispatch on a real CLI Node; the Activity shows only an
// actual move, in either direction and from a ToolScript.
test('Activities show real Node moves only', async () => {
  const moves = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'node-moves' })).body.sessionId
  const select = (id, node) => functionCall(id, 'ctl', { command: 'node select ' + node, summary: 'Select ' + node })
  const turns = [
    ['to-remote', [select('a', 'worker-one')], 'worker-one'],
    ['again', [select('b', 'worker-one')], null],
    ['fails', [select('c', 'missing-node')], null],
    ['to-master', [select('d', 'master')], 'master'],
    ['tool-call', [functionCall('e', 'node', { action: 'select', nodeId: 'worker-one' })], 'worker-one'],
    ['script', [functionCall('f', 'run_script', { summary: 'Select master', code: "return call_tool('ctl', {'command': 'node select master', 'summary': 'Select'})" })], 'master'],
    ['round-trip', [select('g', 'worker-one'), select('h', 'master')], null],
  ]
  for (const [key, calls] of turns) {
    scripts.set(key, [calls])
    assert.equal((await host.api('POST', route(moves) + '/message', { text: 'Move KEY:' + key })).status, 202)
    await until(async () => {
      if (errors.length) throw new Error(errors.join('\n'))
      const { body } = await host.api('GET', route(moves) + '/history')
      return !body.session.busy && JSON.stringify(body.messages ?? body.history ?? body).includes('DONE-' + key)
    }, 'turn ' + key, 30000)
  }
  const { body } = await host.api('GET', route(moves) + '/history')
  assert.equal(body.session.currentNode ?? 'master', 'master')
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), moves)
  await until(async () => (await page.$$('[data-timeline-activity]')).length === turns.length, 'every Activity rendered', 30000)
  const shown = await page.$$eval('[data-timeline-activity]', rows => rows.map(row => row.querySelector('[data-activity-node-switch]')?.getAttribute('data-activity-node-switch') ?? null))
  assert.deepEqual(shown, turns.map(turn => turn[2]))
  // The record is display metadata: no model request carries it.
  assert.ok(requestBodies.length > turns.length)
  assert.ok(requestBodies.every(text => !text.includes('placementBefore') && !text.includes('placementAfter')))
  await openSession()
})

test('screenshots in both languages and on a phone', { skip: !shots }, async () => {
  // Phones have no Nodes menu; New nodes opens from Management › Nodes.
  const capture = async (locale, suffix) => {
    await openSession(); await sleep(500); await shot(`switch-${suffix}-${locale}`)
    if (suffix === 'desktop') { await openNodesMenu(); await shot(`nodes-menu-${suffix}-${locale}`); await page.keyboard.press('Escape'); await openNewNodes() }
    else {
      await page.evaluate(() => { location.hash = '#nodes' }); await page.waitForSelector('[data-node-onboarding-open]', { visible: true })
      await page.click('[data-node-onboarding-open]'); await commandsLoaded(); await clickEnabled('[data-node-platform="linux"]'); await commandsLoaded()
    } await shot(`add-node-${suffix}-${locale}`); await page.keyboard.press('Escape')
  }
  // A second request, so the menus show one waiting.
  const pairing = (await readFile(join(host.data, 'state/node_token'), 'utf8')).trim()
  const remote = join(host.root, 'laptop'); await mkdir(join(remote, 'agents/main'), { recursive: true })
  second = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', host.origin, '--no-local-trigger', '--id', 'laptop', '--token', pairing, '--credentials-file', join(remote, 'state/credentials.json')], { cwd: remote, stdio: 'ignore', env: { ...process.env, FOXWARM_AGENTS_DIR: join(remote, 'agents') } })
  await until(async () => (await host.api('GET', '/api/nodes/onboarding/pending')).body.items.some(item => item.requestedName === 'laptop' && item.connected), 'the second pairing request', 30000)
  await setLocale('zh-CN'); await capture('zh-CN', 'desktop')
  await phone(); await capture('zh-CN', 'phone')
  await setLocale('en'); await capture('en', 'phone')
  await desktop()
})
