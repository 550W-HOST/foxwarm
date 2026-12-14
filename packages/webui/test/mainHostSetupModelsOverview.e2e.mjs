// End-to-end browser tests for Setup › Models Overview, Model Sheet, Cleanup,
// Add-provider flow (with loopback /list and secret storage) and First-run inline flow.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

async function startLoopbackListServer(modelsPayload) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '' })
    if (req.url && req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: modelsPayload }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('Overview shows effective values, edits surgically keeping comments/unknown fields, and applies cleanup', async () => {
  const fixture = await createHostFixture('setup-models-overview')
  try {
    await fixture.start()
    const servicesRes = await fixture.api('GET', '/api/setup/models/services')
    assert.equal(servicesRes.status, 200)
    const services = servicesRes.body.services
    const models = servicesRes.body.models
    const sampleService = services.find((s) => s.listModels && s.requiresKey)
    assert(sampleService, 'at least one listable service exists')
    const sampleModel = models.find(
      (m) => m.service === sampleService.id && typeof m.settings?.contextLimit === 'number' && typeof m.settings?.maxOutput === 'number'
    )
    assert(sampleModel, 'at least one known model with limits exists for the service')

    const initialYaml = `# Top preserved comment
default: official/${sampleModel.id}
defaults:
  idleCompactMinutes: 45
providers:
  # Official provider comment
  official:
    service: ${sampleService.id}
    apiKey: synthetic-overview-key-123456
    extraHeaders:
      X-Keep-Header: "yes"
    models:
      - id: ${sampleModel.id} # inline model comment
        contextLimit: ${sampleModel.settings.contextLimit}
        xCustomField: keep-unknown-field
      - custom-unlisted-preview
  advisor: official/${sampleModel.id}
`
    await writeFile(fixture.modelPath, initialYaml)
    // Reload catalog by restarting or posting via save; simplest: POST initialYaml once so Main knows it exists.
    const seedRes = await fixture.api('POST', '/api/setup/models', { yaml: initialYaml })
    assert.equal(seedRes.status, 200)

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await page.waitForSelector('#setup-tab-models', { visible: true })
    await page.click('#setup-tab-models')
    await page.waitForSelector('[data-models-overview]', { visible: true })

    // Effective values & cleanup banner appear once /effective resolves.
    await page.waitForSelector('[data-cleanup-banner]')
    await page.waitForSelector(`[data-model-row="official/${sampleModel.id}"]`)
    await page.waitForSelector('[data-model-row="official/custom-unlisted-preview"]')
    await page.waitForSelector('[data-also-in-file]')

    // Verify unknown model badge is shown on custom-unlisted-preview.
    const unknownRowText = await page.$eval('[data-model-row="official/custom-unlisted-preview"]', (el) => el.textContent || '')
    assert(unknownRowText.includes('No built-in info'), 'unknown model shows No built-in info badge')

    // Open Model Sheet for known model and verify provenance + edit maxOutput.
    await page.click(`[data-model-row="official/${sampleModel.id}"]`)
    await page.waitForSelector(`[data-model-sheet="official/${sampleModel.id}"]`)
    const sheetCtxSource = await page.$eval('[data-sheet-row="contextLimit"]', (el) => el.textContent || '')
    assert(sheetCtxSource.includes('This model'), 'explicit contextLimit shows This model provenance')
    const sheetOutSource = await page.$eval('[data-sheet-row="maxOutput"]', (el) => el.textContent || '')
    assert(sheetOutSource.includes('App config'), 'fixture llm.maxOutput shows App config provenance')
    const sheetImageSource = await page.$eval('[data-sheet-row="imageInput"]', (el) => el.textContent || '')
    assert(sheetImageSource.includes('Built-in'), 'inherited imageInput shows Built-in provenance')

    await page.click('[data-sheet-edit="maxOutput"]')
    const newMaxOutput = sampleModel.settings.maxOutput === 16000 ? 24000 : 16000
    await page.evaluate((val) => {
      const input = document.querySelector('[data-sheet-row="maxOutput"] input[type="number"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, String(val))
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, newMaxOutput)
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-sheet-row="maxOutput"] button')].find((b) => b.textContent?.trim() === 'Apply')
      btn?.click()
    })
    await until(async () => (await page.$eval('[data-sheet-row="maxOutput"]', (el) => el.textContent || '')).includes('This model'), 'maxOutput updated to This model')

    // Close Model Sheet.
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-model-sheet] button')].find((b) => b.textContent?.trim() === 'Done')
      btn?.click()
    })
    await until(async () => !(await page.$('[data-model-sheet]')), 'model sheet closed')

    // Apply redundant cleanup via the Review dialog.
    await page.click('[data-cleanup-review]')
    await page.waitForSelector('[data-cleanup-dialog]')
    await page.click('[data-cleanup-apply]')
    await until(async () => !(await page.$('[data-cleanup-dialog]')), 'cleanup dialog closed')

    // Add a new alias surgically from Overview.
    await page.click('[data-add-alias-btn]')
    await page.type('[data-new-alias-name]', 'quick')
    await page.click('[data-save-alias-btn]')
    await page.waitForSelector('[data-alias-row="quick"]')

    // Save models and verify disk YAML preserved comments & unknown fields.
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save models')
      btn?.click()
    })
    await until(async () => {
      const fb = await page.$('[data-save-feedback="models"]')
      return fb && (await fb.evaluate((n) => n.textContent || '')).includes('Models saved')
    }, 'models saved feedback shown')

    const savedYaml = await readFile(fixture.modelPath, 'utf8')
    assert(savedYaml.includes('# Top preserved comment'), 'top comment preserved')
    assert(savedYaml.includes('# Official provider comment'), 'provider comment preserved')
    assert(savedYaml.includes('X-Keep-Header: "yes"'), 'extraHeaders preserved')
    assert(savedYaml.includes('xCustomField: keep-unknown-field'), 'unknown model field preserved')
    assert(savedYaml.includes(`maxOutput: ${newMaxOutput}`), 'edited maxOutput saved')
    assert(!savedYaml.includes(`contextLimit: ${sampleModel.settings.contextLimit}`), 'redundant contextLimit removed')
    assert(savedYaml.includes('quick:'), 'new alias saved')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('Add provider flow lists models from loopback endpoint, previews YAML and stores key as secret', async () => {
  const fixture = await createHostFixture('setup-models-add-flow')
  let loopback = null
  try {
    const seedYaml = `default: seed/m1\nproviders:\n  seed:\n    providerType: openai-completions\n    baseUrl: http://127.0.0.1:1/v1\n    apiKey: seed-key-123456\n    models:\n      - m1\n`
    await writeFile(fixture.modelPath, seedYaml)
    await fixture.start()
    const servicesRes = await fixture.api('GET', '/api/setup/models/services')
    const sampleModel = servicesRes.body.models.find((m) => m.recommended)
    assert(sampleModel, 'recommended model exists')

    loopback = await startLoopbackListServer([
      { id: sampleModel.id, object: 'model' },
      { id: 'custom-loopback-model', object: 'model', context_length: 65536 },
    ])

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await page.waitForSelector('#setup-tab-models', { visible: true })
    await page.click('#setup-tab-models')
    await page.waitForSelector('[data-add-provider-btn]', { visible: true })

    // Open Add provider dialog and paste the loopback URL to trigger smart detection.
    await page.click('[data-add-provider-btn]')
    await page.waitForSelector('[data-add-provider-dialog]')
    await page.type('[data-add-provider-search]', loopback.baseUrl)
    await page.waitForSelector('[data-paste-detected]')
    await page.click('[data-paste-continue]')

    // Wait for /list to populate models from our loopback peer.
    await page.waitForSelector(`[data-add-model-row="${sampleModel.id}"]`)
    await page.waitForSelector('[data-add-yaml-preview]')
    const pastedSecret = 'synthetic-loopback-secret-99887766'
    await page.type('[data-add-api-key]', pastedSecret)

    // Verify preview shows ${secret:...} reference by default.
    const previewText = await page.$eval('[data-add-yaml-preview]', (el) => el.textContent || '')
    assert(previewText.includes('${secret:'), 'YAML preview references stored secret by default')
    assert(!previewText.includes(pastedSecret), 'YAML preview does not expose raw key when saving as secret')

    // Confirm Add, then Save models.
    await page.click('[data-add-confirm]')
    await until(async () => !(await page.$('[data-add-provider-dialog]')), 'add dialog closed')

    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save models')
      btn?.click()
    })
    await until(async () => {
      const fb = await page.$('[data-save-feedback="models"]')
      return fb && (await fb.evaluate((n) => n.textContent || '')).includes('Models saved')
    }, 'added provider saved')

    const savedYaml = await readFile(fixture.modelPath, 'utf8')
    assert(savedYaml.includes(loopback.baseUrl), 'loopback baseUrl written to models.yaml')
    assert(savedYaml.includes('${secret:'), 'secret reference written to models.yaml')
    assert(!savedYaml.includes(pastedSecret), 'plaintext secret not written to models.yaml')
    assert(loopback.requests.some((r) => r.url.endsWith('/models')), 'loopback /models was called')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    if (loopback) await loopback.close()
    await fixture.cleanup()
  }
})

