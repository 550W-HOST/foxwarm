// End-to-end browser test for a model's own connection in Setup › Models: override in the Model Sheet,
// Test against that model's endpoint, save, reload, Overview marker and reset to the provider connection.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence: Model Sheet and Overview in light and dark, desktop and narrow.
const shots = screenshotDir(import.meta.url)

async function startUpstream(label) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') : null
    const url = new URL(req.url, 'http://upstream')
    requests.push({ method: req.method, path: url.pathname, auth: req.headers.authorization || '', team: req.headers['x-team'] || '', model: body?.model })
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'fast' }, { id: 'slow' }] }))
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/responses')) {
      const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `ok from ${label}` }] }]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: `${label}-${requests.length}`, output } }) + '\n\n')
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    host: `127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function capture(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  for (const theme of ['light', 'dark']) {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
    await new Promise((resolve) => setTimeout(resolve, 250))
    await page.screenshot({ path: join(shots, `${name}-${theme}.png`), captureBeyondViewport: false })
  }
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
}

const clickButton = (page, scope, text) =>
  page.evaluate(
    ({ scope, text }) => {
      const button = [...document.querySelectorAll(`${scope} button`)].find((b) => b.textContent?.trim() === text)
      if (!button) throw new Error(`no ${text} button in ${scope}`)
      button.click()
    },
    { scope, text }
  )

test('a model gets its own connection, tests it, survives save and reload, and resets to the provider', async () => {
  const providerPeer = await startUpstream('provider')
  const modelPeer = await startUpstream('model')
  const fixture = await createHostFixture('setup-model-connections')
  const modelKey = 'synthetic-model-key-654321'
  const initialYaml = `default: relay/fast
providers:
  relay:
    providerType: openai-responses
    baseUrl: ${providerPeer.baseUrl}
    apiKey: synthetic-provider-key-123456
    extraHeaders:
      X-Team: core
    models:
      - fast # keep comment
      - slow
