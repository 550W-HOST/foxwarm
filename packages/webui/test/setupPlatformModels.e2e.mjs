// Management › Models with and without hosted platform models, against a mock API: the read-only
// model list, this week's budget and reset time, the Models tab state for a tenant with only
// platform models, reserved-name diagnostics, the Chinese catalog and file mode (404).
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { catalog } from './i18nCatalog.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const setupEntry = fileURLToPath(new URL('../src/management/StandaloneManagement.tsx', import.meta.url))
const i18nEntry = fileURLToPath(new URL('../src/i18n/index.ts', import.meta.url))
const themeEntry = fileURLToPath(new URL('../src/theme/index.ts', import.meta.url))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const screenshotDir = process.env.FOXWARM_E2E_SCREENSHOT_DIR
// Expected text comes from the catalog, so copy edits don't break these behavior and language checks.
const en = await catalog('platformModels'),
  zh = await catalog('platformModels', 'zh-CN')

const usage = {
  budgetUsd: 20,
  spentUsd: 3.42,
  periodStart: '2026-12-07T04:00:00Z',
  periodEnd: '2026-12-14T04:00:00Z',
  models: [
    { key: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol', contextLimit: 272000, pricing: { cached: 0.1, input: 2, output: 10, cacheWrite: 2.5, cacheWrite12h: 4, futureRate: 1, longContext: { aboveInputTokens: 272000, cached: 0.2, input: 4, output: 15, cacheWrite: 5 } } },
    { key: 'openai/gpt-6-luna', label: 'GPT-6 Luna', contextLimit: 128000, pricing: { cached: 0.0125, input: 0.125, output: 1 } },
  ],
}
let scenario, browser, server, origin

function status() {
  const exists = scenario.ownModels
  return {
    oobe: false,
    models: {
      exists, path: 'models.yaml', templatePath: 'models.template.yaml', providerCount: exists ? 1 : 0, defaultModel: exists ? 'mine/model' : null,
      rawYaml: exists ? 'default: mine/model\nproviders:\n  mine:\n    providerType: openai-responses\n    baseUrl: https://models.example/v1\n    apiKey: key\n    models:\n      - model\n' : '',
      hasPlaceholderSecrets: false, placeholderProviders: [],
      ...(scenario.collisions ? { platformNameCollisions: scenario.collisions } : {}),
    },
    config: { appConfigPath: 'config.yaml', rawYaml: '', channelsYaml: '', channelCount: 0 },
    channels: [],
  }
}

async function fixtureBundle() {
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import StandaloneManagement from ${JSON.stringify(setupEntry)}
    import { initializeLocale } from ${JSON.stringify(i18nEntry)}
    import { initializeThemeRuntime } from ${JSON.stringify(themeEntry)}
    initializeThemeRuntime()
    void initializeLocale().then(() => createRoot(document.getElementById('root')).render(
      React.createElement('div', { style: { height: '100vh' } }, React.createElement(StandaloneManagement, { initialSection: 'models' }))))
  `
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: { contents: source, loader: 'tsx', resolveDir: packageRoot, sourcefile: 'setup-platform-fixture.tsx' },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, loader: { '.css': 'empty' },
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

const json = (response, code, body) => { response.writeHead(code, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find((name) => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the Setup platform models test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const bundle = await fixtureBundle()
  server = createServer((request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname
    if (path === '/api/setup/status') return json(response, 200, status())
    // Models Overview loads these independently of platform usage. A missing preview
    // route would raise a second, unrelated alert after the editor's debounce.
    if (path === '/api/setup/models/services') return json(response, 200, { services: [], models: [] })
    if (path === '/api/setup/models/effective') return json(response, 200, {
      defaultKey: status().models.defaultModel, providers: {}, models: [], redundant: [], defaultsShadowing: [],
    })
    if (path === '/api/platform-usage') {
      if (scenario.platform === 'failed') return json(response, 500, { error: 'unavailable' })
      return scenario.platform ? json(response, 200, scenario.platform) : json(response, 404, { error: 'Not found' })
    }
    if (path === '/api/setup/authorization') return json(response, 200, { exists: false, yaml: '', revision: 'absent' })
    if (path.startsWith('/api/')) return json(response, 404, { error: 'Not found' })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'] })
})

after(async () => {
  await browser?.close()
  await new Promise((resolve) => server?.close(resolve))
})

async function open(next, locale) {
  scenario = next
  const page = await browser.newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport({ width: 1100, height: 900 })
  await page.evaluateOnNewDocument((value) => {
    if (value) localStorage.setItem('foxwarm_locale_v1', value)
    else localStorage.removeItem('foxwarm_locale_v1')
  }, locale ?? null)
  await page.goto(origin)
  await page.waitForSelector('[data-models-view="overview"]')
  if (!next.ownModels && !next.platform?.budgetUsd) await page.waitForSelector('[data-management-nav="models"] [data-management-badge]')
  return page
}

const text = (page, selector) => page.$eval(selector, (e) => e.textContent)
const hasAttention = async page => !!(await page.$('[data-management-nav="models"] [data-management-badge]'))

test('a tenant with only platform models sees them read-only with this week’s budget, and nothing to configure', async () => {
  const page = await open({ platform: usage, ownModels: false })
  await page.waitForSelector('[data-platform-models]')
  assert.equal(await text(page, '#setup-platform-models-title'), en.text('platformModels.title'))
  assert.equal(await text(page, '[data-platform-budget] span'), en.text('platformModels.usage', { spent: '$3.42', budget: '$20.00' }))
  // The reset time is the period end in the browser's time zone (UTC+8 here).
  assert.equal(await text(page, '[data-platform-budget] span:nth-child(2)'), en.text('platformModels.resets', { time: 'Mon, Dec 14, 12:00 PM' }))
  assert.deepEqual(
    await page.$$eval('[data-platform-model]', (rows) => rows.map((row) => [...row.cells].map((cell) => cell.textContent))),
    [
      ['GPT-6.2 Solopenai/gpt-6.2-sol' + en.text('platformModels.longContext', { tokens: '272K', input: '$4.00', output: '$15.00' }), '272K', '$2.00', '$0.10', '$10.00'],
      ['GPT-6 Lunaopenai/gpt-6-luna', '128K', '$0.125', '$0.0125', '$1.00'],
    ],
  )
  assert.equal(await page.$('[data-platform-budget] [role="status"]'), null)
  // Cache-write rates aren't listed.
  assert.doesNotMatch(await text(page, '[data-platform-models]'), /\$2\.50|\$5\.00/)
  // No first-run pressure: the Models tab is complete and the own-models form is optional.
  assert.equal(await hasAttention(page), false)
  assert.equal(await page.$('[data-setup-first-run]'), null)
  assert.equal(await text(page, '[data-setup-section="models"] h2:not(#setup-platform-models-title)'), en.text('platformModels.ownTitle'))
  assert.equal(await page.$('[data-platform-collisions]'), null)
  assert.equal(await page.$('[data-provider-row]'), null, 'the starter example is not a tenant provider')
  assert.ok(await page.$('[data-add-provider-btn]'))
  if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/setup-platform-models-en.png` })
  // The shared catalog and the tenant editor use one scroller above the tenant Save action.
  await page.setViewport({ width: 880, height: 440 })
  await page.click('[data-models-view="yaml"]')
  await page.waitForSelector('[data-editor-ready="true"]', { visible: true })
  assert.ok(await page.evaluate(() => {
    const scroller = document.querySelector('[data-models-scroll]')
    const action = document.querySelector('[data-models-save-bar] button')
    const catalog = document.querySelector('[data-platform-models]')
    const editor = document.querySelector('[data-editor-ready="true"]')
    const top = action.getBoundingClientRect().top
    scroller.scrollTop = scroller.scrollHeight
    return scroller.contains(catalog) && scroller.scrollTop > 0 && action.getBoundingClientRect().top === top
      && editor.getBoundingClientRect().bottom <= top && action.getBoundingClientRect().bottom <= innerHeight
  }))
  await page.close()
})

