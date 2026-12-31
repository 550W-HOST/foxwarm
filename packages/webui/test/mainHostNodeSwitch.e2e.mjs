// Original App with an owned Main, a scripted model and two official CLI Nodes: moving a Session
// between computers and choosing its working directory.
// - The composer's Node picker and `/node` clear the cwd when the Node changes, so `pwd` runs in
//   the new Node's default directory; selecting the same Node keeps it.
// - Killing the current Node shows Offline in words in the header and the composer within seconds.
// - Reconnect starts from New nodes' address and, for a loopback address, shows its notice.
// - The header path and New session's More options set the working directory; a child starts on
//   its parent's Node, and the dialog says so.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHostFixture, until, sleep, NEW_SESSION_DIALOG_TRIGGER } from './mainHostFixture.mjs'
import { functionCall } from './ctlModelCalls.mjs'
import { screenshotDir } from './screenshots.mjs'

const host = await createHostFixture('node-switch')
const shots = screenshotDir(import.meta.url)
const scripts = new Map(), rounds = new Map(), errors = [], pageErrors = []
const clients = new Map(), tokens = new Map()
let page, sessionId

const model = createServer(async (request, response) => {
  try {
    let text = ''; for await (const chunk of request) text += chunk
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
const session = async (id = sessionId) => (await host.api('GET', route(id) + '/history')).body.session
const homeOf = node => join(host.root, node)
const desktop = () => page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
const phone = () => page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
const shot = async name => { if (shots) { await sleep(300); await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) } }
const openSession = async (id = sessionId) => {
  await page.evaluate(value => window.foxwarmTest?.switchToSession ? window.foxwarmTest.switchToSession(value) : (location.hash = '#session/' + encodeURIComponent(value)), id)
  await page.waitForSelector('.foxwarm-chat-composer-form', { visible: true })
}
const subtitle = () => `[data-chat-session-id="${sessionId}"] [data-session-header-subtitle]`

async function startNode(node) {
  const home = homeOf(node)
  await mkdir(join(home, 'agents/main'), { recursive: true })
  // A restart reuses the token the Node was created with.
  if (!tokens.has(node)) tokens.set(node, (await host.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: host.origin, nodeId: node })).body.authToken)
  // A launch method makes the client report its launch facts, which Reconnect offers again.
  const client = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', host.origin, '--no-local-trigger', '--id', node, '--auth-token', tokens.get(node), '--credentials-file', join(home, 'credentials.json')], {
    cwd: home, stdio: 'ignore', env: { ...process.env, FOXWARM_AGENTS_DIR: join(home, 'agents'), FOXWARM_NODE_LAUNCH_METHOD: 'bareMetal', FOXWARM_NODE_LAUNCH_DIR: home },
  })
  clients.set(node, client)
  await until(async () => (await host.api('GET', '/api/nodes')).body.nodes.some(value => value.id === node && value.online), node + ' online', 30000)
}

async function pickNode(node) {
  await page.click('.foxwarm-node-picker-trigger')
  await page.waitForSelector(`[data-node-option="${node}"]:not([disabled])`)
  await page.click(`[data-node-option="${node}"]`)
  await page.waitForFunction(value => document.querySelector('[data-node-picker-name]')?.textContent === value, {}, node)
}

async function runPwd(key) {
  scripts.set(key, [[functionCall('pwd-' + key, 'exec', { command: 'pwd', summary: 'Print the working directory' })]])
  assert.equal((await host.api('POST', route(sessionId) + '/message', { text: 'Where am I KEY:' + key })).status, 202)
  let history
  await until(async () => {
    if (errors.length) throw new Error(errors.join('\n'))
    history = (await host.api('GET', route(sessionId) + '/history')).body
    return !history.session.busy && JSON.stringify(history).includes('DONE-' + key)
  }, 'turn ' + key, 30000)
  return JSON.stringify(history.messages ?? history)
}

