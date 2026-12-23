import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { catalog } from './i18nCatalog.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { screenshotDir } from './screenshots.mjs'

// Appearance > Theme: one theme for light and dark by default, two when the user asks for it.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
const KEY = 'foxwarm_theme_selection_v3'
const DESKTOP = { width: 820, height: 960, deviceScaleFactor: 2 }
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
let browser, page, server, origin

before(async () => {
  const assets = join(webui, 'dist/assets')
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the theme manager browser test')
  const css = await readFile(join(assets, cssName), 'utf8')
  const bundle = await build({
    absWorkingDir: webui,
    stdin: { contents: `
      import { createRoot } from 'react-dom/client'
      import ThemeManager from './src/components/ThemeManager'
      import { initializeLocale } from './src/i18n/core'
      import { initializeThemeRuntime, THEME_PAPER } from './src/theme'
      window.paper = THEME_PAPER
      initializeThemeRuntime()
      initializeLocale().then(() => createRoot(document.getElementById('root')).render(
        <main className="min-h-screen bg-fw-canvas p-4 text-fw-text"><div className="max-w-[760px]"><ThemeManager /></div></main>))
    `, loader: 'tsx', resolveDir: webui, sourcefile: 'theme-manager-fixture.tsx' },
    jsx: 'automatic', bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, outdir: 'out',
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js')).text
  // The preview dialog's sample styles are a lazy chunk of the app.
  const previewCss = await readFile(join(webui, 'src/components/ThemeWorkbenchPreview.css'), 'utf8')
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}${previewCss}</style></head><body><div id="root"></div><script>${js}</script></body></html>`
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function open({ stored, system = 'light', locale = 'en', viewport = DESKTOP } = {}) {
  await page?.close()
  page = await browser.newPage()
  page.setDefaultTimeout(9000)
  await page.setViewport(viewport)
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: system }])
  await page.goto(origin)
  await page.evaluate((key, value, language) => {
    localStorage.clear()
    localStorage.setItem('foxwarm_locale_v1', language)
    if (value) localStorage.setItem(key, value)
  }, KEY, stored && JSON.stringify(stored), locale)
  await reload()
}
const reload = async () => { await page.reload(); await page.waitForSelector('[data-theme-manager]') }
const pair = (lightThemeId, darkThemeId, extra = {}) => ({ version: 3, themeId: lightThemeId, lightThemeId, darkThemeId, colorMode: 'auto', ...extra })
const stored = () => page.evaluate(key => {
  const value = JSON.parse(localStorage.getItem(key))
  return value && [value.lightThemeId, value.darkThemeId, value.separateThemes, value.colorMode]
}, KEY)
const view = () => page.evaluate(() => ({
  panels: [...document.querySelectorAll('[data-theme-mode-panel]')].map(panel => [panel.dataset.themeModePanel, [...panel.querySelectorAll('[data-theme-option][aria-pressed="true"]')].map(card => card.dataset.themeOption).join()]),
  separate: document.querySelector('[data-theme-separate]').checked,
  shown: document.documentElement.dataset.foxwarmTheme,
}))
const pick = (id, panel) => page.click(`[data-theme-option="${id}"][data-theme-option-mode="${panel}"]`)
const toggle = () => page.click('[data-theme-separate]')
const shot = async name => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) }

test('a first visit shows one split card per theme with Foxwarm chosen', async () => {
  await open()
  assert.deepEqual(await view(), { panels: [['both', 'foxwarm.foxwarm']], separate: false, shown: 'foxwarm.foxwarm' })
  assert.equal(await stored(), null)
  assert.deepEqual(await page.$$eval('[data-theme-option]', cards => cards.slice(0, 2).map(card => card.textContent)), ['Foxwarm', 'Classic'])
  const appearance = await catalog('appearance')
  assert.equal(await page.$eval('[data-theme-option="foxwarm.paper"]', card => card.getAttribute('aria-label')), appearance.text('appearance.applyShared', { name: 'Paper' }))
  // Each half carries its own variant, and the dark one starts at the cut.
  const halves = await page.$$eval('[data-theme-option="foxwarm.foxwarm"] .theme-half', nodes => nodes.map(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).clipPath !== 'none']))
  assert.deepEqual(halves, [['rgb(246, 243, 239)', true], ['rgb(36, 38, 42)', true]])
})

test('one choice in Auto applies to both modes, from the keyboard too', async () => {
  await open()
  await pick('foxwarm.paper', 'both')
  assert.deepEqual(await stored(), ['foxwarm.paper', 'foxwarm.paper', false, 'auto'])
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
  await page.waitForFunction(() => document.documentElement.dataset.foxwarmThemeMode === 'dark')
  assert.deepEqual(await view(), { panels: [['both', 'foxwarm.paper']], separate: false, shown: 'foxwarm.paper' })
  await page.focus('[data-theme-option="foxwarm.vector"]')
  await page.keyboard.press('Enter')
  assert.deepEqual(await stored(), ['foxwarm.vector', 'foxwarm.vector', false, 'auto'])
  await page.focus('[data-theme-separate]')
  await page.keyboard.press('Space')
  assert.equal((await view()).panels.length, 2)
})

test('separate themes: two columns that survive a reload, joined again into the one on screen', async () => {
  await open()
  await toggle()
  assert.deepEqual((await view()).panels, [['light', 'foxwarm.foxwarm'], ['dark', 'foxwarm.foxwarm']])
  await reload()
  assert.deepEqual((await view()).panels, [['light', 'foxwarm.foxwarm'], ['dark', 'foxwarm.foxwarm']], 'the same theme on both sides stays two columns')
  await pick('foxwarm.fox-den', 'dark')
  assert.deepEqual(await stored(), ['foxwarm.foxwarm', 'foxwarm.fox-den', true, 'auto'])
  assert.equal((await view()).shown, 'foxwarm.foxwarm')
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
  await page.waitForFunction(() => document.documentElement.dataset.foxwarmTheme === 'foxwarm.fox-den')
  await toggle()
  assert.deepEqual(await stored(), ['foxwarm.fox-den', 'foxwarm.fox-den', false, 'auto'])
  await reload()
  assert.deepEqual(await view(), { panels: [['both', 'foxwarm.fox-den']], separate: false, shown: 'foxwarm.fox-den' })
})

test('selections from before the option keep their themes', async () => {
  await open({ stored: pair('foxwarm.default', 'foxwarm.fox-den') })
  assert.deepEqual(await view(), { panels: [['light', 'foxwarm.default'], ['dark', 'foxwarm.fox-den']], separate: true, shown: 'foxwarm.default' })
  await open({ stored: pair('foxwarm.default', 'foxwarm.default') })
  assert.deepEqual(await view(), { panels: [['both', 'foxwarm.default']], separate: false, shown: 'foxwarm.default' })
})

test('Light and Dark change both modes unless the themes are separate', async () => {
  const appearance = await catalog('appearance')
  const note = () => page.$eval('[data-theme-panel-note]', node => node.textContent)
  await open()
  await page.click('[data-theme-color-mode="light"]')
  assert.equal(await note(), appearance.text('appearance.alsoUsed', { mode: 'dark' }))
  await pick('foxwarm.paper', 'light')
  assert.deepEqual(await stored(), ['foxwarm.paper', 'foxwarm.paper', false, 'light'])
  await toggle()
  await page.click('[data-theme-color-mode="dark"]')
  await pick('foxwarm.vector', 'dark')
  assert.deepEqual(await stored(), ['foxwarm.paper', 'foxwarm.vector', true, 'dark'])
  assert.deepEqual((await view()).panels, [['dark', 'foxwarm.vector']])
  assert.equal(await note(), 'Light theme: Paper')
  await toggle()
  assert.deepEqual(await stored(), ['foxwarm.vector', 'foxwarm.vector', false, 'dark'])
})

test('an imported theme is applied by the same rule and deleting it returns to Foxwarm', async () => {
  const importTheme = async () => {
    await page.evaluate(async source => {
      const manifest = structuredClone(source)
      const file = new File([JSON.stringify({ ...manifest, id: 'example.mine', name: 'Mine' })], 'mine.json', { type: 'application/json' })
      const data = new DataTransfer(); data.items.add(file)
      const input = document.querySelector('[data-theme-manager] input[type="file"]')
      input.files = data.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }, await page.evaluate(() => window.paper))
    await page.waitForSelector('[data-theme-preview-dialog]')
  }
  const offers = () => page.$$eval('[data-theme-apply]', buttons => buttons.map(button => button.dataset.themeApply))
  const remove = async () => {
    await page.click('[data-theme-preview="example.mine"]')
    await page.click('[data-theme-preview-dialog] [aria-label="Delete theme"]')
    await page.waitForSelector('[data-confirm-dialog-confirm]')
    await page.click('[data-confirm-dialog-confirm]')
    await page.waitForSelector('[data-theme-option="example.mine"]', { hidden: true })
  }
  await open()
  await importTheme()
  assert.deepEqual(await offers(), ['both'])
  assert.equal((await view()).shown, 'foxwarm.foxwarm', 'importing alone changes nothing')
  await page.click('[data-theme-apply="both"]')
  assert.deepEqual(await stored(), ['example.mine', 'example.mine', false, 'auto'])
  await remove()
  assert.deepEqual(await stored(), ['foxwarm.foxwarm', 'foxwarm.foxwarm', false, 'auto'])
  await toggle()
  await importTheme()
  assert.deepEqual(await offers(), ['light', 'dark'])
  await page.click('[data-theme-apply="dark"]')
  assert.deepEqual(await stored(), ['foxwarm.foxwarm', 'example.mine', true, 'auto'])
  await remove()
  assert.deepEqual(await stored(), ['foxwarm.foxwarm', 'foxwarm.foxwarm', true, 'auto'])
})

test('the cards fit a phone', async () => {
  await open({ viewport: PHONE })
  const layout = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - innerWidth,
    columns: new Set([...document.querySelectorAll('.theme-option-card')].map(card => card.getBoundingClientRect().left)).size,
    label: document.querySelector('[data-theme-separate]').closest('label').getBoundingClientRect().height,
  }))
  assert.equal(layout.overflow, 0)
  assert.equal(layout.columns, 2)
  assert.ok(layout.label >= 44)
})

test('views for review', { skip: !shots }, async () => {
  for (const locale of ['en', 'zh-CN']) for (const system of ['light', 'dark']) for (const [device, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const name = part => `${part}-${locale}-${system}-${device}`
    await open({ locale, system, viewport })
    await shot(name('auto-one'))
    await toggle()
    await shot(name('auto-two'))
    await open({ locale, system, viewport, stored: pair('foxwarm.foxwarm', 'foxwarm.fox-den', { colorMode: 'light' }) })
    await shot(name('manual-separate'))
    await open({ locale, system, viewport, stored: pair('foxwarm.foxwarm', 'foxwarm.foxwarm', { colorMode: 'dark' }) })
    await shot(name('manual-one'))
    await page.click('[data-theme-preview="foxwarm.fox-den"]')
    await page.waitForSelector('[data-theme-preview-dialog]')
    await shot(name('preview-one'))
  }
})
