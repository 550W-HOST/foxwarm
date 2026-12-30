// Node HTTP previews over a real C# Main in file mode, with a Provider Node that hands its pipe to
// the real CLI Node (`--stdio`). System › Nodes › Ports opens a page served inside the Node in a
// new window; a Session on the Node opens a page address in its reply, and the Session panel and the
// phone's Session menu list the Node's pages; a preview link opened directly bounces through preview-enter and sign-in; both pages
// complete a WebSocket round trip through the preview host. Run from the repository root after
// building the WebUI, Main and the CLI Node.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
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

// The Session's model: one command on the Node, then a reply that names the page it serves.
const model = createServer(async (request, response) => {
  let raw = ''
  for await (const chunk of request) raw += chunk
  const ran = responsesHistory(JSON.parse(raw)).some(item => item.type === 'function_call_output')
  const output = ran
    ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `The pricing page is ready.\n\n- [Pricing](http://localhost:${appPort}/pricing?plan=team#faq)\n- Same page: \`http://127.0.0.1:${appPort}/pricing\`\n- [Website](https://example.com/)` }] }]
    : [functionCall('serve', 'exec', { summary: 'Start the page', command: 'echo started' })]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r' + Date.now(), output, usage: { input_tokens: 10, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

const options = { env: {}, chromeArgs: ['--no-proxy-server', `--host-resolver-rules=MAP *.${DOMAIN} 127.0.0.1`] }
const fixture = await createHostFixture('node-preview', options)
options.cwd = process.cwd()
const providerRoot = join(fixture.root, 'provider')
await mkdir(providerRoot, { recursive: true })
await mkdir(join(fixture.work, 'memory'), { recursive: true })
await writeFile(join(fixture.work, 'memory/ONBOOT.md'), ' \n')
await writeModelFixture(fixture.data, { default: 'r', providers: { r: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}/r`, models: ['wire'], contextLimit: 20000 } } })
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

  // A Session on the Node: its reply's page address opens the preview at that path and fragment.
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'pages' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId ?? created.body.session.id
  const session = '/api/sessions/' + encodeURIComponent(sessionId), chat = fixture.origin + '/#' + encodeURIComponent(sessionId)
  assert.equal((await fixture.api('POST', session + '/node', { nodeId: NODE })).status, 200)
  await fixture.api('POST', session + '/message', { text: 'Show me the pricing page' })
  await until(async () => (await fixture.api('GET', session + '/state')).body.session?.lastReplyExcerpt?.includes('pricing page is ready'), 'the reply')
  await page.evaluate(() => localStorage.setItem('foxwarm_session_panel_v1', JSON.stringify({ open: true, width: 360 })))
  await page.goto(chat, { waitUntil: 'load' })
  await page.reload({ waitUntil: 'load' })
  const link = '.foxwarm-chat-messages a[data-page-node]'
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, { timeout: 30000 }, link)
  assert.equal(await page.$eval(link, element => element.getAttribute('href')), `http://localhost:${appPort}/pricing?plan=team#faq`)
  const openFrom = async (from, selector) => {
    const next = new Promise(done => browser.once('targetcreated', async target => done(await target.page())))
    await from.bringToFront()
    // After a load the page around it is still filling in; a click on a moving element misses it.
    await from.waitForFunction(selector => {
      const { left, top } = document.querySelector(selector).getBoundingClientRect()
      const at = `${left},${top}`
      const seen = window.__settled
      if (seen?.at === at) return performance.now() - seen.since > 300
      window.__settled = { at, since: performance.now() }
      return false
    }, {}, selector)
    await from.click(selector)
    return next
  }
  const linked = await openFrom(page, link)
  await roundTrip(linked, '/pricing')
  const at = new URL(linked.url())
  assert.deepEqual([at.origin, at.pathname, at.search, at.hash], [previewOrigin, '/pricing', '?plan=team', '#faq'])
  assert.equal(await linked.evaluate(() => window.opener), null)
  await linked.close()

  // The Session panel lists the same Node's pages, the previewed one first.
  // It is the last section and starts collapsed, reading no ports; expanding it is remembered.
  const panelPorts = '[data-session-panel-section="previews"]'
  await page.bringToFront()
  await page.waitForSelector(`${panelPorts} [aria-expanded="false"]`)
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[data-session-panel-section]')].at(-1).dataset.sessionPanelSection), 'previews')
  assert.equal(await page.evaluate(() => performance.getEntriesByType('resource').some(entry => /\/ports$/.test(entry.name))), false)
  await page.click(`${panelPorts} [aria-expanded="false"]`)
  await page.waitForSelector(`${panelPorts} [data-page-port="${appPort}"]`, { timeout: 30000 })
  assert.equal(await page.$eval(`${panelPorts} [data-page-port]`, element => element.dataset.pagePort), String(appPort))
  const fromPanel = await openFrom(page, `${panelPorts} [data-page-port="${appPort}"]`)
  await roundTrip(fromPanel, '/')
  await fromPanel.close()
  await page.bringToFront()
  await page.reload({ waitUntil: 'load' })
  await page.waitForSelector(`${panelPorts} [data-page-port]`, { timeout: 30000 })
  // The sections above are still filling in and move this one.
  await page.$eval(`${panelPorts} [data-page-ports-others]`, button => button.click())
  await page.type(`${panelPorts} [data-page-port-form] input`, '70000')
  await page.keyboard.press('Enter')
  await page.waitForFunction(selector => document.querySelector(`${selector} [role="alert"]`)?.textContent === 'Enter a port from 1 to 65535.', {}, panelPorts)

  // A phone opens the list from the Session menu. Each look is captured when screenshots are on.
  for (const [locale, mode] of [['en', 'light'], ['zh-CN', 'dark']]) {
    const setup = target => target.evaluateOnNewDocument((locale, theme) => { localStorage.setItem('foxwarm_locale_v1', locale); localStorage.setItem('foxwarm_theme_selection_v3', theme) }, locale, JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode }))
    if (shots) {
      const look = await browser.newPage()
      await setup(look)
      await look.setViewport({ width: 1440, height: 900 })
      await look.goto(chat, { waitUntil: 'load' })
      await look.waitForSelector(`${panelPorts} [data-page-port]`, { timeout: 30000 })
      await look.waitForSelector(link)
      await look.hover(link)
      await sleep(900)
      const session = await look.createCDPSession()
      await writeFile(join(shots, `session-preview-desktop-${locale}-${mode}.png`), Buffer.from((await session.send('Page.captureScreenshot')).data, 'base64'))
      await look.close()
    }
    const phone = await browser.newPage()
    await setup(phone)
    await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await phone.goto(chat, { waitUntil: 'load' })
    await phone.waitForSelector(link, { timeout: 30000 })
    await phone.bringToFront()
    await sleep(500)
    await phone.click('.foxwarm-chat-root button[aria-label="' + (locale === 'en' ? 'Open session options' : '打开会话选项') + '"]')
    await phone.waitForSelector('[data-session-action="previews"]')
    await sleep(400)
    await phone.click('[data-session-action="previews"]')
    await phone.waitForSelector(`[data-page-ports-sheet] [data-page-port="${appPort}"]`, { timeout: 20000 })
    await sleep(500)
    if (shots) await phone.screenshot({ path: join(shots, `session-preview-phone-${locale}-${mode}.png`), captureBeyondViewport: false })
    if (locale === 'en') {
      const fromPhone = await openFrom(phone, `[data-page-ports-sheet] [data-page-port="${appPort}"]`)
      await roundTrip(fromPhone, '/')
      await fromPhone.close()
    }
    await phone.close()
  }
  await page.bringToFront()
  await page.goto(fixture.origin + '/#nodes', { waitUntil: 'load' })
  await page.waitForSelector(`[data-node-ports-open="${NODE}"]`, { timeout: 30000 })
  await page.click(`[data-node-ports-open="${NODE}"]`)
  await page.waitForSelector('[data-node-preview-list] [data-node-preview]', { timeout: 30000 })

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
  if (shots) {
    // The login page lets its brand, panel and fox finish arriving before the screenshot.
    await visitor.waitForFunction(() => document.getAnimations().filter(entry => entry.effect?.getTiming().iterations !== Infinity).every(entry => entry.playState === 'finished'), { timeout: 5000 })
    await visitor.screenshot({ path: join(shots, 'main-host-preview-enter-sign-in.png') })
  }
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
  model.close()
  app.close()
}