before(async () => {
  await host.start()
  sessionId = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'node-switch' })).body.sessionId
  await startNode('node-a'); await startNode('node-b')
  page = await host.openApp()
  page.on('pageerror', error => pageErrors.push(error.message))
  await desktop(); await openSession()
})
after(async () => {
  try {
    for (const child of clients.values()) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited }
    model.close()
    if (page) await host.stop()
  } finally { await host.cleanup() }
  assert.deepEqual(errors, []); assert.deepEqual(pageErrors, [])
})

test('the picker and /node clear the cwd on a real move, so pwd runs in the new Node’s default directory', async () => {
  assert.equal((await host.api('POST', route(sessionId) + '/cwd', { cwd: host.root })).status, 200)
  await page.waitForFunction((selector, cwd) => document.querySelector(selector)?.textContent.includes(cwd), {}, subtitle(), host.root)

  await pickNode('node-a')
  await until(async () => (await session()).currentNode === 'node-a', 'node-a committed')
  assert.equal((await session()).cwd ?? null, null, 'the previous computer’s path is gone')
  await page.waitForFunction(selector => document.querySelector(`${selector} [data-session-header-cwd]`)?.textContent === 'Default directory', {}, subtitle())
  // The official CLI's default directory is the directory it was started in.
  const printed = node => '"output":' + JSON.stringify(homeOf(node) + '\n').slice(0, -1)
  const onA = await runPwd('on-a')
  assert.ok(onA.includes(printed('node-a')), onA.slice(-3000))
  await shot('switched-desktop-en')

  await pickNode('node-b')
  const onB = await runPwd('on-b')
  assert.ok(onB.includes(printed('node-b')), onB.slice(-3000))

  // Selecting the current Node again leaves a chosen directory alone.
  const kept = join(homeOf('node-b'), 'agents')
  assert.equal((await host.api('POST', route(sessionId) + '/cwd', { cwd: kept })).status, 200)
  assert.equal((await host.api('POST', route(sessionId) + '/node', { nodeId: 'node-b' })).body.session.cwd, kept)

  // The user's /node command follows the same rule.
  assert.equal((await host.api('POST', route(sessionId) + '/message', { text: '/node select node-a' })).status, 200)
  await until(async () => (await session()).currentNode === 'node-a', '/node moved the Session')
  assert.equal((await session()).cwd ?? null, null)
  await pickNode('node-b')
})

test('the header path changes the working directory in place', async () => {
  const path = join(homeOf('node-b'), 'agents')
  await page.click(`${subtitle()} [data-session-header-cwd]`)
  await page.waitForSelector('[data-session-header-cwd-input]')
  await page.type('[data-session-header-cwd-input]', path)
  await shot('header-cwd-edit-desktop-en')
  await page.keyboard.press('Enter')
  await page.waitForFunction((selector, value) => document.querySelector(`${selector} [data-session-header-cwd]`)?.textContent === value, {}, subtitle(), path)
  assert.equal((await session()).cwd, path)
  // Escape leaves it unchanged; an empty value returns to the default directory.
  await page.click(`${subtitle()} [data-session-header-cwd]`)
  await page.waitForSelector('[data-session-header-cwd-input]')
  await page.keyboard.type('/elsewhere'); await page.keyboard.press('Escape')
  await page.waitForFunction(selector => !document.querySelector(`${selector} [data-session-header-cwd-input]`), {}, subtitle())
  assert.equal((await session()).cwd, path)
  await page.click(`${subtitle()} [data-session-header-cwd]`)
  await page.waitForSelector('[data-session-header-cwd-input]')
  await page.$eval('[data-session-header-cwd-input]', input => input.select())
  await page.keyboard.press('Backspace'); await page.keyboard.press('Enter')
  await until(async () => ((await session()).cwd ?? null) === null, 'cwd back to the default')
})

