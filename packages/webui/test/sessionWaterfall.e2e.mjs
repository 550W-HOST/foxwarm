// Management › Timeline › Waterfall against a mock API: rows for the time in view, folded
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
        function Timeline() {
          const [scope, onScopeChange] = React.useState({ sessionId: current, connectedOnly: !!current })
          return React.createElement(View, { scope, onScopeChange, onSelectSession: id => window.opened.push(id) })
        }
        void initializeLocale().then(() => createRoot(document.getElementById('root')).render(
          React.createElement('div', { 'data-system-section': 'timeline', style: { height: '100vh', overflow: 'auto', padding: 16 } },
            React.createElement(Timeline))))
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
    if (!localStorage.getItem('foxwarm.timeline.waterfallSpan')) localStorage.setItem('foxwarm.timeline.waterfallSpan', String(span))
    localStorage.setItem('foxwarm_locale_v1', locale)
  }, span * MINUTE, locale)
  await page.goto(`${origin}/?current=${current}`)
  await page.waitForSelector('[data-waterfall-row]')
  await sleep(300)
  return page
}

const expand = async (page, key) => page.$eval(`[data-waterfall-key="${key}"][aria-expanded="false"] button`, button => button.click())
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
    if (!figures && row.dataset.waterfallRow === 'session') continue
    const bars = [...row.querySelectorAll('[role="gridcell"] > span')].map(bar => bar.getBoundingClientRect()).filter(bar => bar.height > 2)
    if (!bars.some(bar => Math.min(bar.right, right) - Math.max(bar.left, left) >= Math.min(bar.width, 6) - 0.5)) problems.push(`no bar: ${row.getAttribute('aria-label')}`)
    const place = figures?.getAttribute('data-waterfall-figures')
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
  const initial = await rows(page)
  assert.deepEqual(initial.map(row => row.key), ['session|release-lead', 'summary|release-lead', 'session|api-migration', 'session|test-triage'])
  assert.match(initial[1].label, /^7 calls, model calls ×3/)
  await save(page, 'waterfall-newest')
  await expand(page, 'summary|release-lead')
  await expand(page, 'session|api-migration')
  await expand(page, 'session|test-triage')
  const newest = await rows(page)
  assert.ok(newest.some(row => row.label.startsWith('Release 2.4')) && newest.some(row => row.label.startsWith('Test triage')))
  assert.ok(!newest.some(row => row.label.startsWith('Weekly report')), 'a session without activity in view has no row')
  assert.equal(await page.$$eval('[data-waterfall-slowest]', items => items.length), 1)
  assert.match(newest.find(row => row.label.includes('repeat 200') && row.label.startsWith('exec')).label, /Running$/)
  await save(page, 'waterfall-expanded')

  // A wider theme puts the edit durations just across the right edge at this zoom.
  await page.evaluate(() => document.documentElement.style.setProperty('--foxwarm-small-font-size-px', '15px'))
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
  const all = waterfallData(now, { running: false }).events
  // Older pages of the hour arrive after the first rows: wait until every model call is counted.
  await page.waitForFunction(count => document.querySelectorAll('[data-waterfall-stat]')[3].children[1].textContent === count, { timeout: 8000 }, String(all.filter(event => event.kind === 'llm').length))
  const [range, cost, tokens, models, tools, errors] = await stats(page)
  const priced = all.filter(event => event.usage?.cost !== undefined).reduce((sum, event) => sum + event.usage.cost, 0)
  // A range that crosses local midnight names both days.
  assert.match(range[1], /^(\d\d:\d\d–\d\d:\d\d|[A-Z][a-z]{2} \d{1,2} \d\d:\d\d–[A-Z][a-z]{2} \d{1,2} \d\d:\d\d)$/)
  assert.equal(cost[1], `$${priced.toFixed(2)}+`)
  assert.equal(cost[2], '3 calls without a cost')
  assert.match(tokens[1], /^[\d.]+M$/)
  assert.equal(models[1], String(all.filter(event => event.kind === 'llm').length))
  assert.equal(tools[1], String(all.filter(event => event.kind === 'tool').length))
  assert.equal(errors[1], '1')
  // The local model's own rows leave the cost out instead of showing zero.
  const docs = (await rows(page)).find(row => row.label.startsWith('Docs refresh'))
  assert.ok(!docs.label.includes('$'), docs.label)
  // The parent covers the same subtree throughout. Its own calls have a separate summary.
  assert.match((await rows(page)).find(row => row.key === 'summary|test-triage').label, /1 failed/)
  const branch = await page.$eval('[data-waterfall-key="session|release-lead"] [data-waterfall-figures]', el => el.textContent)
  assert.match(branch, /\$[\d.]+\+ in 5 sessions$/)
  await page.click('[data-waterfall-row="session"] button'); await sleep(150)
  const collapsed = await rows(page)
  assert.match(collapsed[0].label, /1 failed/)
  assert.equal(await page.$eval('[data-waterfall-key="session|release-lead"] [data-waterfall-figures]', el => el.textContent), branch)
  await page.close()
})