`
  try {
    await fixture.start()
    await writeFile(fixture.modelPath, initialYaml)
    assert.equal((await fixture.api('POST', '/api/setup/models', { yaml: initialYaml })).status, 200)

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    const openModels = async () => {
      await chooseManagementSection(page, 'models')
      await page.waitForSelector('[data-model-row="relay/fast"]', { visible: true })
    }
    const openSheet = async () => {
      await page.click('[data-model-row="relay/fast"]')
      await page.waitForSelector('[data-model-sheet="relay/fast"] [data-sheet-row="connection"]', { visible: true })
    }
    const closeSheet = async () => {
      await clickButton(page, '[data-model-sheet]', 'Done')
      await page.waitForSelector('[data-model-sheet]', { hidden: true })
    }
    const saveModels = async () => {
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save models').click())
      await page.waitForFunction(() => document.querySelector('[data-save-feedback="models"]')?.textContent.includes('Models saved'))
    }
    await openModels()

    // Without an override nothing marks the model, and the provider check uses the provider connection.
    assert.equal(await page.$('[data-model-connection]'), null)
    await page.waitForSelector('[data-provider-test="relay"]:enabled')
    await page.click('[data-provider-test="relay"]:enabled')
    await page.waitForFunction(() => document.querySelector('[data-provider-row="relay"]')?.textContent.includes('Connected'))
    assert(providerPeer.requests.some((r) => r.path.endsWith('/models') && r.auth === 'Bearer synthetic-provider-key-123456'))
    assert.equal(modelPeer.requests.length, 0)

    // Override: a URL alone says the provider key goes there; a model key replaces it and is stored as a secret.
    await openSheet()
    assert.match(await page.$eval('[data-sheet-row="connection"]', (el) => el.textContent), /Provider/)
    await page.click('[data-sheet-edit="connection"]')
    await page.type('[data-sheet-connection-url]', modelPeer.baseUrl)
    await page.waitForSelector('[data-sheet-connection-forwards]', { visible: true })
    await page.type('[data-sheet-connection-key]', modelKey)
    await page.waitForSelector('[data-sheet-connection-forwards]', { hidden: true })
    await capture(page, 'model-sheet-editing-desktop')
    await page.click('[data-sheet-connection-apply]')
    await page.waitForFunction(
      (host) => document.querySelector('[data-sheet-connection-url-value]')?.textContent.includes(host),
      {},
      modelPeer.host
    )
    const overriddenRow = await page.$eval('[data-sheet-row="connection"]', (el) => el.textContent)
    assert.match(overriddenRow, /Secret relay-fast-key/)
    assert.match(overriddenRow, /This model/)

    // The provider's header would reach the new endpoint too, so that waits for the user's word.
    await page.waitForSelector('[data-model-sheet] [data-key-moved]')
    assert.ok(await page.$('[data-sheet-connection-test]:disabled'))
    assert.equal(modelPeer.requests.length, 0)
    await page.click('[data-model-sheet] [data-key-moved-keep]')
    // Test sends the draft's merged connection to the model's endpoint only.
    await page.waitForSelector('[data-sheet-connection-test]:enabled')
    await page.click('[data-sheet-connection-test]:enabled')
    await page.waitForSelector('[data-sheet-connection-status="ok"]')
    const tested = modelPeer.requests.filter((r) => r.path.endsWith('/responses'))
    assert.equal(tested.length, 1)
    assert.equal(tested[0].auth, `Bearer ${modelKey}`)
    assert.equal(tested[0].model, 'fast')
    assert.equal(tested[0].team, 'core', 'provider headers reach the model endpoint')
    assert(!providerPeer.requests.some((r) => r.path.endsWith('/responses')))
    await page.$eval('[data-sheet-row="connection"]', (el) => el.scrollIntoView({ block: 'center' }))
    await capture(page, 'model-sheet-desktop')
    await closeSheet()

    await page.waitForFunction(
      (host) => document.querySelector('[data-model-connection="relay/fast"]')?.textContent.includes(host),
      {},
      modelPeer.host
    )
    assert.equal(await page.$('[data-model-connection="relay/slow"]'), null)
    await capture(page, 'overview-desktop')

    await saveModels()
    const saved = await readFile(fixture.modelPath, 'utf8')
    assert.equal(
      saved,
      initialYaml.replace(
        '      - fast # keep comment\n',
        `      - id: fast # keep comment\n        baseUrl: "${modelPeer.baseUrl}"\n        apiKey: "\${secret:relay-fast-key}"\n`
      )
    )
    assert(!saved.includes(modelKey))

    // Reload: the override comes back from the saved file.
    await page.reload({ waitUntil: 'networkidle0' })
    await openModels()
    await page.waitForSelector('[data-model-connection="relay/fast"]')
    await page.setViewport({ width: 420, height: 900 })
    await page.waitForSelector('[data-model-connection="relay/fast"]', { visible: true })
    await capture(page, 'overview-narrow')
    await openSheet()
    await page.waitForSelector('[data-sheet-connection-url-value]')
    await page.$eval('[data-sheet-row="connection"]', (el) => el.scrollIntoView({ block: 'center' }))
    await capture(page, 'model-sheet-narrow')
    await page.click('[data-sheet-edit="connection"]')
    await page.waitForSelector('[data-sheet-connection-url]', { visible: true })
    await capture(page, 'model-sheet-editing-narrow')
    await clickButton(page, '[data-sheet-row="connection"]', 'Cancel')
    await page.setViewport({ width: 1360, height: 860 })

    // Reset returns the model to the provider connection and the file to its original text.
    await page.waitForSelector('[data-sheet-reset="connection"]:enabled')
    await page.click('[data-sheet-reset="connection"]:enabled')
    await page.waitForSelector('[data-sheet-connection-url-value]', { hidden: true })
    await page.waitForSelector('[data-sheet-connection-test]', { hidden: true })
    await closeSheet()
    await until(async () => !(await page.$('[data-model-connection]')), 'connection marker removed')
    await saveModels()
    assert.equal(await readFile(fixture.modelPath, 'utf8'), initialYaml)
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await providerPeer.close()
    await modelPeer.close()
  }
})