test('killing the current Node shows Offline in words within seconds', async () => {
  const header = `${subtitle()} [data-session-header-node="node-b"]`
  await page.waitForSelector(header)
  assert.equal(await page.$(`${header} [data-session-header-node-status]`), null)
  const started = Date.now()
  clients.get('node-b').kill('SIGKILL')
  await page.waitForFunction(selector => document.querySelector(`${selector} [data-session-header-node-status]`)?.textContent === 'Offline'
    && document.querySelector('[data-node-picker-status]')?.textContent === 'Offline', { timeout: 10000 }, header)
  const seconds = (Date.now() - started) / 1000
  assert.ok(seconds < 5, `Offline appeared after ${seconds}s`)
  assert.equal(await page.$eval(header, node => node.title), 'Node: node-b · Offline')
  await shot('offline-desktop-en')
  await startNode('node-b')
  await page.waitForFunction(selector => !document.querySelector(`${selector} [data-session-header-node-status]`) && !document.querySelector('[data-node-picker-status]'), { timeout: 10000 }, header)
})

test('the page reads its Node directory once at a time, and again after sending to a remote Node', async () => {
  // Slow directory reads: Node notices arriving meanwhile wait for the running read.
  let inflight = 0, most = 0
  const reads = []
  const tracked = request => request.url().endsWith('/api/nodes') && request.method() === 'GET'
  await page.setRequestInterception(true)
  const onRequest = request => {
    if (!tracked(request)) { void request.continue(); return }
    inflight++; most = Math.max(most, inflight); reads.push(Date.now())
    setTimeout(() => { void request.continue() }, 1500)
  }
  const onDone = request => { if (tracked(request)) inflight-- }
  page.on('request', onRequest); page.on('requestfinished', onDone); page.on('requestfailed', onDone)
  try {
    const exited = once(clients.get('node-a'), 'exit'); clients.get('node-a').kill('SIGKILL'); await exited
    await sleep(400)
    await startNode('node-a')
    await until(() => inflight === 0 && reads.length >= 2 && Date.now() - reads.at(-1) > 2000, 'directory reads settle', 20000)
    assert.equal(most, 1, `${reads.length} reads, at most ${most} at once`)

    // Sending reads the directory again, for Nodes that raise no notice.
    await until(() => inflight === 0, 'idle')
    const count = reads.length
    scripts.set('send-read', [])
    await page.click(`.foxwarm-chat-root[data-chat-session-id="${sessionId}"] .foxwarm-chat-composer-textarea`)
    await page.keyboard.type('Ping KEY:send-read')
    await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
    await until(() => reads.length > count, 'a directory read after the send', 5000)
  } finally {
    page.off('request', onRequest); page.off('requestfinished', onDone); page.off('requestfailed', onDone)
    await page.setRequestInterception(false)
  }
  await until(async () => !(await session()).busy, 'turn done')
})

test('Reconnect warns about a loopback address, as New nodes does', async () => {
  await page.evaluate(() => { location.hash = '#nodes' })
  await page.waitForSelector('[data-node-menu="node-a"]', { visible: true })
  await page.click('[data-node-menu="node-a"]')
  await page.waitForSelector('[role="menu"] [data-context-menu-key="reconnect"]')
  await page.click('[role="menu"] [data-context-menu-key="reconnect"]')
  const address = 'input[aria-label="Main server address"]'
  await page.waitForSelector(`[data-node-reconnect] ${address}`)
  // The browser's own address is a loopback one, which another computer couldn't use, even if
  // this Node once connected with it: Main fills in its network address where it has one.
  const lan = (await host.api('GET', '/api/nodes/onboarding/listener')).body.networkAddresses[0]
  assert.equal(await page.$eval(address, input => input.value), lan ? `http://${lan}:${host.port}` : host.origin)
  await page.$eval(address, (input, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) }, host.origin)
  await page.waitForSelector('[data-node-reconnect] [data-node-address-notice="loopback"]')
  await page.evaluate(() => document.querySelector('[data-node-address-notice]').scrollIntoView({ block: 'center' }))
  await shot('reconnect-desktop-en')
  await page.keyboard.press('Escape')
  await openSession()
})

