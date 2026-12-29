// Management › Connected services (Cloud): the whole round trip to Cloudflare and back in the built
// WebUI on a real Main, with the hosted routes and the account origin played by the browser fixture.
// The card in a conversation starts from the results a hosted Main gives, put into this Main's history;
// `hostedAccounts.e2e.mjs` has the real one.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test, { after, before } from 'node:test'
import { catalog } from './i18nCatalog.mjs'
import { answerConfirm } from './confirmDialogDriver.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { chooseSelectOption, closeMultiSelect, toggleMultiSelectOption } from './selectDriver.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const shots = screenshotDir(import.meta.url)
const management = await catalog('management'), common = await catalog('common')
const messages = { en: await catalog('connections'), 'zh-CN': await catalog('connections', 'zh-CN') }
const en = messages.en
const APEX = 'https://cloud.example.test'
const SECTION = '[data-setup-connections]'
const RETURN = '[data-connection-return="choose"]'
const ENDED = '[data-connection-return="ended"]'
const AGENTS = '[data-connection-agents] button[aria-haspopup]'
const uuid = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const ALICE = uuid(1), BOB = uuid(2)
const team = { id: 'a1'.repeat(16), name: 'Tidepool Studio' }
const personal = { id: 'b2'.repeat(16), name: 'alice@example.test’s Account' }
const SOON = '2030-01-02T09:30:00+00:00'

let host, cloud
function reset(options = {}) {
  let next = 100
  cloud = {
    offered: true, canConnect: true, agents: ['docs', 'main'], accounts: [team, personal], refreshable: true, revoked: true,
    connections: [], requests: [], consent: 'allow', refuse: {}, held: {}, offline: false, ticket: 0, result: { provider: 'cloudflare', connections: [], reason: 'none' }, id: () => uuid(next++), ...options,
  }
}
const connection = (number, extra = {}) => ({
  id: uuid(number), version: uuid(number + 50), provider: 'cloudflare', createdBy: ALICE, accountId: team.id, accounts: [team],
  agents: ['main'], status: 'active', paused: false, expiresAt: SOON, refreshable: true, scopes: [], ...extra,
})

const json = (request, status, body) => request.respond({ status, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(body) })
function api(request, action) {
  if (!cloud.offered) return json(request, 404, { error: 'Not found' })
  if (request.method() === 'GET') return json(request, 200, { canConnect: cloud.canConnect, agents: cloud.agents, connections: cloud.connections })
  const body = JSON.parse(request.postData())
  cloud.requests.push([action, body])
  const code = cloud.refuse[action]
  if (code) { delete cloud.refuse[action]; return json(request, code[0], { code: code[1], error: code[1] }) }
  const current = cloud.connections.find(row => row.id === body.id)
  if (body.id && !current) return json(request, 404, { code: 'connection_not_found', error: 'connection_not_found' })
  if (body.id && current.version !== body.version) return json(request, 409, { code: 'connection_changed', error: 'connection_changed' })
  if (action === 'authorize') { cloud.replaces = body.id ?? null; return json(request, 200, { url: `${APEX}/connections/cloudflare/start#ticket=start` }) }
  if (action === 'complete') {
    if (body.ticket !== `ticket-${cloud.ticket}`) return json(request, 400, { code: 'invalid_ticket', error: 'invalid_ticket' })
    if (cloud.consent === 'deny') return json(request, 400, { code: 'authorization_denied', error: 'authorization_denied' })
    cloud.candidate = cloud.id()
    return json(request, 200, { candidate: cloud.candidate, replaces: cloud.replaces, accounts: cloud.accounts, expiresAt: SOON, refreshable: cloud.refreshable })
  }
  if (action === 'confirm') {
    const saved = { ...connection(0), id: cloud.replaces ?? body.candidate, version: cloud.id(), accountId: body.accountId, accounts: cloud.accounts, agents: body.agents, refreshable: cloud.refreshable }
    cloud.connections = [...cloud.connections.filter(row => row.id !== saved.id), saved]
    return json(request, 200, saved)
  }
  if (action === 'update') {
    Object.assign(current, { version: cloud.id() }, body.agents && { agents: body.agents }, 'paused' in body && { paused: body.paused, status: body.paused ? 'paused' : 'active' })
    return json(request, 200, current)
  }
  if (action === 'disconnect') { cloud.connections = cloud.connections.filter(row => row !== current); return json(request, 200, { revoked: cloud.revoked }) }
  return json(request, 200, {})
}

