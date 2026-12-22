// Management › Sessions › Timeline › Waterfall against a mock API: rows for the time in view, folded
// idle time, grouped short calls, totals that show missing parts, live growth, keyboard use, and a
// phone layout. FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots. All data is fictional.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { waterfallData, waterfallResponse } from './fixtures/waterfallData.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { screenshotDir } from './screenshots.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const source = path => JSON.stringify(fileURLToPath(new URL(`../src/${path}`, import.meta.url)))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const shots = screenshotDir(import.meta.url)
const MINUTE = 60_000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let browser, server, origin
// The mock's answer to a request; tests replace it.
let respond

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the waterfall test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import View from ${source('components/SessionTimeline.tsx')}
        import { initializeLocale } from ${source('i18n/index.ts')}
        import { initializeThemeRuntime } from ${source('theme/index.ts')}
        initializeThemeRuntime()
        window.opened = []
        const current = new URLSearchParams(location.search).get('current') || undefined
        void initializeLocale().then(() => createRoot(document.getElementById('root')).render(
          React.createElement('div', { 'data-system-section': 'sessions', style: { height: '100vh', overflow: 'auto', padding: 16 } },
            React.createElement(View, { currentSession: current, onSelectSession: id => window.opened.push(id) }))))
      `,
      loader: 'tsx', resolveDir: packageRoot, sourcefile: 'waterfall-fixture.tsx',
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
      return json(200, respond(JSON.parse(raw)))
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

async function open({ span = 5, width = 1200, height = 900, phone = false, locale = 'en', current = '', dark = false } = {}) {
  const page = await (await browser.createBrowserContext()).newPage()
  page.errors = []
  page.on('pageerror', error => page.errors.push(error.message))
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }])
  await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width, height })
  await page.evaluateOnNewDocument((span, locale) => {
    localStorage.setItem('foxwarm.timeline.view', 'waterfall')
    if (!localStorage.getItem('foxwarm.timeline.waterfallSpan')) localStorage.setItem('foxwarm.timeline.waterfallSpan', String(span))
    localStorage.setItem('foxwarm_locale_v1', locale)
  }, span * MINUTE, locale)
  await page.goto(`${origin}/?current=${current}`)
  await page.waitForSelector('[data-waterfall-row]')
  await sleep(300)
  return page
}

const rows = page => page.$$eval('[data-waterfall-row]', items => items.map(item => ({ key: item.dataset.waterfallKey, type: item.dataset.waterfallRow, label: item.getAttribute('aria-label'), top: item.getBoundingClientRect().top })))
const stats = page => page.$$eval('[data-waterfall-stat]', items => items.map(item => [...item.children].map(child => child.textContent)))
const scrollBy = async (page, left, top = 0) => { await page.$eval('[data-waterfall-scroll]', (element, left, top) => { element.scrollLeft += left; element.scrollTop += top }, left, top); await sleep(120) }
const save = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) }

// Figures beside bars must not cover them, and every row in view shows some of its bar.
const layoutProblems = page => page.evaluate(() => {
  const lane = document.querySelector('[data-waterfall-axis]').getBoundingClientRect()
  const view = document.querySelector('[data-waterfall-scroll]').getBoundingClientRect()
  const left = Math.max(lane.left, view.left + (view.width < 640 ? 0 : 320)), right = view.right
  const problems = []
  for (const row of document.querySelectorAll('[data-waterfall-row]')) {
    const figures = row.querySelector('[data-waterfall-figures]')
    if (!figures) continue
    const bars = [...row.querySelectorAll('[role="gridcell"] > span')].map(bar => bar.getBoundingClientRect()).filter(bar => bar.height > 2)
    if (!bars.some(bar => Math.min(bar.right, right) - Math.max(bar.left, left) >= Math.min(bar.width, 6) - 0.5)) problems.push(`no bar: ${row.getAttribute('aria-label')}`)
    const place = figures.getAttribute('data-waterfall-figures')
    if (place === 'after' || place === 'before') {
      const box = figures.getBoundingClientRect()
      if (bars.some(bar => bar.left < box.right - 1 && bar.right > box.left + 1)) problems.push(`covered ${place}: ${row.getAttribute('aria-label')}`)
      if (box.left < left - 1 || box.right > right + 1) problems.push(`cut ${place}: ${row.getAttribute('aria-label')}`)
    }
  }
  return problems
})

test('rows follow the time in view and the row being read stays put', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now)
  const page = await open()
  const newest = await rows(page)
  assert.ok(newest.some(row => row.label.startsWith('Release 2.4')) && newest.some(row => row.label.startsWith('Test triage')))
  assert.ok(!newest.some(row => row.label.startsWith('Weekly report')), 'a session without activity in view has no row')
  assert.equal(await page.$$eval('[data-waterfall-slowest]', items => items.length), 1)
  assert.match(newest.find(row => row.label.includes('repeat 200') && row.label.startsWith('exec')).label, /Running$/)
  await save(page, 'waterfall-newest')

  await scrollBy(page, 0, 150)
  let worst = 0
  for (let step = 0; step < 60; step++) {
    const edge = await page.$eval('[data-waterfall-scroll]', element => element.getBoundingClientRect().top + 32)
    const before = (await rows(page)).filter(row => row.top >= edge)
    await scrollBy(page, -70)
    const after = new Map((await rows(page)).map(row => [row.key, row.top]))
    const kept = before.find(row => after.has(row.key))
    if (kept) worst = Math.max(worst, Math.abs(after.get(kept.key) - kept.top))
    assert.deepEqual(await layoutProblems(page), [])
  }
  assert.ok(worst <= 1, `the first row in view moved ${worst}px`)
  await page.$eval('[data-waterfall-scroll]', element => { element.scrollTo(0, 0) }); await sleep(400)
  assert.ok((await page.$$eval('[data-waterfall-fold]', items => items.map(item => item.textContent))).some(text => /^Idle4\dm/.test(text)), 'the idle stretch is folded and says how long it was')
  assert.ok((await rows(page)).every(row => !row.label.includes('repeat 200')), 'calls that left the window are gone')
  await page.click('[data-waterfall-jump-newest]'); await sleep(300)
  assert.ok((await rows(page)).some(row => row.label.includes('repeat 200')))
  assert.deepEqual(page.errors, [])
  await page.close()
})

test('totals cover the time in view, and missing costs never look complete', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now, { running: false })
  const page = await open({ span: 60 })
  await page.waitForFunction(() => document.querySelectorAll('[data-waterfall-stat]')[3].textContent.includes('76') || document.querySelector('[data-waterfall-stat]').textContent.length < 0, { timeout: 8000 }).catch(() => {})
  const all = waterfallData(now, { running: false }).events
  const [range, cost, tokens, models, tools, errors] = await stats(page)
  const priced = all.filter(event => event.usage?.cost !== undefined).reduce((sum, event) => sum + event.usage.cost, 0)
  assert.match(range[1], /^\d\d:\d\d–\d\d:\d\d$/)
  assert.equal(cost[1], `$${priced.toFixed(2)}+`)
  assert.equal(cost[2], '3 calls without a cost')
  assert.match(tokens[1], /^[\d.]+M$/)
  assert.equal(models[1], String(all.filter(event => event.kind === 'llm').length))
  assert.equal(tools[1], String(all.filter(event => event.kind === 'tool').length))
  assert.equal(errors[1], '1')
  // The local model's own rows leave the cost out instead of showing zero.
  const docs = (await rows(page)).find(row => row.label.startsWith('Docs refresh'))
  assert.ok(!docs.label.includes('$'), docs.label)
  // An expanded parent shows its own cost; collapsed, it says how many sessions are included.
  assert.match((await rows(page))[0].label, /\$[\d.]+ own$/)
  await page.click('[data-waterfall-row="session"] button'); await sleep(150)
  const collapsed = await rows(page)
  assert.match(collapsed[0].label, /\$[\d.]+\+ in 5 sessions$/)
  await page.close()
})

test('short calls share a row until opened or zoomed in', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now)
  const page = await open({ span: 10 })
  const group = (await rows(page)).find(row => row.type === 'group' && /^1\d\d short calls/.test(row.label))
  assert.ok(group, 'the dense turn is one row')
  const before = (await rows(page)).length
  await page.evaluate(key => document.querySelector(`[data-waterfall-key="${key}"]`).click(), group.key); await sleep(200)
  assert.ok(await page.$eval('[data-waterfall-scroll]', element => Number(element.getAttribute('aria-rowcount'))) > before + 90)
  assert.ok((await rows(page)).length < 60, 'only rows near the viewport are rendered')
  await save(page, 'waterfall-group-open')
  await page.close()
})

test('keyboard moves between rows, opens sessions and moves through time', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now)
  const page = await open()
  const active = () => page.$eval('[data-waterfall-scroll]', element => document.getElementById(element.getAttribute('aria-activedescendant'))?.getAttribute('aria-label') ?? null)
  await page.focus('[data-waterfall-scroll]')
  await page.keyboard.press('Home')
  assert.match(await active(), /^Release 2\.4/)
  await page.keyboard.press('ArrowDown')
  assert.match(await active(), /^API migration/)
  const count = (await rows(page)).length
  await page.keyboard.press('ArrowLeft'); await sleep(150)
  assert.ok((await rows(page)).length < count, 'Left collapses')
  await page.keyboard.press('ArrowRight'); await sleep(150)
  assert.equal((await rows(page)).length, count, 'Right expands')
  await page.keyboard.press('End')
  assert.match(await active(), /Responding/)
  await page.keyboard.press('Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.opened), ['api-migration'])
  assert.ok(await page.$('[data-session-waterfall][data-following]'))
  await page.keyboard.down('Shift'); await page.keyboard.press('ArrowLeft'); await page.keyboard.up('Shift'); await sleep(150)
  // An older page may load meanwhile, so the scroll position itself says little.
  assert.equal(await page.$('[data-session-waterfall][data-following]'), null, 'Shift+Left moves away from the newest activity')
  assert.ok(await page.$('[data-waterfall-jump-newest]'))
  await page.keyboard.press('-'); await sleep(150)
  assert.equal(await page.$eval('[data-waterfall-span]', element => element.textContent), '10m')
  await page.close()
})

test('running calls grow and new activity arrives without losing place', async () => {
  const now = Date.now()
  let more = false
  respond = body => {
    const answer = waterfallResponse(body, now)
    if (body.after && more) answer.events = [{ sessionId: 'release-lead', seq: 900, kind: 'tool', name: 'exec', start: Date.now() - 4000, end: Date.now() - 1000, status: 'ok', call: 1, callSeq: 899, preview: 'git tag v2.4.0' }]
    return answer
  }
  const page = await open()
  const running = () => page.$$eval('[data-waterfall-row="call"]', items => items.find(item => item.getAttribute('aria-label').includes('repeat 200') && item.getAttribute('aria-label').startsWith('exec')).getAttribute('aria-label'))
  const first = await running()
  await sleep(2200)
  assert.notEqual(await running(), first)
  assert.ok(await page.$('[data-session-waterfall][data-following]'))
  more = true
  // Without a realtime connection the visible refresh, every 30 seconds, brings new rows.
  await page.waitForFunction(() => document.querySelector('[data-waterfall-scroll]').innerText.includes('git tag v2.4.0'), { timeout: 40_000 })
  await page.close()
})

test('a phone puts names over full-width bars and never scrolls the page sideways', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now)
  const page = await open({ phone: true, locale: 'zh-CN' })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.ok((await rows(page)).length > 5)
  assert.deepEqual(await layoutProblems(page), [])
  assert.equal(await page.$eval('[data-timeline-view="waterfall"]', element => element.textContent), '瀑布图')
  await save(page, 'waterfall-phone-zh')
  await page.close()
})

test('connected to a session leaves unrelated sessions out', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now)
  const page = await open({ span: 60, current: 'release-lead' })
  const names = async () => (await rows(page)).filter(row => row.type === 'session').map(row => row.label.split(',')[0])
  await page.waitForFunction(() => document.querySelector('[data-waterfall-scroll]').innerText.includes('Docs refresh'))
  assert.ok(!(await names()).includes('Weekly report'))
  await page.click('[data-sequence-shown="all"]'); await sleep(300)
  await page.$eval('[data-waterfall-scroll]', element => { element.scrollTop = element.scrollHeight }); await sleep(200)
  assert.ok((await names()).includes('Weekly report'))
  await page.close()
})
