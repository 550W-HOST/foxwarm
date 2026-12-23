// The Foxwarm Cloud account pages, built into dist/accounts, against a fixture of the account
// origin's API under the service's own CSP. The real account service, OAuth and grant exchange are
// exercised by hostedAccounts.e2e.mjs; this file covers every page state in both languages.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import puppeteer from 'puppeteer-core'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src https: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
const en = await catalog('accounts'), zh = await catalog('accounts', 'zh-CN')
const avatar = await readFile(new URL('../public/icon-192.png', import.meta.url))
const shots = screenshotDir(import.meta.url)

const account = { id: 'a1', displayName: 'Alice Example', avatarUrl: 'https://avatars.example.test/alice.png', identities: [{ provider: 'github', value: 'alice', emailVerified: false }] }
const tenantUrl = 'https://{slug}.cloud.example.test'
const states = {
  spaces: { account, tenantUrl, application: null, spaces: [
    { slug: 'alpha', state: 'active', role: 'admin', url: 'https://alpha.cloud.example.test/' },
    { slug: 'research-lab', state: 'suspended', role: 'admin', url: 'https://research-lab.cloud.example.test/' },
  ] },
  apply: { account, tenantUrl, application: null, spaces: [] },
  pending: { account, tenantUrl, spaces: [], application: { id: 'p1', slug: 'alpha', note: 'A shared space for our reading group.', state: 'pending', createdAt: '2026-12-13T09:30:00+00:00', decidedAt: null } },
  rejected: { account, tenantUrl, spaces: [], application: { id: 'p1', slug: 'beta', note: '', state: 'rejected', createdAt: '2026-12-12T09:30:00+00:00', decidedAt: '2026-12-13T08:00:00+00:00' } },
}

let browser, server, origin
const site = { me: null, status: 200, requests: [], applyReply: null, signoutStatus: 204 }
before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture')
    let body = ''
    for await (const chunk of req) body += chunk
    site.requests.push({ method: req.method, path: url.pathname + url.search, body, origin: req.headers.origin })
    const files = { '/': ['index.html', 'text/html'], '/accounts/accounts.js': ['accounts.js', 'text/javascript'], '/accounts/accounts.css': ['accounts.css', 'text/css'] }
    if (req.method === 'GET' && files[url.pathname]) {
      res.writeHead(200, { 'content-type': files[url.pathname][1], 'content-security-policy': CSP })
      res.end(await readFile(new URL(`../dist/accounts/${files[url.pathname][0]}`, import.meta.url)))
      return
    }
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(value === undefined ? '' : JSON.stringify(value)) }
    if (url.pathname === '/api/me') return site.status !== 200 ? json(site.status, { code: 'unavailable', error: 'unavailable' }) : site.me ? json(200, site.me) : json(401, { code: 'unauthorized', error: 'unauthorized' })
    if (url.pathname === '/api/signout' && req.method === 'POST') { if (site.signoutStatus === 204) site.me = null; return json(site.signoutStatus) }
    if (url.pathname === '/api/applications' && req.method === 'POST') {
      if (site.applyHeld) await site.applyHeld
      const [status, reply, next] = site.applyReply
      if (next) site.me = next
      return json(status, reply)
    }
    if (url.pathname === '/signin' || url.pathname.startsWith('/api/spaces/')) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('left'); return }
    res.writeHead(404); res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); server?.closeAllConnections?.(); await new Promise(resolve => server?.close(resolve)) })

async function open({ path = '/', locale, mobile = false, dark = false } = {}) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 800 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }])
  if (locale) await page.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
  const violations = []
  await page.evaluateOnNewDocument(() => document.addEventListener('securitypolicyviolation', event => { (window.__violations ||= []).push(event.violatedDirective + ' ' + event.blockedURI) }))
  page.on('pageerror', error => violations.push('pageerror ' + error.message))
  await page.setRequestInterception(true)
  page.on('request', request => {
    if (request.url().startsWith('https://avatars.example.test/')) request.respond({ status: 200, contentType: 'image/png', body: avatar })
    else request.continue()
  })
  await page.goto(origin + path)
  await page.waitForFunction(() => document.body.dataset.view !== 'loading')
  const done = async () => {
    const reported = await page.evaluate(() => window.__violations || []).catch(() => [])
    await context.close()
    assert.deepEqual([...violations, ...reported], [], 'no CSP violations or page errors')
  }
  return { page, done }
}
const textOf = (page, selector) => page.$eval(selector, element => element.textContent)
const visible = (page, selector) => page.$eval(selector, element => !element.closest('[hidden]') && element.getBoundingClientRect().height > 0)
async function shot(page, name) {
  if (!shots) return
  await page.waitForFunction(() => [...document.images].every(image => image.complete))
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true })
}

