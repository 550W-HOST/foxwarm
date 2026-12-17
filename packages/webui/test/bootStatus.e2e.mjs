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

const dist = new URL('../dist/', import.meta.url)
const PREFIX = '/space/'
const shots = process.env.FOXWARM_E2E_SCREENSHOT_DIR
let server, origin, browser
const held = new Set()

before(async () => {
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
  server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://local').pathname
    // The space is still starting: API answers wait, so the startup screen stays.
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

async function open({ cloud, locale, mobile = false }) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 800 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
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
