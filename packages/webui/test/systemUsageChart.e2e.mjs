// Management › Usage against a mock API: the chart's time axis shows only labels that fit inside
// the chart, and the table's share column gives each row's part of the total as a bar and a number.
// FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots (desktop and phone, English and Chinese).
// All data is fictional.
import test, { after, before } from 'node:test'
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
const usageEntry = fileURLToPath(new URL('../src/components/SystemUsage.tsx', import.meta.url))
const i18nEntry = fileURLToPath(new URL('../src/i18n/index.ts', import.meta.url))
const themeEntry = fileURLToPath(new URL('../src/theme/index.ts', import.meta.url))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const shots = screenshotDirFor(import.meta.url)
let browser, server, origin

// Three Agents sharing the period: 60%, 30% and 10% of the tokens, spread over every bucket.
const agents = [['writer', 6], ['research', 3], ['main', 1]]
const usageOf = (weight, count) => ({ requests: weight * count, cachedTokens: 0, inputTokens: weight * count * 900, outputTokens: weight * count * 100, unpricedRequests: 0 })
function report(boundaries, groupBy) {
  const count = boundaries.length - 1
  const groups = agents.map(([key, weight]) => ({ key, kind: 'agent', usage: usageOf(weight, count), buckets: Array.from({ length: count }, () => usageOf(weight, 1)) }))
  return {
    version: 1, boundaries, groupBy, agent: null, total: usageOf(10, count), buckets: Array.from({ length: count }, () => usageOf(10, 1)),
    groups, groupCount: groups.length, coverage: { earliest: null, complete: true },
  }
}

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the usage chart test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import View from ${JSON.stringify(usageEntry)}
        import { initializeLocale } from ${JSON.stringify(i18nEntry)}
        import { initializeThemeRuntime } from ${JSON.stringify(themeEntry)}
        initializeThemeRuntime()
        void initializeLocale().then(() => createRoot(document.getElementById('root')).render(
          React.createElement('div', { style: { padding: 16 } }, React.createElement(View, { onOpenSession() {} }))))
      `,
      loader: 'tsx', resolveDir: packageRoot, sourcefile: 'usage-chart-fixture.tsx',
    },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, loader: { '.css': 'empty' },
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  const bundle = result.outputFiles[0].text
  server = createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture')
    const json = (code, body) => { response.writeHead(code, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (url.pathname === '/api/usage') return json(200, report(url.searchParams.get('boundaries').split(',').map(Number), url.searchParams.get('groupBy')))
    if (url.pathname.startsWith('/api/')) return json(404, { error: 'Not found' })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'] })
  if (shots) await mkdir(shots, { recursive: true })
})

after(async () => {
  await browser?.close()
  await new Promise(resolve => server?.close(resolve))
})

async function open(locale, width, height, period = 'month') {
  const page = await (await browser.createBrowserContext()).newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport(width < 500 ? { width, height, isMobile: true, hasTouch: true } : { width, height })
  await page.evaluateOnNewDocument((locale, period) => {
    localStorage.setItem('foxwarm_locale_v1', locale)
    localStorage.setItem('foxwarm.systemUsage.period', period)
  }, locale, period)
  await page.goto(origin)
  await page.waitForSelector('[data-system-usage] [data-usage-axis-label]')
  return page
}

for (const period of ['today', 'week', 'month']) {
  test(`every time-axis label is whole inside the chart (${period})`, async () => {
    // At this width a month's last bucket is narrower than a date label.
    const page = await open('en', 800, 900, period)
    const labels = await page.$$eval('[data-usage-axis-label]', spans => spans.map(span => {
      const box = span.parentElement.getBoundingClientRect()
      const range = document.createRange(); range.selectNodeContents(span)
      const text = range.getBoundingClientRect()
      return { text: span.textContent, inside: text.left >= box.left - 0.5 && text.right <= box.right + 0.5 }
    }))
    assert.ok(labels.length >= 2, `${period} keeps several labels`)
    assert.deepEqual(labels.filter(label => !label.inside), [])
    await page.close()
  })
}

test('a narrow period switch truncates each label inside its own option', async () => {
  // A side-by-side pane leaves the period switch about 200px: labels shrink with their options.
  const page = await open('en', 800, 900, 'week')
  await page.$eval('[data-usage-period-option]', button => { button.closest('[role=group]').style.width = '198px' })
  const boxes = await page.$$eval('[data-usage-period-option]', buttons => buttons.map(button => {
    const own = button.getBoundingClientRect()
    const label = button.querySelector('[data-label]').getBoundingClientRect()
    return { value: button.dataset.usagePeriodOption, left: label.left, right: label.right, inside: label.left >= own.left - 0.5 && label.right <= own.right + 0.5 }
  }))
  assert.deepEqual(boxes.filter(box => !box.inside).map(box => box.value), [])
  for (let index = 1; index < boxes.length; index++) assert.ok(boxes[index].left >= boxes[index - 1].right, `${boxes[index - 1].value} and ${boxes[index].value} labels overlap`)
  // A press at the end of This week's label stays on This week.
  const week = boxes.find(box => box.value === 'week')
  const y = await page.$eval('[data-usage-period-option="week"]', button => { const box = button.getBoundingClientRect(); return box.top + box.height / 2 })
  await page.mouse.click(week.right - 3, y)
  assert.equal(await page.$eval('[data-system-usage]', view => view.dataset.usagePeriod), 'week')
  await page.close()
})

test('the share column gives each row’s part of the total', async () => {
  const page = await open('en', 1100, 900)
  await page.waitForSelector('[data-usage-share]')
  const shares = await page.$$eval('[data-usage-share]', cells => cells.map(cell => cell.textContent.trim()))
  assert.deepEqual(shares, ['60%', '30%', '10%'])
  await page.close()
})

for (const [locale, width, height] of [['en', 1100, 900], ['zh-CN', 1100, 900], ['en', 390, 844], ['zh-CN', 390, 844]]) {
  test(`usage view (${locale}, ${width}px)`, { skip: !shots }, async () => {
    const page = await open(locale, width, height)
    await new Promise(resolve => setTimeout(resolve, 200))
    await page.screenshot({ path: `${shots}/usage-${locale}-${width}.png`, fullPage: true })
    await page.close()
  })
}
