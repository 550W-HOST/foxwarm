// The built index.html starts the startup chain's lazy chunks with the entry: modulepreload links
// for the mode root and the default workbench, and an inline step that preloads the catalog of the
// language the app will use. Served under a deployment prefix, every request stays relative to it.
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

const preloads = () => [...html.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)].map(match => match[1])
const chunk = name => new RegExp(`^\\./assets/${name}-[A-Za-z0-9_-]{8}\\.js$`)

test('the build preloads the mode root and default workbench chunks, not optional views', () => {
  const links = preloads()
  for (const href of links) assert.match(href, /^\.\/assets\/[^/]+\.js$/, 'deployment-relative chunk URL')
  for (const name of ['WebUiModeRoot', 'webUiMode', 'App', 'Chat', 'ContextMenu'])
    assert.ok(links.some(href => chunk(name).test(href)), `${name} is preloaded`)
  for (const name of ['SimpleApp', 'ModeChoiceScreen', 'SetupView', 'TerminalView', 'SystemView', 'LogsView', 'ChartRenderer', 'WebUiIdentityApp', 'PopupWebUiApp', 'EmbeddedWebUiApp', 'zh-CN'])
    assert.ok(!links.some(href => chunk(name).test(href)), `${name} is not statically preloaded`)
  assert.match(html, /<script data-foxwarm-catalog-preload>/)
})

async function load({ languages, stored }) {
  const page = await browser.newPage()
  const requests = []
  page.on('request', request => requests.push(new URL(request.url()).pathname))
  await page.evaluateOnNewDocument((languages, stored) => {
    Object.defineProperty(navigator, 'languages', { get: () => languages })
    Object.defineProperty(navigator, 'language', { get: () => languages[0] })
    if (stored) localStorage.setItem('foxwarm_locale_v1', stored); else localStorage.removeItem('foxwarm_locale_v1')
  }, languages, stored)
  await page.goto(origin + PREFIX, { waitUntil: 'networkidle0' })
  const catalogLinks = await page.$$eval('link[rel="modulepreload"]', links => links.map(link => link.getAttribute('href')).filter(href => /\/zh-CN-[^/]+\.js$/.test(href)))
  await page.close()
  return { requests, catalogLinks }
}

test('the catalog of the language the page will use loads before the auth check', async () => {
  const chinese = await load({ languages: ['zh-CN', 'en'] })
  assert.equal(chinese.catalogLinks.length, 1)
  for (const path of chinese.requests) assert.ok(path.startsWith(PREFIX), path)
  const catalog = chinese.requests.findIndex(path => /\/assets\/zh-CN-[^/]+\.js$/.test(path))
  const auth = chinese.requests.indexOf(PREFIX + 'api/auth/session')
  assert.ok(catalog >= 0 && auth > catalog, 'catalog requested before /api/auth/session')
  for (const name of ['App', 'Chat', 'WebUiModeRoot'])
    assert.ok(chinese.requests.some(path => new RegExp(`/assets/${name}-[^/]+\\.js$`).test(path)), `${name} fetched`)

  const english = await load({ languages: ['en-US'] })
  assert.deepEqual(english.catalogLinks, [])
  assert.ok(!english.requests.some(path => /\/assets\/zh-CN-/.test(path)))

  // The stored choice wins over the browser language, as in the app.
  assert.equal((await load({ languages: ['en-US'], stored: 'zh-CN' })).catalogLinks.length, 1)
  assert.deepEqual((await load({ languages: ['zh-CN'], stored: 'en' })).catalogLinks, [])
})