/** Keeps answers to `name` (list, authorize or start) waiting until the returned function is called. */
function hold(name) {
  let release
  cloud.held[name] = new Promise(done => { release = () => { delete cloud.held[name]; done() } })
  return release
}
const owners = [
  { id: '23', accountId: '9', login: 'tidepool-labs', type: 'Organization' },
  { id: '24', accountId: '10', login: 'alice', type: 'User' },
]
const repos = [{ id: '31', fullName: 'tidepool-labs/field-notes' }, { id: '32', fullName: 'tidepool-labs/docs' }]
function githubApi(request, action) {
  if (!cloud.github) return json(request, 404, {})
  if (!action) return json(request, 200, { canConnect: cloud.canConnect, agents: cloud.agents, connections: cloud.github })
  const body = JSON.parse(request.postData())
  cloud.requests.push([action, body])
  const failure = cloud.refuse[action]
  if (failure) { delete cloud.refuse[action]; return json(request, failure[0], { code: failure[1] }) }
  if (action === 'authorize') {
    cloud.replaces = body.id ?? null
    return json(request, 200, { url: `${APEX}/connections/github/start#ticket=start` })
  }
  if (action === 'complete' || action === 'installations') return json(request, 200, {
    candidate: uuid(89), replaces: cloud.replaces, login: 'alice', installUrl: 'https://github.com/apps/example/installations/new', installations: cloud.pending ? [] : owners,
  })
  if (action === 'repositories') return json(request, 200, { repositories: body.installationId === '23' ? cloud.repositories ?? repos : [{ id: '33', fullName: 'alice/notes' }] })
  if (action === 'confirm') cloud.github.push({ id: uuid(90), version: uuid(91), provider: 'github', createdBy: ALICE, status: 'active',
    installation: owners.find(owner => owner.id === body.installationId), agents: body.agents, repositories: repos.filter(repo => body.repositoryIds.includes(repo.id)) })
  if (action === 'disconnect') cloud.github = []
  return json(request, 200, {})
}
async function intercept(request) {
  const url = new URL(request.url())
  const route = url.origin === APEX ? 'start' : url.pathname.startsWith('/api/setup/connections/cloudflare') ? url.pathname.split('/')[5] ?? 'list' : ''
  if (cloud.offline && route === 'list') return request.abort('internetdisconnected')
  if (cloud.held[route]) await cloud.held[route]
  if (url.origin === APEX) {
    // Consent and callback in one step: the account origin sends the browser back to the space.
    if (url.pathname === '/connections/github/start') return request.respond({ status: 200, contentType: 'text/html', body: `<script>location.replace('${host.origin}/#github-connection=github-ticket')</script>` })
    if (url.pathname !== '/connections/cloudflare/start') return request.respond({ status: 200, contentType: 'text/html', body: '<title>Account</title>' })
    const target = `${host.origin}/#connection=ticket-${++cloud.ticket}`
    return request.respond({ status: 200, contentType: 'text/html', body: `<title>Consent</title><script>location.replace(${JSON.stringify(target)})</script>` })
  }
  // The hosted result of the call this file-mode Main refused.
  if (cloud.result && /^\/api\/sessions\/[^/]+\/history/.test(url.pathname)) {
    const answer = await fetch(url, { headers: { authorization: `Bearer ${host.token}` } })
    const history = await answer.json()
    if (url.pathname.endsWith('/history/conversation')) {
      // The real file-mode result is a refusal. Inject the hosted receipt in its owning row,
      // where the Conversation projection would put an actual Cloudflare response.
      const result = (await (await fetch(url.origin + url.pathname.slice(0, -'/conversation'.length), { headers: { authorization: `Bearer ${host.token}` } })).json()).messages
        .find(message => message.parts.some(part => part.functionResponse?.tool_use_id?.startsWith('publish-')))
      const owner = result && history.rows?.find(row => row.kind === 'activity' && row.seq <= result.__meta.seq && row.lastSeq >= result.__meta.seq)
      if (owner) owner.attachments = [result]
    }
    for (const message of history.messages ?? history.rows?.flatMap(row => row.attachments ?? []) ?? []) for (const { functionResponse } of message.parts ?? [])
      if (functionResponse?.tool_use_id?.startsWith('publish-')) Object.assign(functionResponse, { name: 'code' in cloud.result ? 'exec' : 'ctl', response: cloud.result })
    return json(request, answer.status, history)
  }
  if (url.pathname === '/api/auth/session' && cloud.member) return json(request, 200, { role: 'member', accountId: BOB, account: { id: BOB, displayName: 'Bob Chen', identities: [] }, agents: ['main'], sessions: [], agentNames: { main: 'main' }, personalAgent: 'main' })
  if (url.pathname === '/api/auth/methods') return json(request, 200, { hosted: true, accountsUrl: APEX, tenant: 'tidepool', providers: ['github'] })
  if (url.pathname === '/api/setup/members') return json(request, 200, { invites: [], availableAgents: [], members: [{ account: { id: BOB, displayName: 'Bob Chen' }, role: 'admin', sessions: [], addedAt: SOON }] })
  const github = /^\/api\/setup\/connections\/github(?:\/(\w+))?$/.exec(url.pathname)
  if (github) return githubApi(request, github[1])
  const match = /^\/api\/setup\/connections\/cloudflare(?:\/(\w+))?$/.exec(url.pathname)
  return match ? api(request, match[1]) : request.continue()
}

let signedIn, provider, replies = 0, reply = Promise.resolve()
const PUBLISH = 'Publish the documentation site to Cloudflare.'
const prompt = () => cloud.result?.provider === 'github' ? 'Open a pull request for the documentation changes in tidepool-labs/field-notes.' : PUBLISH
const REPLY = 'The site is built and ready. It isn’t published yet: Cloudflare has to be connected first. Use the card below, then tell me to continue.'
const answer = () => cloud.result?.provider === 'github' ? 'I need access to the repository. Use the card below to connect GitHub, then tell me to continue.' : REPLY
/** Asked to publish, it looks for a connection and stops; it answers anything else. */
async function startProvider() {
  provider = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const history = responsesHistory(JSON.parse(raw))
    const asked = history.findLast(item => item.role === 'user')
    const listed = history.slice(history.indexOf(asked)).some(item => item.type === 'function_call_output')
    if (listed) await reply
    const say = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
    const output = JSON.stringify(asked).includes(prompt()) ? listed ? say(answer()) : [functionCall('publish-1', 'ctl', { command: cloud.result?.provider === 'github' ? 'connection list --provider github' : 'connection list' })] : say('On it.')
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: `reply-${++replies}`, output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  return `http://127.0.0.1:${provider.address().port}/v1`
}
const history = async id => (await host.api('GET', `/api/sessions/${encodeURIComponent(id)}/history`)).body.messages ?? []
/** A new conversation in which the Agent was asked to publish and has stopped, or still works after looking. */
async function publishing({ name = 'Documentation site', working = false } = {}) {
  const created = await host.api('POST', '/api/sessions', { agentId: 'main' })
  const id = created.body.sessionId ?? created.body.session?.id ?? created.body.id
  await host.api('POST', `/api/sessions/${encodeURIComponent(id)}/name`, { name })
  await host.api('POST', `/api/sessions/${encodeURIComponent(id)}/message`, { text: prompt() })
  await until(async () => (await history(id)).some(row => row.parts?.some(part => working ? part.functionResponse : part.text === answer())), 'the Agent looked for a connection')
  return id
}
before(async () => {
  host = await createHostFixture('connections')
  await host.start()
  await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: await startProvider(), apiKey: 'synthetic', models: ['test'] } } })
  await host.api('POST', '/api/webui/settings', { mode: 'full' })
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'docs', displayName: 'Docs writer' })).status, 201)
  signedIn = await host.openApp()
})
after(async () => { await host?.cleanup(); provider?.close() })

