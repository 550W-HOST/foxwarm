// Management › Timeline against a mock API: columns come and go with the visible rows.
// A column joins a little before its items scroll into view and leaves soon after they are gone,
// without moving the row being read. All data is fictional.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const source = path => JSON.stringify(fileURLToPath(new URL(`../src/${path}`, import.meta.url)))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const MINUTE = 60_000
let browser, server, origin
// The mock's answer; a test can replace it.
let respond = body => body.after ? { ...history(), mode: 'incremental', sessions: [], events: [], cursors: {} } : history()

// One entry a minute for 100 minutes. "lead" works throughout; "early" only in the first 40.
const newest = Math.floor(Date.now() / MINUTE) * MINUTE
const oldest = newest - 99 * MINUTE
function history() {
  const entry = (sessionId, index) => ({ sessionId, seq: index + 1, kind: 'llm', start: oldest + index * MINUTE + 1000, end: oldest + index * MINUTE + 2000, preview: `${sessionId} step ${index}`, phase: 'final_answer', calls: 0 })
  const events = Array.from({ length: 100 }, (_, index) => index).flatMap(index => [entry('demo/lead', index), ...(index < 40 ? [entry('demo/early', index)] : [])])
  const sessions = [{ id: 'demo/lead', agent: 'demo', createdAt: oldest }, { id: 'demo/early', agent: 'demo', parentSessionId: 'demo/lead', createdAt: oldest + 1 }]
  return { generatedAt: Date.now(), mode: 'page', sessions, peers: [], events, links: [], cursors: { 'demo/lead': 100, 'demo/early': 40 }, range: { from: oldest, to: null }, next: null, hasMore: false }
}

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the timeline test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import View from ${source('components/SessionSequenceView.tsx')}
        import { initializeLocale } from ${source('i18n/index.ts')}
        import { initializeThemeRuntime } from ${source('theme/index.ts')}
        initializeThemeRuntime()
        void initializeLocale().then(() => createRoot(document.getElementById('root')).render(
          React.createElement('div', { 'data-system-section': 'timeline', style: { height: '100vh', overflow: 'auto', padding: 16 } }, React.createElement(View, { pinned: null, connectedOnly: false, onSelectSession() {} }))))
      `,
      loader: 'tsx', resolveDir: packageRoot, sourcefile: 'timeline-fixture.tsx',
    },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false,
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  const bundle = result.outputFiles[0].text
  server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture')
    const json = (code, body) => { response.writeHead(code, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (url.pathname === '/api/session-sequence') {
      let raw = ''
      for await (const chunk of request) raw += chunk
      const body = JSON.parse(raw)
      return json(200, respond(body))
    }
    if (url.pathname.startsWith('/api/')) return json(404, { error: 'Not found' })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'] })
})

after(async () => {
  await browser?.close()
  await new Promise(resolve => server?.close(resolve))
})

// Scrolls like a wheel by `delta` pixels, waits for columns to settle, and reports how far the
// nearest "early" item is outside the viewport (0 when visible), in viewport heights.
async function scrollBy(page, delta) {
  return page.evaluate(async delta => {
    const element = document.querySelector('[data-sequence-scroll]')
    const visible = () => {
      const view = element.getBoundingClientRect()
      return [...element.querySelectorAll('[data-sequence-row-start]')].find(row => row.getBoundingClientRect().bottom > view.top + 80)
    }
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: delta }))
    element.scrollTop += delta
    await new Promise(resolve => setTimeout(resolve, 60))
    const row = visible()
    const start = row.getAttribute('data-sequence-row-start')
    const before = row.getBoundingClientRect().top
    await new Promise(resolve => setTimeout(resolve, 350))
    const after = element.querySelector(`[data-sequence-row-start="${start}"]`).getBoundingClientRect().top
    return { shown: !!document.querySelector('[data-sequence-column="demo/early"]'), moved: Math.abs(after - before), top: element.scrollTop, height: element.clientHeight }
  }, delta)
}

test('a column joins just before its items are visible, leaves soon after, and rows stay put', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1200, height: 900 })
  await page.goto(origin)
  await page.waitForSelector('[data-sequence-column="demo/lead"]')
  assert.equal(await page.$('[data-sequence-column="demo/early"]'), null, 'opens at the newest activity without the early column')

  const step = 60
  let state
  let guard = 0
  do { state = await scrollBy(page, -step); assert.ok(state.moved <= 1, `row moved ${state.moved}px`) } while (!state.shown && guard++ < 200)
  assert.ok(state.shown, 'the column joins while scrolling back')
  const joinedAt = state.top
  do { state = await scrollBy(page, step); assert.ok(state.moved <= 1, `row moved ${state.moved}px`) } while (state.shown && guard++ < 400)
  assert.ok(!state.shown, 'the column leaves while scrolling forward')
  // Leaving takes longer than joining, by about a quarter viewport (within a row and a step).
  const slack = (state.top - joinedAt) / state.height
  assert.ok(slack > 0.1 && slack < 0.55, `left ${slack.toFixed(2)} viewports after the joining position`)
  await page.close()
})

test('returning to the newest activity keeps three pages', async () => {
  // Pages of ten minutes, one entry a minute.
  const pageStart = index => newest - (index + 1) * 10 * MINUTE
  let requested = 0
  respond = body => {
    if (body.after) return { ...history(), mode: 'incremental', sessions: [], events: [], cursors: {} }
    const index = body.before ? (newest - body.before.at) / MINUTE / 10 : 0
    requested = Math.max(requested, index + 1)
    const events = Array.from({ length: 10 }, (_, n) => ({ sessionId: 'demo/lead', seq: 1000 - index * 10 - n, kind: 'llm', start: pageStart(index) + (9 - n) * MINUTE + 1000, end: pageStart(index) + (9 - n) * MINUTE + 2000, preview: `page ${index} step ${n}`, phase: 'final_answer', calls: 0 }))
    return { ...history(), sessions: history().sessions.slice(0, 1), events, range: { from: pageStart(index), to: null }, hasMore: index < 20, next: { at: pageStart(index) } }
  }
  const page = await browser.newPage()
  // Three pages are more than this height and its loading margin need.
  await page.setViewport({ width: 1200, height: 700 })
  await page.goto(origin)
  await page.waitForSelector('[data-sequence-column="demo/lead"]')
  for (let step = 0; step < 100 && requested < 10; step++) await scrollBy(page, -2000)
  assert.ok(requested >= 10)
  await page.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Newest').click())
  await page.waitForFunction(from => document.querySelector('[data-sequence-scroll]').dataset.loadedFrom === String(from), { timeout: 5000 }, pageStart(2))
  await page.close()
})
