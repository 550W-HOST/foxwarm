// Original production App, managed Main and unchanged official CLI, all with owned data.
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
testEnvironment.initializeTestEnvironment()
import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'
import QRCode from 'qrcode'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { chooseSelectOption } from './selectDriver.mjs'

const env = { FOXWARM_SYNC_FILE_LOG: '0' }
const options = { env }
const fixture = await createHostFixture('node-onboarding', options)
const prefix = '/onboarding-proof', host = fixture.origin + prefix
env.FOXWARM_AGENTS_DIR = join(fixture.data, 'agents')
await writeFile(join(fixture.data, 'state/config.yaml'), `url: ${host}\nbot: {httpPort: ${fixture.port}, enableTrigger: false}\nvector: {enabled: false}\n`)
await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    models: [wire]\n')
const requests = [], created = [], clients = [], errors = []
let page, browser, delayBrowser = false, failBrowser = false
const delayedBrowser = [], abortedBrowser = []
async function screenshot(name) {
  if (!process.env.FOXWARM_E2E_SCREENSHOT_DIR) return
  await mkdir(process.env.FOXWARM_E2E_SCREENSHOT_DIR, { recursive: true })
  // The dialog is inside the viewport. Capturing beyond it makes Chromium resize the
  // window transiently, which can switch the App to its mobile shell and unmount the
  // open dialog before the next assertion.
  await (await page.$('[role="dialog"]')).screenshot({ path: join(process.env.FOXWARM_E2E_SCREENSHOT_DIR, name), captureBeyondViewport: false })
}
const api = (method, path, body) => fixture.api(method, prefix + path, body)
const nodes = async () => (await api('GET', '/api/nodes')).body.nodes
const approved = async () => Object.keys(JSON.parse(await readFile(join(fixture.data, 'state/nodes.json'), 'utf8').catch(error => { if (error.code === 'ENOENT') return '{"approvedNodes":{}}'; throw error })).approvedNodes)
async function click(text) {
  await page.waitForFunction(text => [...document.querySelectorAll('button')].some(button => (button.textContent.trim() === text || button.getAttribute('aria-label') === text) && !button.disabled), {}, text)
  const button = await page.evaluateHandle(text => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === text || button.getAttribute('aria-label') === text), text)
  assert(button.asElement(), 'Button: ' + text); await button.asElement().click(); await button.dispose()
}
// The dialog is platform-first; methods other than the recommended one sit under Other methods.
async function platform(id) {
  await page.waitForSelector(`[data-node-platform="${id}"]:not(:disabled)`)
  await page.click(`[data-node-platform="${id}"]`)
}
async function pick(platformId, method) {
  await platform(platformId)
  if (!await page.$(`[data-node-method="${method}"]`)) await page.click('[data-node-other-methods]')
  await page.click(`[data-node-method="${method}"]:not(:disabled)`)
}
async function assertQr(selector, value) {
  const { modules } = QRCode.create(value, { errorCorrectionLevel: 'M' })
  const actual = await page.$eval(selector, (image, size) => {
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight
    const context = canvas.getContext('2d'); context.drawImage(image, 0, 0)
    const scale = canvas.width / (size + 8), pixels = []
    for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
      pixels.push(context.getImageData(Math.floor((col + 4.5) * scale), Math.floor((row + 4.5) * scale), 1, 1).data[0] < 128 ? 1 : 0)
    }
    return pixels
  }, modules.size)
  assert.deepEqual(actual, [...modules.data], `QR pixels encode the expected payload: ${selector}`)
}
async function replace(label, value) {
  await page.$eval(`input[aria-label="${label}"]`, input => { input.focus(); input.select() })
  await page.keyboard.type(value)
}
const command = () => page.$eval('[data-node-command]', element => element.textContent)
async function readyCommand(fragment) {
  await page.waitForFunction(fragment => document.querySelector('[data-node-command]')?.textContent.includes(fragment), {}, fragment)
}
async function cli(name, args) {
  const root = join(fixture.root, name); await mkdir(join(root, 'agents'), { recursive: true })
  const child = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', host, '--credentials-file', join(root, 'credentials.json'), '--no-local-trigger', ...args], {
    cwd: root, env: { ...testEnvironment.isolatedApplicationEnv(root), FOXWARM_AGENTS_DIR: join(root, 'agents') }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const handle = { child, output: '' }; clients.push(handle)
  child.stdout.on('data', bytes => { handle.output += bytes }); child.stderr.on('data', bytes => { handle.output += bytes })
  return handle
}
try {
  await fixture.start()
  assert.equal((await api('POST', '/api/sessions', { agentId: 'main', sessionId: 'onboarding' })).status, 200)
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'], userDataDir: join(fixture.root, 'browser') })
  page = await browser.newPage()
  await page.setViewport({ width: 1024, height: 900, deviceScaleFactor: 2 })
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
  await page.evaluateOnNewDocument(() => {
    window.fixtureClipboard = ''
    window.failClipboard = false
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => {
      if (window.failClipboard) throw new Error('Clipboard unavailable')
      window.fixtureClipboard = text
    } } })
  })
  await page.setRequestInterception(true)
  page.on('request', request => {
    if (failBrowser && request.url().endsWith('/api/nodes/onboarding/browser')) {
      failBrowser = false
      void request.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Could not load Browser setup.' }) })
    } else if (delayBrowser && request.url().endsWith('/api/nodes/onboarding/browser')) delayedBrowser.push(request)
    else void request.continue()
  })
  page.on('requestfailed', request => {
    if (request.url().endsWith('/api/nodes/onboarding/browser')) abortedBrowser.push(request.failure()?.errorText)
  })
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(host + '/', { waitUntil: 'networkidle0' })
  await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', fixture.token); await page.click('button[type="submit"]')
  await page.waitForSelector('[data-workbench-status-bar]'); await waitForWebUiReady(page)
  page.on('request', request => requests.push({ url: request.url(), body: request.postData() || '' }))
  page.on('response', async response => {
    if (response.url().endsWith('/api/nodes/onboarding/create') && response.status() === 200) created.push(await response.json())
  })
  // Navigate through the real workbench status bar, not a replacement component fixture.
  await page.click('[data-workbench-status-bar] button[aria-label^="Nodes:"]')
  await page.waitForSelector('[data-workbench-status-popup] [aria-label="Node directory"]')
  await click('Open in System › Nodes'); await page.waitForSelector('[data-node-surface]')
  assert.equal(requests.filter(request => request.url.includes('/onboarding/commands')).length, 0)
  await click('New nodes'); await readyCommand('--pairing=')
  assert.equal(await page.$eval('[aria-label="Reachable address"]', input => input.value), host)
  const pairingToken = (await readFile(join(fixture.data, 'state/node_token'), 'utf8')).trim()
  assert((await command()).includes(pairingToken))
  assert.deepEqual(await approved(), [])
  failBrowser = true
  await platform('browser')
  await page.waitForFunction(() => document.querySelector('[role="alert"]')?.textContent === 'Could not load Browser setup.')
  assert.equal(await page.$eval('[aria-label="Browser pairing token"]', input => input.value), '')
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/browser')).length, 1, 'failed setup is not retried automatically')
  await platform('browser')
  assert.equal(await page.$('[data-node-command]'), null)
  assert.equal(await page.$eval('a[download]', link => new URL(link.href).pathname), prefix + '/node/browser-extension.zip')
  await page.waitForFunction(token => document.querySelector('[aria-label="Browser pairing token"]')?.value === token, {}, pairingToken)
  assert.equal(await page.$eval('ol li:nth-child(2)', item => item.textContent.includes('Load unpacked')), true)
  await screenshot('browser-onboarding-chrome.png')
  await chooseSelectOption(page, '[role="combobox"][aria-label="Browser package"]', 'firefox')
  assert.equal(await page.$eval('a[download]', link => new URL(link.href).pathname), prefix + '/node/browser-extension-firefox.zip')
  assert.equal((await fetch(host + '/node/browser-extension-firefox.zip')).status, 200)
  assert.equal(await page.$eval('ol li:nth-child(2)', item => item.textContent.includes('about:debugging') && item.textContent.includes('manifest.json') && !item.textContent.includes('Load unpacked')), true)
  await screenshot('browser-onboarding-firefox.png')
  await chooseSelectOption(page, '[role="combobox"][aria-label="Browser package"]', 'chrome')
  assert.equal(await page.$eval('a[download]', link => new URL(link.href).pathname), prefix + '/node/browser-extension.zip')
  await page.waitForSelector('[aria-label="Browser pairing token"]')
  assert.equal(await page.$eval('[aria-label="Browser pairing token"]', input => input.value), pairingToken)
  assert.equal(await page.$eval('[aria-label="Browser pairing token"]', input => input.type), 'text')
  await page.$eval('[aria-label="Browser pairing token"]', input => input.select())
  assert.equal(await page.$eval('[aria-label="Browser pairing token"]', input => input.value.slice(input.selectionStart, input.selectionEnd)), pairingToken)
  await click('Copy pairing token')
  await page.waitForFunction(() => document.querySelector('[aria-label="Copy pairing token"]').textContent === 'Copied')
  assert.equal(await page.evaluate(() => window.fixtureClipboard), pairingToken)
  await click('Copy Main server address')
  await page.waitForFunction(() => document.querySelector('[aria-label="Copy Main server address"]').textContent === 'Copied')
  assert.equal(await page.evaluate(() => window.fixtureClipboard), host)
  const browserReads = requests.filter(request => request.url.endsWith('/onboarding/browser')).length
  const commandReads = requests.filter(request => request.url.endsWith('/onboarding/commands')).length
  const editedAddress = "https://main.example.invalid/deploy'path/$literal"
  await replace('Browser Main server address', editedAddress)
  await click('Copy Main server address')
  await page.waitForFunction(address => window.fixtureClipboard === address, {}, editedAddress)
  assert.equal(await page.$eval('[aria-label="Browser pairing token"]', input => input.value), pairingToken)
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/browser')).length, browserReads, 'address edits do not reload the shared token')
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/commands')).length, commandReads)
  await page.evaluate(() => { window.failClipboard = true })
  await click('Copy pairing token')
  await page.waitForSelector('[role="alert"]')
  assert.match(await page.$eval('[role="alert"]', element => element.textContent), /Copy failed/)
  await page.evaluate(() => { window.failClipboard = false })
  await click('Copy pairing token')
  await page.waitForFunction(() => !document.querySelector('[role="alert"]'))
  await replace('Browser Main server address', host)
  assert.equal(await page.$eval('[aria-label="Browser Main server address"]', input => input.value), host)
  assert.equal(requests.filter(request => request.url.includes('/onboarding/create')).length, 0)
  await pick('linux', 'bareMetal')
  assert.equal(await page.$('[data-node-command]'), null, 'edited Browser address invalidates stale pairing commands')
  await click('Update command'); await readyCommand('--pairing=')
  // The default mode still runs the actual shared-token request/approve/register lifecycle.
  await cli('pairing-cli', ['--token', pairingToken, '--id', 'paired-browser'])
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Approve'))
  await click('Approve')
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/browser')).length, browserReads, 'pending approval does not reload credentials')
  await until(async () => (await nodes()).some(node => node.id === 'paired-browser' && node.online && node.executable), 'original pairing CLI registered')
  await page.click('input[type="radio"][name="node-authentication"]:not(:checked)')
  assert.equal(await page.$('[data-node-command]'), null)
  assert.deepEqual(await approved(), ['paired-browser'])
  await replace('Node name', 'browser-direct')
  await click('Create'); await readyCommand("--node-id='browser-direct'")
  await until(() => created.length === 1, 'explicit creation response')
  const credential = created[0], token = credential.authToken
  assert.equal(credential.baseUrl, host)
  assert.match(token, /^[a-f0-9]{64}$/)
  assert.deepEqual((await approved()).sort(), ['browser-direct', 'paired-browser'])
  await platform('browser')
  assert.equal(await page.$eval('[aria-label="Browser pairing token"]', input => input.value), pairingToken, 'Browser always uses the shared token, not the created Node credential')
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/browser')).length, browserReads, 'method switching reuses the modal-owned shared token')
  await pick('linux', 'bareMetal'); await page.click('[role="dialog"] input[type="checkbox"]'); await readyCommand('--install')
  await replace('Installation directory', "/opt/browser node's directory")
  assert.equal(await page.$('[data-node-command]'), null)
  await click('Update command'); await readyCommand("--dir='/opt/browser node'\"'\"'s directory'")
  assert((await command()).includes(token))
  const regeneration = requests.filter(request => request.url.includes('/onboarding/commands')).at(-1)
  assert.equal(JSON.parse(regeneration.body).authToken, token)
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/create')).length, 1)
  // The original Node client consumes exactly the returned direct credential and reconnects after Main restart.
  await cli('direct-cli', ['--auth-token', token, '--id', 'browser-direct'])
  await until(async () => (await nodes()).some(node => node.id === 'browser-direct' && node.online && node.executable), 'original direct-auth CLI registered')
  // An existing ID: the error offers to replace that Node's connection, and cancelling revokes nothing.
  const reissues = () => requests.filter(request => request.url.endsWith('/reissue-token')).length
  const openExisting = async () => {
    await click('Close New nodes'); await page.waitForSelector('[role="dialog"]', { hidden: true })
    await click('New nodes'); await readyCommand('--pairing=')
    await pick('linux', 'bareMetal')
    await page.click('input[type="radio"][name="node-authentication"]:not(:checked)')
    await replace('Node name', 'browser-direct')
    await page.waitForSelector('[data-node-exists] [data-node-replace-link]')
  }
  await openExisting()
  assert.match(await page.$eval('[data-node-exists]', element => element.textContent), /^browser-direct already exists\./)
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find(button => button.textContent.trim() === 'Create').disabled), true)
  await screenshot('existing-id-desktop.png')
  await page.click('[data-node-replace-link]'); await page.waitForSelector('[data-node-replace-offer]')
  await screenshot('replace-offer-desktop.png')
  await click('Cancel'); await page.waitForSelector('[data-node-exists]')
  await page.click('[data-node-replace-link]'); await page.click('[data-node-replace-continue]')
  await page.waitForSelector('[data-node-reconnect="bareMetal"]')
  assert.equal(await page.$eval('#node-onboarding-title', element => element.textContent), 'Reconnect browser-direct')
  assert.ok(await page.$('[data-node-platform="linux"][aria-pressed="true"]'))
  assert.ok(await page.$('[data-node-method="bareMetal"][aria-pressed="true"]'), 'the chosen method carries over')
  await click('Replace connection…'); await click('Cancel')
  await click('Close Reconnect'); await page.waitForSelector('[role="dialog"]', { hidden: true })
  assert.equal(reissues(), 0)
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/create')).length, 1, 'an existing ID creates nothing')
  assert((await nodes()).find(node => node.id === 'browser-direct').online, 'cancelling keeps the connection')
  // An ID taken after the Nodes list loaded: Main's conflict shows the same error, without creating anything.
  assert.equal((await api('POST', '/api/nodes/onboarding/create', { nodeId: 'late-node', baseUrl: host })).status, 200)
  await click('New nodes'); await readyCommand('--pairing=')
  await page.click('input[type="radio"][name="node-authentication"]:not(:checked)')
  await replace('Node name', 'late-node')
  // A directory refresh in between lists it instead, and Create stays disabled.
  const createsBefore = requests.filter(request => request.url.endsWith('/onboarding/create')).length
  await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find(button => button.textContent.trim() === 'Create' && !button.disabled)?.click())
  await page.waitForFunction(() => document.querySelector('[data-node-exists]')?.textContent.startsWith('late-node already exists.'))
  assert.equal(await page.$('[data-node-command]'), null)
  assert.equal(created.length, 1)
  const refused = requests.filter(request => request.url.endsWith('/onboarding/create')).length - createsBefore
  await click('Close New nodes'); await page.waitForSelector('[role="dialog"]', { hidden: true })
  // Confirmed: the old CLI is disconnected and the replacement authenticates under the same ID.
  await click('New nodes'); await readyCommand('--pairing=')
  await openExisting()
  await page.click('[data-node-replace-link]'); await page.click('[data-node-replace-continue]')
  await page.waitForSelector('[data-node-reconnect="bareMetal"]')
  await click('Replace connection…'); await click('Replace and show command')
  await page.waitForSelector('[aria-label="New Node token"]')
  const replacement = await page.$eval('[aria-label="New Node token"]', input => input.value)
  assert.notEqual(replacement, token)
  assert((await command()).includes(`--auth-token='${replacement}'`)); assert((await command()).includes("--node-id='browser-direct'"))
  await until(async () => !(await nodes()).find(node => node.id === 'browser-direct').online, 'the old CLI socket disconnects')
  await cli('replaced-cli', ['--auth-token', replacement, '--id', 'browser-direct'])
  await page.waitForSelector('[data-node-reconnect-status="connected"]', { timeout: 30_000 })
  await screenshot('reconnect-replaced-desktop.png')
  assert(!requests.some(request => request.url.includes(replacement)))
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/create')).length - refused, 1)
  const disk = await readFile(join(fixture.data, 'state/nodes.json'), 'utf8'); assert(!disk.includes(token)); assert(!disk.includes(replacement))
  const summaries = JSON.stringify((await api('GET', '/api/nodes')).body) + JSON.stringify((await api('GET', '/api/nodes/onboarding/pending')).body)
  assert(!summaries.includes(token)); assert(!summaries.includes('tokenHash'))
  assert(!fixture.output.includes(token)); assert(!fixture.output.includes(pairingToken))
  const log = await readFile(join(fixture.data, 'state/logs/foxwarm.log'), 'utf8')
  assert(!log.includes(token)); assert(!log.includes(pairingToken))
  const stores = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))
  assert(!stores.includes(pairingToken)); assert(!stores.includes(token))
  assert(!requests.some(request => request.url.includes(pairingToken) || request.url.includes(token)))
  await click('Close Reconnect')
  await page.waitForSelector('[role="dialog"]', { hidden: true })
  // A Browser credential request belongs only to its own mounted modal.
  delayBrowser = true
  await click('New nodes'); await readyCommand('--pairing=')
  await platform('browser')
  await until(() => delayedBrowser.length === 1, 'delayed Browser credential request')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[role="dialog"]', { hidden: true })
  delayBrowser = false
  for (const request of delayedBrowser.splice(0)) await request.continue().catch(() => {})
  await until(() => abortedBrowser.includes('net::ERR_ABORTED'), 'Browser request aborted on close')
  await click('New nodes'); await readyCommand('--pairing=')
  await platform('browser')
  await page.waitForFunction(token => document.querySelector('[aria-label="Browser pairing token"]')?.value === token, {}, pairingToken)
  await pick('linux', 'shell')
  assert.equal(await page.$('[data-node-command]'), null, 'closed direct credential is not reused')
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/create')).length - refused, 1)
  await click('Close New nodes')
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 })
  await page.goto(host + '/', { waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
  await click('Workspace tools'); await click('System')
  await page.waitForSelector('[data-system-tab="nodes"]')
  await page.click('[data-system-tab="nodes"]')
  await page.waitForSelector('[data-node-surface]')
  await click('New nodes'); await readyCommand('--pairing=')
  await platform('browser')
  await page.waitForFunction(token => document.querySelector('[aria-label="Browser pairing token"]')?.value === token, {}, pairingToken)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  assert.equal(await page.$eval('[role="dialog"]', dialog => dialog.scrollWidth > dialog.clientWidth), false)
  await screenshot('browser-onboarding-narrow.png')
  await platform('android')
  await page.waitForSelector('[data-android-download] img')
  const downloadQr = await page.$eval('[data-android-download] img', image => image.src)
  await assertQr('[data-android-download] img', 'https://foxwarm.net/android')
  assert.equal(await page.$eval('[data-android-download] a', link => link.href), 'https://foxwarm.net/android')
  assert.equal(await page.$('[data-android-pairing]'), null, 'download is available before creating a credential')
  assert.equal(await page.$eval('[data-android-download]', download => !!(download.compareDocumentPosition(document.querySelector('[aria-label="Main server address"]')) & Node.DOCUMENT_POSITION_FOLLOWING)), true)
  await screenshot('android-download-narrow.png')
  assert.equal(await page.$('[data-node-command]'), null)
  assert.equal(await page.$('input[name="node-authentication"]'), null)
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/create')).length - refused, 1, 'choosing Android does not create trust')
  await replace('Node ID', 'browser-phone')
  await click('Create')
  await page.waitForSelector('[data-android-pairing] img')
  await until(() => created.length === 2, 'Android creation response')
  const android = created[1]
  assert.deepEqual(android.androidPairing, { type: 'foxwarm-node', version: 1, baseUrl: host, nodeId: 'browser-phone', authToken: android.authToken })
  assert.equal(await page.$eval('[aria-label="Main server address"]', input => input.value), host)
  assert.equal(await page.$eval('[aria-label="Node ID"]', input => input.value), 'browser-phone')
  assert.equal(await page.$eval('[aria-label="Android credential"]', input => input.value), android.authToken)
  await assertQr('[data-android-pairing] img', JSON.stringify(android.androidPairing))
  assert.equal(await page.$eval('[data-android-download] img', image => image.src), downloadQr, 'creating a credential keeps the public download QR unchanged')
  await click('Copy credential')
  assert.equal(await page.evaluate(() => window.fixtureClipboard), android.authToken)
  assert.equal(await page.$eval('[role="dialog"]', dialog => dialog.scrollWidth > dialog.clientWidth), false)
  const androidStores = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))
  assert(!androidStores.includes(android.authToken))
  assert(!requests.some(request => request.url.includes(android.authToken)))
  await screenshot('android-onboarding-narrow.png')
  await click('Close New nodes')
  await click('New nodes'); await readyCommand('--pairing=')
  await platform('android')
  assert.equal(await page.$('[data-android-pairing]'), null, 'closing discards the Android credential and QR')
  await click('Close New nodes')
  // Foxwarm Node app: Connect creates the Node and hands the pairing link to the app in one click.
  // Headless Chromium has no handler for the scheme, so the attempt is recorded, not followed.
  await page.evaluate(() => { window.openedLinks = []; HTMLAnchorElement.prototype.click = function () { window.openedLinks.push(this.href) } })
  const channel = (await (await fetch(host + '/node/run.sh')).text()).match(/native-cli-node-latest-v(\d+)\.tar\.gz/)[1]
  await click('New nodes'); await readyCommand('--pairing=')
  await platform('windows')
  await page.waitForSelector('[data-node-method="windowsApp"][aria-pressed="true"]')
  assert.equal(await page.$eval('[data-node-app-download]', link => link.href), `https://foxwarm.net/downloads/foxwarm-node-win-x64-setup-latest-v${channel}.exe`)
  assert.equal(await page.$('[data-node-command]'), null)
  assert.equal(await page.$eval('[aria-label="Node name"]', input => input.value), 'windows-pc')
  assert.equal(await page.$eval('[aria-label="Reachable address"]', input => input.value), host)
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/create')).length - refused, 2, 'choosing the app method does not create trust')
  await page.click('[data-node-app-connect]')
  await page.waitForSelector('[data-node-app-open]')
  await until(() => created.length === 3, 'app creation response')
  const app = created[2]
  const link = await page.$eval('[data-node-app-open]', anchor => anchor.getAttribute('href'))
  assert.match(link, /^foxwarm-node:\/\/pair\?p=[A-Za-z0-9_-]+$/)
  const decoded = JSON.parse(Buffer.from(new URL(link).searchParams.get('p'), 'base64url').toString('utf8'))
  assert.deepEqual(decoded, app.androidPairing)
  assert.deepEqual(Object.keys(decoded), ['type', 'version', 'baseUrl', 'nodeId', 'authToken'])
  assert.deepEqual(decoded, { type: 'foxwarm-node', version: 1, baseUrl: host, nodeId: 'windows-pc', authToken: app.authToken })
  assert.deepEqual(await page.evaluate(() => window.openedLinks), [link], 'Connect opens the link in the same click')
  assert.equal(await page.$eval('[data-node-app-status]', element => element.textContent), 'Waiting for Foxwarm Node…')
  assert.equal(await page.$eval('[aria-label="Foxwarm Node pairing code"]', input => input.value), link)
  await click('Copy pairing code')
  assert.equal(await page.evaluate(() => window.fixtureClipboard), link)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  assert.equal(await page.$eval('[role="dialog"]', dialog => dialog.scrollWidth > dialog.clientWidth), false)
  await screenshot('app-connect-narrow.png')
  // A real CLI Node with exactly the decoded credential stands in for the app.
  await cli('app-cli', ['--auth-token', decoded.authToken, '--id', decoded.nodeId])
  await page.waitForSelector('[data-node-app-status="connected"]', { timeout: 30_000 })
  assert.equal(await page.$eval('[data-node-app-status]', element => element.textContent), 'windows-pc is connected.')
  await screenshot('app-connected-narrow.png')
  const appStores = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))
  assert(!appStores.includes(app.authToken)); assert(!appStores.includes(link))
  assert(!requests.some(request => request.url.includes(app.authToken) || request.url.includes(new URL(link).searchParams.get('p'))))
  await click('Close New nodes')
  await page.waitForSelector('[role="dialog"]', { hidden: true })
  await click('New nodes'); await readyCommand('--pairing=')
  await platform('windows')
  assert.equal(await page.$('[data-node-app-pairing]'), null, 'closing discards the pairing link')
  assert.equal(await page.$eval('[aria-label="Node name"]', input => input.value), 'windows-pc-2', 'the suggested name is new')
  // Connect under an existing ID offers to replace that Node's connection instead.
  await replace('Node name', 'windows-pc')
  await page.waitForSelector('[data-node-exists] [data-node-replace-link]')
  assert.equal(await page.$eval('[data-node-app-connect]', button => button.disabled), true)
  assert.equal(await page.$eval('[role="dialog"]', dialog => dialog.scrollWidth > dialog.clientWidth), false)
  await screenshot('existing-id-narrow.png')
  await page.click('[data-node-replace-link]'); await page.waitForSelector('[data-node-replace-offer]')
  await screenshot('replace-offer-narrow.png')
  await page.click('[data-node-replace-continue]')
  await page.waitForSelector('[data-node-reconnect="app"]')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  assert.equal(await page.$eval('[role="dialog"]', dialog => dialog.scrollWidth > dialog.clientWidth), false)
  await screenshot('reconnect-app-narrow.png')
  await click('Replace connection…')
  await screenshot('reconnect-confirm-narrow.png')
  await click('Replace and show pairing code')
  await page.waitForSelector('[data-node-replaced] [data-node-app-open]')
  assert.equal(await page.$eval('[role="dialog"]', dialog => dialog.scrollWidth > dialog.clientWidth), false)
  await screenshot('reconnect-replaced-narrow.png')
  await click('Close Reconnect'); await page.waitForSelector('[role="dialog"]', { hidden: true })
  assert.equal(requests.filter(request => request.url.endsWith('/onboarding/create')).length - refused, 3)
  await click('New nodes'); await readyCommand('--pairing=')
  // An app Node that never came online: closing offers its removal, which uses the existing DELETE.
  await platform('macos')
  await page.waitForSelector('[data-node-method="macosApp"][aria-pressed="true"]')
  assert.equal(await page.$eval('[data-node-app-download]', link => link.href), `https://foxwarm.net/downloads/foxwarm-node-osx-arm64-latest-v${channel}.zip`)
  await page.click('[data-node-app-connect]')
  await page.waitForSelector('[data-node-app-open]')
  await until(async () => (await approved()).includes('mac'), 'unused app Node created')
  await click('Close New nodes')
  await page.waitForSelector('[data-node-app-unused]')
  assert.match(await page.$eval('[data-node-app-unused]', element => element.textContent), /mac never connected/)
  await screenshot('app-unused-narrow.png')
  await click('Remove')
  await page.waitForSelector('[role="dialog"]', { hidden: true })
  assert(!(await approved()).includes('mac'))
  await click('New nodes'); await readyCommand('--pairing=')
  await platform('macos')
  await page.waitForSelector('[data-node-app-connect]:not(:disabled)')
  await page.click('[data-node-app-connect]')
  await page.waitForSelector('[data-node-app-open]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-node-app-unused]')
  await click('Keep')
  await page.waitForSelector('[role="dialog"]', { hidden: true })
  assert((await approved()).includes('mac'), 'Keep leaves the Node')
  await fixture.stop(); await fixture.start()
  await until(async () => (await nodes()).filter(node => node.id === 'browser-direct' && node.online && node.executable).length === 1, 'direct credential survives cold Main restart')
  assert.deepEqual((await approved()).sort(), ['browser-direct', 'browser-phone', 'late-node', 'mac', 'paired-browser', 'windows-pc'])
  assert.deepEqual(errors, [])
  console.log('Original App onboarding: visible Browser details and copy/error feedback, Chrome/Firefox packages and steps, edited address without credential reload, narrow layout, abort-on-close, default pairing and approval, explicit token creation, regeneration without rotation, secret-free storage/URLs/summaries/logs, the Foxwarm Node app method (channel downloads, one-click creation and link, decoded payload, online status from a real CLI, unused-Node removal and keep) and original CLI authentication across Main restart passed, with the existing-ID error, its replace offer and reconnect mode (cancel without revocation, the old CLI disconnected and the replacement authenticated).')
} catch (error) {
  console.error(fixture.output)
  throw error
} finally {
  for (const { child } of clients) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited }
  await browser?.close()
  await fixture.cleanup()
}