test('merged connections stay read-only and untested; a URL-only override warns before forwarding the app key', async () => {
  const providerPeer = await startUpstream('provider')
  const modelPeer = await startUpstream('model')
  const fixture = await createHostFixture('setup-model-connections-inherited')
  const appKey = 'synthetic-app-key-789012'
  const initialYaml = `default: relay/fast
shared: &shared
  apiKey: synthetic-merged-model-key
providers:
  relay:
    providerType: openai-responses
    baseUrl: ${providerPeer.baseUrl}
    models:
      - fast
      - id: merged
        baseUrl: ${modelPeer.baseUrl}
        <<: *shared
`
  try {
    const configPath = join(fixture.data, 'state/config.yaml')
    await writeFile(configPath, (await readFile(configPath, 'utf8')) + `  openaiApiKey: ${appKey}\n`)
    await fixture.start()
    await writeFile(fixture.modelPath, initialYaml)
    assert.equal((await fixture.api('POST', '/api/setup/models', { yaml: initialYaml })).status, 200)

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-model-row="relay/merged"]', { visible: true })

    // A `<<` merge: Setup can't rebuild the connection Main uses, so it offers YAML and no Test.
    await page.click('[data-model-row="relay/merged"]')
    await page.waitForSelector('[data-model-sheet="relay/merged"] [data-sheet-connection-merged]', { visible: true })
    assert.match(await page.$eval('[data-sheet-connection-merged]', (el) => el.textContent), new RegExp(modelPeer.host.replace(/[.]/g, '\\.')))
    assert.equal(await page.$('[data-sheet-connection-test]'), null)
    assert.equal(await page.$('[data-sheet-edit="connection"]:enabled'), null)
    await clickButton(page, '[data-model-sheet]', 'Done')
    await page.waitForSelector('[data-model-sheet]', { hidden: true })

    // The provider has no key of its own but inherits the app key: a URL alone forwards that key.
    await page.click('[data-model-row="relay/fast"]')
    await page.waitForSelector('[data-model-sheet="relay/fast"] [data-sheet-row="connection"]', { visible: true })
    await page.click('[data-sheet-edit="connection"]')
    assert.match(await page.$eval('[data-sheet-connection-key]', (el) => el.placeholder), /provider key/)
    await page.type('[data-sheet-connection-url]', modelPeer.baseUrl)
    const warning = await page.waitForSelector('[data-sheet-connection-forwards]', { visible: true })
    assert.match(await warning.evaluate((el) => el.textContent), /relay key/)

    // A URL Main would reject stays in the editor with an error, and nothing is written.
    await page.type('[data-sheet-connection-url]', '?version=2')
    await page.click('[data-sheet-connection-apply]')
    await page.waitForSelector('[data-sheet-row="connection"] [role="alert"]', { visible: true })
    assert.equal(await page.$eval('[data-sheet-connection-url]', (el) => el.value), `${modelPeer.baseUrl}?version=2`)
    await page.click('[data-sheet-connection-url]')
    await page.keyboard.press('End')
    for (let i = 0; i < '?version=2'.length; i++) await page.keyboard.press('Backspace')
    await page.click('[data-sheet-connection-apply]')
    await page.waitForSelector('[data-sheet-connection-url-value]')
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save models').click())
    await page.waitForFunction(() => document.querySelector('[data-save-feedback="models"]')?.textContent.includes('Models saved'))
    assert.match(await readFile(fixture.modelPath, 'utf8'), new RegExp(`- id: fast\\n\\s+baseUrl: "${modelPeer.baseUrl.replace(/[./]/g, '\\$&')}"\\n`))

    await page.waitForSelector('[data-sheet-connection-test]:enabled')
    await page.click('[data-sheet-connection-test]:enabled')
    await page.waitForSelector('[data-sheet-connection-status="ok"]')
    const tested = modelPeer.requests.filter((r) => r.path.endsWith('/responses'))
    assert.equal(tested.length, 1, 'only the explicit fast test reached the model endpoint')
    assert.equal(tested[0].auth, `Bearer ${appKey}`, 'the forwarded key is the one the warning named')
    assert.equal(tested[0].model, 'fast')
    assert(!providerPeer.requests.some((r) => r.path.endsWith('/responses')))
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await providerPeer.close()
    await modelPeer.close()
  }
})
