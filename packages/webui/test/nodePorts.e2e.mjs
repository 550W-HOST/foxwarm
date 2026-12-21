// System › Nodes › Ports against a recorded mock API: Ports placement, discovered and manual ports,
// the synchronous new-window open, preview reuse, deletion and refused grant URLs.
import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { screenshotDir as screenshotDirFor } from './screenshots.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const componentEntry = fileURLToPath(new URL('../src/components/SystemNodes.tsx', import.meta.url))
const themeEntry = fileURLToPath(new URL('../src/theme/index.ts', import.meta.url))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const screenshotDir = screenshotDirFor(import.meta.url)

let browser, page, server, origin, port
let calls = []
let state

const previewUrl = id => `http://${id}.preview.test:${port}/`
function resetState() {
  calls = []
  state = {
    discoverySupported: true,
    published: [
      { protocol: 'tcp', port: 25565, publicHost: 'ports.example.test', publicPort: 41421 },
      { protocol: 'udp', port: 25565, publicHost: 'ports.example.test', publicPort: 41309 },
    ],
    ports: [{ port: 5173, family: 'ipv4', processName: 'node' }, { port: 5173, family: 'ipv6' }, { port: 8000, family: 'ipv4', processName: 'python3' }],
    previews: [{ id: 'p8000aaaaa', node: 'build-box', port: 8000 }],
    grantOrigin: null,
    createStatus: 200,
  }
}

async function buildFixtureBundle() {
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import SystemNodes from ${JSON.stringify(componentEntry)}
    import { initializeThemeRuntime, setThemeSelection } from ${JSON.stringify(themeEntry)}
    import { setLocalePreference } from './src/i18n'
    import { parseWebUiNodeTargets } from './src/nodeTargets'
    initializeThemeRuntime()
    const params = new URLSearchParams(location.search)
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('mode') || 'light' })
    if (params.get('blockPopups')) window.open = () => null
    const node = (id, displayName, services, extra = {}) => ({ id, type: 'cli-node', displayName, online: true, services, protocolStatus: 'compatible', ...extra })
    const nodes = parseWebUiNodeTargets({ nodes: [
      { ...node('master', 'master', { 'vscode-fs': 1 }), type: 'master' },
      node('build-box', 'Build box', { 'vscode-fs': 1, 'port-tunnel': 1 }),
      node('mac-mini', 'Mac mini', { 'vscode-fs': 1, 'port-tunnel': 1 }),
      node('old-box', 'Old box', { 'vscode-fs': 1 }),
      node('gone-box', 'Gone box', { 'port-tunnel': 1 }, { online: false }),
      node('pool/game', 'Game server', { 'vscode-fs': 1 }, { type: 'container', portPublishing: true }),
    ] })
    const support = { enabled: params.get('previews') !== 'off', master: params.get('master') !== 'off' }
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(
      React.createElement('main', { className: 'min-h-screen bg-fw-canvas p-6 text-fw-text' },
        React.createElement(SystemNodes, { nodes, previewSupport: support, sessions: [], sessionCounts: new Map(), phone: innerWidth < 768, onNodesChanged: async () => {}, onShowSessions: () => {} }))))
  `
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: { contents: source, loader: 'tsx', resolveDir: packageRoot, sourcefile: 'node-ports-fixture.tsx' },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false,
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

const json = (response, status, body) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }
const withUrl = preview => ({ ...preview, url: previewUrl(preview.id) })

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the Ports browser test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const bundle = await buildFixtureBundle()
  server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture')
    const host = (request.headers.host || '').split(':')[0]
    let body = ''
    for await (const chunk of request) body += chunk
    if (host.endsWith('.preview.test')) {
      if (url.pathname === '/favicon.ico') { response.writeHead(404); response.end(); return }
      calls.push({ preview: host, path: url.pathname + url.search })
      if (url.pathname === '/__foxwarm/preview/enter') { response.writeHead(303, { Location: '/' }); response.end(); return }
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end(`<!doctype html><title>Preview ${host}</title><p id="preview">${host}</p>`)
      return
    }
    if (url.pathname.startsWith('/api/')) calls.push({ method: request.method, path: url.pathname, ...(body ? { body: JSON.parse(body) } : {}) })
    if (url.pathname === '/api/nodes/onboarding/pending') return json(response, 200, { items: [], total: 0, offset: 0 })
    const published = '/api/nodes/pool%2Fgame/published-ports'
    if (url.pathname === published) return json(response, 200, { ports: state.published })
    if (url.pathname === published + '/udp/25565' && request.method === 'DELETE') {
      state.published = state.published.filter(item => item.protocol !== 'udp')
      return json(response, 200, { removed: true })
    }
    let match
    if ((match = url.pathname.match(/^\/api\/nodes\/([^/]+)\/ports$/))) {
      const node = decodeURIComponent(match[1])
      return json(response, 200, {
        ports: state.discoverySupported && node === 'build-box' ? state.ports : [],
        previews: state.previews.filter(preview => preview.node === node).map(withUrl),
        discoverySupported: node === 'build-box' && state.discoverySupported,
      })
    }
    if (url.pathname === '/api/previews' && request.method === 'POST') {
      if (state.createStatus !== 200) return json(response, state.createStatus, { error: 'Preview limit reached', code: 'limit', limit: 'previews' })
      const { node, port: target } = JSON.parse(body)
      let preview = state.previews.find(item => item.node === node && item.port === target)
      if (!preview) state.previews.push(preview = { id: `p${target}${'b'.repeat(9 - String(target).length)}`.slice(0, 10), node, port: target })
      return json(response, 200, withUrl(preview))
    }
    if ((match = url.pathname.match(/^\/api\/previews\/([^/]+)\/grant$/))) {
      const preview = state.previews.find(item => item.id === match[1])
      if (!preview) return json(response, 404, { error: 'Preview not found', code: 'PreviewNotFound' })
      const grantOrigin = state.grantOrigin || previewUrl(preview.id).slice(0, -1)
      return json(response, 200, { url: `${grantOrigin}/__foxwarm/preview/enter?grant=g-${preview.id}`, preview: withUrl(preview) })
    }
    if ((match = url.pathname.match(/^\/api\/previews\/([^/]+)$/)) && request.method === 'DELETE') {
      state.previews = state.previews.filter(item => item.id !== match[1])
      return json(response, 200, { id: match[1], deleted: true })
    }
    if (url.pathname.startsWith('/api/')) return json(response, 404, { error: 'Not found' })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
  origin = `http://127.0.0.1:${port}`
  browser = await puppeteer.launch({
    executablePath: chromiumPath, headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server', '--host-resolver-rules=MAP *.preview.test 127.0.0.1'],
  })
  page = await browser.newPage()
})

