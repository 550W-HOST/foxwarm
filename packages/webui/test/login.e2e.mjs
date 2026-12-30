import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

let browser, server, origin, html
let status = 200, held = null, disconnect = false
const requests = []
const coldRequests = []
let coldAuthStatus = 200, coldAlwaysLogin = false
// A hosted tenant with account sign-in: methods published, grants exchanged for a login.
const hosted = { grants: [], grantStatus: 200, held: null, methods: { hosted: true, accountsUrl: 'https://cloud.example.test', tenant: 'alpha', providers: ['github', 'google'] } }
before(async () => {
  html = await readFile(new URL('../public/login.html', import.meta.url), 'utf8')
  server = createServer(async (req, res) => {
    if (req.url.startsWith('/external')) {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(`<a id="launch" href="${origin}/cold/">Open app</a><form method="post" action="${origin}/cold/probe"><button id="post">Post</button></form><iframe src="${origin}/cold/frame"></iframe>`); return
    }
    if (req.url.startsWith('/cold/')) {
      const hasCookie = (req.headers.cookie || '').includes('foxwarm_token=valid-cold-token')
      coldRequests.push({ path: req.url, method: req.method, hasCookie })
      if (req.url === '/cold/api/auth/session') {
        res.writeHead(hasCookie ? coldAuthStatus : 401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ role: 'admin' })); return
      }
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(req.url === '/cold/' ? (hasCookie && !coldAlwaysLogin ? '<h1>Signed in</h1>' : html) : 'probe'); return
    }
    // A hosted tenant without account sign-in: token sign-in only, still hosted.
    if (req.url === '/token-only/api/auth/methods') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ hosted: true })); return }
    if (req.url === '/token-only/login.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return }
    // A hosted answer whose body stops after the headers: it stalls past the timeout or the connection drops.
    if (req.url === '/stalled/api/auth/methods' || req.url === '/dropped/api/auth/methods') {
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"hosted":tr')
      if (req.url.startsWith('/dropped/')) setTimeout(() => res.destroy(), 100)
      else setTimeout(() => res.destroy(), 5000)
      return
    }
    if (req.url === '/stalled/login.html' || req.url === '/dropped/login.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return }
    if (req.url.startsWith('/hosted/')) {
      if (req.url === '/hosted/api/auth/methods') { if (hosted.methodsHeld) await hosted.methodsHeld; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(hosted.methods)); return }
      if (req.url === '/hosted/api/auth' && req.method === 'POST') {
        let body = ''; for await (const chunk of req) body += chunk
        const request = JSON.parse(body)
        if (request.token) {
          // A setup token is exchanged for the tenant's access token, shown once.
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, instanceToken: 'returned-tenant-token' })); return
        }
        hosted.grants.push(request)
        if (hosted.held) await hosted.held
        res.writeHead(hosted.grantStatus, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(hosted.grantStatus === 200 ? { success: true, loginToken: 'fwlogin_synthetic', return: hosted.return ?? '' } : { code: 'invalid_grant', error: 'invalid_grant' })); return
      }
      if (req.url.split('?')[0].endsWith('/login.html') || req.url.startsWith('/hosted/preview-enter')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return }
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<h1>Signed in</h1>`); return
    }
    if (req.url.endsWith('/api/auth')) {
      let body = ''; for await (const chunk of req) body += chunk
      requests.push({ path: req.url, method: req.method, token: JSON.parse(body).token })
      if (held) await held
      if (disconnect) { res.destroy(); return }
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(JSON.parse(body).token === 'setup-test-token' ? { success: true, instanceToken: 'returned-tenant-token' } : { role: 'admin' })); return
    }
    if (req.url.split('?')[0].endsWith('/login.html')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return }
    if (req.url === '/nested/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Signed in</h1>'); return }
    res.writeHead(404); res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
})
after(async () => { await browser?.close(); server?.closeAllConnections?.(); await new Promise(resolve => server?.close(resolve)) })
async function pageFor({ width = 1200, height = 800, mode = 'light', reduced = false, blocked = false } = {}) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport({ width, height, isMobile: width < 701, hasTouch: width < 701 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }])
  await page.evaluateOnNewDocument((mode, blocked) => {
    localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.foxwarm', lightThemeId: 'foxwarm.foxwarm', darkThemeId: 'foxwarm.foxwarm', colorMode: mode }))
    if (blocked) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Disabled', 'SecurityError') } })
  }, mode, blocked)
  return { context, page }
}
async function screenshot(page, name) {
  if (!screenshotDir(import.meta.url)) return
  await mkdir(screenshotDir(import.meta.url), { recursive: true })
  await page.screenshot({ path: `${screenshotDir(import.meta.url)}/${name}.png` })
}

test('standalone login has real fox artwork, inherited light/dark themes and usable desktop/mobile/short layouts', async () => {
  const drawing = JSON.parse(await readFile(new URL('../src/components/foxDrawing.json', import.meta.url), 'utf8'))
  assert.equal(html, await readFile(new URL('../dist/login.html', import.meta.url), 'utf8'), 'served and deployed output agree')
  for (const options of [{}, { width: 390, height: 844 }, { width: 320, height: 360 }, { width: 844, height: 390, mode: 'dark' }, { mode: 'dark' }]) {
    const { context, page } = await pageFor(options)
    try {
      const traffic = []; page.on('request', request => traffic.push(request.url()))
      await page.goto(`${origin}/nested/login.html`)
      await page.waitForSelector('#token')
      assert.equal(await page.$$('.login-orbit, .login-wordmark').then(nodes => nodes.length),0)
      assert.equal(await page.$eval('.login-brand',brand=>brand.textContent.includes('Foxwarm')),false)
      assert.equal(await page.$eval('h1',heading=>heading.textContent),'Sign in')
      assert.equal(await page.$eval('#token',input=>input.getAttribute('aria-describedby')),'tokenHint error')
      assert.match(await page.$eval('#tokenHint',hint=>hint.textContent),/foxwarmctl link/)
      await page.waitForFunction(() => document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).every(a => a.playState === 'finished'))
      assert.equal(await page.$eval('html', root => root.dataset.foxwarmTheme), 'foxwarm.foxwarm')
      assert.equal(await page.$eval('html', root => root.dataset.foxwarmThemeMode), options.mode || 'light')
      assert.equal(await page.$eval('input', input => getComputedStyle(input).fontSize), '16px')
      const geometry = await page.evaluate(() => {
        const controls = [...document.querySelectorAll('#loginForm input,#loginForm button')].map(el => el.getBoundingClientRect())
        const h = document.querySelector('h1').getBoundingClientRect(), body = document.body.getBoundingClientRect()
        return { overflow: document.documentElement.scrollWidth > innerWidth, controls: controls.every(r => r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth), top: h.top >= 0 && body.top >= 0 }
      })
      assert.deepEqual(geometry, { overflow: false, controls: true, top: true })
      assert.deepEqual(await page.$$eval('.fw-fox-cub path', paths => paths.map(p => p.getAttribute('d')).sort()), ['back','haunch','tailTop','tailTip','head','chest','eyeLeft','eyeRight'].map(key => drawing.paths[key]).sort())
      // The only request is the public sign-in method discovery; file mode answers 404 and keeps the token form.
      assert.ok(traffic.every(url => url === `${origin}/nested/login.html` || url === `${origin}/nested/api/auth/methods` || url.startsWith('data:')), 'login needs no unauthenticated app assets or API prefetch')
      assert.equal(await page.$eval('#providers', el => el.hidden), true)
      assert.equal(await page.$eval('#loginForm', el => el.hidden), false)
      if ((options.height || 800) > 500) await screenshot(page, `login-${options.mode || 'light'}-${options.width || 1200}`)
      await page.$eval('#token', input => input.scrollIntoView({ block: 'center' }))
      assert.equal(await page.$eval('#token', el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight }), true)
    } finally { await context.close() }
  }
})

test('invalid and network responses keep an editable masked token and accessible inline errors', async () => {
  const { context, page } = await pageFor()
  try {
    await page.goto(`${origin}/nested/login.html`)
    await page.type('#token', 'not-a-real-token')
    await page.click('#reveal'); assert.equal(await page.$eval('#token', el => el.type), 'text')
    await page.click('#reveal'); assert.equal(await page.$eval('#token', el => el.type), 'password')
    status = 401
    await page.click('#submit')
    await page.waitForFunction(() => document.querySelector('#error').textContent.includes('Invalid token'))
    assert.equal(await page.$eval('#token', el => el.getAttribute('aria-invalid')), 'true')
    assert.equal(await page.$eval('#token', el => document.activeElement === el && !el.readOnly), true)
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), null)
    await page.type('#token', 'x'); assert.equal(await page.$eval('#error', el => el.textContent), '')
    disconnect = true
    await page.click('#submit'); await page.waitForFunction(() => document.querySelector('#error').textContent.includes('connect'))
    assert.equal(await page.$eval('#submit', el => el.disabled), false)
    status = 503; disconnect = false
    await page.click('#submit'); await page.waitForFunction(() => document.querySelector('#error').textContent.includes('Couldn’t sign in'))
  } finally { status = 200; disconnect = false; await context.close() }
})

test('pending authentication prevents duplicate submits, persists the scoped token and navigates after success', async () => {
  const { context, page } = await pageFor()
  let release; held = new Promise(resolve => { release = resolve })
  try {
    const start = requests.length
    await page.goto(`${origin}/nested/login.html`)
    await page.type('#token', '  demo-admin-token  ')
    await page.click('#submit')
    await page.waitForFunction(() => document.body.dataset.state === 'pending')
    await page.$eval('form', form => { form.dispatchEvent(new Event('submit', { cancelable: true })); form.dispatchEvent(new Event('submit', { cancelable: true })) })
    assert.equal(await page.$eval('form', el => el.getAttribute('aria-busy')), 'true')
    assert.equal(await page.$eval('#token', el => el.readOnly), true)
    await screenshot(page, 'login-pending')
    release(); held = null
    await page.waitForFunction(() => location.pathname === '/nested/')
    assert.deepEqual(requests.slice(start), [{ path: '/nested/api/auth', method: 'POST', token: 'demo-admin-token' }])
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), 'demo-admin-token')
    assert.ok((await context.cookies()).some(cookie => cookie.name === 'foxwarm_token' && cookie.path === '/nested/' && cookie.sameSite === 'Lax'))
  } finally { release(); held = null; await context.close() }
})

test('a redeemed setup token is replaced and the access token is shown before navigation', async () => {
  const { context, page } = await pageFor()
  try {
    await context.overridePermissions(origin, ['clipboard-read', 'clipboard-write'])
    await page.goto(`${origin}/nested/login.html`)
    await page.type('#token', 'setup-test-token')
    await page.click('#submit')
    await page.waitForSelector('#saveToken:not([hidden])')
    assert.equal(await page.$eval('.login-shell', el => getComputedStyle(el).opacity), '1')
    assert.equal(await page.$eval('#issuedToken', el => el.value), 'returned-tenant-token')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), 'returned-tenant-token')
    assert.equal((await context.cookies()).find(c => c.name === 'foxwarm_token').value, 'returned-tenant-token')
    await page.click('#copyToken')
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'returned-tenant-token')
    await page.click('#continue')
    await page.waitForFunction(() => location.pathname === '/nested/')
  } finally { await context.close() }
})

test('hash login clears credentials from history and malformed fragments leave the form usable', async () => {
  const { context, page } = await pageFor({ reduced: true })
  try {
    await page.evaluateOnNewDocument(() => { HTMLFormElement.prototype.requestSubmit = undefined })
    await page.goto(`${origin}/nested/login.html#token=demo-link-token`)
    await page.waitForFunction(() => location.pathname === '/nested/')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), 'demo-link-token')
    await page.goto(`${origin}/nested/login.html#token=%E0%A4`)
    await page.waitForFunction(() => document.querySelector('#error').textContent.includes('Invalid sign-in link'))
    assert.equal(new URL(page.url()).hash, '')
    assert.equal(await page.$eval('#submit', el => el.disabled), false)
  } finally { await context.close() }
})

