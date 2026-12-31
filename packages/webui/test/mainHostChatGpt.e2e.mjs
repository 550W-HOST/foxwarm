// Using a ChatGPT plan, from first run to a reply, in the shipped App against a real Main and a
// loopback stand-in for OpenAI. Debug Main reads the stand-in's address from FOXWARM_TEST_CHATGPT_ORIGIN.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes desktop and phone screenshots in Chinese.
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createChatGptPeer } from '../../../dotnet/Foxwarm.Tests/ChatGpt/Fixtures/chatgpt-peer.mjs'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const directory = process.env.FOXWARM_SCREENSHOT_DIR
// Widths only: turning touch emulation on reloads the page and drops the sign-in on it.
const desktop = { width: 1280, height: 860 }, phone = { width: 390, height: 844 }

async function start(name, options) {
  if (directory) await mkdir(directory, { recursive: true })
  const peer = await createChatGptPeer()
  let fixture
  const close = async () => { try { await fixture?.cleanup() } finally { await peer.close() } }
  try {
    fixture = await createHostFixture(name, { ...options, env: { FOXWARM_TEST_CHATGPT_ORIGIN: peer.url } })
    await fixture.start()
    return { peer, fixture, close, ...await open(fixture) }
  } catch (error) { await close(); throw error }
}

async function open(fixture) {
  const page = await fixture.openApp()
  await page.setViewport(desktop)
  if (directory) {
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
  }
  const shoot = async (label, phoneToo = true) => {
    if (!directory) return
    for (const [suffix, viewport] of [['desktop', desktop], ...(phoneToo ? [['phone', phone]] : [])]) {
      await page.setViewport(viewport); await sleep(500)
      await page.screenshot({ path: join(directory, `${label}-${suffix}.png`), captureBeyondViewport: false })
    }
    if (phoneToo) { await page.setViewport(desktop); await sleep(500) }
  }
  const see = selector => page.waitForSelector(selector, { visible: true, timeout: 15_000 })
  // Model actions stay disabled until the page has checked the saved models. The sign-in opens its
  // own tab; bring the App back to keep working in it.
  const press = async selector => {
    const enabled = selector + ':not(:disabled)'
    await see(enabled); await page.click(enabled); await page.bringToFront()
  }
  return { page, shoot, see, press }
}