test('an exhausted budget, reserved names and the Chinese catalog', async () => {
  const page = await open({ platform: { ...usage, spentUsd: 20.4 }, ownModels: true, collisions: ['openai'] }, 'zh-CN')
  await page.waitForSelector('[data-platform-models]')
  assert.equal(await page.$eval('html', (e) => e.lang), 'zh-CN')
  assert.equal(await text(page, '#setup-platform-models-title'), zh.text('platformModels.title'))
  assert.equal(await text(page, '[data-platform-budget] span'), zh.text('platformModels.usage', { spent: '$20.40', budget: '$20.00' }))
  // Dates and compact numbers follow the Chinese formatting locale.
  assert.equal(await text(page, '[data-platform-budget] span:nth-child(2)'), zh.text('platformModels.resets', { time: '12月14日周一 12:00' }))
  assert.equal(await text(page, '[data-platform-budget] [role="status"]'), zh.text('platformModels.exhausted'))
  assert.equal(await text(page, '[data-platform-collisions]'), zh.text('platformModels.collisions', { names: 'openai' }))
  assert.deepEqual(
    await page.$$eval('[data-platform-models] th', (cells) => cells.map((cell) => cell.textContent)),
    ['platformModels.model', 'platformModels.context', 'platformModels.input', 'platformModels.cached', 'platformModels.output'].map((key) => zh.text(key)),
  )
  assert.equal(await text(page, '[data-platform-long-context]'), zh.text('platformModels.longContext', { tokens: '27.2万', input: '$4.00', output: '$15.00' }))
  assert.equal(await hasAttention(page), false)
  if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/setup-platform-models-zh-CN.png` })
  await page.close()
})

test('without platform models (404, as in file mode) Management › Models is unchanged', async () => {
  const page = await open({ platform: null, ownModels: false })
  await page.waitForSelector('[data-models-view="overview"]')
  assert.equal(await page.$('[data-platform-models]'), null)
  assert.equal(await page.$('[data-setup-section="models"] [role="alert"]'), null)
  assert.equal(await page.$('[data-setup-section="models"] h2'), null)
  assert.equal(await hasAttention(page), true)
  await page.close()
})

test('a platform budget of zero leaves an unconfigured tenant with something to set up, and a failed load is reported', async () => {
  let page = await open({ platform: { ...usage, budgetUsd: 0, spentUsd: 0 }, ownModels: false })
  await page.waitForSelector('[data-platform-models]')
  assert.equal(await text(page, '[data-platform-budget]'), en.text('platformModels.off'))
  assert.equal(await hasAttention(page), true)
  await page.close()
  page = await open({ platform: 'failed', ownModels: true })
  await page.waitForSelector('[data-setup-section="models"] [role="alert"]')
  assert.equal(await text(page, '[data-setup-section="models"] [role="alert"]'), en.text('platformModels.loadFailed'))
  assert.equal(await page.$('[data-setup-section="models"] h2'), null)
  await page.close()
})