test('every state renders in both languages on desktop and mobile without CSP violations', async () => {
  const cases = [
    ['signed-out', null, '/'],
    ['spaces', states.spaces, '/'],
    ['apply', states.apply, '/'],
    ['pending', states.pending, '/'],
    ['rejected', states.rejected, '/'],
    ['not-a-member', states.spaces, '/?error=not_a_member'],
    ['connection-failed', states.spaces, '/?error=connection_failed'],
    ['failed', 'failed', '/'],
  ]
  for (const [name, me, path] of cases)
    for (const [locale, messages] of [['en', en], ['zh-CN', zh]])
      for (const mobile of [false, true]) {
        site.me = me === 'failed' ? states.spaces : me
        site.status = me === 'failed' ? 503 : 200
        const { page, done } = await open({ path, locale, mobile })
        try {
          assert.equal(await page.evaluate(() => document.documentElement.lang), locale)
          const title = { 'signed-out': 'accounts.landing.title', spaces: 'accounts.spaces.title', apply: 'accounts.apply.title', pending: 'accounts.pending.title', rejected: 'accounts.apply.title', 'not-a-member': 'accounts.spaces.title', 'connection-failed': 'accounts.spaces.title', failed: 'accounts.title' }[name]
          assert.equal(await textOf(page, 'h1'), messages.text(title))
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow')
          if (name === 'apply') {
            await page.type('#slug', 'reading-group')
            assert.equal(await textOf(page, '#slugAddress'), messages.text('accounts.apply.address', { url: 'https://reading-group.cloud.example.test' }))
          }
          if (name === 'rejected') assert.equal(await textOf(page, '#notice'), messages.text('accounts.rejected', { url: 'https://beta.cloud.example.test' }))
          if (name === 'not-a-member') assert.equal(await textOf(page, '#notice'), messages.text('accounts.notMember'))
          if (name === 'connection-failed') assert.equal(await textOf(page, '#notice'), messages.text('accounts.connectionFailed'))
          if (name === 'failed') assert.equal(await textOf(page, '#notice'), messages.text('accounts.loadFailed'))
          if (name === 'apply') {
            await page.$eval('#slug', input => { input.value = '' })
            await page.type('#slug', 'admin')
            site.applyReply = [400, { code: 'reserved_slug', error: 'reserved_slug' }]
            await page.click('#applySubmit')
            await page.waitForFunction(text => document.querySelector('#applyError').textContent === text, {}, messages.text('accounts.error.reservedSlug'))
            await shot(page, `accounts-apply-error-${mobile ? 'mobile' : 'desktop'}-${locale}`)
            await page.$eval('#slug', input => { input.value = '' })
            await page.type('#slug', 'reading-group')
          }
          await shot(page, `accounts-${name}-${mobile ? 'mobile' : 'desktop'}-${locale}`)
        } finally { site.status = 200; await done() }
      }
})

test('Cloudflare handoff asks a signed-out administrator to return to the space after signing in', async () => {
  site.me = null
  const { page, done } = await open({ path: '/?error=connection_signin_required', locale: 'en' })
  try {
    assert.equal(await textOf(page, '#notice'), en.text('accounts.connectionSignIn'))
    assert.equal(await visible(page, '#providerGithub'), true)
  } finally { await done() }
})