async function open({ locale = 'en', mobile = false, desktop = false, path = '/#connections', simple = null } = {}) {
  const page = await signedIn.browser().newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1440, height: 900 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: mobile ? 'dark' : 'light' }])
  await page.evaluateOnNewDocument((locale, desktop, topic, member) => {
    localStorage.setItem('foxwarm_locale_v1', locale)
    // Once per tab: later loads find what the app, or another tab, remembered.
    if (topic && !sessionStorage.getItem('fixture-topic')) {
      sessionStorage.setItem('fixture-topic', topic)
      for (const suffix of ['', `:member:${member}`]) localStorage.setItem('foxwarm_simple_topic_v1' + suffix, topic)
    }
    localStorage.setItem(`mode:member:${member}`, topic ? 'simple' : 'full')
    // The address at every request and hash change, and from the first body element on: only the
    // inline step in the head runs earlier, and every app module later.
    window.seen = []
    const { fetch } = window
    window.fetch = (...args) => { window.seen.push(location.href); return fetch(...args) }
    addEventListener('hashchange', event => window.seen.push(event.oldURL, event.newURL))
    new MutationObserver(() => { if (document.body) window.seen.push(location.href) }).observe(document, { childList: true, subtree: true })
    if (desktop) (window.chrome ??= {}).webview = { postMessage() {}, addEventListener() {}, removeEventListener() {} }
  }, locale, desktop, simple, BOB)
  await page.setRequestInterception(true)
  page.sent = []
  page.on('request', request => { page.sent.push(`${request.url()} ${request.headers().referer ?? ''}`); intercept(request).catch(() => { /* The page dropped a held request. */ }) })
  await page.goto(host.origin + path)
  await waitForWebUiReady(page)
  return page
}
const text = (page, selector) => page.$eval(selector, element => element.textContent)
const waitText = (page, selector, value) => page.waitForFunction((s, v) => document.querySelector(s)?.textContent.includes(v), {}, selector, value)
const click = async (page, selector) => (await page.waitForSelector(`${selector}:not(:disabled)`, { visible: true })).click()
const posts = action => cloud.requests.filter(([name]) => name === action).map(([, body]) => body)
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
async function shot(page, name) {
  if (shots) await page.screenshot({ captureBeyondViewport: false, path: `${shots}/${name}.png` })
}
async function menu(page, id, key) {
  await click(page, `[data-connection="${id}"] [data-connection-menu]`)
  await click(page, `[data-context-menu-key="${key}"]`)
}

test('connecting leaves for Cloudflare, clears the ticket on return and finishes where it started', async () => {
  for (const locale of ['en', 'zh-CN']) for (const mobile of [false, true]) {
    reset()
    const copy = messages[locale], variant = `${mobile ? 'phone' : 'desktop'}-${locale}`
    const page = await open({ locale, mobile })
    try {
      await page.waitForSelector(`${SECTION} [data-empty-state]`)
      assert.ok((await text(page, SECTION)).includes(copy.text('connections.shared')))
      await shot(page, `empty-${variant}`)
      await click(page, `${SECTION} [data-connection-connect]`)
      await page.waitForSelector(RETURN, { visible: true })
      assert.equal((await page.evaluate(() => location.hash)).includes('connection='), false)
      await page.waitForSelector(SECTION, { visible: true })

      // Every account is listed, nothing is chosen, and saving waits for an account.
      assert.deepEqual(await page.$$eval(`${RETURN} [data-connection-account]`, rows => rows.map(row => row.dataset.connectionAccount)), [team.id, personal.id])
      assert.equal(await page.$(`${RETURN} input:checked`), null)
      assert.equal(await page.$(`${RETURN} [data-multi-select-remove]`), null)
      assert.ok(await page.$(`${RETURN} [data-form-dialog-submit]:disabled`))
      assert.ok((await text(page, RETURN)).includes(copy.text('connections.reachesAll', { count: 2 })))
      assert.ok((await text(page, RETURN)).includes(copy.text('connections.shared')))
      assert.equal(await fits(page), true)
      await click(page, `${RETURN} [data-connection-account="${team.id}"]`)
      await toggleMultiSelectOption(page, `${RETURN} ${AGENTS}`, 'docs')
      await closeMultiSelect(page, `${RETURN} ${AGENTS}`)
      await shot(page, `finish-${variant}`)
      await click(page, `${RETURN} [data-form-dialog-submit]`)
      await page.waitForSelector(RETURN, { hidden: true })
      await waitText(page, `${SECTION} [role=status]`, copy.text('connections.connected'))
      await waitText(page, '[data-connection-others]', personal.name)
      await waitText(page, '[data-connection-uses]', 'Docs writer')
      assert.deepEqual(posts('confirm'), [{ candidate: cloud.candidate, accountId: team.id, agents: ['docs'] }])
      assert.equal(posts('complete').length, 1, 'a ticket is claimed once')

      // Neither the app's code, storage, history nor any request saw the ticket.
      const seen = await page.evaluate(() => [...window.seen, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), JSON.stringify(history.state)])
      assert.ok(seen.length > 5)
      assert.equal(seen.some(value => value?.includes('ticket-')), false)
      assert.equal(page.sent.some(value => value.startsWith(host.origin + '/api') && value.includes('ticket-')), false)
      const history = await (await page.createCDPSession()).send('Page.getNavigationHistory')
      assert.equal(history.entries.some(entry => entry.url.includes('connection=')), false)
    } finally { await page.close() }
  }
})

test('a flow started from a conversation returns there with its Agent chosen', async () => {
  reset({ accounts: [team], refreshable: false })
  const page = await open({ path: '/#session/main' })
  try {
    await page.waitForSelector('[data-chat-session-id="main"]')
    // What the shared connect action leaves behind for a conversation of Agent main.
    await page.evaluate(() => sessionStorage.setItem('foxwarm_connection_flow_v1', JSON.stringify({ place: '#session/main', agent: 'main' })))
    await page.goto(`${APEX}/connections/cloudflare/start#ticket=start`).catch(() => {})
    await page.waitForSelector(RETURN, { visible: true })
    await page.waitForSelector('[data-chat-session-id="main"]', { visible: true })
    assert.equal(await page.$eval(`${RETURN} [data-connection-account]`, element => element.textContent), team.name)
    assert.equal((await page.$$(`${RETURN} [data-multi-select-remove]`)).length, 1)
    assert.ok(await page.$(`${RETURN} [data-connection-expiry]`))
    await shot(page, 'finish-from-conversation-desktop-en')
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await page.waitForSelector(RETURN, { hidden: true })
    assert.deepEqual(posts('confirm')[0], { candidate: cloud.candidate, accountId: team.id, agents: ['main'] })
  } finally { await page.close() }
})

test('a popup window returns to its own section, and cancelling discards the authorization', async () => {
  reset()
  const page = await open({ path: '/?foxwarmPopup=manage&foxwarmPopupVersion=1&section=mcp' })
  try {
    await chooseManagementSection(page, 'connections')
    await click(page, `${SECTION} [data-connection-connect]`)
    await page.waitForSelector(RETURN, { visible: true })
    await page.waitForSelector(`[data-foxwarm-popup-root="manage"] ${SECTION}`)
    await click(page, `${RETURN} .fw-button:not([type=submit]):not([data-connection-agents] *)`)
    await page.waitForSelector(RETURN, { hidden: true })
    while (!posts('cancel').length) await new Promise(done => setTimeout(done, 20))
    assert.deepEqual(posts('cancel'), [{ candidate: cloud.candidate }])
    assert.equal(cloud.connections.length, 0)
  } finally { await page.close() }
})

