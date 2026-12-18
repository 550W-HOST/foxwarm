// Original App with an owned loopback-only Main and an official CLI Node asking to pair: the
// steps of connecting a second computer.
// - New nodes warns about a loopback address and the local-only listener, offers this
//   computer's network addresses, links the config file and defaults to a home directory.
// - The Nodes menu lists the pending request and approves it in place.
// - The composer's Node button names the current Node, master included, except master in a
//   narrow chat.
// - An Activity whose own Node selection moved the Session says so.
// FOXWARM_SECOND_DEVICE_SHOTS=<dir> also writes desktop and phone screenshots in en and zh-CN.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { functionCall } from './ctlModelCalls.mjs'

const host = await createHostFixture('second-device')
await writeFile(join(host.data, 'state/config.yaml'), (await readFile(join(host.data, 'state/config.yaml'), 'utf8')).replace('bot:\n', 'bot:\n  httpHost: 127.0.0.1\n'))
const shots = process.env.FOXWARM_SECOND_DEVICE_SHOTS
const scripts = new Map(), rounds = new Map(), errors = [], pageErrors = []
let page, client, second, sessionId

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
const setLocale = async locale => { await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale); await page.reload({ waitUntil: 'networkidle0' }); await page.waitForFunction(() => !!window.foxwarmTest?.switchToSession); await openSession() }
// The phone shell has no test helper; its route opens the Session.
const openSession = async () => { await page.evaluate(id => window.foxwarmTest?.switchToSession ? window.foxwarmTest.switchToSession(id) : (location.hash = '#session/' + encodeURIComponent(id)), sessionId); await page.waitForSelector('.foxwarm-node-picker-trigger', { visible: true }) }
const desktop = () => page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
const phone = () => page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
const shot = async name => { if (shots) { await sleep(300); await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) } }
const openNodesMenu = async () => { await page.click('[data-sidebar-nav="nodes"]'); await page.waitForSelector('[data-nodes-popover]', { visible: true }) }
const openNewNodes = async () => {
  await openNodesMenu(); await page.click('[data-nodes-footer-action="new"]')
  await page.waitForSelector('[data-node-platform="linux"]'); await page.click('[data-node-platform="linux"]')
  await page.waitForSelector('[data-node-address-notice]')
}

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
    for (const child of [client, second]) if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited }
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

test('New nodes warns about a loopback address and links the config file', async () => {
  await openNewNodes()
  assert.equal(await page.$eval('[data-node-address-notice]', node => node.getAttribute('data-node-address-notice')), 'loopback')
  const notice = await page.$eval('[data-node-address-notice]', node => node.textContent)
  assert.ok(notice.includes("Other computers can't connect with this address") && notice.includes('127.0.0.1') && notice.includes('bot.httpHost') && notice.includes('0.0.0.0'), notice)
  assert.equal(await page.$eval('input[aria-label="Installation directory"]', input => input.value), '~/foxwarm-node')
  assert.ok((await page.$eval('[data-node-command]', node => node.textContent)).includes("--dir='~/foxwarm-node'"))
  await shot('add-node-desktop-en')
  const addresses = await page.$$eval('[data-node-network-address]', items => items.map(item => item.getAttribute('data-node-network-address')))
  if (addresses.length) {
    // A network address replaces the loopback one; the listener stays local until Main restarts.
    await page.click('[data-node-network-address]')
    assert.equal(await page.$eval('input[aria-label="Reachable address"]', input => input.value), addresses[0])
    await until(async () => await page.$eval('[data-node-address-notice]', node => node.getAttribute('data-node-address-notice')) === 'local-only', 'the local-only notice')
    assert.equal(await page.$('[data-node-command]'), null, 'a changed address needs Update command')
  }
  await page.click('[data-node-address-config]')
  await page.waitForSelector('[data-management-section-content="config"]', { visible: true })
  assert.equal(await page.$('[data-node-address-notice]'), null, 'New nodes closed')
  await openSession()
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

test('the composer names master, except in a narrow chat', async () => {
  assert.equal(await page.$eval('[data-node-picker-name]', node => node.textContent), 'master')
  await phone(); await openSession()
  await until(async () => !(await page.$('[data-node-picker-name]')), 'master icon-only on a phone')
  assert.equal(await page.$eval('.foxwarm-node-picker-trigger', node => node.getAttribute('aria-label')), 'Execution node: master')
  await desktop(); await openSession()
  await page.waitForSelector('[data-node-picker-name]')
})

test("an Activity shows the Node its own selection moved the Session to", async () => {
  scripts.set('switch', [[functionCall('select', 'node', { action: 'select', nodeId: 'worker-one' }), functionCall('pwd', 'exec', { command: 'pwd', summary: 'Print the working directory' })]])
  assert.equal((await host.api('POST', route(sessionId) + '/message', { text: 'Run pwd on the other computer KEY:switch' })).status, 202)
  await page.waitForSelector('[data-activity-node-switch="worker-one"]', { timeout: 30000 })
  assert.equal(await page.$eval('[data-activity-node-switch]', node => node.textContent.trim()), '·Execution node switched to worker-one')
  await page.waitForFunction(() => document.querySelector('[data-node-picker-name]')?.textContent === 'worker-one')
  // Another turn on the same Node doesn't repeat it.
  scripts.set('stay', [[functionCall('again', 'exec', { command: 'pwd', summary: 'Print the working directory' })]])
  assert.equal((await host.api('POST', route(sessionId) + '/message', { text: 'Again KEY:stay' })).status, 202)
  await page.waitForFunction(() => document.querySelectorAll('[data-timeline-activity]').length >= 2 && [...document.querySelectorAll('.foxwarm-chat-root, body')].some(root => root.textContent.includes('DONE-stay')), { timeout: 30000 })
  assert.equal((await page.$$('[data-activity-node-switch]')).length, 1)
  await shot('switch-desktop-en')
})

test('screenshots in both languages and on a phone', { skip: !shots }, async () => {
  // Phones have no Nodes menu; New nodes opens from Management › Nodes.
  const capture = async (locale, suffix) => {
    await openSession(); await sleep(500); await shot(`switch-${suffix}-${locale}`)
    if (suffix === 'desktop') { await openNodesMenu(); await shot(`nodes-menu-${suffix}-${locale}`); await page.keyboard.press('Escape'); await openNewNodes() }
    else {
      await page.evaluate(() => { location.hash = '#nodes' }); await page.waitForSelector('[data-node-onboarding-open]', { visible: true })
      await page.click('[data-node-onboarding-open]'); await page.waitForSelector('[data-node-platform="linux"]'); await page.click('[data-node-platform="linux"]'); await page.waitForSelector('[data-node-address-notice]')
    }
    await page.evaluate(() => document.querySelector('[data-node-address-notice]').scrollIntoView({ block: 'center' })); await shot(`add-node-${suffix}-${locale}`); await page.keyboard.press('Escape')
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