after(async () => {
  await browser?.close()
  await new Promise(resolve => server?.close(resolve))
})

beforeEach(() => resetState())

async function load(query = '') {
  await page.setViewport({ width: 1100, height: 760 })
  await page.goto(`${origin}/${query}`, { waitUntil: 'load' })
  await page.waitForSelector('[data-system-node-id="build-box"]')
}

async function openPorts(node = 'build-box') {
  await page.click(`[data-node-ports-open="${node}"]`)
  await page.waitForSelector(`dialog[data-node-ports="${node}"][open]`)
}

const apiCalls = () => calls.filter(call => call.method && call.path !== '/api/nodes/onboarding/pending')
const nextWindow = () => new Promise(resolve => browser.once('targetcreated', async target => resolve(await target.page())))

test('Node details copy and unpublish a public address independently of private previews', async () => {
  const toggle = '[data-system-node-id="pool/game"] button[aria-expanded]'
  const udp = '[data-published-port="UDP 25565"]'
  for (const [width, height, lang, mode] of [[1440, 900, 'en', 'light'], [390, 844, 'zh-CN', 'dark'], [390, 844, 'en', 'light'], [1440, 900, 'zh-CN', 'dark']]) {
    await page.setViewport({ width, height, hasTouch: width < 768 })
    await page.goto(`${origin}/?lang=${lang}&mode=${mode}&previews=off`)
    await page.waitForSelector(toggle)
    assert.equal(await page.$('[data-published-ports]'), null)
    await page.click(toggle)
    await page.waitForSelector(udp)
    assert.match(await page.$eval(udp, row => row.textContent), /ports\.example\.test:41309/)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    if (width < 768) assert.ok(await page.$eval(`${udp} button`, button => button.offsetHeight >= 44 && button.offsetWidth >= 44))
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/published-${width}-${lang}-${mode}.png`, captureBeyondViewport: false })
  }
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text } } }))
  await page.click(`${udp} button`)
  await page.waitForFunction(() => window.copied === 'ports.example.test:41309')
  await page.click(`${udp} button:last-child`)
  await page.waitForSelector('dialog[data-confirm-dialog][open]')
  assert.equal(apiCalls().some(call => call.method === 'DELETE'), false)
  await page.click('[data-confirm-dialog-confirm]')
  await page.waitForSelector(udp, { hidden: true })
  assert.deepEqual(apiCalls().filter(call => call.method === 'DELETE'), [{ method: 'DELETE', path: '/api/nodes/pool%2Fgame/published-ports/udp/25565' }])
  assert.ok(await page.$('[data-published-port="TCP 25565"]'))
})

test('Ports appears only on Nodes that can serve previews', async () => {
  await load()
  const withPorts = await page.$$eval('[data-node-ports-open]', buttons => buttons.map(button => button.getAttribute('data-node-ports-open')))
  assert.deepEqual(withPorts, ['master', 'build-box', 'mac-mini'])
  assert.equal(await page.$eval('[data-node-ports-open="build-box"]', button => button.getAttribute('aria-label')), 'Ports on Build box')
  await load('?master=off')
  assert.deepEqual(await page.$$eval('[data-node-ports-open]', buttons => buttons.map(button => button.getAttribute('data-node-ports-open'))), ['build-box', 'mac-mini'])
  await load('?previews=off')
  assert.equal((await page.$$('[data-node-ports-open]')).length, 0)
})

test('the port list shows discovered ports and previews, and opens a port in a new window', async () => {
  await load()
  await openPorts()
  await page.waitForSelector('[data-node-port-list]')
  assert.equal(await page.$('[role="alert"]'), null)
  assert.deepEqual(await page.$$eval('[data-node-port]', rows => rows.map(row => row.textContent)), ['5173nodeOpen', '8000python3Open'])
  assert.deepEqual(await page.$$eval('[data-node-preview]', rows => rows.map(row => row.getAttribute('data-node-preview'))), ['p8000aaaaa'])
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Port')
  if (screenshotDir) { await mkdir(screenshotDir, { recursive: true }); await page.screenshot({ path: `${screenshotDir}/node-ports.png` }) }

  calls = []
  const opened = nextWindow()
  await page.click('[data-node-port-list] [data-node-port-open="5173"]')
  const popup = await opened
  await popup.waitForSelector('#preview')
  assert.equal(popup.url(), `http://p5173bbbbb.preview.test:${port}/`)
  assert.equal(await popup.evaluate(() => window.opener), null)
  assert.deepEqual(apiCalls().slice(0, 2), [
    { method: 'POST', path: '/api/previews', body: { node: 'build-box', port: 5173 } },
    { method: 'POST', path: '/api/previews/p5173bbbbb/grant', body: { path: '/' } },
  ])
  assert.deepEqual(calls.filter(call => call.preview).map(call => call.path), ['/__foxwarm/preview/enter?grant=g-p5173bbbbb', '/'])
  await popup.close()
  await page.waitForFunction(() => document.querySelectorAll('[data-node-preview]').length === 2)
})

test('an existing preview is reused, and Delete removes it', async () => {
  await load()
  await openPorts()
  await page.waitForSelector('[data-node-preview="p8000aaaaa"]')
  calls = []
  const opened = nextWindow()
  await page.click('[data-node-preview="p8000aaaaa"] [data-node-port-open="8000"]')
  const popup = await opened
  await popup.waitForSelector('#preview')
  assert.deepEqual(apiCalls(), [{ method: 'POST', path: '/api/previews/p8000aaaaa/grant', body: { path: '/' } }])
  await popup.close()

  calls = []
  await page.click('[data-node-preview-delete="p8000aaaaa"]')
  await page.waitForSelector('[data-node-previews-empty]')
  assert.deepEqual(apiCalls()[0], { method: 'DELETE', path: '/api/previews/p8000aaaaa' })
})

test('without port discovery the user enters a port by hand', async () => {
  await load()
  await openPorts('mac-mini')
  await page.waitForSelector('[data-node-ports-unsupported]')
  assert.equal(await page.$('[data-node-port-list]'), null)

  calls = []
  await page.type('input[aria-label="Port"]', '70000')
  await page.click('[data-node-port-form] button[type="submit"]')
  assert.equal(await page.$eval('dialog [role="alert"]', alert => alert.textContent), 'Enter a port from 1 to 65535.')
  assert.equal(apiCalls().length, 0)

  await page.$eval('input[aria-label="Port"]', input => { input.select() })
  await page.type('input[aria-label="Port"]', '3000')
  const opened = nextWindow()
  await page.keyboard.press('Enter')
  const popup = await opened
  await popup.waitForSelector('#preview')
  assert.equal(popup.url(), `http://p3000bbbbb.preview.test:${port}/`)
  assert.deepEqual(apiCalls().slice(0, 2), [
    { method: 'POST', path: '/api/previews', body: { node: 'mac-mini', port: 3000 } },
    { method: 'POST', path: '/api/previews/p3000bbbbb/grant', body: { path: '/' } },
  ])
  await popup.close()
})

test('a grant for another origin closes the window and is never followed', async () => {
  await load()
  await openPorts()
  await page.waitForSelector('[data-node-preview="p8000aaaaa"]')
  state.grantOrigin = `http://evil.preview.test:${port}`
  calls = []
  const opened = nextWindow()
  await page.click('[data-node-preview="p8000aaaaa"] [data-node-port-open="8000"]')
  const popup = await opened
  await page.waitForFunction(() => document.querySelector('dialog [role="alert"]')?.textContent === 'Couldn’t open the preview. Try again.')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(popup.isClosed(), true)
  assert.equal(calls.filter(call => call.preview).length, 0)
})

test('refusals show product messages without opening a page', async () => {
  await load()
  await openPorts()
  await page.waitForSelector('[data-node-port-list]')
  state.createStatus = 429
  const opened = nextWindow()
  await page.click('[data-node-port-list] [data-node-port-open="5173"]')
  const popup = await opened
  await page.waitForFunction(() => document.querySelector('dialog [role="alert"]')?.textContent === 'Preview limit reached. Delete a preview to open another.')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(popup.isClosed(), true)

  await load('?blockPopups=1')
  await openPorts()
  await page.waitForSelector('[data-node-port-list]')
  calls = []
  await page.click('[data-node-port-list] [data-node-port-open="5173"]')
  assert.equal(await page.$eval('dialog [role="alert"]', alert => alert.textContent), 'Your browser blocked the new window. Allow pop-ups for this site and try again.')
  assert.equal(apiCalls().length, 0)
})
