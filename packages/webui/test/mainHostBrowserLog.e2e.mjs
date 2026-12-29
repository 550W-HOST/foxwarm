// The browser log against a real Main: capture, reload, two tabs, the download, the entries for
// members and simple mode, redaction and an account switch.
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { catalog } from './i18nCatalog.mjs'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const host = await createHostFixture('browser-log'), shots = screenshotDir(import.meta.url)
const downloads = join(host.root, 'downloads')
const DOWNLOAD = '[data-download-browser-log]'
// A reply whose formulas make KaTeX print what the message says.
const REPLY = [
  'Private formulas: \\(\\message{privateMessageText}\\) \\(\\errmessage{privateErrorText}\\) \\(\\show x+321\\text{privateShowText}\\) rendered-marker',
  '```mermaid\nsequenceDiagram\n  A->>B: $$\\message{privateDiagramText}$$\n```',
].join('\n\n')
const model = createServer(async (req, res) => {
  for await (const part of req) void part
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: REPLY }] }], usage: { input_tokens: 30, output_tokens: 12 } } }) + '\n\n')
})
await new Promise(done => model.listen(0, '127.0.0.1', done))
const modelUrl = `http://127.0.0.1:${model.address().port}`

// The log script of the served page, under two deployment paths of one origin.
async function deploymentsStayApart(browser) {
  const script = /<script>[\s\S]*?<\/script>/.exec(await readFile(new URL('../dist/index.html', import.meta.url), 'utf8'))[0]
  const site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html>' + script) })
  await new Promise(done => site.listen(0, '127.0.0.1', done))
  const open = async path => { const page = await browser.newPage(); await page.goto(`http://127.0.0.1:${site.address().port}${path}`); return page }
  const one = await open('/one/'), two = await open('/two/')
  await one.evaluate(async () => { window.foxwarmLog.setOwner('admin:'); console.log('entry of deployment one'); await window.foxwarmLog.flush() })
  await two.evaluate(async () => { window.foxwarmLog.setOwner('admin:'); console.log('entry of deployment two'); await window.foxwarmLog.flush() })
  assert(!(await read(two)).includes('deployment one'), 'another deployment\'s log is not readable')
  await two.evaluate(() => window.foxwarmLog.clear(true))
  assert((await read(one)).includes('entry of deployment one'), 'another deployment\'s sign-out leaves this log')
  await one.close(); await two.close(); site.close()
}
const sidebar = await catalog('sidebar', 'zh-CN')
const read = page => page.evaluate(async () => (await window.foxwarmLog.read()).flatMap(chunk => chunk.entries.map(entry => `${chunk.page} ${entry.l} ${entry.s}: ${entry.m}`)).join('\n'))
const pageId = page => page.evaluate(() => window.foxwarmLog.page)
const capture = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) }
const gear = '[data-global-ui-settings-split] button'

async function downloaded(page, act) {
  await rm(downloads, { recursive: true, force: true })
  await mkdir(downloads, { recursive: true })
  const session = await page.createCDPSession()
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
  await act()
  const name = await until(async () => (await readdir(downloads)).find(file => file.endsWith('.txt')), 'the downloaded log')
  assert.match(name, /^foxwarm-browser-log-\d{4}-\d\d-\d\d-\d{4}\.txt$/)
  await session.detach()
  return readFile(join(downloads, name), 'utf8')
}

async function signInAs(page, token) {
  // Leave the app first: once its login is gone it opens the sign-in page by itself, and that
  // navigation would abort this one.
  await page.goto(host.origin + '/manifest.json')
  await page.evaluate(() => { localStorage.removeItem('foxwarm_token') })
  const cookies = await page.cookies()
  await page.deleteCookie(...cookies)
  await page.goto(host.origin + '/login.html', { waitUntil: 'networkidle0' })
  await page.waitForSelector('input[type="password"]')
  await page.type('input[type="password"]', token)
  await page.click('button[type="submit"]')
  await waitForWebUiReady(page)
}