test('first run signs in to ChatGPT, replies on the plan and manages the account', async () => {
  const { peer, fixture, page, shoot, see, press, close } = await start('chatgpt')
  try {
    // The scope note is on screen before anything is authorized.
    await see('[data-chatgpt-offer]')
    await shoot('oobe-start')
    peer.state.decision = 'hold'
    await press('[data-chatgpt-continue]')
    await see('[data-chatgpt-waiting] [data-chatgpt-open]')
    await shoot('oobe-waiting')
    const waiting = await page.$eval('[data-chatgpt-open]', node => node.href)
    assert.equal(new URL(waiting).searchParams.get('redirect_uri'), fixture.origin + '/auth/callback')
    await press('[data-chatgpt-cancel]')
    await see('[data-chatgpt-offer]')
    await until(async () => !(await fixture.api('GET', '/api/setup/chatgpt')).body.signIn, 'sign-in cancelled')
    peer.state.decision = 'approve'
    assert.match(await (await fetch(waiting)).text(), /Sign-in didn't finish/)
    assert.equal(peer.state.exchanges, 0)
    const abandoned = peer.state.clients

    peer.state.decision = 'decline'
    await press('[data-chatgpt-continue]')
    await see('[data-chatgpt-failure="declined"]')
    await shoot('oobe-declined')
    peer.state.decision = 'identity'
    await press('[data-chatgpt-retry]')
    await see('[data-chatgpt-failure="no-plan"]')
    peer.state.decision = 'approve'
    await press('[data-chatgpt-retry]')

    // Every listed model is offered with the account's own context window, in its order.
    await see('[data-chatgpt-models] [data-add-model-row]')
    assert.deepEqual(await page.$$eval('[data-add-model-row]', rows => rows.map(row => [row.dataset.addModelRow, row.querySelector('input').checked])),
      [['gpt-6.3-astra', true], ['gpt-6.2-sol', true]])
    assert.match(await page.$eval('[data-add-model-row="gpt-6.3-astra"]', row => row.textContent), /500K/)
    await shoot('oobe-connected')
    assert.match(await page.$eval('[data-chatgpt-models]', node => node.textContent), /Signed in to ChatGPT.*Save and continue/)
    await press('[data-add-confirm]')
    await see('[data-mode-choice]')
    const yaml = await readFile(fixture.modelPath, 'utf8')
    assert.match(yaml, /^default: chatgpt\/gpt-6\.3-astra$/m)
    assert.match(yaml, /chatgpt:\n\s+service: chatgpt\n\s+webSearch: true\n\s+models:/)
    assert.doesNotMatch(yaml, /apiKey|baseUrl|cgpt-/)

    await press('[data-mode-option="full"]')
    await press('[data-mode-choice-continue]')
    await page.waitForSelector('.foxwarm-chat-messages [data-chat-message-anchor-key]', { timeout: 15_000 })
    const say = async text => assert.equal((await fixture.api('POST', '/api/sessions/main/message', { text })).status, 202)
    const shows = text => page.waitForFunction(wanted => document.querySelector('.foxwarm-chat-messages')?.textContent.includes(wanted), { timeout: 20_000 }, text)
    await say('Hello there.')
    await shows(peer.state.reply)
    assert.ok(peer.state.requests.every(request => request.transport === 'http' && request.headers.session_id === request.body.prompt_cache_key))
    assert.ok(peer.state.requests.at(-1).body.tools.some(tool => tool.type === 'web_search'), 'a new ChatGPT provider searches the web')

    await press('.foxwarm-model-selector-trigger')
    await see('[data-model-chatgpt-plan] [data-chatgpt-usage]')
    await shoot('chat-picker', false)
    await page.keyboard.press('Escape')

    // The limit stops at once and offers the account's usage page first.
    const before = peer.state.requests.length
    peer.state.failures = [{ status: 429, code: 'subscription_sharing_usage_limit_exceeded' }]
    await say('And another.')
    const card = '[data-event-severity="error"]'
    await see(`${card} [data-chatgpt-usage]`)
    assert.equal(peer.state.requests.length, before + 1)
    assert.equal(await page.$eval(`${card} [data-chatgpt-usage]`, link => link.href), 'https://chatgpt.com/settings/usage')
    assert.equal(await page.$eval(`${card} h3 a`, link => link.href), 'https://chatgpt.com/settings/usage')
    await shoot('chat-limit')

    const rejected = { status: 401, code: 'subscription_sharing_invalid_user' }
    peer.state.failures = [rejected, rejected]
    await say('Try verifying the account.')
    await shows("ChatGPT couldn't verify your sign-in.")
    await see(`${card} [data-event-action="open-model-settings"]`)
    assert.equal((await fixture.api('GET', '/api/setup/chatgpt')).body.state, 'connected')

    // Management shows the account, announces a new model and keeps the models across a sign-out.
    peer.state.models.unshift({ ...peer.state.models[0], slug: 'gpt-6.4-astra', display_name: 'GPT-6.4 Astra' })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await see('[data-chatgpt-new-models]')
    assert.match(await page.$eval('[data-chatgpt-new-models]', node => node.textContent), /GPT-6\.4 Astra/)
    const row = '[data-provider-row="chatgpt"]'
    assert.match(await page.$eval(row, node => node.textContent), /you@example\.com/)
    assert.match(await page.$eval('[data-model-row="chatgpt/gpt-6.3-astra"]', node => node.textContent), /\$10 \/ \$40/)
    await shoot('manage-connected')
    peer.state.modelsStatus = 401
    await press('[data-provider-test="chatgpt"]')
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes("ChatGPT's model list couldn't be loaded"), { timeout: 15_000 }, row)
    assert.equal((await fixture.api('GET', '/api/setup/chatgpt')).body.state, 'connected')
    peer.state.modelsStatus = 200
    await press('[data-chatgpt-new-models] button')
    await see('[data-chatgpt-models] [data-add-model-row="gpt-6.4-astra"]')
    await page.keyboard.press('Escape')

    await press('[data-chatgpt-sign-out]')
    await see('[data-confirm-dialog]')
    await shoot('manage-signout', false)
    await page.evaluate(() => [...document.querySelectorAll('[data-confirm-dialog] button')].at(-1).click())
    await see('[data-chatgpt-reconnect]')
    assert.equal(peer.state.revocations, 1)
    await shoot('manage-reconnect')
    await say('Anyone there?')
    await until(async () => JSON.stringify((await fixture.api('GET', '/api/sessions/main/history')).body).includes('chatgpt-sign-in'), 'signed-out request names its cause')

    // Another account needs its own registration, chosen explicitly.
    peer.state.subject = 'user-2'; peer.state.email = 'other@example.com'
    await press('[data-chatgpt-reconnect] [data-chatgpt-continue]')
    await see('[data-chatgpt-dialog] [data-chatgpt-failure="other-account"]')
    await shoot('manage-other-account', false)
    await press('[data-chatgpt-another]')
    await page.waitForFunction(selector => !document.querySelector('[data-chatgpt-dialog]') && !document.querySelector('[data-chatgpt-reconnect]')
      && document.querySelector(selector)?.textContent.includes('other@example.com'), { timeout: 15_000 }, row)
    assert.equal(peer.state.clients - abandoned, 2)
  } finally {
    await close()
  }
})