test('signed out offers both providers; spaces open through the grant route', async () => {
  site.me = null
  let { page, done } = await open()
  try {
    assert.equal(await visible(page, '#providerGithub'), true)
    assert.equal(await page.$eval('#providerGithub', link => link.getAttribute('href')), '/signin?provider=github')
    assert.equal(await page.$eval('#providerGoogle', link => link.getAttribute('href')), '/signin?provider=google')
    assert.equal(await visible(page, '#account'), false)
    // It explains before asking: the examples and the Beta terms come before the providers, and both
    // providers are in the first desktop screen. The footer links may fall below it with wider fonts.
    for (const selector of ['#eyebrow', '.accounts-examples', '.accounts-terms', '#signinNeed', '#signinWhy', '#links']) assert.equal(await visible(page, selector), true, selector)
    // Before either button, it says an existing account is needed.
    assert.equal(await textOf(page, '#signinNeed'), en.text('accounts.signIn.existing'))
    assert.equal(await page.evaluate(() => !!(document.querySelector('#signinNeed').compareDocumentPosition(document.querySelector('#providerGithub')) & Node.DOCUMENT_POSITION_FOLLOWING)), true)
    assert.equal(await page.$$eval('.accounts-examples li', items => items.length), 3)
    assert.equal(await page.evaluate(() => !!(document.querySelector('.accounts-terms').compareDocumentPosition(document.querySelector('#signin')) & Node.DOCUMENT_POSITION_FOLLOWING)), true)
    assert.deepEqual(await page.$$eval('#links a', links => links.map(link => link.href)), ['https://foxwarm.net/docs/cloud/', 'https://foxwarm.net/'])
    assert.deepEqual(await page.$$eval('#signin .login-provider', links => links.map(link => { const box = link.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight })), [true, true], 'providers in the first desktop screen')
  } finally { await done() }
  ;({ page, done } = await open({ locale: 'zh-CN' }))
  try {
    assert.deepEqual(await page.$$eval('#links a', links => links.map(link => link.href)), ['https://foxwarm.net/zh/docs/cloud/', 'https://foxwarm.net/zh/'])
    assert.equal(await textOf(page, '#signinNeed'), zh.text('accounts.signIn.existing'))
  } finally { await done() }
  site.me = states.spaces
  ;({ page, done } = await open())
  try {
    assert.equal(await textOf(page, '#accountName'), 'Alice Example')
    assert.equal(await textOf(page, '#accountHandle'), 'GitHub · alice')
    for (const selector of ['#eyebrow', '#intro', '#links']) assert.equal(await visible(page, selector), false, selector)
    assert.deepEqual(await page.$$eval('.accounts-space', links => links.map(link => link.getAttribute('href'))), ['/api/spaces/alpha/enter', '/api/spaces/research-lab/enter'])
    assert.equal(await page.$$eval('.accounts-badge', badges => badges.map(badge => badge.textContent).join()), en.text('accounts.state.suspended'))
    await Promise.all([page.waitForNavigation(), page.click('.accounts-space')])
    assert.equal(new URL(page.url()).pathname, '/api/spaces/alpha/enter')
  } finally { await done() }
})

test('the application form validates, shows refusals as product copy and ends pending', async () => {
  site.me = structuredClone(states.apply)
  const { page, done } = await open()
  try {
    await page.type('#slug', 'Bad_Name')
    await page.click('#applySubmit')
    assert.equal(await textOf(page, '#applyError'), en.text('accounts.error.invalidSlug'))
    assert.equal(await page.$eval('#slug', input => input.getAttribute('aria-invalid')), 'true')
    for (const [code, key] of [['reserved_slug', 'accounts.error.reservedSlug'], ['slug_taken', 'accounts.error.slugTaken'], ['rate_limited', 'accounts.error.rateLimited'], ['unavailable', 'accounts.error.submitFailed']]) {
      await page.$eval('#slug', input => { input.value = '' })
      await page.type('#slug', 'admin')
      site.applyReply = [code === 'unavailable' ? 503 : code === 'rate_limited' ? 429 : code === 'slug_taken' ? 409 : 400, { code, error: code }]
      await page.click('#applySubmit')
      await page.waitForFunction(text => document.querySelector('#applyError').textContent === text, {}, en.text(key))
    }
    await page.$eval('#slug', input => { input.value = '' })
    await page.type('#slug', 'reading-group')
    await page.type('#note', 'For our reading group.')
    site.applyReply = [201, { id: 'p2', state: 'pending' }, { ...states.apply, application: { id: 'p2', slug: 'reading-group', note: 'For our reading group.', state: 'pending', createdAt: '2026-12-13T10:00:00+00:00' } }]
    const start = site.requests.length
    await page.click('#applySubmit')
    await page.waitForFunction(() => document.body.dataset.view === 'pending')
    const post = site.requests.slice(start).find(request => request.path === '/api/applications')
    assert.deepEqual(JSON.parse(post.body), { slug: 'reading-group', note: 'For our reading group.' })
    assert.equal(post.origin, origin)
    assert.equal(await textOf(page, '#pendingAddress'), 'https://reading-group.cloud.example.test')
  } finally { await done() }
})