test('storage denial does not block cookie sign-in and reduced motion leaves the artwork static', async () => {
  const { context, page } = await pageFor({ reduced: true, blocked: true })
  try {
    await page.goto(`${origin}/nested/login.html`)
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0)
    await page.type('#token', 'demo-cookie-token'); await page.keyboard.press('Enter')
    await page.waitForFunction(() => location.pathname === '/nested/')
    assert.ok((await context.cookies()).some(cookie => cookie.name === 'foxwarm_token' && cookie.value === 'demo-cookie-token'))
  } finally { await context.close() }
})

test('authentication timeout returns to a usable form', async () => {
  const { context, page } = await pageFor()
  let release; held = new Promise(resolve => { release = resolve })
  try {
    await page.evaluateOnNewDocument(() => { const timeout = window.setTimeout; window.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 15000 ? 80 : ms, ...args) })
    await page.goto(`${origin}/nested/login.html`)
    await page.type('#token', 'demo-timeout-token'); await page.click('#submit')
    await page.waitForFunction(() => document.querySelector('#error').textContent.includes('timed out'))
    assert.equal(await page.$eval('#token', el => !el.readOnly), true)
    assert.equal(await page.$eval('#submit', el => !el.disabled), true)
  } finally { release(); held = null; await context.close() }
})