test('plan limits stop a title, a turn, a timer and compaction independently', async () => {
  const peer = await createChatGptPeer()
  const fixture = await createHostFixture('chatgpt-limits', { env: { FOXWARM_TEST_CHATGPT_ORIGIN: peer.url } })
  try {
    await appendFile(join(fixture.data, 'state/config.yaml'), 'sessionAutoTitle: true\n')
    await fixture.start()
    const post = async (path, body) => {
      const result = await fixture.api('POST', path, body)
      assert.ok(result.status < 300, JSON.stringify(result.body))
      return result.body
    }
    const { sessionId } = await post('/api/sessions', { agentId: 'main', sessionId: 'limits' })
    const route = `/api/sessions/${encodeURIComponent(sessionId)}`
    const say = text => post(route + '/message', { text })
    const signIn = await post('/api/setup/chatgpt/sign-in', { pageUrl: fixture.origin })
    await fetch(signIn.authorizationUrl)
    await fixture.save('default: chatgpt/gpt-6.3-astra\nproviders:\n  chatgpt:\n    service: chatgpt\n    models: [gpt-6.3-astra]\n')
    const history = async () => (await fixture.api('GET', route + '/history')).body
    const limits = async n => until(async () => {
      const { session, messages } = await history()
      return !session.busy && messages.filter(row => row.__meta?.retry?.cause === 'chatgpt-usage-limit').length === n
    }, `${n} limit notices`)
    const limit = { status: 429, code: 'subscription_sharing_usage_limit_exceeded' }
    peer.state.failures = [limit, limit]
    await say('Give this project a useful short name.')
    await limits(1)
    await until(() => peer.state.requests.length === 2, 'turn and automatic title')
    assert.equal(peer.state.requests.filter(request => !request.body.tools?.length).length, 1)
    peer.state.failures = [limit]
    await say('/timer create --after-seconds 1 Check the project')
    await limits(2)
    assert.equal(peer.state.requests.length, 3)
    // Leave enough material outside the retained tail for a real compact-plan request.
    for (const text of ['Project notes. '.repeat(800), 'Summarize the project.']) {
      peer.state.reply = 'Done: ' + text
      await say(text)
      await until(async () => {
        const { session, messages } = await history()
        return !session.busy && JSON.stringify(messages).includes(peer.state.reply)
      }, 'next independent turn succeeds')
    }
    peer.state.failures = [limit]
    await say('/compact')
    await limits(3)
    assert.equal((await history()).messages.at(-1).__meta.sessionNotice.source, 'compaction')
    assert.equal(peer.state.requests.length, 6)
    assert.equal(peer.state.refreshes, 0)
  } finally {
    await fixture.cleanup(); await peer.close()
  }
})

