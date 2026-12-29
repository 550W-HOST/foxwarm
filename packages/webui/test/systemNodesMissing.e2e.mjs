import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// System › Nodes with hundreds of Node IDs that Sessions still name but the directory no longer
// lists (destroyed development Nodes, long-removed machines). The real Nodes fill the table; the
// missing IDs fold into one collapsed row with their count and the Sessions that reference them,
// and expand 50 at a time. A missing ID that is still a start Node stays in the table, marked.
// Covers the table and the narrow list, in English and Simplified Chinese.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light and dark screenshots, collapsed and expanded.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl

// 819 destroyed development Nodes (48 of them with two Sessions) and 8 long-removed Nodes:
// 827 IDs referenced by 981 Sessions.
const counts = [['master', 12], ['gpu-1', 3], ['build-box', 5], ['agent-start-gone', 4]]
for (let index = 0; index < 819; index++) counts.push([`development/task-${String(index).padStart(3, '0')}`, index < 48 ? 2 : 1])
for (const [index, count] of [40, 25, 18, 12, 9, 6, 3, 1].entries()) counts.push([`retired-${index}`, count])

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the System Nodes browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import SystemNodes from './src/components/SystemNodes'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('mode') || 'light' })
    const now = Date.now()
    const nodes = [
      { id: 'master', type: 'master', displayName: 'master', online: true, services: {} },
      { id: 'gpu-1', type: 'cli-node', displayName: 'GPU box', online: true, services: { node: '1.4.0' }, lastSeenAt: now },
      // A real Node with its own warnings stays an ordinary row.
      { id: 'build-box', type: 'cli-node', displayName: 'build-box', online: false, services: {}, protocolStatus: 'upgrade-required', protocolMessage: 'upgrade required' },
    ]
    const sessionCounts = new Map(${JSON.stringify(counts)})
    const startNodes = new Map([
      ['agent-start-gone', { installation: false, agents: ['builder', 'reviewer'] }],
      ['old-default', { installation: true, agents: [] }],
    ])
    window.shown = []
    const pending = { items: [], total: 0, nextOffset: null, offset: 0, setOffset() {}, error: '', refresh: async () => {}, watch() { return () => {} }, interval: 0 }
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(
      <div className="bg-fw-canvas p-4 text-fw-text">
        <SystemNodes nodes={nodes} loaded directoryLoaded sessions={[]} sessionCounts={sessionCounts} startNodes={startNodes}
          phone={params.get('phone') === '1'} onNodesChanged={async () => {}} onShowSessions={id => window.shown.push(id)} pending={pending} />
      </div>))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'system-nodes-missing-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function mount({ width = 1000, lang = 'en', mode = 'light', phone = false } = {}) {
  await page.setViewport({ width, height: 900, deviceScaleFactor: 2 })
  await page.goto(`${fixtureUrl}/?lang=${lang}&mode=${mode}&phone=${phone ? 1 : 0}`)
  await page.waitForSelector('[data-system-node-missing]', { timeout: 15000 })
  await page.evaluate(() => document.fonts.ready)
}

const rowIds = () => page.$$eval('[data-system-node-id]', rows => rows.map(row => row.getAttribute('data-system-node-id')))
const fold = () => page.$eval('[data-system-node-missing]', button => ({ text: [...button.children].map(part => part.textContent.trim()).filter(Boolean).join(' '), expanded: button.getAttribute('aria-expanded'), count: button.getAttribute('data-system-node-missing') }))
// The viewport grows to the content first, so the whole table is in the picture.
const shoot = async name => {
  if (!shots) return
  const viewport = page.viewport()
  const height = await page.evaluate(() => Math.ceil(document.getElementById('root').firstElementChild.getBoundingClientRect().height))
  await page.setViewport({ ...viewport, height })
  await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false })
  await page.setViewport(viewport)
}

