// API keys in Setup › Models on a real Main:
// - a key several services could have issued asks whose it is, and goes nowhere before the answer;
// - a refused key stops the first save with a way to save anyway, and an unreachable service doesn't;
// - a refused key in a conversation leads to one dialog that checks and saves its replacement into
//   the same secret, or into a new one when another provider keeps the old key;
// - a key stays with the address it was saved for, and an unfinished save changes nothing.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light, dark and phone screenshots in English and Chinese.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import YAML from 'yaml'
import { chooseManagementSection, createHostFixture, openModelsYaml, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const DESKTOP = { width: 1440, height: 900 }
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const GOOD = 'sk-synthetic-good-key-0001'
const BAD = 'sk-synthetic-wrong-key-0002'
const REPLACE = '[data-replace-key-dialog]'

/** An OpenAI-compatible service that accepts only GOOD. */
async function startService() {
  const requests = []
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const auth = req.headers.authorization || ''
    requests.push({ path: req.url, auth, headers: req.headers })
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    // It repeats the key it got, which must reach neither the page nor the request records.
    if (auth !== `Bearer ${GOOD}`) return json(401, { error: { message: `Invalid Authentication: ${auth.replace('Bearer ', '')} ${req.headers['x-credential'] ?? ''}`.trim(), type: 'invalid_authentication_error' } })
    if (req.url.endsWith('/models')) return json(200, { object: 'list', data: [{ id: 'chat' }] })
    json(404, { error: 'not found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** The current screen in light and dark, on the desktop and on a phone. */
async function capture(page, name, sizes = ['desktop', 'phone']) {
  if (!shots) return
  // A page that is already a phone stays one.
  if (page.viewport().isMobile) sizes = []
  await mkdir(shots, { recursive: true })
  for (const [size, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    if (!sizes.includes(size)) continue
    // Changing isMobile reloads the page in Chromium, so the phone keeps the desktop's input type.
    await page.setViewport({ ...viewport, isMobile: false, hasTouch: false })
    for (const theme of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
      await new Promise((resolve) => setTimeout(resolve, 300))
      await page.screenshot({ path: join(shots, `${name}-${size}-${theme}.png`), captureBeyondViewport: false })
    }
  }
  if (page.viewport().isMobile) for (const theme of ['light', 'dark']) {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
    await new Promise((resolve) => setTimeout(resolve, 300))
    await page.screenshot({ path: join(shots, `${name}-phone-${theme}.png`), captureBeyondViewport: false })
  }
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
  if (sizes.includes('phone')) await page.setViewport(DESKTOP)
}

const text = (page, selector) => page.$eval(selector, (element) => element.textContent)
const setLocale = async (page, locale) => {
  await page.evaluate((value) => localStorage.setItem('foxwarm_locale_v1', value), locale)
  await page.reload({ waitUntil: 'networkidle0' })
}
const secretNames = async (fixture) => (await fixture.api('GET', '/api/setup/secrets')).body.secrets.map((secret) => secret.name).sort()

for (const locale of ['zh-CN', 'en']) test(`first run asks whose key it is, offers both sites and checks before saving (${locale})`, async () => {
  const strings = await catalog('setup', locale)
  const fixture = await createHostFixture('setup-keys-first-run')
  try {
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport(DESKTOP)
    // No request leaves for a real service: the browser answers the checks.
    const checks = []
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      if (!request.url().endsWith('/api/setup/models/list')) return void request.continue()
      checks.push(JSON.parse(request.postData()))
      void request.respond({ status: 502, contentType: 'application/json', body: JSON.stringify({
        error: 'The provider rejected the API key (401).', code: 'upstream', reason: 'key-rejected', status: 401, detail: '{"error":{"message":"Invalid Authentication"}}',
      }) })
    })
    await setLocale(page, locale)
    await page.waitForSelector('[data-service-tile="kimi"]', { visible: true })
    // One tile per service, whatever its number of sites.
    assert.equal(await page.$('[data-service-tile="kimi-cn"]'), null)
    await page.type('[data-add-provider-search]', BAD)
    await page.waitForSelector('[data-paste-key-choice]', { visible: true })
    const offered = await page.$$eval('[data-paste-key-service]', (buttons) => buttons.map((button) => button.dataset.pasteKeyService))
    assert.deepEqual(offered, ['openai', 'deepseek', 'kimi', 'qwen', 'minimax', 'custom'])
    assert.equal(checks.length, 0, 'the key goes nowhere before the choice')
    await capture(page, `first-run-key-choice-${locale}`)

    // A service with one site: the refusal asks whether the key is this service's.
    await page.click('[data-paste-key-service="deepseek"]')
    await page.waitForSelector('[data-add-list-error]')
    assert.ok((await text(page, '[data-add-list-error]')).includes(strings.text('setup.failure.keyRejectedService')))
    assert.deepEqual(checks.splice(0).map((check) => check.service), ['deepseek'])
    await page.click('[data-add-back]')
    await page.waitForSelector('[data-paste-key-choice]', { visible: true })

    await page.click('[data-paste-key-service="kimi"]')
    await page.waitForSelector('[data-add-list-error]')
    const [near, far] = locale === 'zh-CN' ? ['kimi-cn', 'kimi'] : ['kimi', 'kimi-cn']
    assert.deepEqual(checks.map((check) => check.service), [near])
    // Neither the YAML nor protocol names are in the way of a ready-made service.
    assert.equal(await page.$('[data-add-yaml-preview]'), null)
    assert.doesNotMatch(await text(page, '[data-first-run-add-flow]'), /Chat Completions|Responses/)
    assert.ok((await text(page, '[data-add-list-error]')).includes(strings.text('setup.failure.keyRejectedSite')))
    assert.match(await text(page, '[data-add-list-error] [data-failure-details]'), /Invalid Authentication/)
    await capture(page, `first-run-form-${locale}`)

    await page.click(`[data-service-site="${far}"]`)
    await until(() => checks.length === 2, 'the other site is checked')
    assert.equal(checks[1].service, far)
    await page.waitForSelector('[data-add-list-error]')
    await page.click(`[data-service-site="${near}"]`)
    await until(() => checks.length === 3, 'the first site is checked again')

    await page.waitForSelector('[data-add-confirm]:enabled')
    await page.click('[data-add-confirm]')
    await page.waitForSelector('[data-add-key-refused]')
    assert.equal(checks.length, 4, 'saving checks the key once')
    assert.equal(await page.$('[data-mode-choice]'), null)
    await page.$eval('[data-add-key-refused]', (element) => element.scrollIntoView({ block: 'center' }))
    await capture(page, `first-run-refused-${locale}`)
    await page.click('[data-add-save-anyway]')
    await page.waitForSelector('[data-mode-choice]', { timeout: 15000 })
    const saved = YAML.parse(await readFile(fixture.modelPath, 'utf8'))
    assert.equal(saved.providers[near].service, near)
    assert.match(saved.providers[near].apiKey, /^\$\{secret:/)
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

for (const [mode, locale, viewport] of [['full', 'en', DESKTOP], ['full', 'en', PHONE], ['simple', 'zh-CN', DESKTOP]]) test(`a refused key in a conversation is replaced in one step (${mode} mode, ${locale}, ${viewport.width}px)`, async () => {
  const strings = await catalog('setup', locale)
  const service = await startService()
  const fixture = await createHostFixture('setup-keys-replace')
  const yaml = `default: relay/chat\nproviders:\n  relay:\n    providerType: openai-completions\n    baseUrl: ${service.baseUrl}\n    apiKey: \${secret:relay-key}\n    models: [chat]\n`
  try {
    await fixture.start()
    assert.equal((await fixture.api('PUT', '/api/setup/secrets/relay-key', { value: BAD })).status, 200)
    await fixture.save(yaml)
    const page = await fixture.openApp()
    await page.setViewport(viewport)
    // The full workbench replaces its layout between sizes, so each size walks through on its own.
    const sizes = mode === 'full' ? ['desktop'] : undefined
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode })).status, 200)
    await setLocale(page, locale)
    await waitForWebUiReady(page)
    if (mode === 'full') await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await page.waitForSelector('.foxwarm-chat-root[data-chat-connection-state="connected"]', { timeout: 20000 })
    assert.equal((await fixture.api('POST', '/api/sessions/main/message', { text: 'Hello' })).status, 202)
    await page.waitForSelector('[data-event-action="open-model-settings"]', { visible: true, timeout: 20000 })
    await capture(page, `chat-refused-${mode}-${locale}`, ['desktop'])
    const recorded = fixture.sql('SELECT error_json FROM llm_journal_attempt_results WHERE error_json IS NOT NULL', [], 'llm-request-journal.sqlite').flat()
    assert.match(recorded.join('\n'), /Invalid Authentication: \[redacted\]/)
    assert.ok(!recorded.join('\n').includes(BAD), 'the request record leaves the key out')
    await page.click('[data-event-action="open-model-settings"]')

    await page.waitForSelector(`${REPLACE} [data-secret-input]`, { visible: true })
    assert.ok((await text(page, `${REPLACE} h3`)).includes('relay'))
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'replace-key-value')
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /\$\{secret:/)
    await page.type('#replace-key-value', 'sk-synthetic-still-wrong-0003')
    await page.click('[data-replace-key-save]')
    await page.waitForSelector('[data-replace-key-refused]')
    assert.ok((await text(page, '[data-replace-key-refused]')).includes(strings.text('setup.failure.keyRejectedAddress')))
    await capture(page, `replace-key-refused-${mode}-${locale}`, sizes)

    await page.click('#replace-key-value', { count: 3 })
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control')
    await page.type('#replace-key-value', GOOD)
    const before = service.requests.length
    await page.click('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    await page.waitForFunction((connected) => document.querySelector('[data-provider-row="relay"]')?.textContent.includes(connected), {}, strings.text('setup.models.statusConnected'))
    // The same secret has the new value: nothing else to save, and no second secret.
    assert.equal(await page.$('[data-models-unsaved]'), null)
    assert.deepEqual(await secretNames(fixture), ['relay-key'])
    assert.equal(await readFile(fixture.modelPath, 'utf8'), yaml)
    assert.deepEqual(service.requests.slice(before).map((request) => request.auth), [`Bearer ${GOOD}`], 'the key is checked once')
    await capture(page, `replaced-${mode}-${locale}`, sizes)

    // Provider settings names the saved key instead of showing its reference.
    await page.waitForSelector('[data-provider-settings="relay"]', { visible: true })
    await page.$eval('[data-provider-settings="relay"]', (button) => button.click())
    await page.waitForSelector('[data-provider-key-saved]', { visible: true })
    assert.equal(await page.$('#provider-dialog-apikey'), null)
    await capture(page, `provider-settings-${mode}-${locale}`, sizes)
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await service.close()
  }
})

test('a key is replaced only without unsaved changes, and a shared one can stay with the other provider', async () => {
  const service = await startService()
  const fixture = await createHostFixture('setup-keys-shared')
  const provider = (name) => `  ${name}:\n    providerType: openai-completions\n    baseUrl: ${service.baseUrl}\n    apiKey: \${secret:shared-key}\n    models: [chat]\n`
  try {
    await fixture.start()
    assert.equal((await fixture.api('PUT', '/api/setup/secrets/shared-key', { value: BAD })).status, 200)
    await fixture.save(`default: one/chat\nproviders:\n${provider('one')}${provider('two')}`)
    const page = await fixture.openApp()
    await page.setViewport(DESKTOP)
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-provider-key="one"]', { visible: true })
    // An unsaved edit elsewhere keeps the dialog closed until it is saved or discarded.
    await page.$eval('[data-provider-row="two"] > button[aria-expanded="false"]', (button) => button.click())
    await page.waitForSelector('[data-provider-add-models="two"]:enabled', { visible: true })
    await page.$eval('[data-provider-add-models="two"]', (button) => button.click())
    await page.waitForSelector('[data-add-list-error]')
    await page.type('[data-add-model-filter]', 'draft-only')
    await page.keyboard.press('Enter')
    await page.click('[data-add-confirm]')
    await page.waitForSelector('[data-models-unsaved]')
    await page.$eval('[data-provider-key="one"]', (button) => button.click())
    await page.waitForFunction(() => /Save or discard your changes/.test(document.querySelector('[data-save-feedback="models"]')?.textContent ?? ''))
    assert.equal(await page.$(REPLACE), null)
    await capture(page, 'replace-key-unsaved-en', ['desktop'])
    await page.$eval('[data-provider-settings="two"]', (button) => button.click())
    await page.waitForSelector('[data-provider-settings-dialog] [data-replace-key-unsaved]')
    assert.ok(await page.$('[data-provider-replace-key]:disabled'))
    await capture(page, 'provider-settings-unsaved-en', ['desktop'])
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-provider-settings-dialog]', { hidden: true })
    await page.evaluate(() => [...document.querySelectorAll('[data-models-save-bar] button')].find((button) => button.textContent.trim() === 'Cancel').click())
    await page.waitForSelector('[data-models-unsaved]', { hidden: true })

    await page.$eval('[data-provider-key="one"]', (button) => button.click())
    await page.waitForSelector('[data-replace-key-shared]', { visible: true })
    assert.match(await text(page, '[data-replace-key-shared]'), /two/)
    await capture(page, 'replace-key-shared-en', ['desktop'])
    await page.click('[data-replace-key-scope="here"]')
    await page.type('#replace-key-value', GOOD)
    await page.click('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    const saved = YAML.parse(await readFile(fixture.modelPath, 'utf8'))
    assert.equal(saved.providers.one.apiKey, '${secret:one-key}')
    assert.equal(saved.providers.two.apiKey, '${secret:shared-key}')
    assert.deepEqual(saved.providers.two.models, ['chat'])
    assert.deepEqual(await secretNames(fixture), ['one-key', 'shared-key'])
    assert.equal(await page.$('[data-models-unsaved]'), null)
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await service.close()
  }
})

/** Management › Models of a Main with this configuration and these stored secrets. */
async function openModels(name, yaml, secrets = {}, { viewport = DESKTOP, locale = 'en', llm = '' } = {}) {
  const fixture = await createHostFixture(name)
  const configPath = join(fixture.data, 'state/config.yaml')
  if (llm) await writeFile(configPath, `${await readFile(configPath, 'utf8')}  ${llm}\n`)
  await fixture.start()
  for (const [secret, value] of Object.entries(secrets)) assert.equal((await fixture.api('PUT', `/api/setup/secrets/${secret}`, { value })).status, 200)
  await fixture.save(yaml)
  assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
  const page = await fixture.openApp()
  await page.setViewport(viewport)
  await setLocale(page, locale)
  await waitForWebUiReady(page)
  await page.evaluate(() => { location.hash = 'setup' })
  await chooseManagementSection(page, 'models')
  await page.waitForSelector('[data-provider-row]', { visible: true })
  const press = async (selector) => {
    await page.waitForSelector(`${selector}:enabled`, { visible: true })
    await page.$eval(selector, (element) => element.click())
  }
  const expand = async (provider) => {
    const row = `[data-provider-row="${provider}"] > button`
    await page.waitForSelector(row, { visible: true })
    if (await page.$eval(row, (button) => button.getAttribute('aria-expanded')) === 'false') await page.$eval(row, (button) => button.click())
  }
  const secret = async (id) => (await fixture.api('GET', '/api/setup/secrets')).body.secrets.find((item) => item.name === id)
  return { fixture, page, press, expand, secret, saved: async () => YAML.parse(await readFile(fixture.modelPath, 'utf8')) }
}

const relayYaml = (baseUrl, extra = '') => `default: relay/chat\nproviders:\n  relay:\n    providerType: openai-completions\n    baseUrl: ${baseUrl}\n    apiKey: \${secret:relay-key}\n    models: [chat]\n${extra}`

async function run(setup, body, services) {
  const context = await setup
  try {
    await body(context)
  } catch (error) {
    await context.fixture.retainDiagnostics()
    throw error
  } finally {
    await context.fixture.cleanup()
    for (const service of services) await service.close()
  }
}

for (const [locale, viewport] of [['en', DESKTOP], ['zh-CN', PHONE]]) test(`a saved key does not follow a changed address until the user says so (${locale}, ${viewport.width}px)`, async () => {
  const [old, next] = [await startService(), await startService()]
  await run(openModels('setup-keys-moved', relayYaml(old.baseUrl), { 'relay-key': GOOD }, { viewport, locale }), async ({ fixture, page, press, expand, secret, saved }) => {
    await expand('relay')
    const changeAddress = async () => {
      await press('[data-provider-settings="relay"]')
      await page.waitForSelector('[data-provider-settings-dialog] input[type="url"]')
      await page.click('[data-provider-settings-dialog] input[type="url"]', { count: 3 })
      await page.keyboard.type(next.baseUrl)
      await page.waitForSelector('[data-moved-key]')
    }
    await changeAddress()
    await capture(page, `moved-key-${locale}`, ['desktop'])
    // Neither a new key nor the user's word: nothing is applied.
    await page.$eval('[data-provider-settings-dialog] button[type="submit"]', (button) => button.click())
    await page.waitForSelector('[data-provider-settings-dialog] [role="alert"]')
    await press('[data-moved-key-choice="keep"]')
    await page.$eval('[data-provider-settings-dialog] button[type="submit"]', (button) => button.click())
    await page.waitForSelector('[data-provider-settings-dialog]', { hidden: true })
    assert.deepEqual(next.requests, [])
    // The user's word covers the listing that Add models starts.
    await press('[data-provider-add-models="relay"]')
    await until(() => next.requests.length > 0, 'the listing at the new address')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })

    // The draft names another address than the file, so the saved key isn't replaced from here.
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('[data-save-feedback="models"][role="alert"]')
    assert.equal(await page.$(REPLACE), null)
    assert.equal((await secret('relay-key')).retiredVersions, 0)
    assert.equal((await saved()).providers.relay.baseUrl, old.baseUrl)
    assert.deepEqual(await secretNames(fixture), ['relay-key'])
    assert.ok(await page.$('[data-models-unsaved]'))
  }, [old, next])
})