test('denied, expired and timed-out authorizations say so and start again', async () => {
  for (const locale of ['en', 'zh-CN']) for (const mobile of [false, true]) {
    reset({ consent: 'deny' })
    const copy = messages[locale], variant = `${mobile ? 'phone' : 'desktop'}-${locale}`
    const page = await open({ locale, mobile })
    try {
      await click(page, `${SECTION} [data-connection-connect]`)
      await waitText(page, ENDED, copy.text('connections.error.denied'))
      await shot(page, `denied-${variant}`)
      cloud.consent = 'allow'
      cloud.refuse.complete = [400, 'invalid_ticket']
      await click(page, `${ENDED} [data-form-dialog-submit]`)
      await waitText(page, ENDED, copy.text('connections.error.expired'))
      await shot(page, `expired-${variant}`)
      await click(page, `${ENDED} [data-form-dialog-submit]`)
      await click(page, `${RETURN} [data-connection-account="${personal.id}"]`)
      cloud.refuse.confirm = [403, 'invalid_candidate']
      await click(page, `${RETURN} [data-form-dialog-submit]`)
      await waitText(page, ENDED, copy.text('connections.error.expired'))
      assert.equal(cloud.connections.length, 0)
    } finally { await page.close() }
  }
})

test('each state is shown and can be managed', async () => {
  for (const locale of ['en', 'zh-CN']) for (const mobile of [false, true]) {
    reset({ connections: [
      connection(10, { accounts: [team, personal], agents: ['docs', 'main'] }),
      connection(11, { accountId: personal.id, accounts: [personal], status: 'paused', paused: true, agents: [], createdBy: BOB }),
      connection(12, { accountId: 'c3'.repeat(16), accounts: [{ id: 'c3'.repeat(16), name: 'Harbor Books' }], refreshable: false }),
      connection(13, { accountId: 'd4'.repeat(16), accounts: [{ id: 'd4'.repeat(16), name: 'Old Lighthouse' }], status: 'reconnect', refreshable: false, createdBy: BOB }),
    ] })
    const copy = messages[locale], variant = `${mobile ? 'phone' : 'desktop'}-${locale}`
    const page = await open({ locale, mobile })
    try {
      await page.waitForSelector(`[data-connection="${uuid(13)}"]`)
      await waitText(page, `[data-connection="${uuid(13)}"]`, copy.text('connections.by', { name: 'Bob Chen' }))
      await waitText(page, `[data-connection="${uuid(10)}"]`, 'Docs writer')
      for (const [number, status] of [[10, 'active'], [11, 'paused'], [12, 'active'], [13, 'reconnect']])
        assert.ok((await text(page, `[data-connection="${uuid(number)}"]`)).includes(copy.text(`connections.status.${status}`)))
      assert.ok(await page.$(`[data-connection="${uuid(12)}"] [data-connection-expiry]`))
      assert.equal(await page.$(`[data-connection="${uuid(10)}"] [data-connection-expiry]`), null, 'renewed access shows no end')
      assert.equal(await fits(page), true)
      await shot(page, `states-${variant}`)
      if (locale === 'en') {
        await click(page, `[data-connection="${uuid(10)}"] [data-connection-menu]`)
        await page.waitForSelector('[data-context-menu-key="disconnect"]', { visible: true })
        await shot(page, `menu-${variant}`)
        await page.keyboard.press('Escape')
        await page.waitForSelector('[data-context-menu-key="disconnect"]', { hidden: true })
      }
    } finally { await page.close() }
  }
})

test('Agents, pause and resume save; a change by someone else shows the current settings', async () => {
  reset({ connections: [connection(10)] })
  const page = await open()
  const row = `[data-connection="${uuid(10)}"]`
  try {
    await page.waitForSelector(row)
    await menu(page, uuid(10), 'agents')
    await toggleMultiSelectOption(page, `[data-connection-edit] ${AGENTS}`, 'docs')
    await closeMultiSelect(page, `[data-connection-edit] ${AGENTS}`)
    await shot(page, 'edit-agents-desktop-en')
    await click(page, '[data-connection-edit] [data-form-dialog-submit]')
    await waitText(page, `${row} [data-connection-uses]`, 'Docs writer')
    assert.deepEqual(posts('update')[0].agents.sort(), ['docs', 'main'])
    await menu(page, uuid(10), 'pause')
    await page.waitForSelector(`${row}[data-connection-status="paused"]`)
    await click(page, `${row} [data-connection-resume]`)
    await page.waitForSelector(`${row}[data-connection-status="active"]`)

    // Another administrator pauses it; this page still holds the earlier version.
    Object.assign(cloud.connections[0], { version: cloud.id(), status: 'paused', paused: true })
    await menu(page, uuid(10), 'pause')
    await waitText(page, `${SECTION} [role=alert]`, en.text('connections.error.changed'))
    await page.waitForSelector(`${row}[data-connection-status="paused"]`)
    await shot(page, 'changed-desktop-en')
  } finally { await page.close() }
})

test('reconnecting replaces the connection and offers its earlier choices', async () => {
  reset({ connections: [connection(10, { status: 'reconnect', agents: ['docs', 'main'] })] })
  const page = await open()
  const version = cloud.connections[0].version
  try {
    await click(page, '[data-connection-reconnect]')
    await page.waitForSelector('[data-connection-previous-agents]', { visible: true })
    assert.deepEqual(posts('authorize'), [{ id: uuid(10), version }])
    assert.equal(await page.$(`${RETURN} input:checked`), null)
    await shot(page, 'reconnect-desktop-en')
    await click(page, '[data-connection-previous-agents]')
    await click(page, `${RETURN} [data-connection-account="${team.id}"]`)
    // Someone pauses it before this is saved: the list behind the notice shows that.
    Object.assign(cloud.connections[0], { version: cloud.id(), status: 'paused', paused: true })
    cloud.refuse.confirm = [409, 'connection_changed']
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await waitText(page, ENDED, en.text('connections.error.changed'))
    await page.waitForSelector(`[data-connection="${uuid(10)}"][data-connection-status="paused"]`)
    await click(page, `${ENDED} [data-form-dialog-submit]`)
    await click(page, '[data-connection-previous-agents]')
    await click(page, `${RETURN} [data-connection-account="${team.id}"]`)
    // Someone disconnects it before this is saved.
    const [prior] = cloud.connections
    cloud.connections = []
    cloud.refuse.confirm = [404, 'connection_not_found']
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await waitText(page, ENDED, en.text('connections.error.gone'))
    assert.deepEqual(posts('confirm')[0].agents, ['docs', 'main'])
    await page.waitForSelector(`${SECTION} [data-empty-state]`)
    assert.equal(await page.$(`${SECTION} [role=status]`), null, 'nothing claims to be connected')
    cloud.connections = [prior]
    await click(page, `${ENDED} [data-form-dialog-submit]`)
    await page.waitForSelector(RETURN, { visible: true })
    assert.equal(posts('authorize').length, 3)
  } finally { await page.close() }
})

