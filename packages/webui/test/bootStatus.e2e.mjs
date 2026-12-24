// The built startup screen of a Foxwarm Cloud space says what is starting under the fox. The sign-in
// page remembers that the origin is a Cloud space; other installations keep the bare fox.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { extname, normalize } from 'node:path'
import puppeteer from 'puppeteer-core'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

const dist = new URL('../dist/', import.meta.url)
const PREFIX = '/space/'
const shots = screenshotDir(import.meta.url)
let server, origin, browser
const held = new Set()
// The authenticated session answer, when a test wants the app to learn who signed in.
let session = null

before(async () => {
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
  server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://local').pathname
    // The space is still starting: API answers wait, so the startup screen stays.
    if (session && path === PREFIX + 'api/auth/session') { response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(session)); return }
    if (path.startsWith(PREFIX + 'api/')) { held.add(response); return }
    const file = normalize(path.slice(PREFIX.length) || 'index.html')
    try {
      const body = await readFile(new URL(file, dist))
      response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }).end(body)
    } catch { response.writeHead(404).end() }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => {
  await browser?.close()
  for (const response of held) response.destroy()
  server?.closeAllConnections?.()
  server?.close()
})

async function open({ cloud, locale, mobile = false, motion = false }) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 800 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: motion ? 'no-preference' : 'reduce' }])
  await page.evaluateOnNewDocument((cloud, locale) => {
    if (cloud) localStorage.setItem('foxwarm_cloud_space_v1', '1')
    if (locale) localStorage.setItem('foxwarm_locale_v1', locale)
  }, cloud, locale)
  await page.goto(origin + PREFIX)
  await page.waitForSelector('#foxwarm-boot')
  return { context, page }
}
const status = page => page.$eval('#foxwarm-boot-status', element => ({
  text: element.textContent,
  shown: getComputedStyle(element).display !== 'none' && element.getBoundingClientRect().height > 0,
  label: element.closest('#foxwarm-boot').getAttribute('aria-label'),
}))

test('a Cloud space opens with a status line under the fox, in the page language', async () => {
  for (const locale of ['en', 'zh-CN'])
    for (const mobile of [false, true]) {
      const { context, page } = await open({ cloud: true, locale, mobile })
      try {
        const opening = (await catalog('boot', locale)).text('boot.openingSpace')
        await page.waitForFunction(() => document.getElementById('foxwarm-boot-status').textContent !== '')
        assert.deepEqual(await status(page), { text: opening, shown: true, label: opening })
        if (shots) await page.screenshot({ path: `${shots}/opening-${mobile ? 'mobile' : 'desktop'}-${locale}.png`, captureBeyondViewport: false })
      } finally { await context.close() }
    }
})

test('other installations keep the bare fox', async () => {
  const { context, page } = await open({ cloud: false })
  try {
    await page.waitForFunction(() => document.readyState !== 'loading')
    const { text, shown } = await status(page)
    assert.deepEqual({ text, shown }, { text: '', shown: false })
  } finally { await context.close() }
})

test('a first visit starts in the default theme, with no other color before it', async () => {
  for (const [system, canvas] of [['light', '#f6f3ef'], ['dark', '#24262a']]) for (const file of ['', 'login.html']) {
    const context = await browser.createBrowserContext()
    try {
      const page = await context.newPage()
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: system }, { name: 'prefers-reduced-motion', value: 'reduce' }])
      // Every background and browser color from the first frame on, until the page has settled.
      await page.evaluateOnNewDocument(() => {
        window.seen = []
        const sample = () => {
          const root = document.documentElement
          if (root && document.body) {
            const frame = `${getComputedStyle(root).backgroundColor} ${document.querySelector('meta[name="theme-color"]')?.content}`
            if (window.seen.at(-1) !== frame) window.seen.push(frame)
          }
          requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
      })
      await page.goto(origin + PREFIX + file)
      await page.waitForFunction(() => document.documentElement.dataset.foxwarmTheme)
      await new Promise(resolve => setTimeout(resolve, 200))
      const rgb = `rgb(${[1, 3, 5].map(at => parseInt(canvas.slice(at, at + 2), 16)).join(', ')})`
      assert.deepEqual(await page.evaluate(() => window.seen), [`${rgb} ${canvas}`], `${system} ${file || 'app'}`)
      assert.equal(await page.$eval('html', root => root.dataset.foxwarmTheme), 'foxwarm.foxwarm')
      assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_theme_selection_v3')), null)
      if (shots) await page.screenshot({ path: `${shots}/first-visit-${file ? 'login' : 'app'}-${system}.png`, captureBeyondViewport: false })
    } finally { await context.close() }
  }
})

test('a browser with the first theme setting starts in Classic, in the app and on the sign-in page', async () => {
  for (const file of ['', 'login.html']) {
    const context = await browser.createBrowserContext()
    try {
      const page = await context.newPage()
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }])
      await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_ui_theme_style_v1', 'default'))
      await page.goto(origin + PREFIX + file)
      await page.waitForFunction(() => document.documentElement.dataset.foxwarmTheme)
      assert.equal(await page.$eval('html', root => root.dataset.foxwarmTheme), 'foxwarm.default', file || 'app')
      assert.equal(await page.$eval('html', root => getComputedStyle(root).backgroundColor), 'rgb(243, 244, 246)', file || 'app')
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('foxwarm_theme_selection_v3')).darkThemeId), 'foxwarm.default')
    } finally { await context.close() }
  }
})

test('an account login records the Cloud space for the next start', async () => {
  session = { role: 'admin', accountId: 'a1', features: {} }
  const { context, page } = await open({ cloud: false })
  try {
    await page.waitForFunction(() => localStorage.getItem('foxwarm_cloud_space_v1') === '1')
    await page.reload()
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-foxwarm-boot-cloud'))
  } finally { session = null; await context.close() }
})

test('a quick start fast-forwards only the fox; the status line keeps its delay and leaves with the screen', async () => {
  const { context, page } = await open({ cloud: true, motion: true })
  try {
    await page.waitForFunction(() => !document.querySelector('link[data-foxwarm-boot-style]'))
    const rates = await page.evaluate(() => {
      const status = document.getElementById('foxwarm-boot-status')
      const before = status.getAnimations().map(animation => animation.playState)
      window.foxwarmBoot.ready()
      return { before, status: status.getAnimations().map(animation => animation.playbackRate) }
    })
    // Still waiting or fading in, its own timing is untouched.
    assert.ok(rates.status.every(rate => rate === 1), JSON.stringify(rates))
    await page.waitForFunction(() => !document.getElementById('foxwarm-boot')?.isConnected)
  } finally { await context.close() }
})