test('an address changed in YAML keeps the saved key back from Test and Add models', async () => {
  const [old, next] = [await startService(), await startService()]
  await run(openModels('setup-keys-yaml', relayYaml(old.baseUrl), { 'relay-key': GOOD }), async ({ page, press, expand }) => {
    await openModelsYaml(page)
    await page.waitForSelector('.cm-content', { visible: true })
    await page.click('.cm-content')
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control')
    await page.keyboard.sendCharacter(JSON.stringify(YAML.parse(relayYaml(next.baseUrl))))
    await page.waitForSelector('[data-models-unsaved]')
    await page.click('[data-models-view="overview"]')
    await page.waitForSelector('[data-provider-row="relay"]', { visible: true })
    await expand('relay')
    await page.waitForSelector('[data-provider-row="relay"] [data-key-moved]')
    assert.ok(await page.$('[data-provider-test="relay"]:disabled'))
    await capture(page, 'moved-key-notice-en', ['desktop'])
    await press('[data-provider-add-models="relay"]')
    await page.waitForSelector('[data-add-provider-dialog] [data-key-moved]')
    assert.deepEqual(next.requests, [])
    await page.click('[data-add-provider-dialog] [data-key-moved-keep]')
    await until(() => next.requests.length > 0, 'the listing after the user agreed')
  }, [old, next])
})

