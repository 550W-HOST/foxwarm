// The built index.html starts the startup chain's lazy chunks with the entry. An inline step
// preloads the catalog of the language the app will use and, on a standalone page, the mode root
// and the full workbench as far as the last standalone start went. Served under a deployment
// prefix, every request stays relative to it.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { extname, normalize } from 'node:path'
import puppeteer from 'puppeteer-core'

const dist = new URL('../dist/', import.meta.url)
const PREFIX = '/tenant/main/'
let html, server, origin, browser

before(async () => {
  html = await readFile(new URL('index.html', dist), 'utf8')
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
  server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://local').pathname
    if (!path.startsWith(PREFIX) || path.startsWith(PREFIX + 'api/')) { response.writeHead(401).end(); return }
    const file = normalize(path.slice(PREFIX.length) || 'index.html')
    try {
      const body = await readFile(new URL(file, dist))
      response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }).end(body)
    } catch { response.writeHead(404).end() }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
})
after(async () => { await browser?.close(); server?.close() })

const chunk = name => new RegExp(`^\\./assets/${name}-[A-Za-z0-9_-]{8}\\.js$`)
const has = (hrefs, name) => hrefs.some(href => chunk(name).test(href))

test('the build lists the startup chunks in the inline step, not as static links', () => {
  const step = html.match(/<script data-foxwarm-startup-preload>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(step, 'inline startup preload step')
  const listed = [...step.matchAll(/"(\.\/assets\/[^"]+\.js)"/g)].map(match => match[1])
  for (const href of listed) assert.match(href, /^\.\/assets\/[^/]+\.js$/, 'deployment-relative chunk URL')
  for (const name of ['WebUiModeRoot', 'webUiMode', 'App', 'Chat', 'ContextMenu', 'zh-CN']) assert.ok(has(listed, name), `${name} is listed`)
  for (const name of ['SimpleApp', 'ModeChoiceScreen', 'SetupView', 'TerminalView', 'SystemView', 'LogsView', 'ChartRenderer', 'WebUiIdentityApp', 'PopupWebUiApp', 'EmbeddedWebUiApp'])
    assert.ok(!has(listed, name), `${name} is not listed`)
  // Only the entry's own static dependencies remain static links.
  const links = [...html.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)].map(match => match[1])
  for (const name of ['WebUiModeRoot', 'App', 'Chat', 'zh-CN']) assert.ok(!has(links, name), `${name} has no static link`)
})

async function load({ languages = ['en-US'], stored, root, search = '' }) {
  const page = await browser.newPage()
  const requests = []
  page.on('request', request => requests.push(new URL(request.url()).pathname))
  await page.evaluateOnNewDocument((languages, stored, root) => {
    Object.defineProperty(navigator, 'languages', { get: () => languages })
    Object.defineProperty(navigator, 'language', { get: () => languages[0] })
    if (stored) localStorage.setItem('foxwarm_locale_v1', stored); else localStorage.removeItem('foxwarm_locale_v1')
    if (root) localStorage.setItem('foxwarm_boot_root_v1', root); else localStorage.removeItem('foxwarm_boot_root_v1')
  }, languages, stored, root)
  await page.goto(origin + PREFIX + search, { waitUntil: 'networkidle0' })
  const preloaded = await page.$$eval('link[rel="modulepreload"]:not([data-foxwarm-boot-resource])', links => links.map(link => link.getAttribute('href')))
  await page.close()
  return { requests, preloaded }
}

test('the catalog of the language the page will use loads before the auth check', async () => {
  const chinese = await load({ languages: ['zh-CN', 'en'] })
  assert.ok(has(chinese.preloaded, 'zh-CN'))
  for (const path of chinese.requests) assert.ok(path.startsWith(PREFIX), path)
  const catalog = chinese.requests.findIndex(path => /\/assets\/zh-CN-[^/]+\.js$/.test(path))
  const auth = chinese.requests.indexOf(PREFIX + 'api/auth/session')
  assert.ok(catalog >= 0 && auth > catalog, 'catalog requested before /api/auth/session')

  assert.ok(!has((await load({ languages: ['en-US'] })).preloaded, 'zh-CN'))
  // The stored choice wins over the browser language, as in the app.
  assert.ok(has((await load({ languages: ['en-US'], stored: 'zh-CN' })).preloaded, 'zh-CN'))
  assert.ok(!has((await load({ languages: ['zh-CN'], stored: 'en' })).preloaded, 'zh-CN'))
})

test('the workbench is preloaded only where a standalone start will show it', async () => {
  const first = await load({})
  for (const name of ['WebUiModeRoot', 'App', 'Chat']) {
    assert.ok(has(first.preloaded, name), `first visit preloads ${name}`)
    assert.ok(first.requests.some(path => new RegExp(`/assets/${name}-[^/]+\\.js$`).test(path)), `${name} fetched`)
  }
  assert.ok(has((await load({ root: 'workbench' })).preloaded, 'App'))

  const simple = await load({ root: 'simple', languages: ['zh-CN'] })
  assert.ok(has(simple.preloaded, 'WebUiModeRoot') && !has(simple.preloaded, 'App'), 'simple mode: mode root only')
  assert.ok(has(simple.preloaded, 'zh-CN'), 'the catalog stays unconditional')

  const identity = await load({ root: 'identity' })
  assert.ok(!has(identity.preloaded, 'WebUiModeRoot') && !has(identity.preloaded, 'App'), 'scoped identity: neither')

  for (const search of ['?foxwarmPopup=logs&foxwarmPopupVersion=1', '?foxwarmEmbed=sidebar&foxwarmEmbedNonce=abcdefghijklmnop0123']) {
    const leaf = await load({ search, languages: ['zh-CN'] })
    assert.ok(!has(leaf.preloaded, 'WebUiModeRoot') && !has(leaf.preloaded, 'App'), `${search}: no workbench preload`)
    assert.ok(has(leaf.preloaded, 'zh-CN'), `${search}: catalog still preloaded`)
  }
})
