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
import { chooseSelectOption, closeMultiSelect, readSelectOptions, toggleMultiSelectOption } from './selectDriver.mjs'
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
  const names = [APEX, `*.${APEX}`, 'github.com', 'api.github.com', 'dash.cloudflare.com']
  // A self-contained request configuration: the host's openssl.cnf may be absent.
  await writeFile(join(root, 'front.cnf'), ['[req]', 'distinguished_name = dn', 'x509_extensions = ext', 'prompt = no', '[dn]', 'CN = foxwarm-fixture', '[ext]',
    'subjectAltName = ' + names.map(name => 'DNS:' + name).join(','), ''].join('\n'))
  execFileSync('openssl', ['req', '-config', join(root, 'front.cnf'), '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', join(root, 'front.key'), '-out', join(root, 'front.pem')], { stdio: 'ignore', env: { ...process.env, OPENSSL_CONF: join(root, 'front.cnf') } })
  const challenges = new Map()
  const oauth = { tokens: [], user: 'alice' }
  const body = async request => { let text = ''; for await (const chunk of request) text += chunk; return text }
  const json = (response, value) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
  const tls = createHttpsServer({ key: await readFile(join(root, 'front.key')), cert: await readFile(join(root, 'front.pem')) }, async (request, response) => {
    const host = (request.headers.host || '').split(':')[0]
    const url = new URL(request.url, `https://${host}`)
    if (host === 'github.com' && url.pathname === '/login/oauth/authorize') {
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      challenges.set(oauth.user, url.searchParams.get('code_challenge'))
      const callback = new URL(url.searchParams.get('redirect_uri'))
      callback.searchParams.set('code', oauth.user)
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
    if (host === 'api.github.com' && url.pathname === '/user') {
      const token = request.headers.authorization
      if (token?.endsWith(' david')) return json(response, { login: 'David', id: 456, name: 'David Chen' })
      if (token?.endsWith(' robin')) return json(response, { login: 'Robin', id: 789, name: 'Robin Smith' })
      return json(response, { login: 'Alice', id: 123, name: 'Alice Example' })
    }
    // Cloudflare's consent page, always cancelled: the token endpoint is fixed, so only this half runs here.
    if (host === 'dash.cloudflare.com' && url.pathname === '/oauth2/auth') {
      const callback = new URL(url.searchParams.get('redirect_uri'))
      callback.searchParams.set('error', 'access_denied')
      callback.searchParams.set('state', url.searchParams.get('state'))
      response.writeHead(302, { location: callback.href }); response.end(); return
    }
    const target = routes(host)
    if (!target) { response.writeHead(502); response.end(); return }
    const upstream = httpRequest({ ...target, method: request.method, path: request.url, headers: request.headers }, reply => {
      response.writeHead(reply.statusCode, reply.rawHeaders)
      reply.on('aborted', () => response.destroy()) // Propagate the owner's SSE revocation.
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
    if (port !== '443' || !(host === APEX || host.endsWith('.' + APEX) || ['github.com', 'api.github.com', 'dash.cloudflare.com'].includes(host))) {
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
  if (shots) await page.screenshot({ captureBeyondViewport: false, path: join(shots, `${name}.png`) })
}

async function shareWithGuest(browser, front, admin, adminId) {
  const send = async (page, text) => {
    assert.equal(await page.evaluate(async text => (await fetch('./api/sessions/review/message', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
    })).status, text), 202)
  }
  const openOptions = async (page, id, locale) => {
    const menu = await catalog('sessionMenu', locale)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    const trigger = await page.waitForSelector(`[data-chat-session-id="${id}"] button[aria-label="${menu.text('sessionMenu.open')}"]`, { visible: true })
    // Click in the page: a relayout while the Chat loads after a reload moves the button between
    // Puppeteer's coordinate lookup and the click.
    await trigger.evaluate(element => element.click())
    await page.waitForSelector('[data-session-action="share"]', { visible: true })
  }
  const openShare = async page => {
    const share = await page.waitForSelector('[data-session-action="share"]', { visible: true })
    await share.evaluate(element => element.click())
    await page.waitForSelector('[data-member-dialog="share"] #member-recipient')
  }
  const saved = async page => {
    await page.click('[data-form-dialog-submit]')
    await page.waitForSelector('[data-member-dialog]', { hidden: true })
  }
  const history = page => page.evaluate(async () => (await (await fetch('./api/sessions/review/history')).json()).messages)
  const variant = async (context, locale, mobile) => {
    const page = await context.newPage()
    await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1440, height: 900 })
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: mobile ? 'dark' : 'light' }])
    await page.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
    await page.goto(`https://${TENANT}/`)
    await waitForWebUiReady(page)
    return page
  }
  for (const sessionId of ['review', 'brief']) {
    assert.equal(await admin.evaluate(async sessionId => (await fetch('./api/sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'main', sessionId }),
    })).status, sessionId), 200)
  }
  await send(admin, 'Could you review the launch notes?')
  await openOptions(admin, 'review', 'en')
  // Share stays in the panel when the view switch moves there from the header.
  const panelViews = '[data-session-ui-settings-menu] [data-session-ui-timeline-view]'
  assert.equal(await admin.$eval(panelViews, el => el.checkVisibility()), false)
  const wide = admin.viewport()
  await admin.setViewport({ width: 800, height: wide.height })
  await admin.waitForSelector(panelViews, { visible: true })
  await openShare(admin)
  await admin.setViewport(wide)
  await admin.type('#setup-member-value', 'David')
  await saved(admin)
  front.oauth.user = 'david'
  const context = await browser.createBrowserContext()
  const guest = await context.newPage()
  await guest.goto(`https://${TENANT}/`)
  await (await guest.waitForSelector('#providerGithub', { visible: true })).click()
  await guest.waitForSelector('[data-webui-role="webui"] [data-chat-session-id="review"]')
  front.oauth.user = 'alice'
  const auth = await guest.evaluate(async () => (await fetch('./api/auth/session')).json())
  assert.equal(auth.role, 'guest')
  assert.deepEqual(auth.sessionIds, ['review'])
  const access = await guest.evaluate(async () => {
    const upload = async id => {
      const form = new FormData()
      form.set('sessionId', id)
      form.set('file', new Blob(['notes']), 'notes.txt')
      return (await fetch(`./api/upload?sessionId=${id}`, { method: 'POST', body: form })).status
    }
    const refused = await new Promise((resolve, reject) => {
      const socket = new WebSocket('./api/webui/stream')
      socket.onopen = () => socket.send(JSON.stringify({ type: 'set-subscriptions', revision: 1, sessionListActive: false, sessionListIds: [], sessionIds: ['brief'] }))
      socket.onmessage = event => {
        if (JSON.parse(event.data).type === 'subscriptions-applied') reject(new Error('Accepted an unshared session'))
      }
      socket.onclose = event => resolve(event.code)
      socket.onerror = () => reject(new Error('WebSocket failed before the scope check'))
    })
    return [await upload('review'), await upload('brief'), refused]
  })
  assert.deepEqual(access, [200, 403, 1008])
  await guest.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('Could you review the launch notes?'))
  assert.equal(await guest.$('[data-user-message-source]'), null, 'one author needs no byline')
  await send(guest, 'I’ll check the release date and the screenshots.')
  const names = () => [...document.querySelectorAll('[data-user-message-source]')].map(el => el.textContent)
  await guest.waitForFunction(() => document.querySelectorAll('[data-user-message-source]').length === 2)
  assert.deepEqual(await guest.evaluate(names), ['Alice Example', 'David Chen'])
  assert.equal(await guest.$eval('[data-signed-in-guest]', el => el.textContent), 'David Chen')
  // A message being sent shows its byline before history holds it.
  const shared = await until(async () => {
    const rows = (await history(guest)).filter(row => row.__meta?.author)
    return rows.length === 2 && rows
  }, 'history holds both authors’ messages')
  assert.ok(shared.every(row => !row.__meta.sender))
  assert.ok(!JSON.stringify(shared).includes(adminId))
  assert.ok(shared[1].parts.some(part => part.system?.includes('sender="David Chen"')))
  const audit = (await history(admin)).filter(row => row.__meta?.author)
  assert.deepEqual(audit.map(row => row.__meta.sender.accountId), [adminId, auth.accountId])
  if (shots) {
    for (const locale of ['en', 'zh-CN']) for (const mobile of [false, true]) {
      const name = `${mobile ? 'mobile' : 'desktop'}-${locale}`
      const reader = await variant(context, locale, mobile)
      await reader.waitForFunction(() => document.querySelectorAll('[data-user-message-source]').length === 2)
      await shot(reader, `guest-${name}`)
      await reader.close()
      const owner = await variant(admin.browserContext(), locale, mobile)
      await openOptions(owner, 'brief', locale)
      const chat = await catalog('chat', locale)
      await owner.waitForSelector('[data-session-list-loading]', { hidden: true })
      await owner.waitForFunction(text => !document.body.innerText.includes(text), {}, chat.text('chat.history.loading'))
      await shot(owner, `share-entry-${name}`)
      await openShare(owner)
      await owner.type('#setup-member-value', 'Carol')
      await shot(owner, `share-${name}`)
      await owner.click('#member-recipient')
      await (await owner.waitForSelector(`[data-select-option="${auth.accountId}"]`, { visible: true })).click()
      await owner.waitForSelector('#setup-member-value', { hidden: true })
      await shot(owner, `share-existing-${name}`)
      await owner.close()
    }
    await admin.evaluate(() => localStorage.removeItem('foxwarm_locale_v1'))
    await admin.reload()
    await waitForWebUiReady(admin)
  }
  await openOptions(admin, 'brief', 'en')
  await openShare(admin)
  await admin.type('#setup-member-value', 'DAVID')
  await admin.click('[data-form-dialog-submit]')
  await admin.waitForFunction(message => document.querySelector('[data-member-dialog] [role=alert]')?.textContent === message, {}, members.text('members.error.alreadyMember'))
  await chooseSelectOption(admin, '#member-recipient', auth.accountId)
  await guest.evaluate(async () => {
    const reader = (await fetch('./api/sessions/review/stream')).body.getReader()
    let initial = ''
    while (!initial.includes('session-state')) {
      const { done, value } = await reader.read()
      if (done) throw new Error('Missing initial SSE state')
      initial += new TextDecoder().decode(value)
    }
    window.streamClosed = false
    void (async () => {
      try { while (!(await reader.read()).done) {} } catch {} finally { window.streamClosed = true }
    })()
  })
  await saved(admin)
  await guest.waitForFunction(() => window.streamClosed, { timeout: 10000 })
  const current = () => guest.evaluate(async () => (await fetch('./api/auth/session')).json())
  assert.deepEqual((await current()).sessionIds, ['review', 'brief'])
  await guest.waitForSelector('[data-webui-role] button[role=combobox]')
  await chooseSelectOption(guest, '[data-webui-role] button[role=combobox]', 'brief')
  await guest.waitForSelector('[data-chat-session-id="brief"]')
  const result = await admin.evaluate(async () => (await fetch('./api/setup/members')).json())
  assert.deepEqual(result.members.find(row => row.account.id === auth.accountId).sessions, ['review', 'brief'])
  const editAccess = async (role, sessions = []) => {
    const status = await admin.evaluate(async (id, role, sessions) => (await fetch(`./api/setup/members/${id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, sessions }),
    })).status, auth.accountId, role, sessions)
    assert.equal(status, 204)
  }
  await editAccess('guest', ['review'])
  await guest.waitForSelector('[data-chat-session-id="review"]')
  assert.equal(await guest.$('[data-webui-role] button[role=combobox]'), null)
  await editAccess('admin')
  await guest.waitForSelector('[data-webui-role]', { hidden: true })
  assert.equal((await current()).role, 'admin')
  await editAccess('guest', ['brief'])
  await guest.waitForSelector('[data-webui-role] [data-chat-session-id="brief"]')
  assert.deepEqual((await current()).sessionIds, ['brief'])
  assert.equal(await guest.evaluate(() => window.streamClosed), true, 'the original page stayed signed in')
  assert.equal(await guest.$$eval('[data-other-author]', rows => rows.length), 0)
  await exerciseMembers(admin, guest, auth.accountId, context, variant, front)
  await context.close()
}

async function exerciseMembers(admin, guest, id, context, variant, front) {
  const api = async (page, path, method = 'GET', body) => {
    const reply = await page.evaluate(async (path, method, body) => {
      const response = await fetch(`./api/${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json().catch(() => null) }
    }, path, method, body)
    assert.ok(reply.status < 300, `${path}: ${JSON.stringify(reply)}`)
    return reply.body
  }
  const patch = change => api(admin, `setup/members/${id}`, 'PATCH', change)
  const member = async () => (await api(admin, 'setup/members')).members.find(row => row.account.id === id)
  await api(admin, 'agents', 'POST', { agentId: 'studio', displayName: 'Design Studio' })
  await api(admin, 'agents', 'POST', { agentId: 'assistant-base' })
  await api(admin, 'agents/assistant-base', 'PUT', { inheritable: true })
  await api(admin, 'sessions', 'POST', { agentId: 'studio', sessionId: 'roadmap' })
  await api(admin, 'sessions/studio%2Froadmap/name', 'POST', { name: 'Design roadmap' })
  // A missing template is a recoverable failure, and shared work remains available.
  await patch({ role: 'member', agents: ['studio'], sessions: ['review'], personalAssistant: true })
  await guest.waitForFunction(() => !!window.foxwarmTest && !document.querySelector('[data-webui-role]'))
  await waitForWebUiReady(guest)
  assert.deepEqual((await api(guest, 'auth/session')).agents, ['studio'])
  assert.equal((await member()).provisionError, 'invalid_template')
  await api(admin, 'setup/members/template', 'PUT', { template: 'assistant-base' })
  const refreshed = guest.waitForNavigation()
  await Promise.all([1, 2].map(() => api(admin, `setup/members/${id}/assistant`, 'POST')))
  await refreshed
  await waitForWebUiReady(guest)
  const ready = await member()
  assert.equal(ready.provisionError, null, JSON.stringify(ready))
  assert.equal(ready.personalAgent, 'david-chen-assistant')
  assert.deepEqual(ready.agents, [ready.personalAgent, 'studio'])
  const personal = (await api(admin, 'agents')).agents.filter(agent => agent.inherit === 'assistant-base')
  assert.equal(personal.length, 1); assert.equal(personal[0].displayName, "David Chen's assistant")
  const topic = await api(guest, 'sessions', 'POST', { agentId: ready.personalAgent })
  await api(guest, `sessions/${encodeURIComponent(topic.sessionId)}/name`, 'POST', { name: 'Weekly plan' })
  await api(admin, 'sessions/review/name', 'POST', { name: 'Launch notes' })
  const reader = await variant(context, 'en', false)
  const refused = []
  reader.on('response', response => { if (response.status() === 403) refused.push(response.url()) })
  await reader.evaluate(() => window.foxwarmTest.switchToSession('studio/roadmap'))
  await reader.waitForSelector('[data-chat-session-id="studio/roadmap"] .foxwarm-model-selector-trigger', { visible: true })
  await reader.evaluate(() => window.foxwarmTest.switchToSession('review'))
  await reader.waitForSelector('[data-chat-session-id="review"] [data-other-author]', { visible: true })
  assert.equal(await reader.$('[data-chat-session-id="review"] .foxwarm-model-selector-trigger'), null)
  assert.deepEqual(await reader.$$eval('[data-other-author]', items => items.map(item => item.textContent.trim())), ['Could you review the launch notes?'])
  await reader.close()
  if (shots) {
    await api(admin, 'setup/members/invites', 'POST', { provider: 'github', value: 'Robin', role: 'guest', sessions: ['studio/roadmap'] })
    front.oauth.user = 'robin'
    const observer = await admin.browser().createBrowserContext()
    const robin = await observer.newPage()
    await robin.goto(`https://${TENANT}/`)
    await (await robin.waitForSelector('#providerGithub', { visible: true })).click()
    await robin.waitForSelector('[data-webui-role] [data-chat-session-id="studio/roadmap"]')
    await observer.close()
    front.oauth.user = 'alice'
    for (const locale of ['en', 'zh-CN']) for (const mobile of [false, true]) {
      const name = `${mobile ? 'mobile' : 'desktop'}-${locale}`
      const worker = await variant(context, locale, mobile)
      await worker.evaluate(() => window.foxwarmTest.switchToSession('review'))
      await worker.waitForSelector('[data-chat-session-id="review"] [data-other-author]', { visible: true })
      const chat = await catalog('chat', locale)
      const settled = async () => {
        if (!mobile) await worker.waitForSelector('[data-session-group="studio"] [data-session-id="studio/roadmap"]', { visible: true })
        await worker.waitForSelector('[data-session-list-loading]', { hidden: true })
        await worker.waitForFunction(text => !document.body.innerText.includes(text), {}, chat.text('chat.history.loading'))
      }
      await settled()
      await shot(worker, `multi-author-${name}`)
      await worker.evaluate(() => window.foxwarmTest.switchToSession('studio/roadmap'))
      await worker.waitForSelector('[data-chat-session-id="studio/roadmap"] .foxwarm-model-selector-trigger', { visible: true })
      await settled()
      await shot(worker, `workbench-${name}`)
      await worker.close()
      const owner = await variant(admin.browserContext(), locale, mobile)
      if (mobile) await (await owner.waitForSelector('#mobile-tab-manage')).click()
      else await owner.evaluate(() => { location.hash = 'system' })
      await chooseManagementSection(owner, 'members')
      const copy = await catalog('members', locale)
      await owner.waitForFunction((id, label) => document.querySelector(`[data-member="${id}"]`)?.innerText.includes(`${label} · Design Studio · Launch notes`), {}, id, copy.text('members.personalAssistant'))
      await owner.waitForSelector('[data-session-list-loading]', { hidden: true })
      await shot(owner, `members-${name}`)
      await (await owner.waitForSelector('[data-invite-member]:not([disabled])', { visible: true })).click()
      await owner.type('#setup-member-value', 'Carol')
      if (mobile) await owner.select('#member-role', 'member')
      else await chooseSelectOption(owner, '#member-role', 'member')
      await toggleMultiSelectOption(owner, '#member-work', 'studio')
      await closeMultiSelect(owner, '#member-work')
      await owner.waitForSelector('[data-create-assistant]:checked')
      await shot(owner, `personal-assistant-${name}`)
      await owner.keyboard.press('Escape')
      await chooseManagementSection(owner, 'agents')
      await (await owner.waitForSelector('[data-architecture-agent-id="studio"]', { visible: true })).click()
      await owner.waitForSelector('[data-agent-session-id="studio/roadmap"]', { visible: true })
      await (await owner.waitForSelector('[data-architecture-agent-inspector-id="studio"] [data-agent-share]', { visible: true })).click()
      await owner.waitForSelector('[data-agent-sharing] [data-chat-access] button', { visible: true })
      assert.equal(await owner.$eval('[data-agent-sharing] [data-sharing-warning]', el => el.innerText), copy.text('members.conversationsWarning', { name: 'Design Studio' }))
      assert.equal(await owner.$$eval('[data-work-access] [data-multi-select-remove]', buttons => buttons.length), 1)
      assert.match(await owner.$eval('[data-chat-access]', el => el.innerText), /Robin Smith/)
      await shot(owner, `agent-share-${name}`)
      await owner.close()
    }
    await admin.evaluate(() => localStorage.removeItem('foxwarm_locale_v1'))
  }
  const live = await variant(context, 'en', false)
  await live.evaluate(() => window.foxwarmTest.switchToSession('review'))
  await live.waitForSelector('[data-chat-session-id="review"] [data-other-author]', { visible: true })
  const changed = live.waitForNavigation()
  await patch({ addAgent: 'main' })
  await changed
  await live.waitForSelector('[data-chat-session-id="review"] .foxwarm-model-selector-trigger', { visible: true })
  const closed = live.waitForNavigation()
  await patch({ removeAgent: 'main' })
  await closed
  await live.waitForSelector('[data-chat-session-id="review"] [data-other-author]', { visible: true })
  assert.equal(await live.$('[data-chat-session-id="review"] .foxwarm-model-selector-trigger'), null)
  assert.deepEqual(refused, [])
  await api(admin, `setup/members/${id}`, 'DELETE')
  await live.waitForFunction(() => location.pathname.endsWith('/login.html') && document.querySelector('#grantError')?.textContent.includes('expired'), { timeout: 15000 })
  await live.close()
}

