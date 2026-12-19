// Foxwarm Cloud accounts end to end, with real processes: PostgreSQL, the operator, a replica and
// `foxwarm accounts serve`. A local proxy terminates HTTPS for the public names (the account apex,
// the operator and the tenant) and plays GitHub, like the backend's AccountOAuthProvider fixture:
// it checks PKCE and the client secret, and the account service trusts its disposable certificate.
// The browser signs in on the account origin, applies, the operator approves in the console, and
// the space opens through a grant into the WebUI, where Setup › Members and sign-out run.
// Needs the hosted fixtures (FOXWARM_TEST_PG_PREFIX, FOXWARM_TEST_VERSITYGW), openssl, a Debug
// build of Main with the current WebUI, and Chromium.
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
testEnvironment.initializeTestEnvironment()
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { processEnvironment } from '../../../deploy/hosted/drills/env-process.mjs'
import { freePort } from '../../../deploy/hosted/drills/net.mjs'
import { until } from '../../../deploy/hosted/drills/util.mjs'
import { chooseManagementSection } from './mainHostFixture.mjs'
import { chooseSelectOption, readSelectOptions } from './selectDriver.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'
import { answerConfirm } from './confirmDialogDriver.mjs'

const repo = resolve(new URL('../../..', import.meta.url).pathname)
const build = join(repo, 'dotnet/Foxwarm/bin/Debug/net10.0')
const missing = !process.env.FOXWARM_TEST_PG_PREFIX || !process.env.FOXWARM_TEST_VERSITYGW ? 'Needs FOXWARM_TEST_PG_PREFIX and FOXWARM_TEST_VERSITYGW.' : false
// CI sets FOXWARM_HOSTED_ACCOUNTS_E2E_REQUIRED where the fixtures are provisioned: missing ones fail there.
if (missing && process.env.FOXWARM_HOSTED_ACCOUNTS_E2E_REQUIRED) throw new Error(missing)
const shots = screenshotDir(import.meta.url)
const APEX = 'cloud.example.test'
const TENANT = `alpha.${APEX}`
const OPS = `ops.${APEX}`
const accounts = await catalog('accounts'), members = await catalog('members'), login = await catalog('login'), operator = await catalog('operator')