async function coldContext(sameSite = 'Strict') {
  const { context, page } = await pageFor()
  await context.setCookie({ name: 'foxwarm_token', value: 'valid-cold-token', domain: '127.0.0.1', path: '/cold/', sameSite, expires: Date.now() / 1000 + 86400 })
  return { context, page }
}

const externalUrl = () => origin.replace('127.0.0.1', 'localhost') + '/external'

test('external cold navigation migrates existing Strict cookie through validated same-origin recovery', async () => {
  const { context, page } = await coldContext()
  try {
    coldRequests.length = 0
    await page.goto(externalUrl())
    await page.click('#launch')
    await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Signed in')
    const launches = coldRequests.filter(r => r.path === '/cold/')
    assert.equal(launches[0].hasCookie, false, 'external first navigation omits Strict cookie')
    assert.equal(launches.at(-1).hasCookie, true)
    assert(coldRequests.some(r => r.path === '/cold/api/auth/session' && r.hasCookie))
    assert.equal((await context.cookies()).find(c => c.path === '/cold/').sameSite, 'Lax')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), null, 'recovery needs no localStorage token')
  } finally { await context.close() }
})

test('Lax cookie authenticates external top-level GET but not cross-site POST or iframe', async () => {
  const { context, page } = await coldContext('Lax')
  try {
    coldRequests.length = 0
    await page.goto(externalUrl(), { waitUntil: 'networkidle0' })
    assert(coldRequests.some(r => r.path === '/cold/frame' && !r.hasCookie))
    await page.click('#post'); await page.waitForFunction(() => location.pathname === '/cold/probe')
    assert(coldRequests.some(r => r.method === 'POST' && !r.hasCookie))
    await page.goto(externalUrl())
    await page.click('#launch'); await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Signed in')
    assert(coldRequests.some(r => r.path === '/cold/' && r.hasCookie))
    assert(!coldRequests.some(r => r.path === '/cold/api/auth/session'), 'new Lax login needs no recovery roundtrip')
  } finally { await context.close() }
})