test('without the service table a declared service still names where the key is checked', async () => {
  await run(openModels('setup-keys-catalog', 'default: one/kimi-k3\nproviders:\n  one:\n    service: kimi\n    apiKey: ${secret:one-key}\n    models: [kimi-k3]\n', { 'one-key': BAD }), async ({ page, press, expand }) => {
    const checks = []
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (/\/setup\/models\/(services|effective)$/.test(pathname)) return void request.respond({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' })
      if (!pathname.endsWith('/setup/models/list')) return void request.continue()
      checks.push(JSON.parse(request.postData()))
      return void request.respond({ status: 200, contentType: 'application/json', body: '{"models":[]}' })
    })
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-provider-row="one"]', { visible: true })
    await expand('one')
    await press('[data-provider-key="one"]')
    await page.waitForSelector('#replace-key-value', { visible: true })
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    assert.deepEqual(checks, [{ providerKey: 'one', service: 'kimi', apiKey: GOOD }])
  }, [])
})

test('switching sites saves the site and its key together, or neither', async () => {
  await run(openModels('setup-keys-site', 'default: kimi/kimi-k3\nproviders:\n  kimi:\n    service: kimi\n    apiKey: ${secret:kimi-key}\n    models: [kimi-k3]\n', { 'kimi-key': BAD }), async ({ fixture, page, press, expand, secret, saved }) => {
    let failSave = 400
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname.endsWith('/setup/models/list')) return void request.respond({ status: 200, contentType: 'application/json', body: '{"models":[]}' })
      if (failSave && request.method() === 'POST' && pathname.endsWith('/setup/models')) return void request.respond({ status: failSave, contentType: 'application/json', body: '{"error":"refused"}' })
      return void request.continue()
    })
    await expand('kimi')
    await press('[data-provider-key="kimi"]')
    await page.waitForSelector('[data-service-site="kimi-cn"]', { visible: true })
    await page.click('[data-service-site="kimi-cn"]')
    assert.ok(await page.$('[data-replace-key-save]:disabled'), 'another site needs its own key')
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(`${REPLACE} [role="alert"]`)
    assert.equal((await saved()).providers.kimi.service, 'kimi')
    assert.equal((await secret('kimi-key')).retiredVersions, 0)
    // The new secret stays, and the next try uses it again.
    await page.waitForSelector('[data-replace-key-save]:enabled')
    failSave = 0
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    const provider = (await saved()).providers.kimi
    assert.equal(provider.service, 'kimi-cn')
    assert.equal(provider.apiKey, '${secret:kimi-key-2}')
    assert.equal((await secret('kimi-key')).retiredVersions, 0)
    assert.deepEqual(await secretNames(fixture), ['kimi-key', 'kimi-key-2'])
  }, [])
})