/** The HTTPS front: a CONNECT proxy for the browser and the account service, ending TLS itself. */
async function publicFront(root, routes) {
  const names = [APEX, `*.${APEX}`, 'github.com', 'api.github.com']
  // A self-contained request configuration: the host's openssl.cnf may be absent.
  await writeFile(join(root, 'front.cnf'), ['[req]', 'distinguished_name = dn', 'x509_extensions = ext', 'prompt = no', '[dn]', 'CN = foxwarm-fixture', '[ext]',
    'subjectAltName = ' + names.map(name => 'DNS:' + name).join(','), ''].join('\n'))
  execFileSync('openssl', ['req', '-config', join(root, 'front.cnf'), '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', join(root, 'front.key'), '-out', join(root, 'front.pem')], { stdio: 'ignore', env: { ...process.env, OPENSSL_CONF: join(root, 'front.cnf') } })
  const challenges = new Map()
  const oauth = { tokens: [] }
  const body = async request => { let text = ''; for await (const chunk of request) text += chunk; return text }
  const json = (response, value) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
  const tls = createHttpsServer({ key: await readFile(join(root, 'front.key')), cert: await readFile(join(root, 'front.pem')) }, async (request, response) => {
    const host = (request.headers.host || '').split(':')[0]
    const url = new URL(request.url, `https://${host}`)
    if (host === 'github.com' && url.pathname === '/login/oauth/authorize') {
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      challenges.set('alice', url.searchParams.get('code_challenge'))
      const callback = new URL(url.searchParams.get('redirect_uri'))
      callback.searchParams.set('code', 'alice')
      callback.searchParams.set('state', url.searchParams.get('state'))
      response.writeHead(302, { location: callback.href }); response.end(); return
    }
    if (host === 'github.com' && url.pathname === '/login/oauth/access_token' && request.method === 'POST') {
      const form = new URLSearchParams(await body(request))
      assert.equal(form.get('client_secret'), 'client-secret')
      assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), challenges.get(form.get('code')))
      challenges.delete(form.get('code'))
      oauth.tokens.push(form.get('code'))
      return json(response, { access_token: form.get('code') })
    }
    if (host === 'api.github.com' && url.pathname === '/user') return json(response, { login: 'Alice', id: 123, name: 'Alice Example' })
    const target = routes(host)
    if (!target) { response.writeHead(502); response.end(); return }
    const upstream = httpRequest({ ...target, method: request.method, path: request.url, headers: request.headers }, reply => {
      response.writeHead(reply.statusCode, reply.rawHeaders)
      reply.pipe(response)
    })
    upstream.on('error', () => { response.writeHead(502); response.end() })
    request.pipe(upstream)
  })
  tls.on('upgrade', (request, socket, head) => {
    const target = routes((request.headers.host || '').split(':')[0])
    if (!target) return socket.destroy()
    const upstream = connect(target.port, target.host, () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`]
      for (let index = 0; index < request.rawHeaders.length; index += 2) lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`)
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  const proxy = createHttpServer()
  proxy.on('connect', (request, socket, head) => {
    const [host, port] = request.url.split(':')
    if (port !== '443' || !(host === APEX || host.endsWith('.' + APEX) || host === 'github.com' || host === 'api.github.com')) {
      // CONNECT handed us the raw socket. Chromium can reset a background connection
      // during the refusal, and no TLS server takes ownership on this path.
      socket.on('error', () => socket.destroy())
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) socket.unshift(head)
    tls.emit('connection', socket)
  })
  await new Promise(done => proxy.listen(0, '127.0.0.1', done))
  return { oauth, trust: join(root, 'front.pem'), url: `http://127.0.0.1:${proxy.address().port}`, close: () => { proxy.closeAllConnections?.(); proxy.close() } }
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

test('account origin, operator approval, grant sign-in and the WebUI with real processes', { skip: missing, timeout: 600_000 }, async () => {
  const root = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'fw-accounts-e2e-'))
  if (shots) await mkdir(shots, { recursive: true })
  const env = await processEnvironment({
    binary: join(build, 'Foxwarm'),
    tenantUrl: `https://{slug}.${APEX}`,
    operatorUrl: `https://${OPS}`,
    deploymentExtra: `accounts: {url: 'https://${APEX}'}`,
  })
  let browser, front, service
  try {
    await env.setup()
    env.enableAccounts()
    const accountsPort = await freePort('127.0.0.33')
    const routes = host => host === APEX ? { host: '127.0.0.33', port: accountsPort }
      : host === OPS ? { host: '127.0.0.32', port: Number(new URL(env.operatorAddress).port) }
        : host.endsWith('.' + APEX) ? { host: '127.0.0.1', port: Number(new URL(env.publicUrl).port) } : null
    front = await publicFront(root, routes)

    // The account service: its own database role, the provider secrets and the public front as egress.
    await writeFile(join(root, 'client-secret'), 'client-secret')
    const deployment = join(root, 'deployment-accounts.yaml')
    await writeFile(deployment, [
      'bot: {httpHost: 127.0.0.33}',
      `url: 'https://{slug}.${APEX}'`,
      `operator: {url: 'https://${OPS}'}`,
      'accounts:',
      `  url: 'https://${APEX}'`,
      `  port: ${accountsPort}`,
      `  github: {clientId: github-client, clientSecretFile: '${join(root, 'client-secret')}'}`,
      `  google: {clientId: google-client, clientSecretFile: '${join(root, 'client-secret')}'}`,
      '',
    ].join('\n'))
    const log = createWriteStream(join(env.root, 'logs', 'accounts.log'))
    service = spawn(join(build, 'Foxwarm'), ['accounts', 'serve'], {
      env: {
        PATH: process.env.PATH, DOTNET_ROOT: process.env.DOTNET_ROOT || '/opt/dotnet', HOME: join(root, 'home'),
        FOXWARM_MODE: 'hosted', FOXWARM_DATABASE_URL: env.accountsDatabaseUrl(), FOXWARM_DEPLOYMENT_CONFIG: deployment,
        FOXWARM_DATA_DIR: join(root, 'accounts'), SSL_CERT_FILE: front.trust, HTTPS_PROXY: front.url, https_proxy: front.url, NO_PROXY: '', no_proxy: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    service.stdout.pipe(log); service.stderr.pipe(log)
    await until(() => new Promise(done => httpRequest({ host: '127.0.0.33', port: accountsPort, path: '/api/me', headers: { host: APEX } }, reply => { reply.resume(); done(reply.statusCode === 401) }).on('error', () => done(false)).end()), 'the account service listens', 30000)
    await env.start('r1')
    const bearer = (await env.cli(['operator', 'token', 'create'])).stdout.trim()
    assert.match(bearer, /^fwop_/)

    browser = await puppeteer.launch({
      executablePath: process.env.FOXWARM_E2E_CHROMIUM || process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', `--proxy-server=${front.url}`, '--ignore-certificate-errors'], userDataDir: join(root, 'browser'),
    })
    const page = await browser.newPage()
    await page.setViewport({ width: 1280, height: 860 })
    // Screenshots show settled pages rather than the entry animation.
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const dialogs = []
    let cancelDialog = false
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void (cancelDialog ? dialog.dismiss() : dialog.accept()) })
    const view = name => page.waitForFunction(value => document.body.dataset.view === value, { timeout: 30000 }, name)

    // Account origin: sign in with GitHub, then apply for a space.
    await page.goto(`https://${APEX}/`)
    await view('signedOut')
    await Promise.all([page.waitForNavigation(), page.click('#providerGithub')])
    await view('apply')
    assert.equal(await page.$eval('#accountName', element => element.textContent), 'Alice Example')
    assert.equal(await page.$eval('#accountHandle', element => element.textContent), 'GitHub · Alice')
    await page.type('#slug', 'alpha')
    assert.equal(await page.$eval('#slugAddress', element => element.textContent), accounts.text('accounts.apply.address', { url: `https://${TENANT}` }))
    await page.type('#note', 'For the end-to-end check.')
    await page.click('#applySubmit')
    await view('pending')
    await shot(page, 'real-accounts-pending')

    // The operator approves in the console.
    const console = await browser.newPage()
    await console.setViewport({ width: 1280, height: 860 })
    console.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.accept() })
    await console.goto(`https://${OPS}/`)
    await console.type('#token', bearer)
    await console.click('#access button')
    await console.waitForSelector('#showApplications:not([hidden])')
    await console.click('#showApplications')
    await console.waitForSelector('#applicationRows [data-application] button.primary')
    await shot(console, 'real-operator-applications')
    await console.click('#applicationRows [data-application] button.primary')
    await console.waitForFunction(text => document.querySelector('#notice').textContent === text, { timeout: 30000 }, operator.text('operator.applications.approvedNotice', { slug: 'alpha' }))
    await console.close()

    // The space is listed; opening it signs in on the tenant through a grant.
    await page.reload()
    await view('spaces')
    await shot(page, 'real-accounts-spaces')
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click('.accounts-space')])
    await page.waitForFunction(host => location.host === host && location.pathname === '/', { timeout: 60000 }, TENANT)
    const loginCookie = async () => (await page.cookies(`https://${TENANT}/`)).find(cookie => cookie.name === 'foxwarm_token')
    const first = await loginCookie()
    assert.match(first.value, /^fwlogin_/)
    assert.equal(first.path, '/')
    const session = await page.evaluate(async () => (await fetch('./api/auth/session')).json())
    assert.equal(session.role, 'admin')
    assert.equal(typeof session.accountId, 'string')
    // The menus label the signed-in account from the session's profile.
    assert.equal(session.account.id, session.accountId)
    assert.equal(session.account.displayName, 'Alice Example')
    assert.deepEqual(session.account.identities.map(identity => [identity.provider, identity.value]), [['github', 'Alice']])

    // A model, so the WebUI opens its workbench, then the full mode.
    const models = { default: 'mock/wire', providers: { mock: { providerType: 'openai-responses', apiKey: 'synthetic', baseUrl: env.modelBaseUrl, models: ['wire'] } } }
    assert.equal(await page.evaluate(async yaml => (await fetch('./api/setup/models', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ yaml }) })).status, JSON.stringify(models)), 200)
    await page.reload()
    await waitForWebUiReady(page)
    await page.waitForSelector('[data-mode-choice]', { timeout: 30000 })
    await page.emulateTimezone('Asia/Shanghai')
    await page.click('[data-mode-option="full"]')
    await page.click('[data-mode-choice-continue]')
    await page.waitForSelector('[data-mode-choice]', { hidden: true })

    // First choice takes the browser zone once. A later device can change it explicitly.
    const spaceZone = () => page.evaluate(async () => (await (await fetch('./api/webui/settings')).json()).settings.timeZone)
    assert.equal(await spaceZone(), 'Asia/Shanghai')
    await page.emulateTimezone('America/New_York')
    await page.click('[data-global-ui-settings-split] button')
    await page.click('[data-open-appearance]')
    await chooseManagementSection(page, 'appearance')
    const zone = '#webui-time-zone'
    await page.waitForSelector(zone, { visible: true })
    assert.equal(await page.$eval(zone, field => field.value), 'Asia/Shanghai')
    // This device's zone leads the picker's list.
    await page.click(zone)
    const deviceZone = await page.waitForSelector('[data-select-list] [role="option"]')
    assert.equal(await deviceZone.evaluate(row => row.dataset.selectOption), 'America/New_York')
    await deviceZone.click()
    assert.equal(await page.$eval(zone, field => field.value), 'America/New_York')
    await page.click('[data-space-time-zone] button[type="submit"]')
    await page.waitForFunction(selector => document.querySelector(selector).form.querySelector('button[type="submit"]').disabled && !document.querySelector(selector).disabled, {}, zone)
    assert.equal(await spaceZone(), 'America/New_York')

    // A device in another zone edits the scheduler's wall time, including the DST fold.
    await page.emulateTimezone('Asia/Shanghai')
    const created = await page.evaluate(async () => (await fetch('./api/sessions/main/message', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/timer create --at 2099-01-01T09:00 Check the project digest' }),
    })).status)
    assert.equal(created, 200)
    await chooseManagementSection(page, 'timers')
    await page.waitForSelector('[data-system-timer-pause]', { visible: true })
    assert.deepEqual(await page.$eval('[data-system-summary="timers"] [data-time-zone]', el => [/New York/.test(el.textContent), el.title]), [true, 'America/New_York'])
    await page.click('[data-system-timer-pause] + button')
    await chooseSelectOption(page, '[data-system-timer-editor] [role="combobox"]', 'at')
    const time = '[data-system-timer-editor] input[type="datetime-local"]'
    assert.equal(await page.$eval(time, el => el.value), '2099-01-01T09:00')
    await page.$eval(time, el => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '2099-11-01T01:30')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.click('[data-system-timer-editor] button[type="submit"]')
    await page.waitForSelector('[data-system-timer-editor]', { hidden: true })
    const at = await page.evaluate(async () => (await (await fetch('./api/timers')).json()).timers[0].at)
    assert.equal(at, Date.parse('2099-11-01T01:30:00-04:00'))

    // Tenant runtimes can use outbound WeCom transports but cannot open a listener.
    await chooseManagementSection(page, 'channels')
    await page.waitForSelector('[data-channel-add]')
    await page.click('[data-channel-add]')
    await page.click('[data-channel-pick="wework"]')
    assert.deepEqual((await readSelectOptions(page, '#channel-method')).map(row => row.value), ['socket', 'hook'])
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-channel-dialog]', { hidden: true })

    // Management › Members: the signed-in account, an invitation, and the last member kept.
    await chooseManagementSection(page, 'members')
    await page.waitForSelector(`[data-member="${session.accountId}"] [data-member-you]`, { timeout: 30000 })
    await page.type('#setup-member-value', 'Dev')
    await page.click('[data-management-open-beside]')
    await page.waitForSelector('[data-management-center="detached"] [data-setup-members]')
    await page.evaluate(() => { location.hash = 'tab/manage:members' })
    await page.waitForFunction(() => decodeURIComponent(location.hash) === '#tab/manage:members')
    assert.equal(await page.$$eval('[data-setup-members]', panels => panels.length), 1)
    await page.click('[data-management-move-back]')
    await page.waitForSelector('[data-management-center="center"] [data-setup-members]')
    assert.equal(await page.$eval('#setup-member-value', input => input.value), 'Dev')
    await page.click('[data-setup-members] form button[type=submit]')
    await page.waitForSelector('[data-invite]')
    assert.match(await page.$eval('[data-invite]', element => element.textContent), /GitHub · dev/)
    const removeSelf = answerConfirm(page, true)
    await page.click(`[data-member="${session.accountId}"] button`)
    assert.equal(await removeSelf, members.text('members.removeSelfTitle'))
    await page.waitForFunction(text => document.querySelector('[data-setup-members] > section > [role=alert]')?.textContent === text, { timeout: 30000 }, members.text('members.error.lastMember'))
    await shot(page, 'real-setup-members')

    // Sign-out is offered in the mobile tools menu as well (shown here in Chinese).
    const sidebar = await catalog('sidebar', 'zh-CN')
    const mobile = await browser.newPage()
    await mobile.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await mobile.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    await mobile.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
    await mobile.goto(`https://${TENANT}/`)
    await waitForWebUiReady(mobile)
    await mobile.click('#mobile-tab-manage')
    await mobile.waitForSelector('[data-management-group="instance"] [data-management-nav="members"]')
    await mobile.click('[data-management-nav="members"]')
    await mobile.waitForSelector('[data-invite]')
    await shot(mobile, 'real-members-mobile-zh-CN')
    await mobile.click('#mobile-tab-sessions')
    await mobile.click(`[data-mobile-session-home] button[aria-label="${sidebar.text('sidebar.mobile.tools')}"]`)
    await mobile.waitForFunction(text => [...document.querySelectorAll('[role=menuitem]')].some(item => item.textContent.includes(text)), { timeout: 30000 }, sidebar.text('sidebar.settings.signOut'))
    await shot(mobile, 'real-sign-out-mobile-zh-CN')
    // A refused revocation keeps the browser signed in and says so in the app.
    await mobile.setRequestInterception(true)
    mobile.on('request', request => request.url().endsWith('/api/auth/signout') ? request.respond({ status: 503, contentType: 'application/json', body: '{}' }) : request.continue())
    const item = await mobile.waitForSelector('::-p-xpath(//*[@role="menuitem"][contains(., "' + sidebar.text('sidebar.settings.signOut') + '")])')
    await item.click()
    await mobile.waitForSelector('[data-mobile-tools-failure]', { timeout: 30000 })
    assert.equal(await mobile.$eval('[data-mobile-tools-failure] span', element => element.textContent), sidebar.text('sidebar.settings.signOutFailed'))
    assert.ok((await mobile.cookies(`https://${TENANT}/`)).some(cookie => cookie.name === 'foxwarm_token'), 'still signed in')
    await shot(mobile, 'real-sign-out-failed-mobile-zh-CN')
    await mobile.evaluate(() => localStorage.removeItem('foxwarm_locale_v1')) // The profile is shared.
    await mobile.close()

    // A cancelled discard must precede sign-out: the user can still save with this login.
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-models-view="yaml"]')
    await page.click('[data-models-view="yaml"]')
    const editor = '#setup-panel-models [role="textbox"]'
    await page.waitForSelector(editor, { visible: true })
    await page.focus(editor)
    await page.keyboard.sendCharacter('# local edits\n')
    await page.waitForSelector('[data-models-unsaved]')
    await page.click('[data-global-ui-settings-split] button[aria-haspopup]')
    await page.waitForSelector('[data-account-sign-out]')
    await shot(page, 'real-sign-out-desktop-en')
    const before = dialogs.length
    cancelDialog = true
    await page.click('[data-account-sign-out]')
    assert.equal(dialogs.length, before + 1)
    assert.equal(await page.evaluate(async () => (await fetch('./api/auth/session')).status), 200)
    assert.ok(await page.$('[data-models-unsaved]'))
    cancelDialog = false
    await Promise.all([page.waitForNavigation(), page.click('[data-account-sign-out]')])
    assert.equal(dialogs.length, before + 2, 'one discard prompt, no extra prompt on the redirect')
    await page.waitForFunction(() => document.body.dataset.methods === 'accounts', { timeout: 30000 })
    assert.equal(await loginCookie(), undefined)
    const revoked = await page.evaluate(async token => (await fetch('./api/auth/session', { headers: { authorization: 'Bearer ' + token }, credentials: 'omit' })).status, first.value)
    assert.equal(revoked, 401)
    assert.equal(await page.$eval('#providerGithub span', element => element.textContent), login.text('login.continueGithub'))
    await shot(page, 'real-login-providers')

    // The account session is still there: continuing with GitHub signs in again at once.
    await Promise.all([page.waitForNavigation(), page.click('#providerGithub')])
    await page.waitForFunction(host => location.host === host && location.pathname === '/', { timeout: 60000 }, TENANT)
    const second = await loginCookie()
    assert.match(second.value, /^fwlogin_/)
    assert.notEqual(second.value, first.value)
    assert.deepEqual(front.oauth.tokens, ['alice'], 'one provider round trip')

    // A space the account doesn't belong to.
    await page.goto(`https://${APEX}/signin?provider=github&tenant=nosuch`)
    await view('spaces')
    assert.equal(new URL(page.url()).search, '?error=not_a_member')
    assert.equal(await page.$eval('#notice', element => element.textContent), accounts.text('accounts.notMember'))
    await shot(page, 'real-accounts-not-a-member')
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    service?.kill('SIGKILL')
    front?.close()
    await env.teardown({ keep: !!process.env.FOXWARM_KEEP_E2E })
    await rm(root, { recursive: true, force: true })
  }
})
