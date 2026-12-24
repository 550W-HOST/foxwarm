// Management › Models with and without hosted platform models, against a mock API: the platform /
// own models switch and its remembered choice, the model list with context settings and family marks, this
// week's budget and reset time, the Models tab state for a tenant with only platform models,
// the own view's empty state, reserved-name diagnostics, the Chinese catalog and file mode (404).
// Management › Usage shows the same budget, and its This week is the budget week.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { catalog } from './i18nCatalog.mjs'
import { chooseModelOption } from './selectDriver.mjs'
import { screenshotDir as screenshotDirFor } from './screenshots.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const setupEntry = fileURLToPath(new URL('../src/management/StandaloneManagement.tsx', import.meta.url))
const usageEntry = fileURLToPath(new URL('../src/components/SystemUsage.tsx', import.meta.url))
const i18nEntry = fileURLToPath(new URL('../src/i18n/index.ts', import.meta.url))
const themeEntry = fileURLToPath(new URL('../src/theme/index.ts', import.meta.url))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const screenshotDir = screenshotDirFor(import.meta.url)
// Expected text comes from the catalog, so copy edits don't break these behavior and language checks.
const en = await catalog('platformModels'),
  zh = await catalog('platformModels', 'zh-CN'),
  enSetup = await catalog('setup')