test('a model’s key names every other use and waits until they are known', async () => {
  const service = await startService()
  const yaml = `default: relay/slow\nproviders:\n  relay:\n    providerType: openai-completions\n    baseUrl: ${service.baseUrl}\n    apiKey: \${secret:relay-fast-key}\n    models:\n      - slow\n      - { id: fast, apiKey: "\${secret:relay-fast-key}" }\n`
  await run(openModels('setup-keys-model', yaml, { 'relay-fast-key': BAD }), async ({ page, press, expand, secret, saved }) => {
    let answer = 'fail'
    let release
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      if (request.method() !== 'GET' || !new URL(request.url()).pathname.endsWith('/setup/secrets')) return void request.continue()
      if (answer === 'fail') return void request.respond({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' })
      if (answer === 'hold') { release = () => void request.continue(); return }
      return void request.continue()
    })
    await expand('relay')
    // The provider's own dialog lists the model that shares its secret.
    answer = 'pass'
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('[data-replace-key-shared]')
    assert.match(await text(page, '[data-replace-key-shared]'), /Model relay\/fast/)
    await page.keyboard.press('Escape')
    await page.waitForSelector(REPLACE, { hidden: true })

    answer = 'fail'
    await page.$eval('[data-model-row="relay/fast"] [data-model-open]', (button) => button.click())
    await press('[data-sheet-edit="connection"]')
    await press('[data-sheet-connection-key-replace]')
    await page.waitForSelector('[data-replace-key-scope-failed]')
    await page.type('#replace-key-value', GOOD)
    assert.ok(await page.$('[data-replace-key-save]:disabled'), 'an unknown scope is not saved')
    answer = 'hold'
    await page.click('[data-replace-key-scope-retry]')
    await page.waitForSelector('[data-replace-key-scope-loading]')
    assert.ok(await page.$('[data-replace-key-save]:disabled'))
    answer = 'pass'
    await until(() => release, 'the held request')
    release()
    await page.waitForSelector('[data-replace-key-shared]')
    assert.match(await text(page, '[data-replace-key-shared]'), /Model provider relay/)
    await capture(page, 'replace-model-key-shared-en', ['desktop'])
    await page.click('[data-replace-key-scope="here"]')
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    assert.equal((await secret('relay-fast-key')).retiredVersions, 0, 'the provider keeps its key')
    const provider = (await saved()).providers.relay
    assert.equal(provider.apiKey, '${secret:relay-fast-key}')
    assert.equal(provider.models[1].apiKey, '${secret:relay-fast-key-2}')
    assert.equal(service.requests.at(-1).auth, `Bearer ${GOOD}`)
  }, [service])
})

