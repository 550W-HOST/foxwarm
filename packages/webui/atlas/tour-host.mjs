// The Tidepool installation the atlas tours photograph: the WebUI demo's showcase data and
// gallery Sessions, generated through the real runtime by the demo generator, plus the tours'
// own scripted turns. Everything shown is fictional.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { generateData } from '../demo/scripts/generate.mjs'
import { demoToken, stopMain } from '../demo/scripts/main-host.mjs'

export const sleep = ms => new Promise(done => setTimeout(done, ms))

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
}

/** Starts Main on a fresh Tidepool data root. `turns({ workspace })` adds the tours' model turns. */
export async function startTidepool({ turns, log = console.log, tempRoot } = {}) {
  const root = await mkdtemp(join(tempRoot || process.env.FOXWARM_TEST_TEMP_ROOT || tmpdir(), 'fw-atlas-'))
  let result
  try {
    result = await generateData({ root, log, extraTurns: turns })
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
  const { host, model, matrix, ctx } = result
  return {
    root,
    workspace: join(root, 'work/tidepool'),
    modelUrl: model.url,
    host,
    model,
    ctx,
    api: host.api,
    baseUrl: host.baseUrl,
    token: demoToken,
    async close({ keep = false } = {}) {
      await stopMain(host)
      await model.close()
      await matrix.close()
      if (!keep) await rm(root, { recursive: true, force: true })
    },
  }
}

export async function launchBrowser() {
  return puppeteer.launch({
    executablePath: process.env.FOXWARM_E2E_CHROMIUM || process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--font-render-hinting=none', '--hide-scrollbars'],
  })
}

/**
 * Opens the WebUI in a fresh browser context (its own local storage) with the given
 * locale, device and theme. `storage` presets further browser-local preferences.
 */
export async function openPage(browser, tidepool, { locale = 'en', device = 'desktop', theme = 'light', hash = '', storage = {}, signedIn = true } = {}) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport(VIEWPORTS[device])
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }])
  const values = {
    foxwarm_locale_v1: locale,
    foxwarm_theme_selection_v3: JSON.stringify({ version: 3, themeId: 'foxwarm.foxwarm', lightThemeId: 'foxwarm.foxwarm', darkThemeId: 'foxwarm.foxwarm', colorMode: theme }),
    ...storage,
  }
  await page.evaluateOnNewDocument(entries => {
    if (sessionStorage.getItem('__atlasSeeded')) return
    sessionStorage.setItem('__atlasSeeded', '1')
    for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value)
  }, values)
  if (signedIn) await page.setCookie({ name: 'foxwarm_token', value: tidepool.token, url: `${tidepool.baseUrl}/` })
  await page.goto(`${tidepool.baseUrl}/${hash ? `#${hash}` : ''}`, { waitUntil: 'networkidle2' })
  await settle(page)
  page.closeContext = () => context.close()
  return page
}

/** Waits until fonts, images and pending animations have settled. */
export async function settle(page, ms = 900) {
  await page.evaluate(() => document.fonts?.ready).catch(() => {})
  await sleep(ms)
  await page.mouse.move(1, 1).catch(() => {})
}

/** Navigates the open app to a hash route, as a link or the address bar would. */
export async function goHash(page, hash, ms = 1500) {
  await page.evaluate(value => { location.hash = value }, hash)
  await settle(page, ms)
}

/** Clicks the first visible element matching `selector` whose text or label matches `text`. */
export async function clickText(page, text, selector = 'button, [role=button], [role=menuitem], [role=tab], a, [role=option]') {
  const handle = await page.evaluateHandle((text, selector) => {
    const matches = value => typeof text === 'string' ? value.trim() === text || value.trim().startsWith(text) : new RegExp(text.source, text.flags).test(value)
    return [...document.querySelectorAll(selector)].find(el => {
      if (!el.getClientRects().length) return false
      return matches(el.textContent || '') || matches(el.getAttribute('aria-label') || '') || matches(el.getAttribute('title') || '')
    }) || null
  }, typeof text === 'string' ? text : { source: text.source, flags: text.flags }, selector)
  const element = handle.asElement()
  if (!element) throw new Error(`No visible ${selector} for ${text}`)
  await element.click()
  return element
}

export async function tryClickText(page, text, selector) {
  try { return await clickText(page, text, selector) } catch { return null }
}

/** Opens a Session in the current page through the WebUI's test hook. */
export async function openSession(page, sessionId, ms = 1800) {
  await page.waitForFunction(() => !!window.foxwarmTest?.switchToSession, { timeout: 20000 })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await settle(page, ms)
}
