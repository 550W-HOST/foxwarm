// API keys in Setup › Models on a real Main:
// - a key several services could have issued asks whose it is, and goes nowhere before the answer;
// - a refused key stops the first save with a way to save anyway, and an unreachable service doesn't;
// - a refused key in a conversation leads to one dialog that checks and saves its replacement into
//   the same secret, or into a new one when another provider keeps the old key.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light, dark and phone screenshots in English and Chinese.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import YAML from 'yaml'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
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
    requests.push({ path: req.url, auth })
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (auth !== `Bearer ${GOOD}`) return json(401, { error: { message: 'Invalid Authentication', type: 'invalid_authentication_error' } })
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
    await page.click('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    await page.waitForFunction((connected) => document.querySelector('[data-provider-row="relay"]')?.textContent.includes(connected), {}, strings.text('setup.models.statusConnected'))
    // The same secret has the new value: nothing else to save, and no second secret.
    assert.equal(await page.$('[data-models-unsaved]'), null)
    assert.deepEqual(await secretNames(fixture), ['relay-key'])
    assert.equal(await readFile(fixture.modelPath, 'utf8'), yaml)
    assert.equal(service.requests.at(-1).auth, `Bearer ${GOOD}`)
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

test('replacing a shared key can leave the old one to the other provider, and keeps an unsaved draft', async () => {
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
    // An unsaved edit elsewhere in the draft is neither saved nor lost.
    await page.$eval('[data-provider-row="two"] > button[aria-expanded="false"]', (button) => button.click())
    await page.waitForSelector('[data-provider-add-models="two"]:enabled', { visible: true })
    await page.$eval('[data-provider-add-models="two"]', (button) => button.click())
    await page.waitForSelector('[data-add-list-error]')
    await page.type('[data-add-model-filter]', 'draft-only')
    await page.keyboard.press('Enter')
    await page.click('[data-add-confirm]')
    await page.waitForSelector('[data-models-unsaved]')

    await page.$eval('[data-provider-key="one"]', (button) => button.click())
    await page.waitForSelector('[data-replace-key-shared]', { visible: true })
    assert.match(await text(page, '[data-replace-key-shared]'), /two/)
    await capture(page, 'replace-key-shared-en')
    await page.click('[data-replace-key-scope="here"]')
    await page.type('#replace-key-value', GOOD)
    await page.click('[data-replace-key-save]')
    await page.waitForSelector(REPLACE, { hidden: true })
    const saved = YAML.parse(await readFile(fixture.modelPath, 'utf8'))
    assert.equal(saved.providers.one.apiKey, '${secret:one-key}')
    assert.equal(saved.providers.two.apiKey, '${secret:shared-key}')
    assert.deepEqual(saved.providers.two.models, ['chat'])
    assert.deepEqual(await secretNames(fixture), ['one-key', 'shared-key'])
    assert.ok(await page.$('[data-models-unsaved]'), 'the other edit is still waiting to be saved')
    assert.ok(await page.$('[data-model-row="two/draft-only"]'))
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await service.close()
  }
})