test('a key that shared YAML ties together is replaced everywhere or not at all', async () => {
  const service = await startService()
  const provider = (name, key) => `  ${name}:\n    providerType: openai-completions\n    baseUrl: ${service.baseUrl}\n    apiKey: ${key}\n    models: [chat]\n`
  await run(openModels('setup-keys-anchor', `default: one/chat\nproviders:\n${provider('one', '&shared ${secret:shared}')}${provider('two', '*shared')}`, { shared: BAD }), async ({ fixture, page, press, expand, secret }) => {
    await expand('one')
    await press('[data-provider-key="one"]')
    await page.waitForSelector('[data-replace-key-shared-all]')
    assert.match(await text(page, '[data-replace-key-shared-all]'), /two/)
    assert.equal(await page.$('[data-replace-key-scope]'), null)
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    assert.deepEqual(await secretNames(fixture), ['shared'])
    assert.equal((await secret('shared')).retiredVersions, 1)
  }, [service])
})

test('closing Add provider drops a save that is still being checked', async () => {
  const service = await startService()
  await run(openModels('setup-keys-discard', relayYaml(service.baseUrl), { 'relay-key': GOOD }), async ({ fixture, page, press }) => {
    let answer
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      if (!new URL(request.url()).pathname.endsWith('/setup/models/list')) return void request.continue()
      answer = () => request.respond({ status: 200, contentType: 'application/json', body: '{"models":[{"id":"kimi-k3"}]}' }).catch(() => {})
    })
    await press('[data-add-provider-btn]')
    await press('[data-service-tile="kimi"]')
    await page.waitForSelector('[data-add-confirm]')
    await page.type('[data-add-api-key]', GOOD)
    await press('[data-add-confirm]')
    await until(() => answer, 'the check is on its way')
    await page.keyboard.press('Escape')
    await press('[data-confirm-dialog-confirm]')
    await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })
    await answer()
    await new Promise((resolve) => setTimeout(resolve, 800))
    assert.deepEqual(await secretNames(fixture), ['relay-key'])
    assert.equal(await page.$('[data-models-unsaved]'), null)
    assert.equal(await page.$('[data-provider-row="kimi"]'), null)
  }, [service])
})

test('a member without model settings is not sent there from an error', async () => {
  const service = await startService()
  const fixture = await createHostFixture('setup-keys-member')
  const config = join(fixture.data, 'state/config.yaml')
  await writeFile(config, `${await readFile(config, 'utf8')}access:\n  identities:\n    sam: { token: synthetic-sam-token, surfaces: { webui: { role: member, agents: [main] } } }\n`)
  await run(fixture.start().then(() => ({ fixture })), async () => {
    assert.equal((await fixture.api('PUT', '/api/setup/secrets/relay-key', { value: BAD })).status, 200)
    await fixture.save(relayYaml(service.baseUrl))
    const page = await fixture.openApp('synthetic-sam-token')
    await page.setViewport(DESKTOP)
    // A member's mode is kept in this browser.
    await page.evaluate(() => localStorage.setItem('mode:member:sam', 'simple'))
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('.foxwarm-chat-root[data-chat-connection-state="connected"]', { timeout: 20000 })
    const session = await page.$eval('.foxwarm-chat-root', (element) => element.dataset.chatSessionId)
    assert.equal((await fixture.api('POST', `/api/sessions/${encodeURIComponent(session)}/message`, { text: 'Hello' })).status, 202)
    await page.waitForFunction(() => /API key/.test(document.querySelector('.foxwarm-chat-root')?.textContent ?? ''), { timeout: 20000 })
    assert.equal(await page.$('[data-event-action="open-model-settings"]'), null)
  }, [service])
})

/** Replaces the models draft in the YAML editor without saving it. */
async function writeDraft(page, yaml) {
  if (await page.$('[data-models-view="yaml"]')) await page.click('[data-models-view="yaml"]')
  await page.waitForSelector('.cm-content', { visible: true })
  await page.click('.cm-content')
  await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control')
  await page.keyboard.sendCharacter(yaml)
}
const openOverview = async (page) => {
  await page.click('[data-models-view="overview"]')
  await page.waitForSelector('[data-provider-row]', { visible: true })
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 1200))