test('connecting again starts once, and cancelling keeps the page here at every step', async () => {
  reset({ consent: 'deny' })
  const page = await open()
  const settle = () => new Promise(done => setTimeout(done, 400))
  try {
    await click(page, `${SECTION} [data-connection-connect]`)
    await waitText(page, ENDED, en.text('connections.error.denied'))
    let release = hold('list')
    await page.$eval(`${ENDED} [data-form-dialog-submit]`, button => { button.click(); button.click() })
    await page.$eval(`${ENDED} form`, form => form.requestSubmit())
    release()
    await page.waitForNavigation()
    await waitText(page, ENDED, en.text('connections.error.denied'))
    assert.equal(posts('authorize').length, 2, 'one new authorization however often it was submitted')

    for (const [step, authorized] of [['list', 2], ['authorize', 4], ['start', 6]]) {
      release = hold(step)
      const asked = page.waitForRequest(request => step === 'start' ? request.url().startsWith(APEX) : step === 'list' ? request.method() === 'GET' && request.url().endsWith('/connections/cloudflare') : request.url().endsWith('/authorize'))
      await click(page, `${ENDED} [data-form-dialog-submit]`)
      await asked
      await page.keyboard.press('Escape')
      await page.waitForSelector(ENDED, { hidden: true })
      release()
      await settle()
      assert.equal(new URL(page.url()).origin, host.origin, `cancelled during ${step}`)
      assert.equal(await page.$('[data-connection-return]'), null)
      assert.equal(posts('authorize').length, authorized)
      if (step === 'start') break
      await click(page, `${SECTION} [data-connection-connect]`)
      await waitText(page, ENDED, en.text('connections.error.denied'))
    }
  } finally { await page.close() }
})

test('a failed check for connections can be retried', async () => {
  reset({ offline: true, connections: [connection(10)] })
  const page = await open()
  try {
    await waitText(page, '[data-setup-load-error]', en.text('connections.loadFailed'))
    // The previous error can still be visible before the retry starts.
    const [retry] = await Promise.all([
      page.waitForRequest(request => request.method() === 'GET' && request.url().endsWith('/connections/cloudflare')),
      click(page, '[data-setup-load-retry]'),
    ])
    await until(() => retry.failure(), 'the offline connection check fails again')
    await waitText(page, '[data-setup-load-error]', en.text('connections.loadFailed'))
    cloud.offline = false
    await click(page, '[data-setup-load-retry]')
    await page.waitForSelector(`[data-connection="${uuid(10)}"]`)
    await page.waitForSelector('[data-management-nav="connections"]')
  } finally { await page.close() }
})

test('a stray ticket where connecting is impossible explains that and only closes', async () => {
  const stray = '/#connection=ticket-stray'
  for (const [options, view, explanation] of [
    [{ canConnect: false }, {}, en.text('connections.needsAccount')],
    [{}, { desktop: true }, en.text('connections.inBrowser')],
    [{ offered: false }, {}, management.text('management.connections.unavailable')],
  ]) {
    reset(options)
    const page = await open({ path: stray, ...view })
    try {
      await waitText(page, ENDED, explanation)
      assert.deepEqual(await page.$$eval(`${ENDED} button`, buttons => buttons.map(button => button.textContent)), [common.text('common.close')])
      await click(page, `${ENDED} [data-form-dialog-submit]`)
      await page.waitForSelector(ENDED, { hidden: true })
      assert.equal(posts('authorize').length, 0)
    } finally { await page.close() }
  }
  reset()
  const page = await open()
  try {
    await page.evaluate(src => { document.body.append(Object.assign(document.createElement('iframe'), { src, id: 'framed', style: 'position:fixed;inset:0;width:100%;height:100%' })) }, stray)
    const frame = await (await page.waitForSelector('#framed')).contentFrame()
    await frame.waitForSelector(ENDED)
    await frame.waitForFunction((selector, value) => document.querySelector(selector)?.textContent.includes(value), {}, ENDED, management.text('management.connections.unavailable'))
    assert.equal((await frame.$$(`${ENDED} button`)).length, 1)
  } finally { await page.close() }
})

test('disconnecting asks first and says when Cloudflare didn’t confirm the revocation', async () => {
  for (const [locale, mobile] of [['en', false], ['zh-CN', false], ['en', true], ['zh-CN', true]]) {
    reset({ connections: [connection(10)], revoked: false })
    const copy = messages[locale], variant = `${mobile ? 'phone' : 'desktop'}-${locale}`
    const page = await open({ locale, mobile })
    try {
      await page.waitForSelector(`[data-connection="${uuid(10)}"]`)
      const question = answerConfirm(page, true, () => shot(page, `disconnect-${variant}`))
      await menu(page, uuid(10), 'disconnect')
      assert.equal(await question, copy.text('connections.disconnectTitle'))
      await waitText(page, '[data-connection-unconfirmed]', copy.text('connections.unconfirmed'))
      await page.waitForSelector(`${SECTION} [data-empty-state]`)
      await shot(page, `unconfirmed-${variant}`)
    } finally { await page.close() }
  }
})