test('New session sets the working directory from More options', async () => {
  await page.click(NEW_SESSION_DIALOG_TRIGGER)
  await page.waitForSelector('[data-creation-more-options]')
  await page.click('[data-creation-more-options] summary')
  await page.waitForSelector('[data-creation-cwd]', { visible: true })
  assert.equal(await page.$eval('[data-creation-cwd]', input => input.value), '')
  assert.equal(await page.$eval('[data-creation-cwd]', input => input.placeholder), 'Default directory on master')
  await page.type('[data-creation-cwd]', host.root)
  await shot('new-session-cwd-desktop-en')
  const before = new Set((await host.api('GET', '/api/sessions')).body.sessions.map(row => row.id))
  await page.click('form[role="dialog"] button[type="submit"]')
  // The route sets the directory right after creating the Session; the dialog closes after both.
  await page.waitForFunction(() => !document.querySelector('form[role="dialog"]'))
  const created = (await host.api('GET', '/api/sessions')).body.sessions.find(row => !before.has(row.id))
  assert.equal((await session(created.id)).cwd, host.root)
  await openSession()
})

test('a new child starts on its parent’s Node, where the Agent’s directory does not apply', async () => {
  // The Agent's directory belongs to its default Node, master; the parent is on node-b.
  assert.equal((await host.api('PUT', '/api/agents/main', { defaultCwd: host.root })).status, 200)
  assert.equal((await session()).currentNode, 'node-b')
  await page.click(`[data-session-id="${sessionId}"]`, { button: 'right' })
  await page.waitForSelector('[role="menu"] [data-context-menu-key="create-child"]')
  await page.click('[role="menu"] [data-context-menu-key="create-child"]')
  await page.waitForSelector('[data-creation-more-options]')
  await page.click('[data-creation-more-options] summary')
  await page.waitForSelector('[data-creation-cwd]', { visible: true })
  assert.equal(await page.$eval('[data-creation-cwd]', input => input.value), '')
  assert.equal(await page.$eval('[data-creation-cwd]', input => input.placeholder), 'Default directory on node-b')
  // The Agent's directory typed by hand is a choice like any other and is sent.
  await page.type('[data-creation-cwd]', host.root)
  await shot('new-child-cwd-desktop-en')
  const before = new Set((await host.api('GET', '/api/sessions')).body.sessions.map(row => row.id))
  await page.click('form[role="dialog"] button[type="submit"]')
  await page.waitForFunction(() => !document.querySelector('form[role="dialog"]'))
  const created = (await host.api('GET', '/api/sessions')).body.sessions.find(row => !before.has(row.id))
  const child = await session(created.id)
  assert.equal(child.currentNode, 'node-b')
  assert.equal(child.cwd, host.root)
  assert.equal((await host.api('PUT', '/api/agents/main', { defaultCwd: null })).status, 200)
  await openSession()
})

test('screenshots on a phone, in Chinese and dark', { skip: !shots }, async () => {
  clients.get('node-b').kill('SIGKILL')
  await page.waitForSelector('[data-node-picker-status]', { timeout: 10000 })
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.reload({ waitUntil: 'networkidle0' }); await openSession()
  await page.waitForSelector(`${subtitle()} [data-session-header-node-status]`, { timeout: 10000 })
  await shot('offline-desktop-zh')
  await page.evaluate(() => localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'dark' })))
  await page.reload({ waitUntil: 'networkidle0' }); await openSession()
  await page.waitForSelector(`${subtitle()} [data-session-header-node-status]`, { timeout: 10000 })
  await shot('offline-desktop-zh-dark')
  await page.click(`${subtitle()} [data-session-header-cwd]`); await page.waitForSelector('[data-session-header-cwd-input]')
  await shot('header-cwd-edit-desktop-zh-dark')
  await page.keyboard.press('Escape')
  await phone(); await openSession()
  await page.waitForSelector('[data-node-picker-status]', { timeout: 10000 })
  await shot('offline-phone-zh-dark')
  await desktop()
})
