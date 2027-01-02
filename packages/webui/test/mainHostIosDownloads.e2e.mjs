// Downloads and new windows in the iOS home-screen app, whose page a download would replace.
// Chromium stands in for it: `navigator.standalone`, a share sheet that opens only within a few
// seconds of a tap, and recorded windows. The sheet and the windows themselves are iOS's own.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, restingBox, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const host = await createHostFixture('ios-downloads')
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const NOTE = join(host.work, 'notes', 'packing list.txt'), REPORT = join(host.work, 'notes', 'report.html'), PLAN = join(host.work, 'notes', 'plan.pdf')
const FILES = { [NOTE]: 'tent, stove\n', [REPORT]: '<h1>Report</h1>', [PLAN]: '%PDF-1.4\n' }
const SHARE = '[data-file-share]', OPEN = '[data-file-share-open]'
const errors = []
let chromium

const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  // A reply's links open files on the Node its tools ran on.
  const output = raw.includes('function_call_output') ? [] : Object.entries(FILES).map(([filePath, content], index) => ({ type: 'function_call', call_id: 'write-' + index, name: 'write', arguments: JSON.stringify({ filePath, content, createDirs: true }) }))
  const text = `Here: [list](<${NOTE}>), [report](${REPORT}) and [plan](${PLAN}).`
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: output.length ? output : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 4, output_tokens: 2 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

before(async () => {
  await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')
  await writeFile(join(host.data, 'state/config.yaml'), '\naccess:\n  identities:\n    reader:\n      token: synthetic-reader\n      surfaces:\n        webui:\n          sessions: [trip, spare]\n', { flag: 'a' })
  await host.start()
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'spare' })).status, 200)
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'trip' })).status, 200)
  assert.equal((await host.api('POST', '/api/sessions/trip/message', { text: 'Which files?' })).status, 202)
  await until(async () => JSON.stringify((await host.api('GET', '/api/sessions/trip/history?tail=1')).body).includes('Here: '), 'the answer')
  chromium = await host.openApp()
})
after(async () => { model.close(); await host.cleanup(); assert.deepEqual(errors, []) })

const fakeIosApp = () => {
  Object.defineProperty(navigator, 'standalone', { value: true })
  window.shared = []; window.opened = []; window.tapLasts = true; window.nextShare = null
  navigator.canShare = () => true
  navigator.share = async ({ files: [file] }) => {
    if (!window.tapLasts) { window.tapLasts = true; throw new DOMException('Too late', 'NotAllowedError') }
    window.shared.push({ name: file.name, text: await file.text() })
    if (window.nextShare) { const error = window.nextShare; window.nextShare = null; throw new DOMException('', error) }
  }
  window.open = url => {
    const target = { url: String(url), closed: false, location: { replace: next => { target.url = next } }, close: () => { target.closed = true } }
    window.opened.push(target)
    return target
  }
}
async function phone(ios, run) {
  const page = await chromium.browserContext().newPage()
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.bringToFront(); await page.setViewport(PHONE)
    if (ios) await page.evaluateOnNewDocument(fakeIosApp)
    await page.goto(host.origin); await waitForWebUiReady(page)
    await page.evaluate(() => { window.before = true; window.foxwarmTest.switchToSession('trip') })
    await page.waitForSelector('[data-conversation-body] a', { visible: true }); await restingBox(page, '[data-conversation-body]')
    await run(page)
    assert.equal(await page.evaluate(() => window.before), true, 'the app is still the same page')
    await page.waitForSelector('[data-conversation-body] a', { visible: true })
  } finally { await page.close() }
}
/** Taps a file link in the reply and then an entry of its menu. */
const choose = async (page, link, entry) => {
  const anchor = await page.evaluateHandle(link => [...document.querySelectorAll('[data-conversation-body] a')].find(element => element.textContent === link), link)
  await anchor.tap()
  await page.waitForSelector(`[data-context-menu-key="${entry}"]:not([aria-disabled="true"]):not(:disabled)`, { visible: true })
  await restingBox(page, `[data-context-menu-key="${entry}"]`)
  await page.tap(`[data-context-menu-key="${entry}"]`)
}
const shared = page => page.evaluate(() => window.shared)
const LIST = { name: 'packing list.txt', text: 'tent, stove\n' }

test('a download goes to the share sheet, and a dismissed sheet leaves nothing behind', () => phone(true, async page => {
  await page.evaluate(() => { window.nextShare = 'AbortError' })
  await choose(page, 'list', 'download')
  await until(async () => (await shared(page)).length === 1, 'the share sheet')
  assert.deepEqual(await shared(page), [LIST])
  await sleep(700)
  assert.equal(await page.$(SHARE), null)
  // From the viewer too.
  await choose(page, 'list', 'view')
  await page.waitForSelector('[data-file-viewer-more]', { visible: true }); await restingBox(page, '[data-file-viewer-more]'); await page.tap('[data-file-viewer-more]')
  await page.waitForSelector('[data-context-menu-key="download"]', { visible: true }); await restingBox(page, '[data-context-menu-key="download"]'); await page.tap('[data-context-menu-key="download"]')
  await until(async () => (await shared(page)).length === 2, 'the share sheet again')
  assert.equal(await page.$$eval('[data-file-viewer]', viewers => viewers.length), 1, 'the viewer stays')
}))