test('failed legacy recovery preserves credentials and leaves manual sign-in usable', async () => {
  for (const code of [401, 503]) {
    const { context, page } = await coldContext()
    try {
      coldAuthStatus = code
      await page.goto(externalUrl()); await page.click('#launch')
      await page.waitForResponse(r => r.url().endsWith('/cold/api/auth/session'))
      assert.equal(await page.$eval('#submit', el => el.disabled), false)
      assert.equal((await context.cookies()).find(c => c.path === '/cold/').value, 'valid-cold-token')
      assert.equal(new URL(page.url()).pathname, '/cold/')
    } finally { coldAuthStatus = 200; await context.close() }
  }
})

test('legacy recovery redirect guard prevents a loop if the root still serves login', async () => {
  const { context, page } = await coldContext()
  try {
    coldAlwaysLogin = true; coldRequests.length = 0
    await page.goto(externalUrl()); await page.click('#launch')
    await page.waitForFunction(() => sessionStorage.getItem('foxwarm_cookie_recovery:/cold/') === '1')
    await new Promise(resolve => setTimeout(resolve, 600))
    assert.equal(coldRequests.filter(r => r.path === '/cold/api/auth/session').length, 1)
    assert.equal(await page.$eval('#submit', el => el.disabled), false)
  } finally { coldAlwaysLogin = false; await context.close() }
})