test('completion in the YAML editor sends keys only to their own address', async () => {
  const [old, next] = [await startService(), await startService()]
  const yaml = (baseUrl) => `default: relay/chat\nproviders: {relay: {providerType: openai-completions, baseUrl: "${baseUrl}", apiKey: "\${secret:relay-key}", extraHeaders: {X-Custom-Token: "\${secret:header-key}"}, models: [ch`
  const complete = async (page) => {
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.down('Control'); await page.keyboard.press('Space'); await page.keyboard.up('Control')
  }
  // The brackets after the cursor make the document complete while a model is being typed.
  const typeModel = async (page, baseUrl) => {
    await writeDraft(page, `${yaml(baseUrl)}]}}`)
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
    await complete(page)
  }
  await run(openModels('setup-keys-completion', `${yaml(old.baseUrl)}at]}}\n`, { 'relay-key': GOOD, 'header-key': 'synthetic-header-key-0009' }), async ({ page, expand }) => {
    await typeModel(page, old.baseUrl)
    await until(() => old.requests.length > 0, 'completion at the saved address')
    await typeModel(page, next.baseUrl)
    await settle()
    assert.deepEqual(next.requests, [])
    await openOverview(page)
    await expand('relay')
    await page.click('[data-provider-row="relay"] [data-key-moved-keep]')
    await typeModel(page, next.baseUrl)
    await until(() => next.requests.length > 0, 'completion after the user agreed')
    assert.equal(next.requests[0].headers['x-custom-token'], 'synthetic-header-key-0009')
  }, [old, next])
})

test('a copied provider, an inheriting model and a plain header keep their keys back', async () => {
  const [old, next] = [await startService(), await startService()]
  const connection = { providerType: 'openai-completions', baseUrl: old.baseUrl, apiKey: '${secret:relay-key}' }
  const plain = { providerType: 'openai-completions', baseUrl: old.baseUrl, extraHeaders: { 'X-Credential': 'plain-header-key-0010' }, models: ['chat'] }
  const saved = { default: 'relay/chat', providers: {
    relay: { ...connection, models: ['chat', { id: 'fast', baseUrl: `${old.baseUrl}/first`, apiKey: '${secret:fast-key}' }] },
    plain,
  } }
  await run(openModels('setup-keys-copies', JSON.stringify(saved), { 'relay-key': GOOD, 'fast-key': GOOD }), async ({ page, press, expand }) => {
    await writeDraft(page, JSON.stringify({ ...saved, providers: {
      relay: { ...connection, models: ['chat', { id: 'fast', baseUrl: `${next.baseUrl}/second` }] },
      plain: { ...plain, baseUrl: next.baseUrl },
      copy: { ...connection, baseUrl: next.baseUrl, models: ['chat'] },
    } }))
    await openOverview(page)
    for (const id of ['copy', 'plain']) {
      await expand(id)
      await page.waitForSelector(`[data-provider-row="${id}"] [data-key-moved]`)
      await press(`[data-provider-add-models="${id}"]`)
      await page.waitForSelector('[data-add-provider-dialog] [data-key-moved]')
      await page.keyboard.press('Escape')
      await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })
    }
    await expand('relay')
    assert.equal(await page.$('[data-provider-row="relay"] [data-key-moved]'), null)
    await page.$eval('[data-model-row="relay/fast"] [data-model-open]', (button) => button.click())
    await page.waitForSelector('[data-model-sheet] [data-key-moved]')
    assert.ok(await page.$('[data-sheet-connection-test]:disabled'))
    await settle()
    assert.deepEqual(next.requests, [])
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-model-sheet]', { hidden: true })
    // After the user agrees, the refused header is still not repeated under Details.
    await page.click('[data-provider-row="plain"] [data-key-moved-keep]')
    await press('[data-provider-test="plain"]')
    await page.waitForFunction(() => /\[redacted\]/.test(document.querySelector('[data-provider-row="plain"]').textContent))
    assert.equal(next.requests[0].headers['x-credential'], 'plain-header-key-0010')
    // The hidden YAML editor still holds the draft, so only the provider's row is read.
    assert.ok(!(await text(page, '[data-provider-row="plain"]')).includes('plain-header-key'))
  }, [old, next])
})

test('replacing a key checks what the provider will really receive', async () => {
  const service = await startService()
  const yaml = relayYaml(service.baseUrl).replace('    models:', '    extraHeaders: { Authorization: "Bearer ${secret:relay-key}" }\n    models:')
  await run(openModels('setup-keys-header', yaml, { 'relay-key': BAD }), async ({ page, press, expand }) => {
    await expand('relay')
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('[data-replace-key-shared]')
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    assert.deepEqual(service.requests.map((request) => request.auth), [`Bearer ${GOOD}`])
  }, [service])
})

for (const locale of ['en', 'zh-CN']) test(`a provider with other keys switches sites in its settings (${locale})`, async () => {
  const yaml = 'default: kimi/kimi-k3\nproviders:\n  kimi:\n    service: kimi\n    apiKey: ${secret:kimi-key}\n    models:\n      - kimi-k3\n      - { id: fast, apiKey: "${secret:fast-key}" }\n'
  await run(openModels('setup-keys-site-elsewhere', yaml, { 'kimi-key': BAD, 'fast-key': GOOD }, { locale }), async ({ page, press, expand }) => {
    await expand('kimi')
    await press('[data-provider-key="kimi"]')
    await page.waitForSelector('[data-replace-key-site-elsewhere]')
    assert.equal(await page.$(`${REPLACE} [data-service-site]`), null)
    await capture(page, `replace-key-site-elsewhere-${locale}`, ['desktop'])
    await press('[data-replace-key-site-elsewhere] button')
    await page.waitForSelector('[data-provider-settings-dialog]', { visible: true })
    assert.equal(await page.$(REPLACE), null)
  }, [])
})

