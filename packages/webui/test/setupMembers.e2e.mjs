// Management › Members for a hosted space with account sign-in, against a mock API: members and
// pending invitations, inviting by GitHub username or Google email, cancelling and removing with
// confirmation, the backend's refusals as product copy, Chinese, and its absence without accounts.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { catalog } from './i18nCatalog.mjs'
import { chooseSelectOption, closeMultiSelect, openMultiSelect, toggleMultiSelectOption } from './selectDriver.mjs'
import { screenshotDir as screenshotDirFor } from './screenshots.mjs'
import { answerConfirm } from './confirmDialogDriver.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const entry = (path) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const screenshotDir = screenshotDirFor(import.meta.url)
const en = await catalog('members'),
  zh = await catalog('members', 'zh-CN')
const avatar = await readFile(new URL('../public/icon-192.png', import.meta.url))

const alice = { id: '11111111-1111-4111-8111-111111111111', displayName: 'Alice Example', avatarUrl: 'https://avatars.example.test/alice.png', identities: [{ provider: 'github', value: 'alice', emailVerified: false }] }
const launch = { id: 'studio/launch', displayName: 'Launch plan', agent: 'studio' }
const bob = { id: '22222222-2222-4222-8222-222222222222', displayName: null, avatarUrl: null, identities: [{ provider: 'google', value: 'bob@example.test', emailVerified: true }] }
let api, browser, server, origin

function freshApi(accounts = true) {
  return {
    accounts,
    requests: [],
    members: [
      { account: alice, role: 'admin', sessions: [], addedAt: '2026-12-10T08:00:00+00:00', addedBy: null },
      { account: bob, role: 'guest', sessions: ['studio/launch', 'research/*'], addedAt: '2026-12-12T08:00:00+00:00', addedBy: alice.id },
    ],
    invites: [{ id: '33333333-3333-4333-8333-333333333333', provider: 'github', value: 'carol', role: 'admin', sessions: [], createdAt: '2026-12-13T08:00:00+00:00', expiresAt: '2026-12-20T08:00:00+00:00', createdBy: alice.id }],
    refuse: null,
  }
}