test('persistent browser profile keeps Lax login across process shutdown and external relaunch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'foxwarm-pwa-auth-'))
  let instance
  const launch = () => puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, userDataDir: dir, args: ['--no-sandbox'] })
  try {
    instance = await launch()
    let page = await instance.newPage()
    await page.goto(`${origin}/nested/login.html`)
    await page.type('#token', 'valid-cold-token'); await page.click('#submit')
    await page.waitForFunction(() => location.pathname === '/nested/')
    await instance.close(); instance = await launch()
    page = await instance.newPage()
    const requests = []
    page.on('request', request => { if (request.url() === `${origin}/nested/`) requests.push(request) })
    await page.goto(externalUrl())
    await page.evaluate(url => { const a = document.querySelector('#launch'); a.href = url }, `${origin}/nested/`)
    await page.click('#launch'); await page.waitForFunction(() => location.pathname === '/nested/')
    const cookie = (await instance.cookies()).find(c => c.name === 'foxwarm_token' && c.path === '/nested/')
    assert(cookie); assert.equal(cookie.sameSite, 'Lax'); assert.equal(cookie.session, false)
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), 'valid-cold-token')
    // The server's received headers are checked in the separate cross-site GET test.
    assert.equal(requests.length, 1)
  } finally { await instance?.close(); await rm(dir, { recursive: true, force: true }) }
})


test('Chinese sign-in follows the browser-local choice through the hosted token handoff', async () => {
  const { context, page } = await pageFor()
  try {
    await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
    await page.goto(`${origin}/nested/login.html`)
    assert.equal(await page.title(), '登录 · Foxwarm')
    // An empty submit shows the page's own message, not the browser's validation bubble.
    await page.click('#submit')
    const zh = await catalog('login', 'zh-CN')
    await page.waitForFunction(text => document.getElementById('error')?.textContent === text, {}, zh.text('login.enterToken'))
    assert.equal(await page.$eval('#loginForm', form => form.noValidate), true)
    assert.equal(await page.$eval('#token', input => input.getAttribute('aria-invalid')), 'true')
    assert.equal(await page.$eval('#tokenHint code', el => el.textContent), 'foxwarmctl link')
    await page.click('#reveal')
    assert.equal(await page.$eval('#reveal', button => button.getAttribute('aria-label')), '隐藏令牌')
    await page.type('#token', 'setup-test-token'); await page.click('#submit')
    await page.waitForSelector('#saveToken:not([hidden])')
    assert.equal(await page.$eval('#saveTitle', el => el.textContent), '保存你的访问令牌')
    assert.equal(await page.$eval('#issuedToken', el => el.value), 'returned-tenant-token')
  } finally { await context.close() }
})