test('missing Node IDs fold into one collapsed row below the real Nodes', async () => {
  await mount()
  assert.equal(await page.$eval('[data-system-node-table]', table => table.getAttribute('data-system-node-table')), 'table')
  assert.deepEqual(await rowIds(), ['master', 'gpu-1', 'build-box', 'agent-start-gone', 'old-default'])
  assert.deepEqual(await fold(), { text: '827 Nodes no longer exist · referenced by 981 Sessions', expanded: 'false', count: '827' })
  // The fold is the table's last row, and a real Node keeps its own warning.
  assert.equal(await page.$eval('tbody', body => body.lastElementChild.querySelector('[data-system-node-missing]') !== null), true)
  assert.match(await page.$eval('[data-system-node-id="build-box"]', row => row.textContent), /Upgrade required/)
  // Missing start Nodes stay visible and say whose they are.
  assert.deepEqual(await page.$$eval('[data-node-start-note]', notes => notes.map(note => note.textContent)), ['Start Node of Agents builder, reviewer', 'Default start Node of the installation'])
  assert.match(await page.$eval('[data-system-node-id="agent-start-gone"]', row => row.textContent), /Unavailable/)
  await shoot('collapsed-light')
  await page.click('[data-system-node-id="build-box"] button[aria-expanded]')
  assert.match(await page.$eval('[data-node-details="build-box"]', details => details.textContent), /offline/i)
  await shoot('offline-details')
})

test('the fold expands 50 IDs at a time, most Sessions first, as ordinary rows', async () => {
  await mount()
  await page.click('[data-system-node-missing]')
  assert.equal((await fold()).expanded, 'true')
  let ids = await rowIds()
  assert.equal(ids.length, 5 + 50)
  assert.deepEqual(ids.slice(5, 14), ['retired-0', 'retired-1', 'retired-2', 'retired-3', 'retired-4', 'retired-5', 'retired-6', 'development/task-000', 'development/task-001'])
  assert.match(await page.$eval('[data-system-node-missing-more]', button => button.parentElement.textContent), /Show 50 more\s*50 of 827/)
  await shoot('expanded-light')
  await page.click('[data-system-node-missing-more]')
  ids = await rowIds()
  assert.equal(ids.length, 5 + 100)
  // Each folded row still expands and links to its Sessions.
  await page.click('[data-system-node-id="retired-0"] button[aria-expanded]')
  assert.match(await page.$eval('[data-node-details="retired-0"]', details => details.textContent), /Not in the node directory/)
  await page.click('[data-node-sessions-link="retired-0"]')
  assert.deepEqual(await page.evaluate(() => window.shown), ['retired-0'])
  // Paging reaches the end; collapsing hides every folded row again.
  for (let index = 0; index < 15; index++) await page.click('[data-system-node-missing-more]')
  assert.equal((await rowIds()).length, 5 + 827)
  assert.equal(await page.$('[data-system-node-missing-more]'), null)
  await page.click('[data-system-node-missing]')
  assert.equal((await rowIds()).length, 5)
})

test('dark theme, collapsed and expanded', async () => {
  await mount({ mode: 'dark' })
  await shoot('collapsed-dark')
  await page.click('[data-system-node-missing]')
  assert.equal((await rowIds()).length, 5 + 50)
  await shoot('expanded-dark')
})

test('the narrow list folds the same way', async () => {
  await mount({ width: 420, phone: true })
  assert.equal(await page.$eval('[data-system-node-table]', table => table.getAttribute('data-system-node-table')), 'list')
  assert.equal((await rowIds()).length, 5)
  await page.click('[data-system-node-missing]')
  assert.equal((await rowIds()).length, 5 + 50)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  assert.ok(overflow <= 0, `the list overflows sideways by ${overflow}px`)
  await shoot('narrow-expanded-light')
})

test('Simplified Chinese copy', async () => {
  await mount({ lang: 'zh-CN' })
  assert.equal((await fold()).text, '827 个节点已不存在 · 仍被 981 个会话引用')
  assert.deepEqual(await page.$$eval('[data-node-start-note]', notes => notes.map(note => note.textContent)), ['Agent builder, reviewer 的启动节点', '实例默认的启动节点'])
  await page.click('[data-system-node-missing]')
  assert.match(await page.$eval('[data-system-node-missing-more]', button => button.parentElement.textContent), /再显示 50 个\s*50 \/ 827/)
  await shoot('collapsed-expanded-zh')
})