test('without an account login, in Desktop, or without the feature', async () => {
  for (const locale of ['en', 'zh-CN']) {
    reset({ canConnect: false, connections: [connection(10, { status: 'reconnect' })] })
    let page = await open({ locale })
    try {
      await waitText(page, '[data-connections-account]', messages[locale].text('connections.needsAccount'))
      assert.equal(await page.$('[data-connection-connect], [data-connection-reconnect]'), null)
      await shot(page, `access-token-desktop-${locale}`)
    } finally { await page.close() }

    reset({ connections: [connection(10)] })
    page = await open({ locale, desktop: true })
    try {
      await waitText(page, '[data-connections-browser]', messages[locale].text('connections.inBrowser'))
      assert.equal(await page.$('[data-connection-connect]'), null)
      assert.equal(await page.$eval('[data-connections-browser] a', link => link.href), APEX + '/')
      await shot(page, `desktop-app-${locale}`)
      // Connected in the browser meanwhile: coming back to the window shows it.
      cloud.connections = [...cloud.connections, connection(11)]
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await page.waitForSelector(`[data-connection="${uuid(11)}"]`)
    } finally { await page.close() }
  }
  reset({ offered: false })
  const page = await open({ path: '/#overview' })
  try {
    await page.waitForSelector('[data-management-nav="members"]')
    await page.waitForNetworkIdle()
    assert.equal(await page.$('[data-management-nav="connections"]'), null)
  } finally { await page.close() }
})

test('a ticket that lands on the sign-in page is cleared there', async () => {
  reset()
  const page = await open()
  try {
    await page.goto(`${host.origin}/login.html#connection=ticket-9`)
    assert.equal(await page.evaluate(() => location.hash), '')
  } finally { await page.close() }
})

const CARD = '[data-connection-card]'
const card = state => `[data-connection-card="${state}"]`
const listed = page => page.sent.filter(value => value.includes('/api/setup/connections/cloudflare')).length
const chat = id => `/#session/${encodeURIComponent(id)}`

test('GitHub installation, pending approval and repository selection on desktop and phone', async () => {
  for (const locale of ['en', 'zh-CN']) for (const mobile of [false, true]) {
    reset({ github: [], offered: !mobile, pending: true })
    const page = await open({ locale, mobile })
    const variant = `${mobile ? 'phone' : 'desktop'}-${locale}`
    const repositories = '[data-github-repositories] button[aria-haspopup]'
    const owner = '[data-github-owner]'
    const choose = async value => mobile ? page.select(owner, value) : chooseSelectOption(page, owner, value)
    try {
      await click(page, `${SECTION} [data-connection-connect]`)
      if (!mobile) await click(page, '[data-context-menu-key="github"]')
      await waitText(page, RETURN, messages[locale].text('connections.github.first'))
      assert.equal(await page.$(`${RETURN} [data-form-dialog-submit]`), null)
      assert.ok(await page.$(`${RETURN} a[data-autofocus]:focus`))
      assert.equal(await page.$(`${RETURN} p[role="status"]`), null)
      await shot(page, `github-install-${variant}`)
      await click(page, '[data-github-recheck]')
      await waitText(page, RETURN, messages[locale].text('connections.github.pending'))
      assert.ok(await page.$('[data-github-recheck]:focus'))
      await shot(page, `github-pending-${variant}`)
      cloud.pending = false
      await click(page, '[data-github-recheck]')
      await page.waitForSelector(`${owner}:focus`)
      await choose('23')
      await toggleMultiSelectOption(page, repositories, '31')
      await closeMultiSelect(page, repositories)
      await choose('24')
      await page.waitForSelector(repositories)
      assert.equal(await page.$('[data-github-repositories] [data-multi-select-remove]'), null)
      await choose('23')
      await toggleMultiSelectOption(page, repositories, '32')
      await closeMultiSelect(page, repositories)
      await toggleMultiSelectOption(page, AGENTS, 'docs')
      await closeMultiSelect(page, AGENTS)
      await page.waitForSelector(`${RETURN} [data-form-dialog-submit]:not(:disabled)`)
      assert.ok(await fits(page))
      await shot(page, `github-finish-${variant}`)
      await click(page, `${RETURN} [data-form-dialog-submit]`)
      await waitText(page, '[data-github-scope]', repos[1].fullName)
      assert.deepEqual(posts('confirm'), [{ candidate: uuid(89), installationId: '23', repositoryIds: ['32'], agents: ['docs'] }])
      assert.equal(await page.evaluate(() => window.seen.some(url => url.includes('github-ticket'))), false)
      await shot(page, `github-connected-${variant}`)
    } finally { await page.close() }
  }
})

test('GitHub reconnect preselects the same owner and repositories after an App reinstall', async () => {
  reset({ github: [{ id: uuid(10), version: uuid(11), provider: 'github', createdBy: ALICE, status: 'reconnect',
    installation: { ...owners[0], id: '17' }, agents: [], repositories: [repos[1]] }] })
  const page = await open()
  try {
    await click(page, '[data-connection-reconnect]')
    await waitText(page, '[data-github-repositories]', repos[1].fullName)
    assert.equal(await page.$('[data-removed-repos]'), null)
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await page.waitForSelector(RETURN, { hidden: true })
    assert.deepEqual(posts('confirm'), [{ candidate: uuid(89), installationId: owners[0].id, repositoryIds: ['32'], agents: [] }])
  } finally { await page.close() }
})

test('GitHub reconnect keeps available choices across retries and reports removed repositories', async () => {
  const old = [...repos, ...Array.from({ length: 4 }, (_, i) => ({ id: String(40 + i), fullName: `tidepool-labs/project-${i}` }))]
  reset({ github: [{ id: uuid(10), version: uuid(11), provider: 'github', createdBy: ALICE, status: 'reconnect', installation: owners[0], agents: [], repositories: old }] })
  const page = await open()
  const field = '[data-github-repositories]'
  const checked = () => page.$$eval(`${field} [data-multi-select-remove]`, items => items.length)
  try {
    await page.waitForSelector('[data-github-scope] button')
    assert.ok(!(await text(page, '[data-github-scope]')).includes(old[5].fullName))
    await click(page, '[data-github-scope] button')
    await waitText(page, '[data-github-scope]', old[5].fullName)
    await click(page, '[data-connection-reconnect]')
    await page.waitForSelector('[data-github-owner]:focus')
    await waitText(page, '[data-removed-repos]', old[5].fullName)
    assert.equal(await checked(), 2)
    cloud.refuse.installations = [502, 'github_unavailable']
    await click(page, '[data-github-recheck]')
    await page.waitForSelector(`${RETURN} [role="alert"]`)
    assert.ok(await page.$('[data-github-recheck]:focus'))
    assert.equal(await checked(), 2)
    cloud.refuse.repositories = [502, 'github_unavailable']
    await click(page, '[data-github-recheck]')
    await page.waitForSelector('[data-retry-repos]')
    assert.equal(await checked(), 2)
    cloud.repositories = [repos[0]]
    await click(page, '[data-retry-repos]')
    await waitText(page, '[data-removed-repos]', repos[1].fullName)
    assert.equal(await checked(), 1)
    assert.equal(posts('installations').length, 2)
    assert.equal(posts('repositories').length, 3)
    await click(page, '[data-github-recheck]')
    await page.waitForSelector('[data-github-recheck]:focus:not(:disabled)')
    assert.equal(await checked(), 1)
    cloud.refuse.confirm = [502, 'github_unavailable']
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await page.waitForSelector(`${RETURN} [role="alert"]`)
    await page.waitForSelector(`${RETURN} [data-form-dialog-submit]:focus`)
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await page.waitForSelector(RETURN, { hidden: true })
    assert.deepEqual(posts('confirm').at(-1), { candidate: uuid(89), installationId: '23', repositoryIds: ['31'], agents: [] })
  } finally { await page.close() }
})