const usage = {
  budgetUsd: 20,
  spentUsd: 3.42,
  periodStart: '2026-12-07T04:00:00Z',
  periodEnd: '2026-12-14T04:00:00Z',
  models: [
    { key: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol', contextLimit: 272000, defaultContextLimit: 272000, maxContextLimit: 272000, pricing: { cached: 0.1, input: 2, output: 10, cacheWrite: 2.5, cacheWrite12h: 4, futureRate: 1, longContext: { aboveInputTokens: 272000, cached: 0.2, input: 4, output: 15, cacheWrite: 5 } } },
    { key: 'openai/gpt-6-luna', label: 'GPT-6 Luna', contextLimit: 128000, defaultContextLimit: 128000, maxContextLimit: 128000, webSearch: true, pricing: { cached: 0.0125, input: 0.125, output: 1 } },
    { key: 'cloud/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', contextLimit: 300000, defaultContextLimit: 300000, maxContextLimit: 1000000, pricing: { cached: 0.006, input: 0.3, output: 1.2 } },
    { key: 'cloud/house-model', label: 'cloud/house-model', contextLimit: null, pricing: { cached: null, input: 1, output: 2 } },
  ],
}
let scenario, browser, server, origin

function status() {
  const exists = scenario.ownModels
  return {
    oobe: false,
    models: {
      exists, path: 'models.yaml', templatePath: 'models.template.yaml', providerCount: exists ? 1 : 0, defaultModel: exists ? 'mine/model' : null,
      rawYaml: scenario.rawYaml ?? (exists ? 'default: mine/model\nproviders:\n  mine:\n    providerType: openai-responses\n    baseUrl: https://models.example/v1\n    apiKey: key\n    models:\n      - model\n' : ''),
      hasPlaceholderSecrets: false, placeholderProviders: [],
      ...(scenario.collisions ? { platformNameCollisions: scenario.collisions } : {}),
      ignoredPlatformContextLimits: scenario.ignoredLimits,
    },
    config: { appConfigPath: 'config.yaml', rawYaml: '', channelsYaml: '', channelCount: 0 },
    channels: [],
  }
}

/** Models, a Chat refusal linking to Models, Usage, or Management opening on Usage. */
async function fixtureBundle(kind = 'models') {
  const usageView = kind === 'usage'
  const view = usageView
    ? `React.createElement('div', { style: { padding: 16 } }, React.createElement(View, { onOpenSession() {} }))`
    : kind === 'system'
      ? `React.createElement('div', { style: { height: '100vh' } }, React.createElement(View, { initialSection: 'usage', onSelectSession() {} }))`
      : `React.createElement('div', { style: { height: '100vh' } }, React.createElement(View, { initialSection: 'models' }))`
  const mount = kind === 'refusal' ? `
    import ChatTimeline from './src/components/ChatTimeline'
    import { OpenModelSettingsContext } from './src/components/SystemEventCard'
    void initializeLocale().then(() => {
      const root = createRoot(document.getElementById('root'))
      window.setLocalePreference = setLocalePreference
      const retry = { kind: 'platform-budget', code: 'platform_budget_exhausted', resetAt: '2026-12-21T17:05:00.0000000Z', final: true }
      if (new URLSearchParams(location.search).has('own')) retry.hasOwnModels = true
      const messages = [{ role: 'model', modelVisible: false, parts: [{ text: 'Original failure details' }], __meta: { seq: 1, noticeType: 'llm-retry', retry } }]
      root.render(<OpenModelSettingsContext.Provider value={() => root.render(${view})}>
        <div className="p-3"><ChatTimeline sessionId="fixture/budget" timelineView="conversation" messages={messages} historyMessages={messages} isMobile={false} showUsageBadge={false} /></div>
      </OpenModelSettingsContext.Provider>)
    })` : `void initializeLocale().then(() => createRoot(document.getElementById('root')).render(${view}))`
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import View from ${JSON.stringify(usageView ? usageEntry : setupEntry)}
    import { initializeLocale, setLocalePreference } from ${JSON.stringify(i18nEntry)}
    import { initializeThemeRuntime } from ${JSON.stringify(themeEntry)}
    initializeThemeRuntime()
    ${mount}
  `
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: { contents: source, loader: 'tsx', resolveDir: packageRoot, sourcefile: 'setup-platform-fixture.tsx' },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false,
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
  const bundles = { usage: await fixtureBundle('usage'), system: await fixtureBundle('system'), refusal: await fixtureBundle('refusal') }
  server = createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture')
    const path = url.pathname
    if (path === '/api/usage') {
      // One Agent's recorded usage, all on the period's first day.
      const boundaries = url.searchParams.get('boundaries').split(',').map(Number)
      scenario.usageRequests.push(boundaries)
      const used = { requests: 6, cachedTokens: 1000, inputTokens: 20000, outputTokens: 3000, unpricedRequests: 0, cost: 4.1 }
      const empty = { requests: 0, cachedTokens: 0, inputTokens: 0, outputTokens: 0, unpricedRequests: 0 }
      const buckets = boundaries.slice(1).map((_, index) => index === 0 ? used : empty)
      return json(response, 200, {
        version: 1, boundaries, groupBy: url.searchParams.get('groupBy'), agent: null, total: used, buckets,
        groups: [{ key: 'main', kind: 'agent', usage: used, buckets }], groupCount: 1, coverage: { earliest: null, complete: true },
      })
    }
    if (path === '/api/setup/status') return json(response, 200, status())
    if (path === '/api/setup/models' && request.method === 'POST') {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => { scenario.rawYaml = JSON.parse(body).yaml; scenario.saved = scenario.rawYaml; json(response, 200, {}) })
      return
    }
    if (path === '/api/setup/models/default-impact') return json(response, 200, { changed: false })
    // Models Overview loads these independently of platform usage. A missing preview
    // route would raise a second, unrelated alert after the editor's debounce.
    if (path === '/api/setup/models/services') return json(response, 200, { services: [], models: [] })
    if (path === '/api/setup/models/effective') return json(response, 200, {
      defaultKey: status().models.defaultModel ?? usage.models[0].key, providers: {}, models: [], redundant: [], defaultsShadowing: [],
      options: scenario.platform ? usage.models.map(({ key }) => ({
        key, label: key, providerKey: key.split('/')[0], modelId: key.split('/')[1],
        allowedEfforts: ['none', 'low', 'medium', 'high'], defaultEffort: 'medium',
      })) : [],
      ignoredPlatformContextLimits: scenario.ignoredLimits,
    })
    if (path === '/api/platform-usage') {
      scenario.platformReads = (scenario.platformReads ?? 0) + 1
      // A function answers as the server would at this moment.
      const platform = typeof scenario.platform === 'function' ? scenario.platform() : scenario.platform
      if (platform === 'failed') return json(response, 500, { error: 'unavailable' })
      return platform ? json(response, 200, platform) : json(response, 404, { error: 'Not found' })
    }
    if (path === '/api/setup/authorization') return json(response, 200, { exists: false, yaml: '', revision: 'absent' })
    if (path.startsWith('/api/')) return json(response, 404, { error: 'Not found' })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${bundles[url.searchParams.get('view')] ?? bundle}</script></body></html>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'] })
})

after(async () => {
  await browser?.close()
  await new Promise((resolve) => server?.close(resolve))
})

/** Opens Models in a fresh browser context, so no remembered platform/own choice carries over. */
async function open(next, locale) {
  scenario = next
  const page = await (await browser.createBrowserContext()).newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport({ width: 1100, height: 900 })
  await page.evaluateOnNewDocument((value) => {
    if (value) localStorage.setItem('foxwarm_locale_v1', value)
    else localStorage.removeItem('foxwarm_locale_v1')
  }, locale ?? null)
  await page.goto(origin)
  await page.waitForSelector('[data-models-view="overview"], [data-models-source]')
  if (!next.ownModels && !next.platform?.budgetUsd) await page.waitForSelector('[data-management-nav="models"] [data-management-badge]')
  return page
}

const text = (page, selector) => page.$eval(selector, (e) => e.textContent)
const hasAttention = async page => !!(await page.$('[data-management-nav="models"] [data-management-badge]'))
const pressed = source => `[data-models-source="${source}"][aria-pressed="true"]`
const choose = async (page, source) => {
  await page.click(`[data-models-source="${source}"]`)
  await page.waitForSelector(pressed(source))
}

/** Optional evidence: the current view in light and dark at the current size. */
async function shoot(page, name) {
  if (!screenshotDir) return
  for (const theme of ['light', 'dark']) {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
    await new Promise(resolve => setTimeout(resolve, 150))
    await page.screenshot({ path: `${screenshotDir}/${name}-${theme}.png`, captureBeyondViewport: false })
  }
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
}

for (const locale of ['en', 'zh-CN']) test(`platform model picker and child effort on desktop and phone (${locale})`, async () => {
  const page = await open({ platform: usage, ownModels: false, rawYaml: `default: openai/gpt-6.2-sol
defaultEffort: high
defaultChildModel: cloud/deepseek-v4.1-flash
defaultChildEffort: low
providers:
  advisor: openai/gpt-6-luna
` }, locale)
  const trigger = '[data-overview-child-model]'
  const popup = '[data-model-selector-popup]'
  for (const [name, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]]) {
    await page.setViewport({ width, height, hasTouch: name === 'phone' })
    await page.waitForSelector(trigger, { visible: true })
    await page.$eval('[data-model-keys]', card => card.scrollIntoView({ block: 'end' }))
    await page.click(trigger)
    await page.waitForSelector(`${popup} input[type="range"]:enabled`)
    assert.equal(await page.$eval(`${popup} [data-model-option-selected="true"]`, el => el.dataset.modelOptionKey), 'cloud/deepseek-v4.1-flash')
    assert.equal(await page.$eval(`${popup} input[type="range"]`, el => el.value), '1')
    assert.ok(await page.$eval(popup, el => {
      const box = el.getBoundingClientRect()
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
    }))
    await shoot(page, `defaults-${name}-${locale}`)
    await page.keyboard.press('Escape')
  }
  await page.close()
})

test('a tenant with only platform models starts on the platform view with this week’s budget and default context sizes', async () => {
  const page = await open({ platform: usage, ownModels: false })
  await page.waitForSelector('[data-platform-models]')
  assert.deepEqual(await page.$$eval('[data-models-source]', (buttons) => buttons.map((button) => [button.textContent, button.getAttribute('aria-pressed')])),
    [[en.text('platformModels.title'), 'true'], [en.text('platformModels.ownTitle'), 'false']])
  assert.equal(await text(page, '[data-platform-budget-used]'), en.text('platformModels.usage', { spent: '$3.42', budget: '$20.00' }))
  // The reset time is the period end in the browser's time zone (UTC+8 here).
  assert.equal(await text(page, '[data-platform-budget-reset]'), en.text('platformModels.resets', { time: 'Mon, Dec 14, 12:00 PM' }))
  // The same week Usage calls This week.
  assert.equal(await text(page, '[data-platform-budget-left]'), en.text('platformModels.left', { amount: '$16.58' }))
  assert.equal(await text(page, '[data-platform-budget-start]'), en.text('platformModels.weekStart', { time: 'Mon, Dec 7, 12:00 PM' }))
  assert.equal(await page.$('[data-platform-budget-title]'), null)
  assert.deepEqual(
    await page.$$eval('[data-platform-model]', (rows) => rows.map((row) => [...row.cells].map((cell) => cell.textContent))),
    [
      ['GPT-6.2 Solopenai/gpt-6.2-sol' + en.text('platformModels.longContext', { tokens: '272K', input: '$4.00', output: '$15.00' }), en.text('platformModels.contextMax', { max: '272,000' }), '$2.00', '$0.10', '$10.00'],
      ['GPT-6 Luna' + enSetup.text('setup.models.badge.webSearch') + 'openai/gpt-6-luna', en.text('platformModels.contextMax', { max: '128,000' }), '$0.125', '$0.0125', '$1.00'],
      ['DeepSeek V4.1 Flashcloud/deepseek-v4.1-flash', en.text('platformModels.contextRange', { standard: '300,000', max: '1,000,000' }), '$0.30', '$0.006', '$1.20'],
      ['cloud/house-model', '—', '$1.00', '—', '$2.00'],
    ],
  )
  // The model that searches the web says so, as the server reports it.
  assert.deepEqual(await page.$$eval('[data-platform-model]', (rows) => rows.filter((row) => row.querySelector('[data-model-web-search]')).map((row) => row.dataset.platformModel)), ['openai/gpt-6-luna'])
  // Each model shows its family mark by ID; platform connections have no service mark.
  assert.deepEqual(await page.$$eval('[data-platform-model] [data-model-mark]', (marks) => marks.map((mark) => mark.dataset.modelMark)), ['openai', 'openai', 'deepseek', 'generic'])
  assert.equal(await page.$('[data-platform-models] [data-service-mark]'), null)
  assert.equal(await text(page, '[data-platform-prices]'), en.text('platformModels.prices'))
  assert.equal(await page.$('[data-platform-budget] [role="status"]'), null)
  // Cache-write rates aren't listed.
  assert.doesNotMatch(await text(page, '[data-platform-models]'), /\$2\.50|\$5\.00/)
  // Own models, their Overview/YAML switch and Save belong to the other view.
  for (const selector of ['[data-models-view]', '[data-add-provider-btn]', '[data-models-save-bar]', '[data-provider-row]']) assert.equal(await page.$(selector), null, selector)
  // The default model is reachable here and can be left to the platform.
  assert.equal(await page.$eval('[data-model-keys] [data-overview-default-model] [data-model-trigger-name]', (select) => select.textContent), en.text('platformModels.defaultModel'))
  // No first-run pressure: the Models tab is complete and the own-models form is optional.
  assert.equal(await hasAttention(page), false)
  assert.equal(await page.$('[data-setup-first-run]'), null)
  await shoot(page, 'models-platform-desktop')
  await page.setViewport({ width: 420, height: 860 })
  await shoot(page, 'models-platform-narrow')
  await page.setViewport({ width: 1100, height: 900 })

  await choose(page, 'own')
  assert.equal(await page.$('[data-platform-models]'), null)
  assert.equal(await page.$('[data-provider-row]'), null, 'the starter example is not a tenant provider')
  assert.ok(await page.$('[data-add-provider-btn]'))
  // Platform models already work, so the empty list says adding a service is optional and still offers it.
  assert.equal(await text(page, '[data-providers-empty] p'), en.text('platformModels.ownEmpty'))
  assert.equal(await text(page, '[data-providers-empty] button'), enSetup.text('setup.models.addProvider'))
  assert.ok(await page.$('[data-model-keys]'), 'platform models are choices for the default and aliases')
  await page.waitForSelector('[data-models-save-bar]')
  await shoot(page, 'models-own-desktop')
  await page.setViewport({ width: 420, height: 860 })
  await shoot(page, 'models-own-narrow')
  // The tenant editor scrolls above its Save action.
  await page.setViewport({ width: 880, height: 440 })
  // Leaving the phone layout moves the header actions; click whichever button is current.
  await page.waitForSelector('[data-models-view="yaml"]', { visible: true })
  await page.$eval('[data-models-view="yaml"]', (button) => button.click())
  await page.waitForSelector('[data-editor-ready="true"]', { visible: true })
  assert.ok(await page.evaluate(() => {
    const scroller = document.querySelector('[data-models-scroll]')
    const action = document.querySelector('[data-models-save-bar] [data-save-bar-save]')
    const editor = document.querySelector('[data-editor-ready="true"]')
    const top = action.getBoundingClientRect().top
    scroller.scrollTop = scroller.scrollHeight
    return action.getBoundingClientRect().top === top && editor.getBoundingClientRect().bottom <= top && action.getBoundingClientRect().bottom <= innerHeight
  }))

  // The choice is remembered in this browser; the YAML editor and Save leave with the own view.
  await page.reload()
  await page.waitForSelector(pressed('own'))
  await choose(page, 'platform')
  await page.waitForSelector('[data-editor-ready="true"]', { hidden: true })
  await page.reload()
  await page.waitForSelector('[data-platform-models]')
  assert.ok(await page.$(pressed('platform')))
  await page.close()
})

const contextRow = '[data-platform-model="cloud/deepseek-v4.1-flash"]'
const contextInput = `${contextRow} input`

for (const [locale, strings] of [['en', en], ['zh-CN', zh]]) test(`platform context edits, shared draft and reset (${locale})`, async () => {
  const page = await open({ platform: usage, ownModels: false }, locale)
  await page.waitForSelector(contextInput)
  assert.equal(await page.$eval(contextInput, field => field.placeholder), '300000')
  await page.type(contextInput, '180000')
  await page.waitForSelector('[data-models-save-bar] [data-models-unsaved]')
  await choose(page, 'own')
  await page.click('[data-models-view="yaml"]')
  await page.waitForSelector('[data-editor-model-uri$="/foxwarm-hosted-models.yaml"][data-editor-ready="true"]')
  await choose(page, 'platform')
  assert.equal(await page.$eval(contextInput, field => field.value), '180000')
  await shoot(page, `models-platform-context-${locale}`)
  await page.click('[data-models-save-bar] [data-save-bar-save]')
  await page.waitForSelector('[data-models-save-bar] [role="status"]')
  assert.equal(scenario.saved, 'providers: {}\nplatformContextLimits:\n  cloud/deepseek-v4.1-flash: 180000\n')
  await page.type(contextInput, '0')
  assert.equal(await text(page, `${contextRow} [role="alert"]`), strings.text('platformModels.contextInvalid', { max: '1,000,000', current: '300,000' }))
  await page.click(`${contextRow} [data-context-reset]`)
  assert.equal(await page.$eval(contextInput, field => field.value), '')
  await page.click('[data-models-save-bar] [data-save-bar-save]')
  await page.waitForSelector('[data-models-save-bar] [role="status"]')
  assert.equal(scenario.saved, 'providers: {}\n')
  await page.close()
})

test('a retired model shows a warning in Models and YAML without preventing other changes', async () => {
  const rawYaml = 'providers: {}\nplatformContextLimits:\n  old/retired: 80000\n'
  const page = await open({ platform: usage, ownModels: true, rawYaml, ignoredLimits: ['old/retired'] })
  const warning = '[data-ignored-context-limits]'
  await page.waitForSelector(warning)
  assert.equal(await text(page, warning), en.text('platformModels.ignoredContext', { names: 'old/retired' }))
  await page.type(contextInput, '90000')
  await choose(page, 'own')
  await page.click('[data-models-view="yaml"]')
  await page.waitForSelector('[data-editor-ready="true"]')
  assert.match(await text(page, warning), /old\/retired/)
  await page.click('[data-models-save-bar] [data-save-bar-save]')
  await page.waitForSelector('[data-models-save-bar] [role="status"]')
  assert.ok(scenario.saved.startsWith(rawYaml))
  assert.match(scenario.saved, /90000/)
  await page.close()
})

test('a saved size above the new maximum shows the effective size and keeps the original draft for correction', async () => {
  const platform = { ...usage, models: [{ ...usage.models[2], contextLimit: 1000000 }] }
  const page = await open({ platform, ownModels: true, rawYaml: 'providers: {}\nplatformContextLimits: {cloud/deepseek-v4.1-flash: 1200000}\n' })
  await page.waitForSelector(contextInput)
  assert.equal(await page.$eval(contextInput, field => field.value), '1200000')
  assert.equal(await text(page, `${contextRow} [role="alert"]`), en.text('platformModels.contextInvalid', { max: '1,000,000', current: '1,000,000' }))
  assert.equal(await page.$('[data-models-save-bar]'), null)
  await page.close()
})

test('platform edits to the default model keep Save visible and carry over to the own view', async () => {
  const page = await open({ platform: usage, ownModels: true })
  await page.waitForSelector('[data-platform-models]')
  assert.equal(await page.$('[data-models-save-bar]'), null)
  await chooseModelOption(page, '[data-model-keys] [data-overview-default-model]', 'openai/gpt-6-luna')
  await page.waitForSelector('[data-models-save-bar] [data-models-unsaved]', { visible: true })
  await choose(page, 'own')
  assert.equal(await page.$eval('[data-overview-default-model]', (select) => select.value), 'openai/gpt-6-luna')
  await page.waitForSelector('[data-models-save-bar] [data-models-unsaved]', { visible: true })
  await choose(page, 'platform')
  await page.waitForSelector('[data-models-save-bar] [data-models-unsaved]', { visible: true })
  await page.close()
})

for (const ownModels of [true, false]) test(`a budget refusal ${ownModels ? 'with' : 'without'} own models follows the browser time zone and live language, and opens Models`, async () => {
  scenario = { platform: { ...usage, spentUsd: 20 }, ownModels }
  const page = await (await browser.createBrowserContext()).newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport({ width: 640, height: 310 })
  await page.goto(`${origin}/?view=refusal${ownModels ? '&own' : ''}`)
  const heading = '[data-event-source="model-request"] h3'
  await page.waitForSelector(heading)
  // The ISO instant is Monday in UTC and Tuesday in the browser.
  for (const [locale, strings, params] of [
    ['en', en, { weekday: 'Tue', date: 'Dec 22', time: '1:05 AM' }],
    ['zh-CN', zh, { weekday: '周二', date: '12月22日', time: '1:05' }],
  ]) {
    await page.evaluate(lang => window.setLocalePreference(lang), locale)
    await page.waitForFunction((selector, expected) => document.querySelector(selector).textContent.includes(expected), {}, heading, strings.text('platformModels.historyKept'))
    const summary = await text(page, heading)
    assert.ok(summary.includes(strings.text('platformModels.allowanceExhausted', params)), summary)
    assert.equal(summary.includes(strings.text('platformModels.ownUnaffected')), ownModels, summary)
    assert.equal(summary.includes(strings.text('platformModels.addOwn')), !ownModels, summary)
    assert.equal(await text(page, '[data-event-details] pre'), 'Original failure details')
    await shoot(page, `platform-refusal-${ownModels ? 'own' : 'platform-only'}-${locale}`)
  }
  assert.equal(scenario.platformReads ?? 0, 0)
  await page.click('[data-event-action="open-model-settings"]')
  await page.waitForSelector('[data-platform-models]')
  await choose(page, 'own')
  assert.ok(await page.$('[data-add-provider-btn]'))
  await page.close()
})

test('an exhausted budget, reserved names and the Chinese catalog', async () => {
  const page = await open({ platform: { ...usage, spentUsd: 20.4 }, ownModels: true, collisions: ['openai'] }, 'zh-CN')
  await page.waitForSelector('[data-platform-models]')
  assert.equal(await page.$eval('html', (e) => e.lang), 'zh-CN')
  assert.deepEqual(await page.$$eval('[data-models-source]', (buttons) => buttons.map((button) => button.textContent)), [zh.text('platformModels.title'), zh.text('platformModels.ownTitle')])
  assert.equal(await text(page, '[data-platform-budget-used]'), zh.text('platformModels.usage', { spent: '$20.40', budget: '$20.00' }))
  // Dates follow the Chinese formatting locale; token counts match the own models table.
  assert.equal(await text(page, '[data-platform-budget-reset]'), zh.text('platformModels.resets', { time: '12月14日周一 12:00' }))
  assert.equal(await text(page, '[data-platform-budget] [role="status"]'), zh.text('platformModels.exhausted'))
  assert.deepEqual(
    await page.$$eval('[data-platform-models] th', (cells) => cells.map((cell) => cell.textContent)),
    ['platformModels.model', 'platformModels.context', 'platformModels.input', 'platformModels.cached', 'platformModels.output'].map((key) => zh.text(key)),
  )
  assert.equal(await text(page, '[data-platform-long-context]'), zh.text('platformModels.longContext', { tokens: '272K', input: '$4.00', output: '$15.00' }))
  assert.ok(await page.$('[data-model-keys]'))
  // Reserved names concern the own models file.
  assert.equal(await page.$('[data-platform-collisions]'), null)
  assert.equal(await hasAttention(page), false)
  await shoot(page, 'models-platform-exhausted-zh-CN')
  await choose(page, 'own')
  assert.equal(await text(page, '[data-platform-collisions]'), zh.text('platformModels.collisions', { names: 'openai' }))
  await shoot(page, 'models-own-zh-CN')
  await page.close()
})

test('without platform models (404, as in file mode) Management › Models is unchanged', async () => {
  const page = await open({ platform: null, ownModels: false })
  await page.waitForSelector('[data-models-view="overview"]')
  for (const selector of ['[data-models-source]', '[data-platform-models]', '[data-setup-section="models"] [role="alert"]', '[data-setup-section="models"] h2']) {
    assert.equal(await page.$(selector), null, selector)
  }
  assert.ok(await page.$('[data-models-save-bar]'))
  assert.equal(await hasAttention(page), true)
  assert.equal(await text(page, '[data-providers-empty] p'), enSetup.text('setup.models.noProviders'))
  await shoot(page, 'models-file-mode')
  await page.close()
})

test('a platform budget of zero leaves an unconfigured tenant with something to set up, and a failed load is reported', async () => {
  let page = await open({ platform: { ...usage, budgetUsd: 0, spentUsd: 0 }, ownModels: false })
  await page.waitForSelector('[data-platform-models]')
  assert.equal(await text(page, '[data-platform-budget]'), en.text('platformModels.off'))
  assert.equal(await hasAttention(page), true)
  // Without allowance the platform models don't work now, so the own view keeps the plain empty text.
  await choose(page, 'own')
  assert.equal(await text(page, '[data-providers-empty] p'), enSetup.text('setup.models.noProviders'))
  await page.close()
  page = await open({ platform: { ...usage, spentUsd: 20 }, ownModels: false })
  await page.waitForSelector('[data-platform-models]')
  await choose(page, 'own')
  assert.equal(await text(page, '[data-providers-empty] p'), enSetup.text('setup.models.noProviders'))
  await page.close()
  page = await open({ platform: 'failed', ownModels: true })
  await page.waitForSelector('[data-setup-section="models"] [role="alert"]')
  assert.equal(await text(page, '[data-setup-section="models"] [role="alert"]'), en.text('platformModels.loadFailed'))
  assert.equal(await page.$('[data-models-source]'), null)
  assert.ok(await page.$('[data-models-view="overview"]'))
  await page.close()
})

test('removing the last alias of a platform-only file saves an empty mapping and keeps Add alias', async () => {
  const page = await open({ platform: usage, ownModels: true, rawYaml: 'providers:\n  only: openai/gpt-6-luna\n' })
  await page.waitForSelector('[data-platform-models]')
  await page.click('[data-alias-row="only"] > button:last-child')
  await page.waitForSelector('[data-alias-row="only"]', { hidden: true })
  assert.ok(await page.$('[data-add-alias-btn]'), 'Add alias stays available')
  await page.click('[data-models-save-bar] [data-save-bar-save]')
  await page.waitForSelector('[data-models-save-bar] [role="status"]')
  assert.equal(scenario.saved, 'providers: {}\n')
  await page.close()
})

/** Opens Management › Usage alone in a fresh browser context. */
async function openUsage(next, locale) {
  scenario = { usageRequests: [], ...next }
  const page = await (await browser.createBrowserContext()).newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport({ width: 1100, height: 900 })
  await page.evaluateOnNewDocument((value) => { if (value) localStorage.setItem('foxwarm_locale_v1', value) }, locale ?? null)
  // The WebUI derives its API base from the path, so the view is chosen by query.
  await page.goto(`${origin}/?view=usage`)
  await page.waitForSelector('[data-usage-total-cost]')
  return page
}

/** Selects This week and returns the boundaries Usage asked for. */
async function showWeek(page) {
  await page.click('[data-usage-period-option="week"]')
  await page.waitForFunction(() => document.querySelector('[data-system-usage]')?.dataset.usagePeriod === 'week' && !document.querySelector('[data-usage-stale]'))
  return scenario.usageRequests.at(-1)
}

const chartLabels = page => page.$$eval('[data-usage-chart] > div:nth-child(2) > span', spans => spans.map(span => span.textContent))

test('Usage shows the platform budget, and its This week is the budget week', async () => {
  const page = await openUsage({ platform: usage })
  await page.waitForSelector('[data-platform-budget]')
  // Platform spend against the budget, what is left, and the week's start and reset in the browser's time zone.
  assert.equal(await text(page, '[data-platform-budget-title]'), en.text('platformModels.budgetTitle'))
  assert.equal(await text(page, '[data-platform-budget-used]'), en.text('platformModels.usage', { spent: '$3.42', budget: '$20.00' }))
  assert.equal(await text(page, '[data-platform-budget-left]'), en.text('platformModels.left', { amount: '$16.58' }))
  assert.equal(await text(page, '[data-platform-budget-reset]'), en.text('platformModels.resets', { time: 'Mon, Dec 14, 12:00 PM' }))
  assert.equal(await text(page, '[data-platform-budget-start]'), en.text('platformModels.weekStart', { time: 'Mon, Dec 7, 12:00 PM' }))
  // Usage totals include the tenant's own models; the budget doesn't.
  assert.equal(await text(page, '[data-platform-budget-scope]'), en.text('platformModels.budgetScope'))

  const boundaries = await showWeek(page)
  assert.equal(await page.$eval('[data-system-usage]', (e) => e.dataset.usageWeek), 'budget')
  // Noon Dec 7 to noon Dec 14 (UTC+8), cut at local midnight: partial first and last days.
  assert.equal(boundaries[0], Date.parse(usage.periodStart))
  assert.equal(boundaries.at(-1), Date.parse(usage.periodEnd))
  assert.equal(boundaries.length, 9)
  assert.deepEqual(await chartLabels(page), ['Dec 7', 'Dec 8', 'Dec 9', 'Dec 10', 'Dec 11', 'Dec 12', 'Dec 13', 'Dec 14'])
  await shoot(page, 'usage-platform-week-en')
  await page.close()
})

test('Usage in Chinese with an exhausted budget', async () => {
  const page = await openUsage({ platform: { ...usage, spentUsd: 20.4 } }, 'zh-CN')
  await page.waitForSelector('[data-platform-budget]')
  assert.equal(await text(page, '[data-platform-budget-title]'), zh.text('platformModels.budgetTitle'))
  assert.equal(await text(page, '[data-platform-budget-used]'), zh.text('platformModels.usage', { spent: '$20.40', budget: '$20.00' }))
  assert.equal(await text(page, '[data-platform-budget] [role="status"]'), zh.text('platformModels.exhausted'))
  assert.equal(await page.$('[data-platform-budget-left]'), null)
  assert.equal(await text(page, '[data-platform-budget-start]'), zh.text('platformModels.weekStart', { time: '12月7日周一 12:00' }))
  const boundaries = await showWeek(page)
  assert.equal(boundaries[0], Date.parse(usage.periodStart))
  await shoot(page, 'usage-platform-week-zh-CN')
  await page.close()
})

test('without platform models (404, as in file mode) Usage keeps the calendar week and shows no budget', async () => {
  const page = await openUsage({ platform: null })
  const boundaries = await showWeek(page)
  assert.equal(await page.$('[data-platform-budget]'), null)
  assert.equal(await page.$eval('[data-system-usage]', (e) => e.dataset.usageWeek), 'calendar')
  // Monday to Monday at local midnight.
  assert.equal(boundaries.length, 8)
  assert.deepEqual(await page.evaluate((times) => times.map((time) => { const date = new Date(time); return [date.getDay(), date.getHours(), date.getMinutes()] }), [boundaries[0], boundaries.at(-1)]), [[1, 0, 0], [1, 0, 0]])
  await page.close()
})

const WEEK = 7 * 86_400_000
const budgetWeek = (start, spentUsd) => ({ ...usage, spentUsd, periodStart: new Date(start).toISOString(), periodEnd: new Date(start + WEEK).toISOString() })

/**
 * A server whose budget week ends 3 seconds from now. It answers the outgoing week until `lag` ms
 * after the browser's reset time (a browser clock ahead of the server), and can fail the first
 * read after that.
 */
function rollover({ lag = 0, failOnce = false } = {}) {
  const end = Date.now() + 3000
  const outgoing = budgetWeek(end - WEEK, 3.42), next = budgetWeek(end, 0)
  let failed = false
  return {
    end,
    answer: () => {
      if (Date.now() < end + lag) return outgoing
      if (failOnce && !failed) { failed = true; return 'failed' }
      return next
    },
  }
}

const newWeekShown = page => page.waitForFunction(
  (expected) => document.querySelector('[data-platform-budget-used]')?.textContent === expected,
  { timeout: 20_000 }, en.text('platformModels.usage', { spent: '$0.00', budget: '$20.00' }))

for (const [name, options] of [['an early browser clock', { lag: 2500 }], ['one failed read at the reset', { failOnce: true }]]) {
  test(`Usage checks again after ${name} and moves to the new budget week`, async () => {
    const server = rollover(options)
    const page = await openUsage({ platform: server.answer })
    await showWeek(page)
    assert.equal(scenario.usageRequests.at(-1)[0], server.end - WEEK)
    await newWeekShown(page)
    await page.waitForFunction(() => !document.querySelector('[data-usage-stale]'))
    assert.equal(scenario.usageRequests.at(-1)[0], server.end, 'This week follows the new budget week')
    // The entry and report-driven reads, one at the reset and one check 5 seconds later.
    assert.ok(scenario.platformReads <= 6, `platform reads: ${scenario.platformReads}`)
    await page.close()
  })
}

test('after a reset on Usage, Models shows the same new week', async () => {
  const server = rollover()
  scenario = { platform: server.answer, ownModels: false, usageRequests: [] }
  const page = await (await browser.createBrowserContext()).newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport({ width: 1100, height: 900 })
  await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm.systemUsage.period', 'week'))
  await page.goto(`${origin}/?view=system`)
  await page.waitForSelector('[data-system-usage] [data-platform-budget-used]')
  assert.equal(await text(page, '[data-platform-budget-used]'), en.text('platformModels.usage', { spent: '$3.42', budget: '$20.00' }))
  await newWeekShown(page)
  const reset = await text(page, '[data-platform-budget-reset]')
  await page.click('[data-management-nav="models"]')
  await page.waitForSelector('[data-platform-models]')
  assert.equal(await text(page, '[data-platform-models] [data-platform-budget-used]'), en.text('platformModels.usage', { spent: '$0.00', budget: '$20.00' }))
  assert.equal(await text(page, '[data-platform-models] [data-platform-budget-reset]'), reset)
  await page.close()
})
