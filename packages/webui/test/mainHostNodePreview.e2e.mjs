// Node HTTP previews over a real C# Main in file mode, with a Provider Node that hands its pipe to
// the real CLI Node (`--stdio`). System › Nodes › Ports opens a page served inside the Node in a
// new window; a preview link opened directly bounces through preview-enter and sign-in; both pages
// complete a WebSocket round trip through the preview host. Run from the repository root after
// building the WebUI, Main and the CLI Node.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import { createHostFixture } from './mainHostFixture.mjs'
import { writeModelFixture } from './mainModelFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const DOMAIN = 'preview.test'
const NODE = 'fixture/svc'
const shots = screenshotDir(import.meta.url)
const cli = resolve(process.env.FOXWARM_TEST_CLI_NODE || 'dotnet/Foxwarm.CliNode/bin/Debug/net10.0/Foxwarm.CliNode')
const providerScript = resolve('dotnet/Foxwarm.Tests/Tools/Fixtures/node-provider-services.py')

// The application inside the Node: a page whose script echoes one WebSocket message.
const app = createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end(`<!doctype html><title>Inside the Node</title><p id="path">${new URL(request.url, 'http://x').pathname}</p><p id="ws">connecting</p>
<script>
const socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws')
socket.onopen = () => socket.send('ping ' + location.pathname)
socket.onmessage = event => { document.getElementById('ws').textContent = event.data }
socket.onerror = () => { document.getElementById('ws').textContent = 'error' }
</script>`)
})
const sockets = new WebSocketServer({ server: app, path: '/ws' })
const upgrades = []
sockets.on('connection', (socket, request) => {
  upgrades.push({ host: request.headers.host, origin: request.headers.origin })
  socket.on('message', data => socket.send('echo: ' + data))
})
app.listen(0, '127.0.0.1')
await once(app, 'listening')
const appPort = app.address().port

const options = { env: {}, chromeArgs: ['--no-proxy-server', `--host-resolver-rules=MAP *.${DOMAIN} 127.0.0.1`] }
const fixture = await createHostFixture('node-preview', options)
options.cwd = process.cwd()
const providerRoot = join(fixture.root, 'provider')
await mkdir(providerRoot, { recursive: true })
await mkdir(join(fixture.work, 'memory'), { recursive: true })
await writeFile(join(fixture.work, 'memory/ONBOOT.md'), ' \n')
await writeModelFixture(fixture.data, { default: 'r', providers: { r: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/r', models: ['wire'], contextLimit: 20000 } } })
await writeFile(join(fixture.data, 'state/config.yaml'), JSON.stringify({
  bot: { httpPort: fixture.port, enableWebUI: true, enableTrigger: false },
  vector: false, vectorMaintenance: false, sessionWorkers: false, dbWorkers: false, channels: {},
  url: fixture.origin + '/',
  previewDomain: DOMAIN,
  nodeProviders: { fixture: { type: 'executable', command: 'python3', args: [providerScript, providerRoot, 'cli-stdio', cli, process.env.DOTNET_ROOT], timeoutSeconds: 10 } },
}, null, 2))

const roundTrip = async (page, path) => {
  await page.waitForFunction(() => document.getElementById('ws')?.textContent?.startsWith('echo'), { timeout: 20000 })
  assert.equal(await page.$eval('#ws', element => element.textContent), `echo: ping ${path}`)
  assert.equal(await page.$eval('#path', element => element.textContent), path)
}

try {
  await fixture.start()
  const page = await fixture.openApp()
  const browser = page.browser()
  await page.setViewport({ width: 1400, height: 900 })
  await page.goto(fixture.origin + '/#nodes', { waitUntil: 'load' })

  // System › Nodes › Ports: the Node's discovered ports include the application's.
  await page.waitForSelector(`[data-node-ports-open="${NODE}"]`, { timeout: 30000 })
  await page.click(`[data-node-ports-open="${NODE}"]`)
  await page.waitForSelector(`[data-node-port-list] [data-node-port="${appPort}"]`, { timeout: 30000 })
  if (shots) { await mkdir(shots, { recursive: true }); await page.screenshot({ path: join(shots, 'main-host-node-ports.png') }) }

  const opened = new Promise(done => browser.once('targetcreated', async target => done(await target.page())))
  await page.click(`[data-node-port-list] [data-node-port="${appPort}"] [data-node-port-open]`)
  const popup = await opened
  await roundTrip(popup, '/')
  const previewOrigin = new URL(popup.url()).origin
  assert.match(new URL(popup.url()).hostname, new RegExp(`^[a-z2-7]{10}\\.${DOMAIN.replace('.', '\\.')}$`))
  assert.equal(new URL(popup.url()).port, String(fixture.port))
  assert.equal(await popup.evaluate(() => window.opener), null)
  // The dev server saw its own loopback origin, not the preview host.
  assert.deepEqual(upgrades.at(-1), { host: `localhost:${appPort}`, origin: `http://localhost:${appPort}` })
  await page.waitForSelector('[data-node-preview-list] [data-node-preview]')
  if (shots) await page.screenshot({ path: join(shots, 'main-host-node-ports-with-preview.png') })
  await popup.close()

  // A link posted in chat, opened in a browser profile that isn't signed in: preview host →
  // preview-enter → sign-in → grant → the page at its path.
  const guest = await browser.createBrowserContext()
  const visitor = await guest.newPage()
  await visitor.setViewport({ width: 1000, height: 700 })
  await visitor.goto(previewOrigin + '/docs/?tab=2', { waitUntil: 'load' })
  await visitor.waitForSelector('input[type="password"]')
  const bounced = new URL(visitor.url())
  assert.equal(bounced.origin + bounced.pathname, fixture.origin + '/preview-enter')
  assert.equal(bounced.searchParams.get('host'), new URL(previewOrigin).hostname)
  assert.equal(bounced.searchParams.get('path'), '/docs/?tab=2')
  if (shots) await visitor.screenshot({ path: join(shots, 'main-host-preview-enter-sign-in.png') })
  await visitor.type('input[type="password"]', fixture.token)
  await visitor.click('button[type="submit"]')
  await visitor.waitForFunction(origin => location.origin === origin, { timeout: 30000 }, previewOrigin)
  await roundTrip(visitor, '/docs/')
  assert.equal(new URL(visitor.url()).search, '?tab=2')

  // Deleting the preview revokes it: its host is gone, and the entry route refuses it.
  await page.click('[data-node-preview-list] [data-node-preview-delete]')
  await page.waitForSelector('[data-node-previews-empty]')
  assert.equal((await visitor.goto(previewOrigin + '/', { waitUntil: 'load' })).status(), 404)
  await visitor.goto(`${fixture.origin}/preview-enter?host=${new URL(previewOrigin).hostname}&path=%2F`, { waitUntil: 'load' })
  await visitor.waitForSelector('[data-preview-enter="error"] [role="alert"]', { timeout: 20000 })
  assert.equal(await visitor.$eval('[role="alert"]', element => element.textContent), 'This preview doesn’t exist or was deleted.')
  assert.equal(new URL(visitor.url()).origin, fixture.origin)
  console.log('Node preview browser test passed: port list, new window, sign-in bounce, WebSocket round trips, deletion.')
} finally {
  await fixture.cleanup()
  sockets.close()
  app.close()
}