test('an interrupted sign-in continues after a reload and a signed-in account stays manageable', async () => {
  const { peer, fixture, page, shoot, see, press, close } = await start('chatgpt-resume')
  const reload = async () => { await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page) }
  try {
    peer.state.decision = 'hold'
    await press('[data-chatgpt-continue]')
    await see('[data-chatgpt-waiting] [data-chatgpt-open]')
    await reload()
    await see('[data-chatgpt-waiting] [data-chatgpt-open]')
    // Cancelled elsewhere: the page says so instead of waiting on.
    await fixture.api('POST', '/api/setup/chatgpt/sign-in/cancel', {})
    await see('[data-chatgpt-failure="interrupted"]')

    // Signed in, but the list fails: the reason and Retry, never an endless spinner.
    peer.state.decision = 'approve'; peer.state.modelsStatus = 500
    await press('[data-chatgpt-retry]')
    await see('[data-chatgpt-list-retry]')
    await shoot('oobe-list-failed')
    peer.state.modelsStatus = 200
    await press('[data-chatgpt-list-retry]')
    await see('[data-chatgpt-models] [data-add-model-row]')

    // Left before adding the provider: the account is shown and can be changed or signed out.
    await reload()
    await see('[data-chatgpt-signed-in]')
    assert.match(await page.$eval('[data-chatgpt-signed-in]', node => node.textContent), /you@example\.com/)
    await shoot('oobe-signed-in')
    peer.state.modelsStatus = 403; peer.state.subject = 'user-2'; peer.state.email = 'other@example.com'
    await press('[data-chatgpt-signed-in] [data-chatgpt-another]')
    await see('[data-chatgpt-failure="not-eligible"] [data-chatgpt-another]')
    await press('[data-add-back]')
    await page.waitForFunction(() => document.querySelector('[data-chatgpt-signed-in]')?.textContent.includes('other@example.com'), { timeout: 15_000 })
    peer.state.revokeStatus = 400
    await press('[data-chatgpt-sign-out]')
    await see('[data-chatgpt-offer] [role="alert"]')
    assert.equal(await page.$('[data-chatgpt-signed-in]'), null)
    peer.state.revokeStatus = 200
    await press('[data-chatgpt-offer] [role="alert"] button')
    await page.waitForFunction(() => !document.querySelector('[data-chatgpt-offer] [role="alert"]'), { timeout: 15_000 })
    assert.equal((await fixture.api('GET', '/api/setup/chatgpt')).body.state, 'signed-out')
  } finally {
    await close()
  }
})

test('closing Add provider after signing in to ChatGPT asks first', async () => {
  const { fixture, page, see, press, close } = await start('chatgpt-close')
  try {
    await fixture.save('default: local/one\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    models: [one]\n')
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
    await press('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'models')
    await press('[data-add-provider-btn]')
    await press('[data-chatgpt-continue]')
    await see('[data-chatgpt-models] [data-add-model-row]')
    assert.match(await page.$eval('[data-chatgpt-models]', node => node.textContent), /Signed in to ChatGPT.*Add models and save/)
    await page.keyboard.press('Escape')
    await see('[data-confirm-dialog]')
    assert.match(await page.$eval('[data-confirm-dialog]', node => node.textContent), /signed in to ChatGPT, but haven't added any models/)
    await press('[data-confirm-dialog-cancel]')
    await see('[data-chatgpt-models] [data-add-model-row]')
    await press('[data-add-provider-dialog] [data-chatgpt-models] + div .fw-button:not(.fw-button-primary)')
    await see('[data-confirm-dialog]')
    await press('[data-confirm-dialog-confirm]')
    await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })
    assert.equal(await page.$('[data-models-unsaved]'), null)
  } finally {
    await close()
  }
})

