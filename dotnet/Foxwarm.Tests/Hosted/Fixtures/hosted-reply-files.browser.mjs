// Browser half of HostedWebUiFileDeliveryProcessTests: the original WebUI of a hosted tenant,
// through a non-owner front, shows a Session's delivered files, keeps them across a reload and
// downloads one with an action-time signed capability. Input: a JSON file named by argv[2];
// output: one JSON line on stdout. The test process owns every path and port.
import { readFile } from 'node:fs/promises'
import { readdir } from 'node:fs/promises'
import puppeteer from 'puppeteer-core'

const input = JSON.parse(await readFile(process.argv[2], 'utf8'))
const until = async (check, what, limit = 30000) => {
  const end = Date.now() + limit
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

const browser = await puppeteer.launch({
  executablePath: input.chromium,
  headless: true,
  userDataDir: input.profile,
  // The front is local: connect directly whatever proxy the environment names (the test
  // runner sets a dead one, which doesn't exempt the tenant's host name).
  args: [`--host-resolver-rules=MAP ${input.host} 127.0.0.1`, '--no-proxy-server', '--disable-gpu', '--no-first-run'],
})
const output = {}
let page
try {
  page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 900 })
  const requests = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.includes('/files')) requests.push({ method: request.method(), path: url.pathname, signed: url.searchParams.has('signature'), preview: url.searchParams.get('preview') })
  })
  await page.goto(input.origin + '/', { waitUntil: 'domcontentloaded' })
  // Sign in as the login page does: check the token, then keep it as the browser credential.
  const status = await page.evaluate(async token => {
    const response = await fetch('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })
    if (response.ok) document.cookie = `foxwarm_token=${encodeURIComponent(token)}; path=/; SameSite=Lax`
    return response.status
  }, input.token)
  if (status !== 200) throw new Error('Sign-in failed: ' + status)

  const open = async () => {
    await page.goto(input.origin + '/', { waitUntil: 'domcontentloaded' })
    await until(() => page.evaluate(() => Boolean(window.foxwarmTest?.switchToSession)), 'the WebUI test helper')
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), input.session)
    await until(async () => (await page.$$('[data-reply-files] [data-delivery-id]')).length >= input.expected, 'reply file tiles')
    await until(() => page.evaluate(() => [...document.querySelectorAll('[data-reply-files] img')].some(image => image.complete && image.naturalWidth > 0)), 'the image thumbnail')
    return page.evaluate(() => [...document.querySelectorAll('[data-reply-files] [data-delivery-id]')].map(tile => ({
      id: tile.getAttribute('data-delivery-id'),
      label: tile.querySelector('.reply-file-main')?.getAttribute('aria-label'),
      thumbnail: [...tile.querySelectorAll('img')].map(image => image.naturalWidth),
    })))
  }
  output.before = await open()
  await page.screenshot({ path: input.screenshot + '-before.png' })
  output.after = await open()
  await page.screenshot({ path: input.screenshot + '-after-reload.png' })

  // The native download is the browser's own request: its URL comes from the download event.
  const cdp = await browser.target().createCDPSession()
  cdp.on('Browser.downloadWillBegin', event => {
    const url = new URL(event.url)
    requests.push({ method: 'GET', path: url.pathname, signed: url.searchParams.has('signature'), preview: url.searchParams.get('preview'), download: true })
  })
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: input.downloads, eventsEnabled: true })
  requests.length = 0
  await page.click(`[data-reply-files] [aria-label="Download ${input.download}"]`)
  await until(async () => (await readdir(input.downloads)).includes(input.download), 'the native download')
  output.downloaded = (await readFile(`${input.downloads}/${input.download}`)).toString('base64')
  output.downloadRequests = requests.slice()
  output.errors = await page.evaluate(() => [...document.querySelectorAll('[data-reply-files] [role="alert"]')].map(alert => alert.textContent))
} catch (error) {
  if (page) {
    await page.screenshot({ path: input.screenshot + '-failure.png' }).catch(() => {})
    process.stderr.write(`${page.url()}\n${await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')}\n`)
  }
  throw error
} finally {
  await browser.close()
}
process.stdout.write(JSON.stringify(output) + '\n')