test('published account sign-in puts provider buttons first and keeps the token form behind a secondary action', async () => {
  for (const [options, locale] of [[{}, 'en'], [{ width: 390, height: 844 }, 'en'], [{}, 'zh-CN'], [{ width: 390, height: 844 }, 'zh-CN']]) {
    const { context, page } = await pageFor(options)
    try {
      if (locale !== 'en') await page.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
      await page.goto(`${origin}/hosted/login.html`)
      await page.waitForFunction(() => document.body.dataset.methods === 'accounts')
      const links = await page.$$eval('.login-provider', items => items.map(link => link.href))
      assert.deepEqual(links.map(link => { const url = new URL(link); return [url.origin + url.pathname, Object.fromEntries(url.searchParams)] }), ['github', 'google'].map(provider =>
        ['https://cloud.example.test/signin', { provider, tenant: 'alpha', host: new URL(origin).host }]))
      assert.equal(await page.$eval('#loginForm', el => el.hidden), true)
      assert.equal(await page.$eval('#showToken', el => el.getAttribute('aria-expanded')), 'false')
      const geometry = await page.evaluate(() => [...document.querySelectorAll('.login-provider, #showToken')].every(el => { const r = el.getBoundingClientRect(); return r.height >= 44 && r.left >= 0 && r.right <= innerWidth }))
      assert.equal(geometry, true)
      await page.waitForFunction(() => document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).every(a => a.playState === 'finished'))
      await screenshot(page, `login-accounts-${options.width || 1200}-${locale}`)
      await page.click('#showToken')
      assert.equal(await page.$eval('#loginForm', el => el.hidden), false)
      assert.equal(await page.$eval('#token', el => document.activeElement === el), true)
      assert.equal(await page.$eval('#showToken', el => el.hidden), true)
      // The installer link and `foxwarmctl link` exist only on a self-hosted computer.
      assert.deepEqual(await page.$eval('#tokenHint', el => [el.hidden, el.textContent, el.getBoundingClientRect().height]), [true, '', 0])
      await screenshot(page, `login-accounts-token-${options.width || 1200}-${locale}`)
    } finally { await context.close() }
  }
})

test('a hosted tenant without account sign-in shows the token form without the self-hosted command hint', async () => {
  for (const locale of ['en', 'zh-CN']) {
    const { context, page } = await pageFor()
    try {
      await page.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
      await page.goto(`${origin}/token-only/login.html`)
      await page.waitForFunction(() => document.body.dataset.methods === 'token')
      assert.equal(await page.$eval('#loginForm', el => el.hidden), false)
      assert.equal(await page.$eval('#providers', el => el.hidden), true)
      assert.deepEqual(await page.$eval('#tokenHint', el => [el.hidden, el.textContent]), [true, ''])
      await page.waitForFunction(() => document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).every(a => a.playState === 'finished'))
      await screenshot(page, `login-hosted-token-only-${locale}`)
      // A language change re-renders the page and keeps the hint away.
      await page.evaluate(next => { localStorage.setItem('foxwarm_locale_v1', next); dispatchEvent(new StorageEvent('storage', { key: 'foxwarm_locale_v1' })) }, locale === 'en' ? 'zh-CN' : 'en')
      await page.waitForFunction(expected => document.documentElement.lang === expected, {}, locale === 'en' ? 'zh-CN' : 'en')
      assert.deepEqual(await page.$eval('#tokenHint', el => [el.hidden, el.textContent]), [true, ''])
    } finally { await context.close() }
  }
})