try {
  if (shots) await mkdir(shots, { recursive: true })
  await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, access: { identities: {
    sam: { token: 'synthetic-sam', surfaces: { webui: { role: 'member', agents: ['design'], sessions: [] } } },
  } } }))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: modelUrl, models: ['local'] } } }))
  await host.start()
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'design' })).status, 201)
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'review' })).status, 200)
  const page = await host.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)

  // Capture: console, uncaught errors with stacks, rejections, the connection and the network.
  const secret = ['s3cret', 'Value', '12345'].join('-')
  await page.evaluate(value => {
    console.log('plain log line', { apiKey: value, content: 'a whole message body' })
    console.warn(`Request failed: ${location.origin}/api/download?path=a.txt&sig=${value}`)
    console.error(`sign-in ${localStorage.getItem('foxwarm_token')}`)
    window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online'))
    const busy = Date.now() + 650; while (Date.now() < busy) { /* a long task */ }
  }, secret)
  // A script element of the page's own, so the browser doesn't hide the error's details.
  await page.addScriptTag({ content: "setTimeout(() => { throw new Error('uncaught from the page') }, 0); void Promise.reject(new Error('rejected from the page'))" })
  const captured = await until(async () => { const text = await read(page); return text.includes('uncaught from the page') && text.includes('rejected from the page') && text.includes('Main thread blocked') && text }, 'captured entries').catch(async error => { console.log('CAPTURED', await read(page)); throw error })
  assert.match(captured, /info console: plain log line \{apiKey: \[redacted\], content: \[omitted 20 chars\]\}/)
  assert.match(captured, /error error: Error: uncaught from the page\n\s+at /)
  assert.match(captured, /error promise: Unhandled rejection: Error: rejected from the page/)
  assert.match(captured, /connection: Live connection established/)
  assert.match(captured, /network: Network offline[\s\S]*network: Network online/)
  assert(!captured.includes(secret) && !captured.includes(host.token) && !captured.includes('a whole message body'), captured)

  // A slow request's line leads to the server's log: the trace ID Main sent is kept whole.
  let traceId
  const slow = response => { if (response.url().endsWith('/api/sessions/review/slow-probe')) traceId = response.headers()['x-foxwarm-trace-id'] }
  const hold = request => setTimeout(() => void request.continue(), request.url().endsWith('/slow-probe') ? 1200 : 0)
  page.on('response', slow)
  page.on('request', hold)
  await page.setRequestInterception(true)
  await page.evaluate(async () => { await (await fetch('/api/sessions/review/slow-probe')).text() })
  await page.setRequestInterception(false)
  page.off('request', hold); page.off('response', slow)
  assert.match(traceId, /^[a-f0-9]{32}$/)
  await until(async () => (await read(page)).includes(`trace=${traceId} {`), 'the slow request\'s line')
  assert((await read(page)).includes(`traceId: "${traceId}"}`))

  // A reload keeps what came before it.
  const before = await pageId(page)
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  assert.notEqual(await pageId(page), before)
  assert.match(await read(page), new RegExp(`${before} error error: Error: uncaught from the page`))

  // Formulas in a message print nothing that the log would keep.
  await page.evaluate(() => window.foxwarmTest.switchToSession('review'))
  assert.equal((await host.api('POST', '/api/sessions/review/message', { text: 'show the formulas' })).status, 202)
  await page.waitForFunction(() => document.body.textContent.includes('rendered-marker') && document.querySelector('.katex'))
  await page.waitForSelector('svg[id^="foxwarm-mermaid-"], [data-mermaid-error]')
  await sleep(500)
  const afterReply = await read(page)
  for (const text of ['privateMessageText', 'privateErrorText', 'privateShowText', 'privateDiagramText']) assert(!afterReply.includes(text), `KaTeX wrote ${text} to the log:\n${afterReply}`)

  await deploymentsStayApart(page.browser())

  // Entries the database refused are still read and downloaded.
  const refused = await page.evaluate(async () => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) { const request = put.apply(this, args); this.transaction.abort(); return request }
    try {
      console.error('kept although the write failed')
      const chunks = await window.foxwarmLog.read()
      return chunks.flatMap(chunk => chunk.entries).filter(entry => entry.m === 'kept although the write failed').length
    } finally { IDBObjectStore.prototype.put = put }
  })
  assert.equal(refused, 1)

  // Two tabs write side by side.
  const second = await page.browser().newPage()
  await second.goto(host.origin, { waitUntil: 'networkidle0' }); await waitForWebUiReady(second)
  for (let index = 0; index < 3; index++) {
    await page.evaluate(n => console.info('first tab entry ' + n), index)
    await second.evaluate(n => console.info('second tab entry ' + n), index)
  }
  await second.evaluate(() => window.foxwarmLog.flush())
  const together = await until(async () => { const text = await read(page); return text.includes('second tab entry 2') && text }, 'both tabs')
  for (let index = 0; index < 3; index++) assert(together.includes('first tab entry ' + index) && together.includes('second tab entry ' + index))
  await second.close()

  // The Logs page: This browser, then the download.
  await page.click(gear)
  await page.waitForSelector('[data-global-ui-settings-menu]')
  assert.equal(await page.$(DOWNLOAD), null, 'an administrator downloads from Logs')
  await page.keyboard.press('Escape')
  await page.click(gear)
  await page.evaluate(() => [...document.querySelectorAll('[data-global-ui-settings-menu] button')].find(button => button.textContent.includes('打开日志')).click())
  await page.waitForSelector('[data-log-source="browser"]', { visible: true })
  await page.click('[data-log-source="browser"]')
  await page.waitForFunction(() => document.querySelector('[data-logs-text]')?.textContent.includes('second tab entry 2'))
  assert(await page.$('[data-logs-text] [data-log-level="ERROR"].text-fw-danger') && await page.$('[data-logs-text] [data-log-level="WARN"].text-fw-warning'))
  await capture(page, 'desktop-logs-browser')
  const file = await downloaded(page, () => page.click('[data-browser-log-download]'))
  for (const line of [/^Foxwarm browser log$/m, /^Version: \d+\.\d+\.\d+/m, /^Browser: .*Chrom/m, /^System: /m, /^Language: /m, /^Screen: \d+×\d+, window 1440×900/m, /^Page: main, /m, /^Time zone: /m]) assert.match(file, line)
  assert(file.includes('first tab entry 0') && file.includes('second tab entry 0') && !file.includes(secret) && !file.includes(host.token))
  assert(file.includes(`trace=${traceId} {`) && file.includes(`traceId: "${traceId}"}`), 'the download has the whole trace ID')
  // A self-hosted page asks for two Cloud routes that aren't there; neither is a warning.
  assert.doesNotMatch(file, /\/api\/(auth\/methods|platform-usage) 404/)
  if (shots) await writeFile(join(shots, 'sample-browser-log.txt'), file)

  // A popped-out Logs page, as Code's sidebar opens it.
  const popup = await page.browser().newPage()
  await popup.goto(host.origin + '/?foxwarmPopupVersion=1&foxwarmPopup=logs', { waitUntil: 'networkidle0' }); await waitForWebUiReady(popup)
  await popup.waitForSelector('[data-log-source="browser"]', { visible: true })
  await popup.click('[data-log-source="browser"]')
  await popup.waitForSelector('[data-browser-log-download]', { visible: true })
  assert.match(await downloaded(popup, () => popup.click('[data-browser-log-download]')), /^Page: popup:logs, /m)
  await popup.close()

  // The phone's Logs page, reached through Manage.
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  if (!await page.$('[data-log-source]')) await chooseManagementSection(page, 'logs')
  await page.waitForSelector('[data-log-source="browser"]', { visible: true })
  await page.click('[data-log-source="browser"]')
  await page.waitForFunction(() => document.querySelector('[data-logs-text]')?.textContent.includes('second tab entry 2'))
  await capture(page, 'phone-logs-browser')

  // A member never sees what the administrator logged, and downloads from the menu.
  await page.setViewport({ width: 1440, height: 900 })
  await signInAs(page, 'synthetic-sam')
  await until(async () => !(await read(page)).includes('tab entry'), 'the previous account\'s entries to be gone')
  await page.evaluate(() => console.warn('member entry'))
  await page.click((await page.$(gear)) ? gear : '[data-simple-account-card]')
  await page.waitForSelector(DOWNLOAD, { visible: true })
  await capture(page, 'member-menu')
  const member = await downloaded(page, () => page.click(DOWNLOAD))
  assert(member.includes('member entry') && !member.includes('tab entry') && !member.includes('uncaught from the page'), member)

  // A member's phone has it in the Sessions page's menu.
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  await page.waitForSelector('[data-mobile-session-home]')
  await page.click(`[data-mobile-session-home] button[aria-label="${sidebar.text('sidebar.mobile.tools')}"]`)
  await page.waitForSelector(DOWNLOAD, { visible: true })
  if (shots) await sleep(600) // The bottom sheet slides in.
  await capture(page, 'member-phone-menu')
  await page.setViewport({ width: 1440, height: 900 })

  // Simple mode's menu has the same download.
  await signInAs(page, host.token)
  assert(!(await read(page)).includes('member entry'))
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  await page.click('[data-simple-account-card]')
  await page.waitForSelector(DOWNLOAD, { visible: true })
  await capture(page, 'simple-menu')
  assert.match(await downloaded(page, () => page.click(DOWNLOAD)), /^Foxwarm browser log$/m)

  // Sustained logging: the cost on the page and the bound on what is stored.
  const cost = await page.evaluate(async () => {
    let started = performance.now()
    for (let index = 0; index < 10_000; index++) window.foxwarmLog.record('info', 'console', `request ${index} to https://host/api/sessions/main?limit=20 finished in 35 ms`)
    const record = performance.now() - started
    started = performance.now()
    await window.foxwarmLog.flush()
    const flush = performance.now() - started
    for (let batch = 0; batch < 20; batch++) {
      for (let index = 0; index < 1000; index++) window.foxwarmLog.record('info', 'console', 'filler '.repeat(70))
      await window.foxwarmLog.flush()
    }
    started = performance.now()
    const chunks = await window.foxwarmLog.read()
    const read = performance.now() - started
    const bytes = chunks.reduce((sum, chunk) => sum + chunk.bytes, 0)
    const oldestGone = !chunks.some(chunk => chunk.entries.some(entry => entry.m.startsWith('request 0 ')))
    return { record: Math.round(record), flush: Math.round(flush), read: Math.round(read), bytes, oldestGone }
  })
  console.log('10000 entries in Chromium:', JSON.stringify(cost))
  assert(cost.bytes <= 4 * 1024 * 1024 + 64 * 1024 && cost.oldestGone, JSON.stringify(cost))
  // Signing out empties another tab's Logs page, also while it shows history, and ends its recording.
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
  const viewer = await page.browser().newPage()
  await viewer.setViewport({ width: 1440, height: 900 })
  await viewer.goto(host.origin + '/?foxwarmPopupVersion=1&foxwarmPopup=logs', { waitUntil: 'networkidle0' }); await waitForWebUiReady(viewer)
  await viewer.click('[data-log-source="browser"]')
  await viewer.evaluate(() => console.log('seen before signing out'))
  await viewer.waitForFunction(() => document.querySelector('[data-logs-text]')?.textContent.includes('seen before signing out'))
  const logs = await catalog('logs', 'zh-CN')
  await viewer.evaluate(label => [...document.querySelectorAll('[data-logs-toolbar] button')].find(button => button.textContent.trim() === label).click(), logs.text('logs.jump'))
  await viewer.evaluate(() => console.log('logged while showing history'))
  await sleep(1500)
  assert(!(await viewer.$eval('[data-logs-text]', element => element.textContent)).includes('logged while showing history'), 'the page shows history')
  await page.evaluate(() => window.foxwarmLog.clear(true))
  await sleep(1500)
  assert.equal(await viewer.$eval('[data-logs-text]', element => element.textContent), '', 'nothing of the signed-out account stays on screen')
  await viewer.evaluate(async () => { console.log('logged after signing out'); await window.foxwarmLog.flush() })
  assert.equal(await read(viewer), '')
  await viewer.close()
  console.log('browser log e2e passed')
} catch (error) {
  console.error(host.output)
  throw error
} finally {
  model.close()
  await host.cleanup()
}