test('GitHub conversation only continues with the requested repository', async () => {
  reset({ github: [], result: { provider: 'github', reason: 'none', connections: [] } })
  const id = await publishing({ name: 'Documentation pull request' })
  const page = await open({ path: chat(id) })
  try {
    await page.waitForSelector(`${CARD} [data-connection-connect]`)
    await shot(page, 'github-card')
    await click(page, `${CARD} [data-connection-connect]`)
    await chooseSelectOption(page, '[data-github-owner]', '23')
    const repos = '[data-github-repositories] button[aria-haspopup]'
    await toggleMultiSelectOption(page, repos, '31')
    await closeMultiSelect(page, repos)
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await page.waitForSelector(`${card('connected')} [data-connection-continue]`)
    cloud.result = { provider: 'github', code: 'connection_unavailable', reason: 'paused', repositoryId: '32' }
    await page.reload()
    await page.waitForSelector(`${card('none')} [data-connection-connect]`)
    assert.equal(await page.$('[data-connection-continue]'), null)
  } finally { await page.close() }
})

test('a conversation that needs Cloudflare connects from its card, returns to it and continues once', async () => {
  reset({ accounts: [team] })
  const id = await publishing()
  const page = await open({ path: chat(id) })
  try {
    const composer = `[data-chat-session-id="${id}"] [role="textbox"]`
    await page.waitForSelector(`${card('none')} [data-connection-connect]`, { visible: true })
    // Below the Agent's reply, outside the folded tool activity.
    assert.equal(await page.$eval(CARD, (element, reply) => {
      const before = document.createRange(); before.setStart(element.closest('[data-chat-timeline]'), 0); before.setEndBefore(element)
      return before.toString().includes(reply) && !element.closest('[data-activity-details]')
    }, REPLY), true)
    await page.click(composer)
    await page.keyboard.type('Also check the footer')
    const before = (await history(id)).length
    await click(page, `${CARD} [data-connection-connect]`)
    await page.waitForSelector(RETURN, { visible: true })
    assert.equal((await page.$$(`${RETURN} [data-multi-select-remove]`)).length, 1, 'its Agent is chosen')
    await click(page, `${RETURN} [data-form-dialog-submit]`)
    await page.waitForSelector(`[data-chat-session-id="${id}"] ${card('connected')} [data-connection-continue]`, { visible: true })
    assert.deepEqual(posts('confirm').map(body => body.agents), [['main']])
    assert.equal((await history(id)).length, before, 'nothing is sent by itself')

    await page.$eval(`${CARD} [data-connection-continue]`, button => { button.click(); button.click() })
    await page.waitForSelector(`${CARD} [data-connection-continue]`, { hidden: true })
    await until(async () => (await history(id)).some(row => row.role === 'model' && row.parts?.some(part => part.text === 'On it.')), 'the Agent went on')
    const sent = (await history(id)).slice(before).filter(row => row.role === 'user' && row.__meta?.clientMessageId)
    assert.equal(sent.length, 1)
    assert.ok(JSON.stringify(sent[0].parts).includes(en.text('connections.card.continueMessage')))
    assert.ok((await text(page, composer)).includes('Also check the footer'), 'the draft stays')

    // Reopened later, the card follows the space, not the old result, and offers nothing to continue.
    await page.reload()
    await page.waitForSelector(card('connected'))
    assert.equal(await page.$(`${CARD} [data-connection-continue]`), null)
    cloud.connections = []
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForSelector(card('none'))
  } finally { await page.close() }
})

test('the card shows what is wrong now and the step that helps', async () => {
  const id = await publishing()
  const denied = { error: 'The command was not started.', code: 'connection_unavailable', provider: 'cloudflare' }
  const broken = connection(10, { status: 'reconnect', reconnectReason: 'grant_rejected' })
  for (const [options, state, copy, button] of [
    [{ connections: [broken] }, 'reconnect', 'connections.reason.rejected', 'reconnect'],
    [{ connections: [broken, connection(11, { status: 'reconnect', reconnectReason: 'expired' })] }, 'reconnect', 'connections.card.reconnectSeveral', 'open'],
    [{ connections: [connection(10, { agents: ['docs'] })], result: { ...denied, reason: 'not_allowed' } }, 'not_allowed', 'connections.card.notAllowedHint', 'open'],
    [{ connections: [connection(10, { status: 'paused' })], result: { ...denied, reason: 'paused' } }, 'paused', 'connections.card.pausedHint', 'open'],
    [{ canConnect: false }, 'none', 'connections.needsAccount', null],
  ]) {
    reset(options)
    const page = await open({ path: chat(id) })
    try {
      await waitText(page, card(state), en.text(copy))
      assert.deepEqual(await page.$$eval(`${CARD} button`, buttons => buttons.flatMap(button => Object.keys(button.dataset))), button ? [`connection${button[0].toUpperCase()}${button.slice(1)}`] : [])
      if (button === 'reconnect') {
        await click(page, `${CARD} [data-connection-reconnect]`)
        await page.waitForSelector(RETURN, { visible: true })
        assert.deepEqual(posts('authorize'), [{ id: broken.id, version: broken.version }])
      }
      if (state === 'paused') {
        // Resumed in Management: the card knows when the user comes back.
        await click(page, `${CARD} [data-connection-open]`)
        await click(page, `${SECTION} [data-connection-resume]`)
        await page.waitForSelector(`${SECTION} [data-connection-status="active"]`)
        await page.evaluate(hash => { location.hash = hash }, chat(id).slice(1))
        await page.waitForSelector(`${card('connected')} [data-connection-continue]`, { visible: true })
      }
    } finally { await page.close() }
  }
  reset()
  let page = await open({ path: chat(id) })
  try {
    // Whatever the timeline view folds, and in the page an editor frames, which can't leave for a consent page.
    for (const view of ['grouped', 'detailed', 'conversation']) {
      await page.evaluate(view => localStorage.setItem('foxwarm_timeline_view_v1', view), view)
      await page.reload()
      await page.waitForSelector(`${card('none')} [data-connection-connect]`, { visible: true })
    }
    await page.evaluate(src => { document.body.append(Object.assign(document.createElement('iframe'), { src, id: 'framed', style: 'position:fixed;inset:0;width:100%;height:100%' })) }, `/?framed${chat(id).slice(1)}`)
    const frame = await (await page.waitForSelector('#framed')).contentFrame()
    await frame.waitForFunction((selector, value) => document.querySelector(selector)?.textContent.includes(value), {}, card('none'), management.text('management.connections.unavailable'))
    assert.equal(await frame.$(`${CARD} button`), null)
    // Nor does the frame have a page to open for these.
    for (const [state, row] of [['paused', { status: 'paused' }], ['not_allowed', { agents: ['docs'] }]]) {
      cloud.connections = [connection(10, row)]
      await frame.evaluate(() => window.dispatchEvent(new Event('focus')))
      await frame.waitForFunction((selector, value) => document.querySelector(selector)?.textContent.includes(value), {}, card(state), management.text('management.connections.unavailable'))
      assert.equal(await frame.$(`${CARD} button`), null)
    }
  } finally { await page.close() }
  reset()
  page = await open({ path: chat(id), desktop: true })
  try {
    await waitText(page, card('none'), en.text('connections.card.inBrowser'))
    assert.equal(await page.$(`${CARD} [data-connection-connect]`), null)
  } finally { await page.close() }
  reset({ member: true })
  page = await open({ path: chat(id) })
  try {
    await waitText(page, card('ask'), en.text('connections.card.askAdmin'))
    assert.equal(await page.$(`${CARD} button`), null)
    assert.equal(listed(page), 0)
  } finally { await page.close() }
})