test('a Cloud space signs in with the Cloud brand theme, from the first paint once known, whatever theme the browser stored', async () => {
  const accent = page => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--foxwarm-color-accent').trim())
  for (const locale of ['en', 'zh-CN']) {
    const { context, page } = await pageFor()
    let release
    try {
      await page.evaluateOnNewDocument(value => {
        localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'light' }))
        localStorage.setItem('foxwarm_locale_v1', value)
      }, locale)
      // First visit: the browser's theme until the space answers that it is hosted.
      await page.goto(`${origin}/hosted/login.html`)
      await page.waitForFunction(() => document.body.dataset.methods === 'accounts')
      assert.equal(await accent(page), '#a94b1e')
      assert.equal(await page.$eval('meta[name="theme-color"]', meta => meta.content), '#f6f3ef')
      assert.equal(await page.$eval('h1', heading => heading.textContent), (await catalog('login', locale)).text('login.signInSpace'))
      assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_cloud_space_v1')), '1')
      // Later visits wear it before the answer arrives.
      hosted.methodsHeld = new Promise(resolve => { release = resolve })
      await page.goto(`${origin}/hosted/login.html`)
      assert.equal(await page.evaluate(() => document.body.dataset.methods), 'pending')
      assert.equal(await accent(page), '#a94b1e')
      release(); hosted.methodsHeld = null
      await page.waitForFunction(() => document.body.dataset.methods === 'accounts')
      await page.waitForFunction(() => document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).every(a => a.playState === 'finished'))
      await screenshot(page, `login-cloud-${locale}`)
    } finally { release?.(); hosted.methodsHeld = null; await context.close() }
  }
  // An arriving grant comes from the account origin, so it is a Cloud space from the start.
  let { context, page } = await pageFor()
  let release
  try {
    await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'light' })))
    hosted.held = new Promise(resolve => { release = resolve })
    await page.goto(`${origin}/hosted/login.html#grant=synthetic-grant`)
    await page.waitForFunction(() => !document.querySelector('#grantStatus').hidden)
    assert.equal(await accent(page), '#a94b1e')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_cloud_space_v1')), '1')
  } finally { release?.(); hosted.held = null; await context.close() }
  // A hosted space without account sign-in is a Cloud space too.
  ;({ context, page } = await pageFor())
  try {
    await page.goto(`${origin}/token-only/login.html`)
    await page.waitForFunction(() => document.body.dataset.methods === 'token')
    assert.equal(await accent(page), '#a94b1e')
    assert.equal(await page.$eval('h1', heading => heading.textContent), 'Sign in to your space')
  } finally { await context.close() }
  // A body cut off after the headers is no answer: the remembered Cloud look stays.
  for (const path of ['stalled', 'dropped']) {
    ;({ context, page } = await pageFor())
    try {
      await page.evaluateOnNewDocument(() => {
        localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'light' }))
        localStorage.setItem('foxwarm_cloud_space_v1', '1')
      })
      await page.goto(`${origin}/${path}/login.html`)
      await page.waitForFunction(() => document.body.dataset.methods === 'token', { timeout: 10000 })
      assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_cloud_space_v1')), '1', path)
      assert.equal(await accent(page), '#a94b1e', path)
      assert.equal(await page.$eval('h1', heading => heading.textContent), 'Sign in to your space', path)
      assert.deepEqual(await page.$eval('#tokenHint', el => [el.hidden, el.textContent]), [true, ''], path)
    } finally { await context.close() }
  }
  // A file-mode answer drops the remembered look and the browser's theme returns.
  ;({ context, page } = await pageFor())
  try {
    await page.evaluateOnNewDocument(() => {
      localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'light' }))
      if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('foxwarm_cloud_space_v1', '1') }
    })
    await page.goto(`${origin}/nested/login.html`)
    await page.waitForFunction(() => document.body.dataset.methods === 'token')
    assert.equal(await accent(page), '#3b82f6')
    assert.equal(await page.$eval('h1', heading => heading.textContent), 'Sign in')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_cloud_space_v1')), null)
  } finally { await context.close() }
})

test('a preview entry asks the account origin to return to the preview', async () => {
  const { context, page } = await pageFor()
  try {
    await page.goto(`${origin}/hosted/preview-enter?port=8080`)
    await page.waitForFunction(() => document.body.dataset.methods === 'accounts')
    const link = new URL(await page.$eval('#providerGithub', a => a.href))
    assert.equal(link.searchParams.get('return'), '/hosted/preview-enter?port=8080')
  } finally { await context.close() }
})