const twoYaml = (baseUrl) => relayYaml(baseUrl, `  two:\n    providerType: openai-completions\n    baseUrl: ${baseUrl}\n    apiKey: \${secret:relay-key}\n    models: [chat]\n`)

test('replacing an unset shared key only here leaves the shared name unset', async () => {
  const service = await startService()
  await run(openModels('setup-keys-unset', twoYaml(service.baseUrl)), async ({ page, press, expand, secret, saved }) => {
    await expand('relay')
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('[data-replace-key-scope="here"]')
    await page.click('[data-replace-key-scope="here"]')
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    const { relay, two } = (await saved()).providers
    assert.deepEqual([relay.apiKey, two.apiKey], ['${secret:relay-key-2}', '${secret:relay-key}'])
    assert.ok(!(await secret('relay-key'))?.isSet)
  }, [service])
})

test('a save from another page stops the replacement until the user looks again', async () => {
  const service = await startService()
  await run(openModels('setup-keys-interleaved', relayYaml(service.baseUrl), { 'relay-key': BAD }), async ({ fixture, page, press, expand, secret, saved }) => {
    await expand('relay')
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('#replace-key-value', { visible: true })
    await page.type('#replace-key-value', GOOD)
    await page.waitForSelector('[data-replace-key-save]:enabled')
    await fixture.save(twoYaml(service.baseUrl))
    await press('[data-replace-key-save]')
    await page.waitForSelector(`${REPLACE} [role="alert"]`)
    await page.waitForSelector('[data-replace-key-shared]')
    assert.match(await text(page, '[data-replace-key-shared]'), /Model provider two/)
    assert.equal((await secret('relay-key')).retiredVersions, 0)
    await capture(page, 'replace-key-changed-en', ['desktop'])

    // The next save from elsewhere adds a provider; replacing only here keeps it.
    await page.click('[data-replace-key-scope="here"]')
    await fixture.save(`${twoYaml(service.baseUrl)}  three:\n    providerType: openai-completions\n    baseUrl: ${service.baseUrl}\n    models: [chat]\n`)
    await press('[data-replace-key-save]')
    await page.waitForSelector(`${REPLACE} [role="alert"]`)
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    const { providers } = await saved()
    assert.deepEqual(Object.keys(providers), ['relay', 'two', 'three'])
    assert.deepEqual([providers.relay.apiKey, providers.two.apiKey], ['${secret:relay-key-2}', '${secret:relay-key}'])
  }, [service])
})

// Main itself answers 400 when it saved the file but couldn't confirm that on disk.
for (const status of [400, 502]) test(`a save answered with ${status} keeps the key the file may now use`, async () => {
  const service = await startService()
  await run(openModels('setup-keys-lost-answer', twoYaml(service.baseUrl), { 'relay-key': BAD }), async ({ fixture, page, press, expand, secret, saved }) => {
    await page.setRequestInterception(true)
    page.on('request', async (request) => {
      if (request.method() !== 'POST' || !new URL(request.url()).pathname.endsWith('/setup/models')) return void request.continue()
      assert.equal((await fixture.api('POST', '/api/setup/models', JSON.parse(request.postData()))).status, 200)
      await request.respond({ status, contentType: 'application/json', body: '{"error":"Unclear"}' })
    })
    await expand('relay')
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('[data-replace-key-scope="here"]')
    await page.click('[data-replace-key-scope="here"]')
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(`${REPLACE} [role="alert"]`)
    await settle()
    assert.equal((await saved()).providers.relay.apiKey, '${secret:relay-key-2}')
    assert.equal((await secret('relay-key-2')).isSet, true)
    // Another try finds the saved file and goes on with the key it names.
    await press('[data-replace-key-save]')
    await page.waitForFunction(() => document.querySelector('#replace-key-value')?.value === '')
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    assert.deepEqual(await secretNames(fixture), ['relay-key', 'relay-key-2'])
  }, [service])
})

test('a draft never loses the addresses of its keys to a save from another page', async () => {
  const [one, other, changed] = [await startService(), await startService(), await startService()]
  const yaml = (two, key = 'two-key') => relayYaml(one.baseUrl, `  two:\n    providerType: openai-completions\n    baseUrl: ${two}\n    apiKey: \${secret:${key}}\n    models: [chat]\n`)
  await run(openModels('setup-keys-draft-baseline', yaml(other.baseUrl), { 'relay-key': BAD, 'two-key': GOOD, 'new-key': GOOD }), async ({ fixture, page, press, expand }) => {
    await writeDraft(page, JSON.stringify(YAML.parse(yaml(changed.baseUrl))))
    await openOverview(page)
    await expand('relay')
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('[data-save-feedback="models"][role="alert"]')
    assert.equal(await page.$(REPLACE), null)
    await fixture.save(yaml(other.baseUrl, 'new-key'))
    await expand('two')
    await page.waitForSelector('[data-provider-row="two"] [data-key-moved]')
    await press('[data-provider-add-models="two"]')
    await page.waitForSelector('[data-add-provider-dialog] [data-key-moved]')
    await settle()
    assert.deepEqual(changed.requests, [])
  }, [one, other, changed])
})

