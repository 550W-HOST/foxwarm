// The tenant-origin preview entry route with the built WebUI under a deployment prefix and a
// mocked API: the signed-out bounce through the generated sign-in page, the grant navigation, and
// refusal of anything that could turn the route into an open redirect.
import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { screenshotDir as screenshotDirFor } from './screenshots.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const screenshotDir = screenshotDirFor(import.meta.url)
const PREVIEW = 'r7tn4wq2zd.preview.test'
const TOKENS = { 'admin-token': 'admin', 'scoped-token': 'webui' }
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' }

let browser, page, server, port, tenant
let calls, grantMode

const roleOf = request => {
  const cookie = (request.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith('foxwarm_token='))
  return cookie ? TOKENS[decodeURIComponent(cookie.slice('foxwarm_token='.length))] : undefined
}
const json = (response, status, body) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }
const grants = new Map()

before(async () => {
  const loginHtml = await readFile(path.join(dist, 'login.html'), 'utf8')
  server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture')
    const host = (request.headers.host || '').split(':')[0]
    let body = ''
    for await (const chunk of request) body += chunk
    if (host.endsWith('.preview.test')) {
      if (url.pathname === '/favicon.ico') { response.writeHead(404); response.end(); return }
      calls.push({ preview: host, path: url.pathname + url.search })
      if (url.pathname === '/__foxwarm/preview/enter') {
        const target = grants.get(url.searchParams.get('grant'))
        grants.delete(url.searchParams.get('grant'))
        if (!target) { response.writeHead(403); response.end('Expired'); return }
        response.writeHead(303, { Location: target })
        response.end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end(`<!doctype html><title>Preview</title><p id="preview">${url.pathname}${url.search}</p>`)
      return
    }
    if (!url.pathname.startsWith('/base/')) { response.writeHead(404); response.end(); return }
    const local = url.pathname.slice('/base'.length)
    if (local.startsWith('/api/')) calls.push({ method: request.method, path: local, ...(body ? { body: JSON.parse(body) } : {}) })
    if (local === '/api/auth' && request.method === 'POST') return json(response, TOKENS[JSON.parse(body).token] ? 200 : 401, { success: !!TOKENS[JSON.parse(body).token] })
    if (local === '/api/auth/session') {
      const role = roleOf(request)
      if (!role) return json(response, 401, { error: 'Unauthorized' })
      return json(response, 200, role === 'admin' ? { role: 'admin' } : { role: 'webui', identityId: 'guest', sessionIds: [] })
    }
    if (local === '/api/previews/grant' && request.method === 'POST') {
      const role = roleOf(request)
      if (role !== 'admin') return json(response, role ? 403 : 401, { error: 'Forbidden' })
      const { host: requested, path: target } = JSON.parse(body)
      if (requested !== PREVIEW) return json(response, 404, { error: 'Preview not found', code: 'PreviewNotFound' })
      if (grantMode === 'error') return json(response, 500, { error: 'Internal failure' })
      const grant = `g${grants.size + 1}${Math.random().toString(36).slice(2, 8)}`
      grants.set(grant, target)
      const grantHost = grantMode === 'foreign' ? 'evil.preview.test' : PREVIEW
      return json(response, 200, { url: `http://${grantHost}:${port}/__foxwarm/preview/enter?grant=${grant}`, preview: { id: 'r7tn4wq2zd', node: 'build-box', port: 5173, url: `http://${PREVIEW}:${port}/` } })
    }
    if (local.startsWith('/api/')) return json(response, 404, { error: 'Not found' })
    // Like Main: the entry route and the root serve the app with a credential, sign-in without.
    if (local === '/preview-enter' || local === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(roleOf(request) ? await readFile(path.join(dist, 'index.html'), 'utf8') : loginHtml)
      return
    }
    try {
      const file = path.join(dist, path.normalize(local))
      if (!file.startsWith(dist)) throw new Error('outside')
      const content = await readFile(file)
      response.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' })
      response.end(content)
    } catch { response.writeHead(404); response.end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
  tenant = `http://127.0.0.1:${port}/base`
  browser = await puppeteer.launch({
    executablePath: chromiumPath, headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server', '--host-resolver-rules=MAP *.preview.test 127.0.0.1'],
  })
})

after(async () => {
  await browser?.close()
  await new Promise(resolve => server?.close(resolve))
})

beforeEach(async () => {
  calls = []
  grantMode = 'ok'
  const context = await browser.createBrowserContext()
  page = await context.newPage()
  await page.setViewport({ width: 1000, height: 700 })
})

const enterUrl = query => `${tenant}/preview-enter${query}`
const validQuery = `?host=${PREVIEW}&path=${encodeURIComponent('/app/?tab=1')}`
const apiCalls = () => calls.filter(call => call.method)
async function signIn(token) {
  await page.waitForSelector('#token')
  await page.type('#token', token)
  await page.click('#submit')
}
async function errorText() {
  await page.waitForSelector('[data-preview-enter="error"] [role="alert"]')
  return page.$eval('[role="alert"]', alert => alert.textContent)
}

test('a signed-out visitor signs in at the entry route and continues to the preview', async () => {
  await page.goto(enterUrl(validQuery), { waitUntil: 'load' })
  await page.waitForSelector('#token')
  if (screenshotDir) { await mkdir(screenshotDir, { recursive: true }); await page.screenshot({ path: `${screenshotDir}/preview-enter-sign-in.png` }) }
  await signIn('admin-token')
  await page.waitForSelector('#preview', { timeout: 15000 })
  assert.equal(page.url(), `http://${PREVIEW}:${port}/app/?tab=1`)
  assert.equal(await page.$eval('#preview', element => element.textContent), '/app/?tab=1')
  const cookies = await page.browserContext().cookies(`http://127.0.0.1:${port}/base/`)
  assert.equal(cookies.find(cookie => cookie.name === 'foxwarm_token')?.path, '/base/')
  assert.deepEqual(apiCalls().filter(call => call.path === '/api/previews/grant'), [
    { method: 'POST', path: '/api/previews/grant', body: { host: PREVIEW, path: '/app/?tab=1' } },
  ])
  // The single-use grant is consumed on the preview host, which then sends the visitor to the path.
  assert.deepEqual(calls.filter(call => call.preview).map(call => call.path.replace(/grant=.*/, 'grant=…')), ['/__foxwarm/preview/enter?grant=…', '/app/?tab=1'])
})

test('a signed-in visitor goes straight to the preview, defaulting to its root', async () => {
  await page.browserContext().setCookie({ name: 'foxwarm_token', value: 'admin-token', domain: '127.0.0.1', path: '/base/' })
  await page.goto(enterUrl(`?host=${PREVIEW.toUpperCase()}`), { waitUntil: 'load' })
  await page.waitForSelector('#preview', { timeout: 15000 })
  assert.equal(page.url(), `http://${PREVIEW}:${port}/`)
})

test('the route refuses unknown hosts and non-local paths without navigating', async () => {
  await page.browserContext().setCookie({ name: 'foxwarm_token', value: 'admin-token', domain: '127.0.0.1', path: '/base/' })
  for (const [query, message, requested] of [
    ['?host=evil.example&path=%2F', 'This preview doesn’t exist or was deleted.', true],
    [`?host=${PREVIEW}&path=${encodeURIComponent('//evil.example/')}`, 'This preview link isn’t valid.', false],
    [`?host=${PREVIEW}&path=${encodeURIComponent('https://evil.example/')}`, 'This preview link isn’t valid.', false],
    [`?host=${PREVIEW}&path=${encodeURIComponent('/\\evil.example')}`, 'This preview link isn’t valid.', false],
    [`?host=${encodeURIComponent('evil.example:8443')}`, 'This preview link isn’t valid.', false],
    ['', 'This preview link isn’t valid.', false],
  ]) {
    calls = []
    await page.goto(enterUrl(query), { waitUntil: 'load' })
    assert.equal(await errorText(), message, query)
    assert.equal(apiCalls().some(call => call.path === '/api/previews/grant'), requested, query)
    assert.equal(new URL(page.url()).host, `127.0.0.1:${port}`)
  }
  if (screenshotDir) {
    await page.waitForFunction(() => !document.getElementById('foxwarm-boot'))
    await page.screenshot({ path: `${screenshotDir}/preview-enter-invalid-link.png` })
  }
  assert.equal(calls.filter(call => call.preview).length, 0)
})

test('a grant that points anywhere but the requested preview is not followed', async () => {
  await page.browserContext().setCookie({ name: 'foxwarm_token', value: 'admin-token', domain: '127.0.0.1', path: '/base/' })
  grantMode = 'foreign'
  await page.goto(enterUrl(validQuery), { waitUntil: 'load' })
  assert.equal(await errorText(), 'This preview link isn’t valid.')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(new URL(page.url()).host, `127.0.0.1:${port}`)
  assert.equal(calls.filter(call => call.preview).length, 0)
})

test('a failed grant can be retried', async () => {
  await page.browserContext().setCookie({ name: 'foxwarm_token', value: 'admin-token', domain: '127.0.0.1', path: '/base/' })
  grantMode = 'error'
  await page.goto(enterUrl(validQuery), { waitUntil: 'load' })
  assert.equal(await errorText(), 'Couldn’t open the preview. Try again.')
  grantMode = 'ok'
  // The boot splash fades out over the page after the first render.
  await page.waitForFunction(() => !document.getElementById('foxwarm-boot'))
  await page.click('[data-preview-enter="error"] button')
  await page.waitForSelector('#preview', { timeout: 15000 })
  assert.equal(page.url(), `http://${PREVIEW}:${port}/app/?tab=1`)
})

test('a scoped identity gets a plain refusal and no grant request', async () => {
  await page.goto(enterUrl(validQuery), { waitUntil: 'load' })
  await signIn('scoped-token')
  assert.equal(await errorText(), 'You don’t have access to previews.')
  assert.equal(apiCalls().some(call => call.path === '/api/previews/grant'), false)
  assert.equal(calls.filter(call => call.preview).length, 0)
})


test('the preview entry keeps the selected language through sign-in and a failed grant', async () => {
  await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.goto(enterUrl('?host=missing.preview.test'))
  await signIn('admin-token')
  assert.equal(await errorText(), '此预览不存在或已被删除。')
  assert.equal(await page.title(), '预览')
})
