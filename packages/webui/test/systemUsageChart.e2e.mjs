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
const defaultAgents = [['writer', 6], ['research', 3], ['main', 1]]
let agents = defaultAgents
const usageOf = (weight, count) => ({ requests: weight * count, cachedTokens: 0, inputTokens: weight * count * 900, outputTokens: weight * count * 100, unpricedRequests: 0 })
function report(boundaries, groupBy) {
  const count = boundaries.length - 1
  const totalWeight = agents.reduce((sum, [, weight]) => sum + weight, 0)
  const groups = agents.map(([key, weight]) => ({ key, kind: 'agent', usage: usageOf(weight, count), buckets: Array.from({ length: count }, () => usageOf(weight, 1)) }))
  return {
    version: 1, boundaries, groupBy, agent: null, total: usageOf(totalWeight, count), buckets: Array.from({ length: count }, () => usageOf(totalWeight, 1)),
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
          React.createElement('div', { id: 'usage-fixture-root', style: { padding: 16 } }, React.createElement(View, { onOpenSession() {} }))))
      `,
      loader: 'tsx', resolveDir: packageRoot, sourcefile: 'usage-chart-fixture.tsx',
    },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false,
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

async function open(locale, width, height, period = 'month', storage = {}) {
  const page = await (await browser.createBrowserContext()).newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport(width < 500 ? { width, height, isMobile: true, hasTouch: true } : { width, height })
  await page.evaluateOnNewDocument((locale, period, storage) => {
    localStorage.setItem('foxwarm_locale_v1', locale)
    localStorage.setItem('foxwarm.systemUsage.period', period)
    for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value)
  }, locale, period, storage)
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

test('chart series colors are distinct and readable in light and dark modes', async () => {
  agents = [['tidepool', 8], ['data-lab', 7], ['tidepool-ops', 6], ['tidepool-docs', 5], ['writer', 4], ['research', 3], ['reviewer', 2], ['main', 1]]
  const selection = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.foxwarm', lightThemeId: 'foxwarm.foxwarm', darkThemeId: 'foxwarm.foxwarm', separateThemes: false, colorMode: mode })
  for (const mode of ['light', 'dark']) {
    const page = await open('en', 1100, 900, 'month', { foxwarm_theme_selection_v3: selection(mode) })
    await page.waitForSelector('[data-usage-legend-swatch]')
    const result = await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1
      const context = canvas.getContext('2d', { willReadFrequently: true })
      const toRgb = color => {
        context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1)
        return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3)
      }
      const swatches = [...document.querySelectorAll('[data-usage-legend-swatch]')].map(element => getComputedStyle(element).backgroundColor)
      const card = document.querySelector('[data-usage-chart]').parentElement
      return { swatches, colors: swatches.map(toRgb), surface: toRgb(getComputedStyle(card).backgroundColor) }
    })
    if (shots) await page.screenshot({ path: `${shots}/usage-agents-${mode}.png`, captureBeyondViewport: false })
    assert.equal(result.swatches.length, 8)
    assert.equal(new Set(result.colors.map(String)).size, 8, `${mode}: chart series colors repeat`)
    const linear = value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4 }
    const luminance = rgb => 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
    const contrast = (left, right) => { const a = luminance(left), b = luminance(right); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }
    for (const color of result.colors) assert.ok(contrast(color, result.surface) >= 3, `${mode}: ${color} contrast ${contrast(color, result.surface).toFixed(2)}`)
    await page.close()
  }
})

test('a narrow usage pane gives the name column room for same-prefix names', async () => {
  agents = [['tidepool', 6], ['tidepool-ops', 3], ['tidepool-docs', 1]]
  const page = await open('en', 1440, 900)
  await page.$eval('#usage-fixture-root', element => { element.style.width = '580px' })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-usage-groups] table')).tableLayout === 'auto')
  const names = await page.$$eval('[data-usage-row] td:first-child .truncate', elements => elements.map(element => ({ text: element.textContent, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth })))
  if (shots) await page.screenshot({ path: `${shots}/usage-narrow.png`, captureBeyondViewport: false })
  assert.deepEqual(names.map(item => item.text), ['tidepool', 'tidepool-ops', 'tidepool-docs'])
  assert.deepEqual(names.filter(item => item.scrollWidth > item.clientWidth + 1), [])
  await page.close()
})