test('a key entered for one address is not used after another page changed the address', async () => {
  const [old, next] = [await startService(), await startService()]
  await run(openModels('setup-keys-address-conflict', relayYaml(old.baseUrl), { 'relay-key': BAD, 'other-key': BAD }), async ({ fixture, page, press, expand, secret }) => {
    await expand('relay')
    await press('[data-provider-key="relay"]')
    await page.waitForSelector('#replace-key-value', { visible: true })
    await page.type('#replace-key-value', GOOD)
    await page.waitForSelector('[data-replace-key-save]:enabled')
    await fixture.save(relayYaml(next.baseUrl).replace('relay-key', 'other-key'))
    await press('[data-replace-key-save]')
    await page.waitForSelector(`${REPLACE} [role="alert"]`)
    assert.equal(await page.$eval('#replace-key-value', (input) => input.value), '')
    assert.ok((await text(page, '[data-replace-key-address]')).includes(new URL(next.baseUrl).host))
    assert.ok(await page.$('[data-replace-key-save]:disabled'))
    await capture(page, 'replace-key-new-address-en', ['desktop'])
    await settle()
    assert.deepEqual(next.requests, [])
    assert.equal((await secret('other-key')).retiredVersions, 0)
    await page.type('#replace-key-value', GOOD)
    await press('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    assert.deepEqual(next.requests.map((request) => request.auth), [`Bearer ${GOOD}`])
    assert.equal((await secret('other-key')).retiredVersions, 1)
  }, [old, next])
})

test('a draft without the other keys cannot switch the site of the saved ones', async () => {
  const yaml = 'default: kimi/kimi-k3\nproviders:\n  kimi:\n    service: kimi\n    apiKey: ${secret:kimi-key}\n    extraHeaders: { Authorization: "Bearer ${secret:header-key}" }\n    models:\n      - kimi-k3\n      - { id: fast, apiKey: "${secret:fast-key}" }\n'
  await run(openModels('setup-keys-draft-site', yaml, { 'kimi-key': BAD, 'header-key': GOOD, 'fast-key': GOOD }), async ({ fixture, page, press, expand }) => {
    const before = await readFile(fixture.modelPath, 'utf8')
    await writeDraft(page, JSON.stringify({ default: 'kimi/kimi-k3', providers: { kimi: { service: 'kimi', apiKey: '${secret:kimi-key}', models: ['kimi-k3'] } } }))
    await openOverview(page)
    await expand('kimi')
    await press('[data-provider-key="kimi"]')
    await page.waitForSelector('[data-save-feedback="models"][role="alert"]')
    assert.equal(await page.$(REPLACE), null)
    assert.equal(await readFile(fixture.modelPath, 'utf8'), before)
  }, [])
})

test('an address from a merge key is judged, confirmed and used as one address', async () => {
  const [actual, changed] = [await startService(), await startService()]
  const yaml = (baseUrl) => `default: relay/chat\nbase: &base\n  baseUrl: ${baseUrl}\nproviders:\n  relay:\n    <<: *base\n    providerType: openai-completions\n    apiKey: \${secret:relay-key}\n    models: [chat]\n`
  await run(openModels('setup-keys-merge', yaml(actual.baseUrl), { 'relay-key': GOOD }), async ({ page, press, expand }) => {
    await expand('relay')
    await press('[data-provider-test="relay"]')
    await until(() => actual.requests.length === 1, 'the test at the saved address')
    assert.equal(await page.$('[data-key-moved]'), null)

    // The editor indents pasted lines, so the draft is one line of YAML.
    await writeDraft(page, `{default: relay/chat, base: &base {baseUrl: "${changed.baseUrl}"}, providers: {relay: {<<: *base, providerType: openai-completions, apiKey: "\${secret:relay-key}", models: [chat]}}}`)
    await openOverview(page)
    await expand('relay')
    await page.waitForSelector('[data-provider-row="relay"] [data-key-moved]')
    assert.ok(await page.$('[data-provider-test="relay"]:disabled'))
    await settle()
    assert.deepEqual(changed.requests, [])
    await page.click('[data-provider-row="relay"] [data-key-moved-keep]')
    await press('[data-provider-test="relay"]')
    await until(() => changed.requests.length === 1, 'the test after the user agreed')
  }, [actual, changed])
})

test('the app’s default address and a merge key added to it are different addresses', async () => {
  const [old, merged] = [await startService(), await startService()]
  const root = old.baseUrl.replace(/\/v1$/, '/tenant%2Fproject/v1')
  await run(openModels('setup-keys-default-address', 'default: relay/chat\nproviders:\n  relay:\n    providerType: openai-completions\n    apiKey: ${secret:relay-key}\n    models: [chat]\n', { 'relay-key': GOOD }, { llm: `openaiBaseUrl: ${root}` }), async ({ page, press, expand }) => {
    await expand('relay')
    await press('[data-provider-test="relay"]')
    await until(() => old.requests.length === 1, 'the test at the default address')
    assert.equal(old.requests[0].path, '/tenant%2Fproject/v1/models')
    await writeDraft(page, `{default: relay/chat, base: &base {baseUrl: "${merged.baseUrl}"}, providers: {relay: {<<: *base, providerType: openai-completions, apiKey: "\${secret:relay-key}", models: [chat]}}}`)
    await openOverview(page)
    await expand('relay')
    await page.waitForSelector('[data-provider-row="relay"] [data-key-moved]')
    assert.ok(await page.$('[data-provider-test="relay"]:disabled'))
    await settle()
    assert.deepEqual(merged.requests, [])
  }, [old, merged])
})

test('an encoded slash in the address reaches the service as written', async () => {
  const service = await startService()
  const baseUrl = service.baseUrl.replace(/\/v1$/, '/tenant%2Fproject/v1')
  await run(openModels('setup-keys-encoded', relayYaml(baseUrl), { 'relay-key': GOOD }), async ({ page, press, expand }) => {
    await expand('relay')
    assert.equal(await page.$('[data-key-moved]'), null)
    await press('[data-provider-test="relay"]')
    await until(() => service.requests.length === 1, 'the connection test')
    await press('[data-provider-add-models="relay"]')
    await until(() => service.requests.length === 2, 'the listing')
    assert.deepEqual(service.requests.map((request) => request.path), Array(2).fill('/tenant%2Fproject/v1/models'))
  }, [service])
})