test('the same merged bars and totals stay on the parent when toggled on desktop and phone', async () => {
  for (const phone of [false, true]) {
    const now = Date.now()
    const sessions = [{ id: 'release', displayName: '发布准备' }, { id: 'docs', displayName: '更新文档', parentSessionId: 'release' }, { id: 'links', displayName: '检查链接', parentSessionId: 'docs' }]
    const work = (id, seq, ago, duration, cost) => call(id, seq, now - ago * 1000, now - (ago - duration) * 1000,
      { modelId: 'local/sonnet', usage: { cost, inputTokens: 1280, outputTokens: 640, cachedTokens: 0 } })
    const events = [work('docs', 1, 260, 80, 2), work('release', 1, 200, 60, 1), work('links', 1, 90, 60, 4)]
    respond = body => answer(now, body.after ? [] : events, { sessions })
    const page = await open({ phone, locale: 'zh-CN', dark: true, width: 1440 })
    const parent = '[data-waterfall-key="session|release"]'
    const read = () => page.$eval(parent, row => ({
      figures: row.querySelector('[data-waterfall-figures]').textContent,
      bars: [...row.querySelectorAll('[role="gridcell"] > span')].filter(el => el.offsetHeight > 2).map(el => el.style.width),
    }))
    const expanded = await read()
    assert.equal(expanded.figures, '3 分 0 秒 · 3 个会话共 $7.00')
    assert.equal(expanded.bars.length, 2)
    assert.match(await page.$eval('[data-waterfall-key="summary|release"] [data-waterfall-figures]', el => el.textContent), /\$1/)
    assert.deepEqual(await layoutProblems(page), [])
    const name = `waterfall-subtree-${phone ? 'phone' : 'desktop'}-zh-dark`
    await save(page, `${name}-expanded`)
    await page.click(`${parent} button`)
    await page.waitForSelector(`${parent}[aria-expanded="false"]`)
    assert.deepEqual(await read(), expanded)
    await save(page, `${name}-collapsed`)
    await page.close()
  }
})

test('a first child opens the branch, and only a manual branch collapse hides it on return', async () => {
  const now = Date.now()
  const sessions = [{ id: 'parent' }]
  respond = () => answer(now, sessions.map(({ id }) => call(id, 1, now - 60_000, now - 10_000)), { sessions })
  const page = await open()
  const parent = '[data-waterfall-key="session|parent"] button'
  const child = '[data-waterfall-key="session|child"]'
  await page.click(parent)
  await page.click(parent)
  sessions.push({ id: 'child', parentSessionId: 'parent' })
  await page.click('[aria-label="Reload"]')
  await page.waitForSelector(child, { timeout: 5000 })
  assert.deepEqual((await rows(page)).map(row => row.key), ['session|parent', 'summary|parent', 'session|child'])
  await page.click(parent)
  await page.click('[aria-label="Zoom out"]')
  await page.waitForFunction(() => document.querySelector('[data-waterfall-span]').textContent === '10m')
  assert.equal(await page.$(child), null)
  await page.close()
})