test('sign out ends the account session and drops the not-a-member notice', async () => {
  site.me = structuredClone(states.spaces)
  const { page, done } = await open({ path: '/?error=not_a_member' })
  try {
    site.signoutStatus = 503
    await page.click('#signout')
    await page.waitForFunction(text => document.querySelector('#notice .accounts-notice-line')?.textContent === text, {}, en.text('accounts.error.signOutFailed'))
    assert.equal(await page.evaluate(() => document.body.dataset.view), 'spaces')
    site.signoutStatus = 204
    await page.click('#signout')
    await page.waitForFunction(() => document.body.dataset.view === 'signedOut')
    assert.equal(new URL(page.url()).search, '')
    assert.equal(await textOf(page, '#notice'), '')
    assert.equal(await visible(page, '#account'), false)
  } finally { site.signoutStatus = 204; await done() }
})

test('a load failure offers retry, and the language switches live', async () => {
  site.me = states.spaces
  site.status = 503
  const { page, done } = await open()
  try {
    assert.equal(await textOf(page, '#notice'), en.text('accounts.loadFailed'))
    site.status = 200
    await page.click('#retry')
    await page.waitForFunction(() => document.body.dataset.view === 'spaces')
    await page.select('#language', 'zh-CN')
    assert.equal(await textOf(page, 'h1'), zh.text('accounts.spaces.title'))
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_locale_v1')), 'zh-CN')
    await page.select('#language', 'auto')
    assert.equal(await textOf(page, 'h1'), en.text('accounts.spaces.title'))
  } finally { site.status = 200; await done() }
})

test('the pages wear the Foxwarm brand theme in light and dark, whatever theme the browser stored', async () => {
  for (const [name, me] of [['signed-out', null], ['spaces', states.spaces], ['apply', states.apply]])
    for (const [locale, messages] of [['en', en], ['zh-CN', zh]]) {
      site.me = me
      const { page, done } = await open({ locale, dark: true })
      try {
        assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--foxwarm-color-accent').trim()), '#e9a56d')
        assert.equal(await textOf(page, 'h1'), messages.text({ 'signed-out': 'accounts.landing.title', spaces: 'accounts.spaces.title', apply: 'accounts.apply.title' }[name]))
        await shot(page, `accounts-${name}-dark-${locale}`)
      } finally { await done() }
    }
  site.me = null
  const context = await browser.createBrowserContext()
  try {
    const page = await context.newPage()
    await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'default', lightThemeId: 'default', darkThemeId: 'default', colorMode: 'light' })))
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
    await page.goto(origin + '/')
    await page.waitForFunction(() => document.body.dataset.view === 'signedOut')
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--foxwarm-color-accent').trim()), '#b85324')
    assert.equal(await page.$eval('meta[name="theme-color"]', meta => meta.content), '#f6f3ef')
  } finally { await context.close() }
})

test('a rejected application and the not-a-member hint show together; sign-out waits for an application', async () => {
  site.me = structuredClone(states.rejected)
  const { page, done } = await open({ path: '/?error=not_a_member' })
  try {
    assert.deepEqual(await page.$$eval('#notice .accounts-notice-line', lines => lines.map(line => line.textContent)),
      [en.text('accounts.notMember'), en.text('accounts.rejected', { url: 'https://beta.cloud.example.test' })])
    await shot(page, 'accounts-rejected-not-a-member-desktop-en')
    let release; site.applyHeld = new Promise(resolve => { release = resolve })
    site.applyReply = [201, { id: 'p3', state: 'pending' }, { ...states.rejected, application: { ...states.rejected.application, id: 'p3', state: 'pending' } }]
    await page.click('#applySubmit')
    await page.waitForFunction(() => document.querySelector('#signout').disabled)
    const before = site.requests.length
    await page.click('#signout').catch(() => {})
    release(); site.applyHeld = null
    await page.waitForFunction(() => document.body.dataset.view === 'pending')
    assert.equal(site.requests.slice(before).some(request => request.path === '/api/signout'), false)
    assert.equal(await page.$eval('#signout', button => button.disabled), false)
  } finally { site.applyHeld = null; await done() }
})