test('a sign-in grant is exchanged once, stored like token sign-in and removed from the address', async () => {
  const { context, page } = await pageFor()
  let release; hosted.held = new Promise(resolve => { release = resolve })
  try {
    hosted.grants.length = 0
    hosted.return = '/hosted/session?x=1'
    await page.goto(`${origin}/hosted/login.html#grant=synthetic-grant`)
    await page.waitForFunction(() => !document.querySelector('#grantStatus').hidden)
    assert.equal(new URL(page.url()).hash, '')
    assert.equal(await page.$eval('#providers', el => el.hidden), true)
    assert.equal(await page.$eval('#loginForm', el => el.hidden), true)
    await page.waitForFunction(() => document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).every(a => a.playState === 'finished'))
    await screenshot(page, 'login-accounts-grant-pending')
    release(); hosted.held = null
    await page.waitForFunction(() => location.pathname === '/hosted/session')
    assert.equal(new URL(page.url()).search, '?x=1')
    assert.deepEqual(hosted.grants, [{ grant: 'synthetic-grant' }])
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), 'fwlogin_synthetic')
    const cookie = (await context.cookies()).find(c => c.name === 'foxwarm_token')
    assert.deepEqual([cookie.value, cookie.path, cookie.sameSite, cookie.httpOnly], ['fwlogin_synthetic', '/hosted/', 'Lax', false])
    // Without a stored path the WebUI root follows; a foreign path is never followed.
    for (const value of ['', '//evil.example/x']) {
      hosted.return = value
      await page.goto(`${origin}/hosted/login.html#grant=again`)
      await page.waitForFunction(() => location.pathname === '/hosted/')
    }
  } finally { release(); hosted.held = null; hosted.return = undefined; await context.close() }
})

test('an expired or used grant says so and offers the providers again', async () => {
  for (const locale of ['en', 'zh-CN']) for (const width of [1200, 390]) {
    const { context, page } = await pageFor({ width, height: width < 701 ? 844 : 800 })
    try {
      await page.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
      hosted.grantStatus = 401
      await page.goto(`${origin}/hosted/login.html#grant=used-grant`)
      await page.waitForFunction(() => document.querySelector('#grantError').textContent !== '')
      assert.equal(await page.$eval('#grantError', el => el.textContent), (await catalog('login', locale)).text('login.grantExpired'))
      assert.equal(await page.$eval('#providers', el => el.hidden), false)
      assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_token')), null)
      await page.waitForFunction(() => document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).every(a => a.playState === 'finished'))
      await screenshot(page, `login-accounts-grant-expired-${width}-${locale}`)
    } finally { hosted.grantStatus = 200; await context.close() }
  }
})


test('the one-time access token stays the only thing on screen, whichever answer comes first', async () => {
  const visible = (page) => page.evaluate(() => ['#saveToken', '#providers', '#loginForm', '#showToken', '#grantStatus'].filter(selector => {
    const element = document.querySelector(selector)
    return !element.hidden && !element.closest('[hidden]') && element.getBoundingClientRect().height > 0
  }))
  // Typed in after the providers appeared.
  let { context, page } = await pageFor()
  try {
    await page.goto(`${origin}/hosted/login.html`)
    await page.waitForFunction(() => document.body.dataset.methods === 'accounts')
    await page.click('#showToken')
    await page.type('#token', 'setup-test-token'); await page.click('#submit')
    await page.waitForSelector('#saveToken:not([hidden])')
    assert.deepEqual(await visible(page), ['#saveToken'])
  } finally { await context.close() }
  // A #token= link redeemed before the methods answer arrives.
  let release; hosted.methodsHeld = new Promise(resolve => { release = resolve })
  ;({ context, page } = await pageFor())
  try {
    await page.goto(`${origin}/hosted/login.html#token=setup-test-token`)
    await page.waitForSelector('#saveToken:not([hidden])')
    release(); hosted.methodsHeld = null
    await page.waitForFunction(() => document.body.dataset.methods === 'accounts')
    assert.deepEqual(await visible(page), ['#saveToken'])
    assert.equal(await page.$eval('#issuedToken', el => el.value), 'returned-tenant-token')
  } finally { release(); hosted.methodsHeld = null; await context.close() }
})