test('First run detects a pasted service API key inline and saves minimal service config', async () => {
  const fixture = await createHostFixture('setup-models-first-run-flow')
  try {
    await fixture.start()
    const servicesRes = await fixture.api('GET', '/api/setup/models/services')
    // Pick a service with a distinct long key prefix and listModels: false (or any non-empty keyPrefix).
    const prefixService =
      servicesRes.body.services.find((s) => !s.listModels && Array.isArray(s.keyPrefix) && s.keyPrefix.some((p) => p.length >= 4)) ||
      servicesRes.body.services.find((s) => Array.isArray(s.keyPrefix) && s.keyPrefix.some((p) => p.length >= 4))
    assert(prefixService, 'service with distinctive keyPrefix exists')
    const prefix = prefixService.keyPrefix.find((p) => p.length >= 4)
    const fakeKey = `${prefix}synthetic-first-run-key-00112233`

    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 820 })
    await page.waitForSelector('[data-setup-first-run]')
    await page.waitForSelector('[data-first-run-add-flow]')

    // Paste API key into first-run search/paste field and verify it is masked once detected.
    await page.type('[data-add-provider-search]', fakeKey)
    await page.waitForSelector('[data-paste-detected]')
    const maskedSearchValue = await page.$eval('[data-add-provider-search]', (el) => el.value)
    assert(maskedSearchValue.includes('…'), 'detected key is masked in the search/paste input')
    assert(!maskedSearchValue.includes('synthetic-first-run-key'), 'detected key is not shown in clear text')
    const detectedText = await page.$eval('[data-paste-detected]', (el) => el.textContent || '')
    assert(detectedText.includes(prefixService.name), 'detected service name shown')

    await page.click('[data-paste-continue]')
    await page.waitForSelector('[data-add-confirm]')
    await page.click('[data-add-confirm]')

    // First-run save transitions to mode choice.
    await page.waitForSelector('[data-mode-choice]', { timeout: 15000 })
    const savedYaml = await readFile(fixture.modelPath, 'utf8')
    assert(savedYaml.includes(`service: ${prefixService.id}`), 'first-run wrote minimal service shorthand')
    assert(savedYaml.includes('${secret:'), 'first-run stored pasted key as secret')
    assert(!savedYaml.includes(fakeKey), 'first-run did not write raw key into models.yaml')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