async function fixtureBundle() {
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import StandaloneManagement from ${entry('../src/management/StandaloneManagement.tsx')}
    import { setAccountLogin } from ${entry('../src/accountLogin.ts')}
    import { initializeLocale } from ${entry('../src/i18n/index.ts')}
    import { initializeThemeRuntime } from ${entry('../src/theme/index.ts')}
    initializeThemeRuntime()
    setAccountLogin(${JSON.stringify(alice.id)})
    void initializeLocale().then(() => createRoot(document.getElementById('root')).render(
      React.createElement('div', { style: { height: '100vh' } }, React.createElement(StandaloneManagement, { initialSection: 'members' }))))
  `
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: { contents: source, loader: 'tsx', resolveDir: packageRoot, sourcefile: 'setup-members-fixture.tsx' },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false,
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

const json = (response, code, body) => { response.writeHead(code, { 'Content-Type': 'application/json' }); response.end(body === undefined ? '' : JSON.stringify(body)) }

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find((name) => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the Setup members test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const bundle = await fixtureBundle()
  server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname
    let body = ''
    for await (const chunk of request) body += chunk
    if (path.startsWith('/api/setup/members') || path === '/api/auth/methods') api.requests.push({ method: request.method, path, body })
    if (path === '/api/auth/methods') return api.accounts ? json(response, 200, { accountsUrl: 'https://cloud.example.test', tenant: 'alpha', providers: ['github', 'google'] }) : json(response, 401, { error: 'Unauthorized' })
    if (path === '/api/session-list/by-id') return json(response, 200, { results: [{ requestedId: 'studio/launch', session: launch }] })
    if (path === '/api/session-list/sidebar') return json(response, 200, { sessions: [launch, { id: 'news/week', displayName: 'Weekly highlights', agent: 'news' }] })
    if (path === '/api/session-list/search') return json(response, 200, { sessions: [{ id: 'studio/brief', displayName: 'Design brief', agent: 'studio' }] })
    if (path === '/api/agents') return json(response, 200, { agents: [{ id: 'studio', displayName: 'Design Studio' }, { id: 'research', displayName: 'Research' }, { id: 'news', displayName: 'News desk' }] })
    if (path.startsWith('/api/setup/members')) {
      if (!api.accounts) return json(response, 404, { error: 'Not found' })
      if (api.refuse) { const [status, code] = api.refuse; api.refuse = null; return json(response, status, { code, error: code }) }
      if (request.method === 'GET') {
        if (api.failNextGet) { api.failNextGet = false; return json(response, 503, { error: 'unavailable' }) }
        // A held read answers later with the list as it was when it arrived.
        const snapshot = { members: [...api.members], invites: [...api.invites], availableAgents: [{ id: 'studio', displayName: 'Design Studio' }, { id: 'research', displayName: 'Research' }, { id: 'news', displayName: 'News desk' }] }
        if (api.holdNextGet) { const held = api.holdNextGet; api.holdNextGet = null; await held }
        return json(response, 200, snapshot)
      }
      if (request.method === 'POST') {
        const invite = JSON.parse(body)
        api.invites.push({ id: '44444444-4444-4444-8444-444444444444', provider: invite.provider, value: invite.value.toLowerCase(), role: invite.role, sessions: invite.sessions, createdAt: '2026-12-13T09:00:00+00:00', expiresAt: '2026-12-20T09:00:00+00:00', createdBy: alice.id })
        return json(response, 201, { id: '44444444-4444-4444-8444-444444444444' })
      }
      const id = path.split('/').pop()
      if (request.method === 'PATCH') Object.assign(api.members.find(item => item.account.id === id), JSON.parse(body))
      else if (path.includes('/invites/')) api.invites = api.invites.filter(item => item.id !== id)
      else api.members = api.members.filter(item => item.account.id !== id)
      response.writeHead(204); response.end(); return
    }
    if (path === '/api/setup/status') return json(response, 200, { oobe: false, models: { exists: true, path: 'models.yaml', templatePath: '', providerCount: 1, defaultModel: 'm/m', rawYaml: 'default: m/m\n', hasPlaceholderSecrets: false, placeholderProviders: [] }, config: { appConfigPath: 'config.yaml', rawYaml: '', channelsYaml: '', channelCount: 0 }, channels: [] })
    if (path === '/api/setup/authorization') return json(response, 200, { exists: false, yaml: '', revision: 'absent' })
    if (path.startsWith('/api/')) return json(response, 404, { error: 'Not found' })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'] })
})

after(async () => {
  await browser?.close()
  await new Promise((resolve) => server?.close(resolve))
})

async function open({ locale, mobile = false, accounts = true } = {}) {
  api = freshApi(accounts)
  const page = await browser.newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1440, height: 900 })
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: mobile ? 'dark' : 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }])
  await page.evaluateOnNewDocument((value) => {
    if (value) localStorage.setItem('foxwarm_locale_v1', value)
    else localStorage.removeItem('foxwarm_locale_v1')
  }, locale ?? null)
  await page.setRequestInterception(true)
  page.on('request', request => request.url().startsWith('https://avatars.example.test/') ? request.respond({ status: 200, contentType: 'image/png', body: avatar }) : request.continue())
  await page.goto(origin)
  return page
}
const text = (page, selector) => page.$eval(selector, (element) => element.textContent)
const waitText = (page, selector, value) => page.waitForFunction((s, v) => document.querySelector(s)?.textContent === v, {}, selector, value)
async function shot(page, name) {
  if (!screenshotDir) return
  await page.waitForFunction(() => [...document.images].every(image => image.complete))
  await page.screenshot({ captureBeyondViewport: false, path: `${screenshotDir}/${name}.png` })
}
/** Answers the next confirmation, returning its message. */
const confirmNext = (page, accept) => answerConfirm(page, accept)

async function memberAction(page, id, action) {
  await page.click(`[data-member="${id}"] button`)
  await (await page.waitForSelector(`[data-context-menu-key="${action}"]`, { visible: true })).click()
}

async function openInvite(page) {
  await page.click('[data-invite-member]')
  await page.waitForSelector('[data-member-dialog="invite"]', { visible: true })
}

test('members and invitations list with the signed-in account marked, in both languages', async () => {
  for (const [locale, messages] of [['en', en], ['zh-CN', zh]])
    for (const mobile of [false, true]) {
      const page = await open({ locale, mobile })
      try {
        await page.waitForSelector(`[data-member="${bob.id}"]`)
        assert.equal(await text(page, mobile ? '.mobile-management-section h1' : '[data-management-group="instance"] [data-management-nav="members"]'), messages.text('members.tab'))
        assert.equal(await text(page, `[data-member="${alice.id}"] [data-member-you]`), messages.text('members.you'))
        assert.equal(await page.$(`[data-member="${bob.id}"] [data-member-you]`), null)
        assert.match(await text(page, `[data-member="${alice.id}"]`), /GitHub · alice/)
        assert.equal(await page.$eval('[data-invite] .break-all', element => element.textContent), 'GitHub · carol')
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
        await page.waitForFunction(id => document.querySelector(`[data-member="${id}"]`).textContent.includes('Launch plan'), {}, bob.id)
        assert.match(await text(page, `[data-member="${bob.id}"]`), /Design Studio/)
        const variant = `${mobile ? 'mobile' : 'desktop'}-${locale}`
        await shot(page, `setup-members-${variant}`)
        await memberAction(page, bob.id, 'edit')
        await page.waitForSelector('[data-member-dialog="edit"]', { visible: true })
        await shot(page, `edit-${variant}`)
        await page.click('[data-member-scopes] [data-multi-select-remove]')
        await page.click('[data-form-dialog-submit]')
        await page.waitForSelector('[data-member-dialog]', { hidden: true })
        assert.deepEqual(api.members[1].sessions, ['research/*'])
        await openInvite(page)
        await page.type('#setup-member-value', 'david')
        await openMultiSelect(page, '#member-scope')
        await page.waitForSelector('[data-multi-select-option="studio/launch"]')
        assert.deepEqual(await page.$$eval('[data-multi-select-option]', rows => rows.map(row => row.dataset.multiSelectOption)), ['studio/*', 'studio/launch', 'research/*', 'news/*', 'news/week'])
        await shot(page, `picker-${variant}`)
        await page.type('[data-multi-select-search]', 'brief')
        await toggleMultiSelectOption(page, '#member-scope', 'studio/brief')
        // The list stays open for more choices; the choice is already a chip in the field.
        if (!mobile) {
          await page.click('[data-multi-select-search]', { clickCount: 3 })
          await page.keyboard.press('Backspace')
          await toggleMultiSelectOption(page, '#member-scope', 'news/*')
        }
        await closeMultiSelect(page, '#member-scope')
        assert.match(await text(page, '[data-member-scopes] [data-multi-select-chip="studio/brief"]'), /Design brief.*Design Studio/)
        await shot(page, `invite-${variant}`)
        await page.click('[data-form-dialog-submit]')
        await page.waitForSelector('[data-member-dialog]', { hidden: true })
        assert.deepEqual(api.invites.at(-1).sessions, mobile ? ['studio/brief'] : ['studio/brief', 'news/*'])
        assert.equal(api.invites.at(-1).role, 'guest')
      } finally { await page.close() }
    }
})

test('inviting validates the handle, sends the provider and value, and shows refusals as product copy', async () => {
  const page = await open()
  try {
    await page.waitForSelector('[data-invite]')
    await openInvite(page)
    await chooseSelectOption(page, '#member-role', 'admin')
    await page.type('#setup-member-value', '@dave')
    await page.click('[data-form-dialog-submit]')
    await waitText(page, '[data-member-dialog] [role=alert]', en.text('members.error.invalidGithub'))
    await page.$eval('#setup-member-value', input => { input.select() })
    await page.keyboard.press('Backspace')
    await chooseSelectOption(page, '#setup-member-provider', 'google')
    await page.type('#setup-member-value', 'Dave@Example.test')
    api.refuse = [409, 'already_invited']
    await page.click('[data-form-dialog-submit]')
    await waitText(page, '[data-member-dialog] [role=alert]', en.text('members.error.alreadyInvited'))
    await shot(page, 'setup-members-invite-error-desktop-en')
    await page.click('[data-form-dialog-submit]')
    await waitText(page, '[data-setup-members] [role=status]', en.text('members.invite.sent', { name: 'Google · dave@example.test' }))
    assert.deepEqual(JSON.parse(api.requests.filter(r => r.method === 'POST').at(-1).body), { provider: 'google', value: 'Dave@Example.test', role: 'admin', sessions: [] })
    await page.waitForFunction(() => document.querySelectorAll('[data-invite]').length === 2)
  } finally { await page.close() }
})

test('cancelling and removing ask first; the last administrator is protected', async () => {
  const page = await open()
  try {
    await page.waitForSelector('[data-invite]')
    const invite = api.invites[0].id
    let question = confirmNext(page, false)
    await page.click(`[data-invite="${invite}"] button`)
    assert.equal(await question, en.text('members.invites.cancelConfirm', { name: 'GitHub · carol' }))
    assert.equal(api.requests.some(r => r.method === 'DELETE'), false)
    question = confirmNext(page, true)
    await page.click(`[data-invite="${invite}"] button`)
    await question
    await waitText(page, '[data-setup-members] [role=status]', en.text('members.invites.cancelled'))
    assert.ok(api.requests.some(r => r.method === 'DELETE' && r.path === `/api/setup/members/invites/${invite}`))

    question = confirmNext(page, true)
    await memberAction(page, bob.id, 'remove')
    assert.equal(await question, en.text('members.removeTitle'))
    await waitText(page, '[data-setup-members] [role=status]', en.text('members.removed', { name: 'bob@example.test' }))
    await page.waitForFunction(id => !document.querySelector(`[data-member="${id}"]`), {}, bob.id)

    api.refuse = [409, 'last_admin']
    question = confirmNext(page, true)
    await memberAction(page, alice.id, 'remove')
    assert.equal(await question, en.text('members.removeSelfTitle'))
    await waitText(page, '[data-setup-members] > section > [role=alert]', en.text('members.error.lastAdmin'))
    await shot(page, 'setup-members-last-member-desktop-en')
  } finally { await page.close() }
})

test('a Chinese refusal and the absence of Members without account sign-in', async () => {
  let page = await open({ locale: 'zh-CN' })
  try {
    await page.waitForSelector(`[data-member="${bob.id}"]`)
    api.refuse = [409, 'last_member']
    const question = confirmNext(page, true)
    await memberAction(page, bob.id, 'remove')
    await question
    await waitText(page, '[data-setup-members] > section > [role=alert]', zh.text('members.error.lastAdmin'))
    await shot(page, 'setup-members-last-member-desktop-zh-CN')
  } finally { await page.close() }
  page = await open({ accounts: false })
  try {
    await page.waitForSelector('[data-management-nav="appearance"]')
    await page.waitForFunction(() => document.querySelector('[data-management-slot="members"] p') && !document.querySelector('[data-setup-members]'))
    assert.equal(await page.$('[data-management-nav="members"]'), null)
    await page.type('[data-management-search]', 'invite')
    assert.equal(await page.$('[data-management-nav="members"]'), null)
    assert.equal(api.requests.some(r => r.path.startsWith('/api/setup/members')), false)
  } finally { await page.close() }
})

test('only the latest read is shown, and a failed reread says so with the list still there', async () => {
  const page = await open()
  try {
    await page.waitForSelector('[data-invite]')
    // A Setup Refresh whose answer arrives after a cancellation and its own reread.
    let release; api.holdNextGet = new Promise(resolve => { release = resolve })
    const refresh = await page.waitForSelector('[data-setup-refresh]')
    await refresh.click()
    while (api.holdNextGet) await new Promise(resolve => setTimeout(resolve, 20)) // The refresh read has arrived.
    const invite = api.invites[0].id
    const question = confirmNext(page, true)
    await page.click(`[data-invite="${invite}"] button`)
    await question
    await waitText(page, '[data-setup-members] [role=status]', en.text('members.invites.cancelled'))
    await page.waitForFunction(() => !document.querySelector('[data-invite]'))
    release()
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(await page.$('[data-invite]'), null, 'the stale list is not applied')

    // An invitation that succeeds while the reread fails.
    api.failNextGet = true
    await openInvite(page)
    await chooseSelectOption(page, '#member-role', 'admin')
    await page.type('#setup-member-value', 'dave')
    await page.click('[data-form-dialog-submit]')
    await page.waitForSelector('[data-members-load-failed]')
    assert.equal(await page.$eval('[data-members-load-failed] span', element => element.textContent), en.text('members.loadFailed'))
    assert.ok(await page.$(`[data-member="${bob.id}"]`), 'the list stays')
    await page.click('[data-members-load-failed] button')
    await page.waitForSelector('[data-invite]')
    assert.equal(await page.$('[data-members-load-failed]'), null)
    assert.match(await page.$eval('[data-invite]', element => element.textContent), /GitHub · dave/)
  } finally { await page.close() }
})