test('reopening a branch never expands its calls when the child leaves the window', async () => {
  const now = Date.now()
  const events = Array.from({ length: 60 }, (_, i) => call('parent', i + 1, now - (60 - i) * 20_000, now - (60 - i) * 20_000 + 19_000))
  events.push(call('child', 1, now - 3 * MINUTE, now - MINUTE))
  respond = () => answer(now, events, { sessions: [{ id: 'parent' }, { id: 'child', parentSessionId: 'parent' }] })
  const page = await open()
  await page.click('[data-waterfall-key="session|parent"] button')
  await expand(page, 'session|parent')
  await scrollBy(page, -1300)
  assert.deepEqual((await rows(page)).map(row => row.key), ['session|parent'])
  await expand(page, 'session|parent')
  await page.click('[data-waterfall-jump-newest]')
  await page.waitForSelector('[data-waterfall-key="summary|parent"][aria-expanded="true"]')
  await page.close()
})

test('zooming away from the newest activity keeps the first surviving row in place', async () => {
  const now = Date.now()
  const events = ['a', 'b', 'c'].flatMap(id => Array.from({ length: 90 }, (_, i) => {
    const start = now - (90 - i) * 20_000
    return call(id, i + 1, start, start + 15_000)
  }))
  respond = () => answer(now, events)
  const page = await open()
  for (const id of ['c', 'b', 'a']) await expand(page, `session|${id}`)
  await scrollBy(page, -900, 200)
  const edge = await page.$eval('[data-waterfall-scroll]', e => e.getBoundingClientRect().top + 32)
  for (const direction of ['in', 'out', 'out', 'out', 'in', 'in']) {
    const before = (await rows(page)).filter(row => row.top >= edge)
    await page.click(`[aria-label="Zoom ${direction}"]`)
    await sleep(250)
    const after = new Map((await rows(page)).map(row => [row.key, row.top]))
    const kept = before.find(row => after.has(row.key))
    assert.ok(kept && Math.abs(after.get(kept.key) - kept.top) <= 1, `Zoom ${direction}: ${kept?.key} moved`)
  }
  await page.close()
})

test('waterfall opens first and remembers an explicit choice of columns', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now)
  const page = await open()
  assert.deepEqual(await page.$$eval('[data-timeline-view]', buttons => buttons.map(b => b.dataset.timelineView)), ['waterfall', 'columns'])
  await page.click('[data-timeline-view="columns"]')
  await page.reload()
  await page.waitForSelector('[data-sequence-row]', { timeout: 5000 })
  await page.close()
})