test('nothing is offered to continue while a message waits', async () => {
  let release
  reply = new Promise(done => { release = done })
  try {
    const id = await publishing({ working: true })
    reset({ connections: [connection(10)] })
    const page = await open({ path: chat(id) })
    try {
      await page.waitForSelector(`${card('connected')} [data-connection-continue]`, { visible: true })
      assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(id)}/message`, { text: 'I connected it, go on.' })).status, 202)
      await page.waitForSelector('[data-queued-preview]')
      await page.waitForSelector(`${CARD} [data-connection-continue]`, { hidden: true, timeout: 5000 })
      assert.ok(await page.$(card('connected')))
    } finally { await page.close() }
  } finally { release(); reply = Promise.resolve() }
})

test('simple mode returns to the topic that started, whatever another tab opened since', async () => {
  const first = await publishing({ name: 'First site' }), second = await publishing({ name: 'Second site' })
  await host.api('POST', '/api/webui/settings', { mode: 'simple' })
  try {
    for (const from of ['card', 'settings']) {
      reset({ accounts: [team], ...(from === 'settings' ? { connections: [connection(10, { status: 'paused' })] } : {}) })
      const page = await open({ path: '/', simple: first })
      const other = await open({ path: '/', simple: second })
      try {
        await other.waitForSelector(`[data-chat-session-id="${second}"] ${CARD}`)
        await page.bringToFront()
        if (from === 'settings') await click(page, `${CARD} [data-connection-open]`)
        await click(page, `${from === 'card' ? CARD : '[data-simple-setup]'} [data-connection-connect]`)
        await page.waitForSelector(RETURN, { visible: true })
        await page.waitForSelector(`[data-chat-session-id="${first}"]`, { timeout: 5000 })
        assert.equal(await page.$(`[data-chat-session-id="${second}"]`), null)
        if (from === 'settings') continue
        await click(page, `${RETURN} [data-form-dialog-submit]`)
        await page.waitForSelector(`[data-chat-session-id="${first}"] ${card('connected')} [data-connection-continue]`, { visible: true })
      } finally { await page.close(); await other.close() }
    }
  } finally { await host.api('POST', '/api/webui/settings', { mode: 'full' }) }
})

test('conversations without such a result ask for nothing', async () => {
  const id = await publishing()
  for (const result of [
    { provider: 'cloudflare', connections: [{ id: uuid(10), accountId: team.id, accountName: team.name }] },
    { error: 'Cloudflare is limiting requests.', code: 'connection_unavailable', provider: 'cloudflare', reason: 'cloudflare_rate_limited' },
    { output: '{"provider":"cloudflare","connections":[],"reason":"none"}' },
  ]) {
    reset({ result })
    const page = await open({ path: chat(id) })
    try {
      await waitText(page, '[data-chat-timeline="committed"]', 'Use the card below')
      await page.waitForNetworkIdle()
      assert.equal(await page.$(CARD), null)
      assert.equal(listed(page), 0)
    } finally { await page.close() }
  }
})

test('the card in full and simple mode, on desktop and phone', async () => {
  const id = await publishing()
  const own = connection(10, { status: 'reconnect', reconnectReason: 'expired' })
  try {
    for (const mode of ['full', 'simple']) {
      await host.api('POST', '/api/webui/settings', { mode })
      for (const mobile of [false, true]) for (const locale of ['en', 'zh-CN']) for (const [name, options] of [
        ['none', {}], ['reconnect', { connections: [own] }], ['ask', { member: true }], ['connected', { connections: [connection(10)] }],
      ]) {
        reset(options)
        const page = await open({ path: chat(id), mobile, locale, simple: mode === 'simple' && id })
        try {
          await page.waitForSelector(card(name), { visible: true })
          assert.equal(await fits(page), true)
          await page.waitForNetworkIdle()
          await shot(page, `card-${name}-${mode}-${mobile ? 'phone' : 'desktop'}-${locale}`)
        } finally { await page.close() }
      }
    }
    // Simple mode has no Management; the card opens the page in its settings.
    reset({ connections: [connection(10, { status: 'paused' })] })
    const page = await open({ path: chat(id), simple: id })
    try {
      await click(page, `${CARD} [data-connection-open]`)
      await click(page, `[data-simple-setup] ${SECTION} [data-connection-resume]`)
      await page.waitForSelector(`${SECTION} [data-connection-status="active"]`)
      await click(page, '[data-simple-setup-close]')
      await page.waitForSelector(`${card('connected')} [data-connection-continue]`, { visible: true })
    } finally { await page.close() }
  } finally { await host.api('POST', '/api/webui/settings', { mode: 'full' }) }
})