test('a file that takes longer than iOS allows after a tap waits behind a button', () => phone(true, async page => {
  await page.evaluate(() => {
    const request = window.fetch
    window.fetch = async (url, init) => { const response = await request(url, init); if (/\/download\?/.test(String(url))) await new Promise(done => { window.arrive = done }); return response }
  })
  await choose(page, 'list', 'download')
  await page.waitForSelector('[data-file-share="loading"]', { visible: true })
  await page.evaluate(() => { window.tapLasts = false; window.arrive() })
  await page.waitForSelector(OPEN, { visible: true }); await restingBox(page, OPEN)
  assert.deepEqual(await shared(page), [])
  await page.tap(OPEN)
  await page.waitForSelector(SHARE, { hidden: true })
  await until(async () => (await shared(page)).length === 1, 'the share sheet')
  // Cancelled while it loads, it doesn't come back.
  await choose(page, 'list', 'download')
  await page.waitForSelector('[data-file-share="loading"]', { visible: true }); await restingBox(page, `${SHARE} button`)
  await page.tap(`${SHARE} button`)
  await page.waitForSelector(SHARE, { hidden: true })
  await page.evaluate(() => window.arrive()); await sleep(300)
  assert.equal((await shared(page)).length, 1)
  assert.equal(await page.$(SHARE), null)
}))

test('a file too large for the page, or gone, says so', () => phone(true, async page => {
  await page.evaluate(() => {
    const request = window.fetch
    window.fetch = async (url, init) => /\/download\?/.test(String(url)) ? new Response('x', window.gone ? { status: 404 } : { headers: { 'content-length': String(3e9) } }) : request(url, init)
  })
  await choose(page, 'list', 'download')
  await page.waitForFunction(() => /too large to save here/.test(document.querySelector('[data-file-share="failed"]')?.textContent))
  await restingBox(page, `${SHARE} button`); await page.tap(`${SHARE} button`); await page.waitForSelector(SHARE, { hidden: true })
  await page.evaluate(() => { window.gone = true })
  await choose(page, 'list', 'download')
  await page.waitForFunction(() => /Download unavailable/.test(document.querySelector('[data-file-share="failed"]')?.textContent))
  assert.deepEqual(await shared(page), [])
}))

test('a page of this origin opens inside a document that has a way back', () => phone(true, async page => {
  await choose(page, 'report', 'newTab')
  await until(() => page.evaluate(() => window.opened.length === 1), 'the window')
  const report = await page.evaluate(async () => (await fetch(window.opened[0].url)).text())
  assert.match(report, /<iframe src="http[^"]*\/read-file\?[^"]*report\.html[^"]*inline=1"/)
  // A PDF is the document itself: in a frame iOS shows only its first page.
  await choose(page, 'plan', 'newTab')
  await until(() => page.evaluate(() => window.opened[1]?.url.startsWith('blob:')), 'the PDF')
  assert.equal(await page.evaluate(async () => (await fetch(window.opened[1].url)).headers.get('content-type')), 'application/pdf')
}))

test('another browser downloads as before', () => phone(false, async page => {
  await page.evaluate(() => {
    window.links = []; navigator.share = () => { throw new Error('not here') }
    document.addEventListener('click', event => { const link = event.target.closest?.('a[download]'); if (link) { event.preventDefault(); window.links.push(link.download) } }, true)
  })
  await choose(page, 'list', 'download')
  await until(async () => (await page.evaluate(() => window.links)).join() === 'packing list.txt', 'the download')
  assert.equal(await page.$(SHARE), null)
}))

test('a page limited to some Sessions offers the same when a download comes too late', async () => {
  const context = await chromium.browser().createBrowserContext(), page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.setViewport(PHONE); await page.evaluateOnNewDocument(fakeIosApp)
    await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_token', 'synthetic-reader'))
    await page.setCookie({ name: 'foxwarm_token', value: 'synthetic-reader', url: host.origin })
    await page.goto(host.origin); await waitForWebUiReady(page)
    await page.waitForSelector('[data-webui-role="webui"] [data-download-browser-log]', { visible: true })
    await page.evaluate(() => { window.tapLasts = false })
    await page.tap('[data-download-browser-log]')
    await page.waitForSelector(OPEN, { visible: true }); await restingBox(page, OPEN)
    await page.tap(OPEN)
    await page.waitForFunction(() => window.shared.length === 1)
    await page.waitForSelector(SHARE, { hidden: true })
  } finally { await context.close() }
})