test('account origin, operator approval, grant sign-in and the WebUI with real processes', { skip: missing, timeout: 600_000 }, async () => {
  const root = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'fw-accounts-e2e-'))
  if (shots) await mkdir(shots, { recursive: true })
  await writeFile(join(root, 'client-secret'), 'client-secret')
  const cloudflare = `cloudflare: {clientId: cloudflare-client, clientSecretFile: '${join(root, 'client-secret')}', scopes: [workers-scripts.write, account-settings.read, offline_access]}`
  const env = await processEnvironment({
    binary: join(build, 'Foxwarm'),
    tenantUrl: `https://{slug}.${APEX}`,
    operatorUrl: `https://${OPS}`,
    deploymentExtra: `accounts: {url: 'https://${APEX}', ${cloudflare}}`,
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
    const deployment = join(root, 'deployment-accounts.yaml')
    await writeFile(deployment, [
      'bot: {httpHost: 127.0.0.33}',
      `url: 'https://{slug}.${APEX}'`,
      `operator: {url: 'https://${OPS}'}`,
      'accounts:',
      `  url: 'https://${APEX}'`,
      `  port: ${accountsPort}`,
      `  ${cloudflare}`,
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
    // Wait for it: until it listens the tenant origin answers 502, and the next CLI call rewrites
    // the deployment file it may still be reading.
    await until(() => fetch(env.replicaUrl('r1')).catch(() => null), 'the replica listens')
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

    // Management › Members: the signed-in account, an invitation, and the last administrator kept.
    await chooseManagementSection(page, 'members')
    await page.waitForSelector(`[data-member="${session.accountId}"] [data-member-you]`, { timeout: 30000 })
    await page.click('[data-management-open-beside]')
    await page.waitForSelector('[data-management-center="detached"] [data-setup-members]')
    await page.evaluate(() => { location.hash = 'tab/manage:members' })
    await page.waitForFunction(() => decodeURIComponent(location.hash) === '#tab/manage:members')
    assert.equal(await page.$$eval('[data-setup-members]', panels => panels.length), 1)
    await page.click('[data-management-move-back]')
    await page.waitForSelector('[data-management-center="center"] [data-setup-members]')
    await page.click('[data-invite-member]')
    await page.waitForSelector('[data-member-dialog="invite"]')
    await chooseSelectOption(page, '#member-role', 'admin')
    await page.type('#setup-member-value', 'Dev')
    await page.click('[data-form-dialog-submit]')
    await page.waitForSelector('[data-invite]')
    assert.match(await page.$eval('[data-invite]', element => element.textContent), /GitHub · dev/)
    const removeSelf = answerConfirm(page, true)
    await page.click(`[data-member="${session.accountId}"] button`)
    await (await page.waitForSelector('[data-context-menu-key="remove"]')).click()
    assert.equal(await removeSelf, members.text('members.removeSelfTitle'))
    await page.waitForFunction(text => document.querySelector('[data-setup-members] > section > [role=alert]')?.textContent === text, { timeout: 30000 }, members.text('members.error.lastAdmin'))
    await shot(page, 'real-setup-members')

    // Management › Connected services: out to Cloudflare through the account origin, cancelled there, and back.
    const connections = await catalog('connections')
    await chooseManagementSection(page, 'connections')
    await (await page.waitForSelector('[data-setup-connections] [data-connection-connect]')).click()
    await page.waitForFunction(text => document.querySelector('[data-connection-return="ended"]')?.textContent.includes(text), { timeout: 30000 }, connections.text('connections.error.denied'))
    assert.equal(await page.evaluate(() => location.host + location.hash.includes('connection=')), TENANT + 'false')
    await page.waitForSelector('[data-setup-connections]')
    await shot(page, 'real-connection-denied')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-connection-return]', { hidden: true })

    // The real result of `ctl connection list` shows the card in that conversation; connecting from
    // it leaves with its Agent and comes back to the same place, where it still says what is needed.
    await fetch(env.mockUrl + '/__drill/script', { method: 'POST', body: JSON.stringify({ key: 'connection-list', rounds: [{}, { text: 'Cloudflare isn’t connected yet. Use the card below, then tell me to continue.' }] }) })
    await page.evaluate(() => { location.hash = 'session/main' })
    await page.waitForSelector('[data-chat-session-id="main"]')
    assert.equal(await page.$('[data-connection-card]'), null)
    await page.evaluate(() => window.foxwarmTest.sendMessage('DRILL:connection-list Publish my site.'))
    await page.waitForSelector('[data-connection-card="none"] [data-connection-connect]', { visible: true, timeout: 30000 })
    await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('Use the card below'))
    await shot(page, 'real-connection-card')
    await page.click('[data-connection-card] [data-connection-connect]')
    await page.waitForSelector('[data-connection-return="ended"]', { timeout: 30000 })
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-chat-session-id="main"] [data-connection-card="none"]', { visible: true })
    await page.evaluate(() => { location.hash = 'connections' })
    await page.waitForSelector('[data-setup-connections]', { visible: true })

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

    await waitForWebUiReady(page)
    await fetch(env.mockUrl + '/__drill/script', { method: 'POST', body: JSON.stringify({ key: 'unknown', rounds: [
      { text: 'Yes. Which parts should we double-check?' }, { text: 'Thanks, David. I’ll check the links and headings.' },
    ] }) })
    await shareWithGuest(browser, front, page, session.accountId)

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