test('short calls share a row until opened or zoomed in', async () => {
  const now = Date.now()
  respond = body => waterfallResponse(body, now)
  const page = await open({ span: 10 })
  await expand(page, 'session|api-migration')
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
  assert.match(await active(), /^7 calls/)
  await page.keyboard.press('ArrowRight')
  const count = (await rows(page)).length
  await page.keyboard.press('ArrowLeft'); await sleep(150)
  assert.ok((await rows(page)).length < count, 'Left collapses')
  await page.keyboard.press('ArrowRight'); await sleep(150)
  assert.equal((await rows(page)).length, count, 'Right expands')
  await page.keyboard.press('End')
  assert.match(await active(), /^Test triage/)
  await page.keyboard.press('Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter')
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
  await expand(page, 'summary|release-lead')
  await expand(page, 'session|test-triage')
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
  await expand(page, 'summary|release-lead')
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

const call = (sessionId, seq, start, end, extra = {}) => ({ sessionId, seq, kind: 'llm', start, end, modelId: 'demo/one', ...extra })
const answer = (now, events, extra = {}) => ({ version: 2, generatedAt: now, sessions: [...new Set(events.map(event => event.sessionId))].map(id => ({ id })), peers: [], links: [], events, cursors: {}, hasMore: false, next: null, range: { from: Math.min(...events.map(event => event.start)) }, ...extra })

const shownSpan = page => page.$eval('[data-waterfall-span]', item => item.textContent)

test('connected, the zoom fits the latest stretch of work, up to an hour, until the user zooms', async () => {
  const now = Date.now()
  const work = (id, from, to, seq = 1) => call(id, seq, now - from * MINUTE, now - to * MINUTE)
  const cases = [
    // [calls, expected]: one short stretch after a long break; a stretch with a folded pause; a long day.
    [[work('lead', 60, 50), work('lead', 4, 0.2, 2)], '5m'],
    [[work('lead', 34, 26), work('lead', 14, 0.2, 2)], '30m'],
    [[work('lead', 300, 0.2)], '1h'],
    [[work('lead', 90, 89.5)], '1m'],
  ]
  for (const [events, expected] of cases) {
    respond = body => body.after ? answer(now, [], { sessions: [], range: undefined }) : answer(now, events)
    const page = await open({ current: 'lead' })
    assert.equal(await shownSpan(page), expected, JSON.stringify(events.map(event => [(now - event.start) / MINUTE, (now - event.end) / MINUTE])))
    await page.close()
  }
  respond = body => body.after ? answer(now, [], { sessions: [], range: undefined }) : answer(now, cases[1][0])
  const page = await open({ current: 'lead' })
  await page.click('[data-sequence-shown="all"]'); await sleep(200)
  assert.equal(await shownSpan(page), '5m', 'All keeps its own zoom')
  await page.click('[data-sequence-shown="connected"]'); await sleep(200)
  assert.equal(await shownSpan(page), '30m')
  await page.click('[aria-label="Zoom in"]'); await sleep(1500)
  assert.equal(await shownSpan(page), '10m', 'a chosen zoom stays')
  assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm.timeline.waterfallSpan')), String(5 * MINUTE))
  await page.close()
})

test('connected, a total of the shown sessions stands beside the time in view', async () => {
  const now = Date.now()
  const events = [call('lead', 1, now - 3 * MINUTE, now - 2 * MINUTE, { usage: { cachedTokens: 100, inputTokens: 20, outputTokens: 3, cost: 1.49 } }), call('other', 1, now - 3 * MINUTE, now - 2 * MINUTE)]
  const sessions = [{ id: 'lead', tokenUsage: { cachedTokens: 30_000_000, inputTokens: 4_000_000, outputTokens: 200_000, cost: 4.1 } }, { id: 'other', tokenUsage: { cachedTokens: 1, inputTokens: 1, outputTokens: 1, cost: 9 } }]
  respond = body => body.after ? answer(now, [], { sessions: [], range: undefined }) : answer(now, events, { sessions })
  for (const phone of [false, true]) {
    const page = await open({ current: 'lead', phone })
    const total = await page.$eval('[data-waterfall-lifetime]', item => item.innerText)
    assert.match(total, /Session total\s+\$4\.10\s+34\.2M tokens/)
    assert.equal((await stats(page))[1][1], '$1.49')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.click('[data-sequence-shown="all"]'); await sleep(200)
    assert.equal(await page.$('[data-waterfall-lifetime]'), null)
    await page.close()
  }
})

test('a time in view across days is shown in full with its dates', async () => {
  const now = Date.now()
  const events = [call('lead', 1, now - 13 * 1440 * MINUTE, now - 13 * 1440 * MINUTE + 20_000), call('lead', 2, now - 12 * 1440 * MINUTE, now - 12 * 1440 * MINUTE + 10_000)]
  respond = body => body.after ? answer(now, [], { sessions: [], range: undefined }) : answer(now, events, { sessions: [{ id: 'lead', tokenUsage: { inputTokens: 5, cost: 4.1 } }] })
  for (const [options, locale] of [[{ width: 952 }, 'zh-CN'], [{ width: 952 }, 'en'], [{ width: 700 }, 'en'], [{ phone: true }, 'zh-CN'], [{ phone: true }, 'en']]) {
    const page = await open({ current: 'lead', locale, ...options })
    const { text, clipped } = await page.$eval('[data-waterfall-stat]', item => {
      const value = item.children[1], box = value.getBoundingClientRect(), cell = item.getBoundingClientRect()
      const parts = [...value.querySelectorAll('span')].map(part => part.getBoundingClientRect())
      return { text: value.textContent, clipped: !parts.length || value.scrollWidth > value.clientWidth || parts.some(part => part.right > cell.right || part.bottom > box.bottom + 1) }
    })
    assert.match(text, locale === 'en' ? /^[A-Z][a-z]{2} \d+ \d\d:\d\d(:\d\d)?–[A-Z][a-z]{2} \d+ \d\d:\d\d(:\d\d)?$/ : /^\d+月\d+日 \d\d:\d\d(:\d\d)?–\d+月\d+日 \d\d:\d\d(:\d\d)?$/)
    assert.equal(clipped, false, `${JSON.stringify(options)} ${locale}: ${text}`)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.close()
  }
})

test('the labels of the time axis never cover each other', async () => {
  // A minute of work between two idle times, as after opening a Session now and then.
  const overlaps = page => page.$eval('[data-waterfall-axis]', axis => {
    const boxes = [...axis.children].map(node => {
      const range = document.createRange(); range.selectNodeContents(node)
      return { text: node.textContent, box: node.hasAttribute('data-waterfall-now') ? node.getBoundingClientRect() : range.getBoundingClientRect() }
    })
    return boxes.flatMap(({ text, box }, at) => boxes.slice(at + 1).filter(other => box.left < other.box.right - 0.5 && other.box.left < box.right - 0.5 && box.top < other.box.bottom - 1 && other.box.top < box.bottom - 1).map(other => `${text} / ${other.text}`))
  })
  for (const locale of ['en', 'zh-CN']) for (const phone of [true, false]) {
    for (const [idle, offset] of [[29.8, 0], [29.8, 17], [29.8, 34], [647, 8], [0.4, 0], [0.4, 22]]) {
      const now = Math.floor(Date.now() / MINUTE) * MINUTE + offset * 1000
      const end = now - idle * MINUTE
      respond = body => body.after ? answer(now, [], { sessions: [], range: undefined })
        : answer(now, [call('lead', 1, end - 1500, end), call('lead', 2, end - 50_000, end - 49_000)], { sessions: [{ id: 'lead' }], range: { from: end - 187_000, to: now } })
      const page = await open({ current: 'lead', phone, locale })
      assert.deepEqual(await overlaps(page), [], `${locale} ${phone} ${idle} ${offset}`)
      if (idle === 29.8 && !offset) await save(page, `waterfall-axis-${phone ? 'phone' : 'desktop'}-${locale}`)
      await page.close()
    }
  }
})

test('a long wait for approval folds like any time in which nothing ran', async () => {
  const now = Date.now()
  const held = { state: 'running-tool', busy: true, queueLength: 0, awaitingApproval: true, approvalWaits: [{ start: now - 600 * MINUTE }], tool: { name: 'exec', argsPreview: 'Deploy', startedAt: now - 600 * MINUTE } }
  respond = body => body.after ? answer(now, [], { sessions: [], range: undefined }) : answer(now, [call('lead', 1, now - 602 * MINUTE, now - 600 * MINUTE)], { sessions: [{ id: 'lead', busy: true, runtimeState: held }] })
  const page = await open({ current: 'lead' })
  await expand(page, 'session|lead')
  const labels = (await rows(page)).map(row => row.label)
  assert.ok(labels.some(label => label.startsWith('Waiting for approval') && label.includes('10h')), labels.join(' | '))
  assert.ok(labels.some(label => label.startsWith('one')), labels.join(' | '))
  assert.deepEqual(await layoutProblems(page), [])
  await page.close()
})

// Pages of `minutes(index)` each, filled with back-to-back calls; `requested` lists the pages read.
function pagedMock({ minutes, pages, session = () => 'active' }) {
  const now = Math.floor(Date.now() / MINUTE) * MINUTE
  const starts = [now]
  for (let index = 0; index < pages; index++) starts.push(starts[index] - minutes(index) * MINUTE)
  const requested = []
  respond = body => {
    if (body.after) return answer(now, [], { sessions: [], range: undefined })
    const index = body.before ? starts.indexOf(body.before.at) : 0
    requested.push(index)
    const [from, to] = [starts[index + 1], starts[index]]
    const step = (to - from) / 60
    const events = Array.from({ length: 60 }, (_, n) => call(session(index), 100_000 - index * 60 - n, to - (n + 1) * step, to - n * step))
    const hasMore = index + 1 < pages
    return answer(now, events, { range: { from, to }, hasMore, next: hasMore ? { at: from } : null })
  }
  return requested
}

test('older pages are read once while the newest activity is in view, and dropped after going far back', async () => {
  // Zoomed out, the pages that fill the window and the loading margin must stay.
  let requested = pagedMock({ minutes: index => index < 8 ? 120 : 2160, pages: 15 })
  let page = await open({ span: 720 })
  await sleep(2500)
  assert.deepEqual(requested, [0, 1, 2, 3, 4, 5, 6, 7, 8])
  await page.close()

  requested = pagedMock({ minutes: () => 10, pages: 15 })
  page = await open()
  const width = () => page.$eval('[data-waterfall-scroll]', element => element.scrollWidth)
  for (let step = 0; step < 80 && requested.length < 11; step++) await scrollBy(page, -100_000)
  await sleep(500)
  const loaded = await width()
  const before = requested.length
  await page.click('[data-waterfall-jump-newest]'); await sleep(600)
  assert.ok(await width() < loaded * 0.6, 'distant pages are dropped')
  assert.deepEqual(requested.slice(before), [], 'dropping pages loads nothing')
  await page.close()
})

test('a token total with a missing count never looks complete', async () => {
  const now = Date.now()
  const tokens = async usages => {
    respond = body => answer(now, body.after ? [] : usages.map((usage, index) => call('active', index + 1, now - 60_000 + index * 10_000, now - 55_000 + index * 10_000, { usage })), body.after ? { range: undefined } : {})
    const page = await open()
    const [, value, note] = (await stats(page))[2]
    await page.close()
    return [value, note]
  }
  assert.deepEqual(await tokens([{ cachedTokens: 0 }]), ['—', '1 call without a full token count'])
  assert.deepEqual(await tokens([{ inputTokens: 500 }, { cachedTokens: 0, inputTokens: 100, outputTokens: 20 }]), ['620+', '1 call without a full token count'])
  assert.deepEqual(await tokens([{ cachedTokens: 0, inputTokens: 0, outputTokens: 0 }]), ['0', ''])
})

test('moving from many rows to a quiet period keeps rows on screen', async () => {
  const now = Date.now()
  // Seventy overlapping calls now, one long call 20 minutes ago.
  const events = [call('active', 1, now - 20 * MINUTE, now - 10 * MINUTE), ...Array.from({ length: 70 }, (_, index) => call('active', index + 2, now - 190_000 + index * 1000, now - 160_000 + index * 1000))]
  respond = body => answer(now, body.after ? [] : events, { range: { from: now - 20 * MINUTE } })
  const page = await open()
  await expand(page, 'session|active')
  await scrollBy(page, 0, 1200)
  assert.ok(await page.$eval('[data-waterfall-scroll]', element => element.scrollTop) > 1000)
  await scrollBy(page, -100_000); await sleep(200)
  const visible = await page.evaluate(() => {
    const view = document.querySelector('[data-waterfall-scroll]').getBoundingClientRect()
    return [...document.querySelectorAll('[data-waterfall-row]')].filter(row => { const box = row.getBoundingClientRect(); return box.top >= view.top && box.bottom <= view.bottom }).length
  })
  assert.equal(visible, 2)
  await page.close()
})

test('a phone can go on loading when several pages held nothing related', async () => {
  const requested = pagedMock({ minutes: () => 10, pages: 15, session: index => index ? 'other' : 'active' })
  const page = await open({ phone: true, current: 'active', span: 30 })
  await page.waitForSelector('[data-waterfall-load-earlier]', { visible: true, timeout: 8000 })
  const before = requested.length
  await save(page, 'waterfall-phone-load-earlier')
  await page.tap('[data-waterfall-load-earlier]'); await sleep(800)
  assert.ok(requested.length > before, 'loading continues')
  await page.close()
})

test('the first activity shows in a view opened without any history', async () => {
  const start = Date.now()
  let active = false
  respond = body => body.after && active
    ? answer(Date.now(), [call('active', 2, start, start + 3000)], { range: undefined, cursors: { active: 2 } })
    : answer(Date.now(), [], { range: { from: null, to: null } })
  const page = await (await browser.createBrowserContext()).newPage()
  await page.evaluateOnNewDocument(() => {
    // The visible refresh, sooner than its usual 30 seconds.
    const interval = window.setInterval
    window.setInterval = (run, delay, ...rest) => interval(run, delay === 30_000 ? 400 : delay, ...rest)
  })
  await page.goto(origin)
  await page.waitForFunction(() => document.body.innerText.includes('No session activity yet.'))
  active = true
  await page.waitForSelector('[data-waterfall-row="session"]', { timeout: 8000 })
  assert.equal((await stats(page))[3][1], '1')
  await page.close()
})