test('ChatGPT added from Management searches the web until its switch is turned off', async () => {
  const { fixture, page, see, press, close } = await start('chatgpt-search')
  const dialog = '[data-provider-settings-dialog="chatgpt"]', control = `${dialog} [data-provider-web-search] [role="switch"]`
  const checked = () => page.$eval(control, node => node.getAttribute('aria-checked'))
  const openSettings = async key => {
    const row = `[data-provider-row="${key}"] > button`
    await see(row)
    if (await page.$eval(row, node => node.getAttribute('aria-expanded')) !== 'true') await page.click(row)
    await press(`[data-provider-settings="${key}"]`)
    await see(`[data-provider-settings-dialog="${key}"]`)
  }
  const saveDraft = async () => {
    await press('[data-save-bar-save]')
    await until(async () => !(await page.$('[data-models-unsaved]')) && await page.$eval('[data-save-bar-save]', node => node.disabled), 'models saved')
  }
  const shootThemes = async (label, viewport) => {
    if (!directory) return
    await page.setViewport(viewport)
    for (const theme of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
      await sleep(500)
      await page.screenshot({ path: join(directory, `${label}-${theme}.png`), captureBeyondViewport: false })
    }
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
    await page.setViewport(desktop)
  }
  try {
    await fixture.save('default: local/one\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    models: [one]\n')
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
    await press('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'models')
    await press('[data-add-provider-btn]')
    await press('[data-chatgpt-continue]')
    await see('[data-chatgpt-models] [data-add-model-row]')
    await press('[data-add-confirm]')
    await see('[data-provider-row="chatgpt"]')
    await saveDraft()
    assert.match(await readFile(fixture.modelPath, 'utf8'), /service: chatgpt\n\s+webSearch: true\n/)

    await openSettings('chatgpt')
    assert.equal(await checked(), 'true')
    // The service can't change, so it is text rather than a control; the API type can.
    assert.match(await page.$eval(`${dialog} [data-provider-fixed="service"]`, node => node.textContent), /ChatGPT$/)
    assert.equal((await page.$$(`${dialog} [role="combobox"]:not([hidden] *)`)).length, 1)
    await shootThemes('provider-settings-chatgpt', desktop)
    await page.click(control)
    assert.equal(await checked(), 'false')
    await press(`${dialog} button[type="submit"]`)
    // The row's badge follows the draft before anything is saved.
    await page.waitForFunction(() => !document.querySelector('[data-provider-row="chatgpt"] [data-model-web-search]'), { timeout: 15_000 })
    await saveDraft()
    assert.match(await readFile(fixture.modelPath, 'utf8'), /webSearch: false/)

    await openSettings('local')
    assert.equal(await page.$eval('[data-provider-settings-dialog] [data-provider-web-search] [role="switch"]', node => node.getAttribute('aria-checked')), 'false')
    await shootThemes('provider-settings-desktop', desktop)
    await shootThemes('provider-settings-phone', phone)
  } finally {
    await close()
  }
})

test('a page on another address finishes by pasting where the browser ended', async () => {
  const { peer, fixture, page, shoot, see, press, close } = await start('chatgpt-remote', {
    chromeArgs: ['--no-proxy-server', '--host-resolver-rules=MAP fox.example 127.0.0.1'],
    onPage: page => { const go = page.goto.bind(page); page.goto = (url, options) => go(String(url).replace('127.0.0.1', 'fox.example'), options) },
  })
  try {
    await press('[data-chatgpt-continue]')
    await see('[data-chatgpt-paste]')
    await shoot('oobe-paste')
    await page.type('[data-chatgpt-address]', 'https://chatgpt.com/')
    await press('[data-chatgpt-paste] [type="submit"]')
    await see('[data-chatgpt-paste] [role="alert"]')
    const link = await page.$eval('[data-chatgpt-open]', node => node.href)
    const ended = (await fetch(link, { redirect: 'manual' })).headers.get('location')
    assert.match(ended, /^http:\/\/127\.0\.0\.1:18455\/auth\/callback\?/)
    await page.$eval('[data-chatgpt-address]', node => node.select())
    await page.type('[data-chatgpt-address]', ended)
    await press('[data-chatgpt-paste] [type="submit"]')
    await see('[data-chatgpt-models] [data-add-model-row]')
    assert.equal((await fixture.api('GET', '/api/setup/chatgpt')).body.state, 'connected')
    assert.equal(peer.state.exchanges, 1)
  } finally {
    await close()
  }
})
