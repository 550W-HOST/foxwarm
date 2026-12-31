// End-to-end browser tests for Setup › Models Overview, Model Sheet, Cleanup,
// Add-provider flow (loopback /list, secret collisions, /list race, no-recommended),
// stale-preview guard, longContext/providerType preservation and First-run round trip.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { chooseSelectOption, chooseModelOption } from './selectDriver.mjs'
import { catalog } from './i18nCatalog.mjs'
import YAML from 'yaml'

async function startLoopbackListServer(handlerOrPayload) {
  const requests = []
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '' })
    if (req.url && req.url.endsWith('/models')) {
      const payload =
        typeof handlerOrPayload === 'function' ? await handlerOrPayload(req, res) : handlerOrPayload
      if (res.writableEnded) return
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: payload }))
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

test('Overview edits surgically keeping comments, longContext, undeclared providerType and applies verified cleanup', async () => {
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
  idleCompactSessions: ["*/main"]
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
        idleCompactSessions: ["*/main"]
        xCustomField: keep-unknown-field
        pricing:
          input: 5
          cached: 1
          output: 25
          cacheWrite: 7
          webSearchPerCall: 0.01
          longContext:
            above: 200000
            input: 10
            cached: 2
            output: 50
      - custom-unlisted-preview
  undeclared:
    baseUrl: https://undeclared.example/v1
    apiKey: synthetic-undeclared-key-123456
    idleCompactSessions: []
    models:
      - undeclared-model
  advisor: official/${sampleModel.id}
`
    await writeFile(fixture.modelPath, initialYaml)
    const seedRes = await fixture.api('POST', '/api/setup/models', { yaml: initialYaml })
    assert.equal(seedRes.status, 200)

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-models-overview]', { visible: true })

    // Effective values & cleanup banner appear once /effective resolves.
    await page.waitForSelector('[data-cleanup-banner]')
    // File mode has no platform catalog: no platform/own switch, and Overview/YAML stay in the header.
    assert.equal(await page.$('[data-models-source]'), null)
    assert.equal(await page.$('[data-platform-models]'), null)
    assert.ok(await page.$('[data-models-view="yaml"]'))
    await page.waitForSelector(`[data-model-row="official/${sampleModel.id}"]`)
    await page.waitForSelector('[data-model-row="official/custom-unlisted-preview"]')
    await page.waitForSelector('[data-also-in-file]')

    // Provider marks follow the connection's built-in service; model marks follow the model ID prefix.
    const marks = await page.evaluate((modelId) => {
      const mark = (selector, name) => document.querySelector(selector)?.getAttribute(name)
      return {
        official: mark('[data-provider-row="official"] [data-service-mark]', 'data-service-mark'),
        undeclared: mark('[data-provider-row="undeclared"] [data-service-mark]', 'data-service-mark'),
        known: mark(`[data-model-row="official/${modelId}"] [data-model-mark]`, 'data-model-mark'),
        unlisted: mark('[data-model-row="official/custom-unlisted-preview"] [data-model-mark]', 'data-model-mark'),
      }
    }, sampleModel.id)
    assert.ok(marks.official && marks.official !== 'generic', `built-in service mark: ${marks.official}`)
    assert.equal(marks.undeclared, 'generic', 'a custom endpoint shows the neutral server mark')
    assert.ok(marks.known && marks.known !== 'generic', `known model family mark: ${marks.known}`)
    assert.equal(marks.unlisted, 'generic', 'an unrecognized model ID shows the neutral mark')

    // Open Model Sheet for known model, edit pricing base rate, verify longContext is preserved.
    await page.click(`[data-model-row="official/${sampleModel.id}"]`)
    await page.waitForSelector(`[data-model-sheet="official/${sampleModel.id}"]`)
    const sheetCtxSource = await page.$eval('[data-sheet-row="contextLimit"]', (el) => el.textContent || '')
    assert(sheetCtxSource.includes('This model'), 'explicit contextLimit shows This model provenance')
    const sheetOutSource = await page.$eval('[data-sheet-row="maxOutput"]', (el) => el.textContent || '')
    assert(sheetOutSource.includes('App config'), 'fixture llm.maxOutput shows App config provenance')
    const sheetImageSource = await page.$eval('[data-sheet-row="imageInput"]', (el) => el.textContent || '')
    assert(sheetImageSource.includes('Built-in'), 'inherited imageInput shows Built-in provenance')

    await page.click('[data-sheet-edit="pricing"]')
    await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('[data-sheet-row="pricing"] input[type="number"]')]
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inputs[0], '6')
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-sheet-row="pricing"] button')].find((b) => b.textContent?.trim() === 'Apply')
      btn?.click()
    })
    await until(async () => (await page.$eval('[data-sheet-row="pricing"]', (el) => el.textContent || '')).includes('$6'), 'pricing base updated')
    const priceText = await page.$eval('[data-sheet-row="pricing"]', (el) => el.textContent || '')
    assert(priceText.includes('200K'), 'existing pricing.longContext preserved after base price edit')

    // Close Model Sheet.
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-model-sheet] button')].find((b) => b.textContent?.trim() === 'Done')
      btn?.click()
    })
    await until(async () => !(await page.$('[data-model-sheet]')), 'model sheet closed')

    // Open Provider Settings on `undeclared`, change only contextLimit, verify providerType stays undeclared.
    await page.click('[data-provider-row="undeclared"] > button')
    await page.waitForSelector('[data-provider-settings="undeclared"]', { visible: true })
    await page.click('[data-provider-settings="undeclared"]')
    await page.waitForSelector('[data-provider-settings-dialog="undeclared"]', { visible: true })
    await page.evaluate(() => {
      const numInputs = [...document.querySelectorAll('[data-provider-settings-dialog] input[type="number"]')]
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(numInputs[0], '250000')
      numInputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-provider-settings-dialog] button[type="submit"]')][0]
      btn?.click()
    })
    await until(async () => !(await page.$('[data-provider-settings-dialog]')), 'provider dialog closed')

    // Wait for /effective to refresh, then apply redundant cleanup via Review dialog.
    await page.waitForSelector('[data-cleanup-review]:not([disabled])')
    await page.click('[data-cleanup-review]')
    await page.waitForSelector('[data-cleanup-dialog]')
    await page.click('[data-cleanup-apply]')
    await until(async () => !(await page.$('[data-cleanup-dialog]')), 'cleanup dialog closed')

    // Add a new alias surgically from Overview.
    await page.click('[data-add-alias-btn]')
    await page.type('[data-new-alias-name]', 'quick')
    await page.click('[data-save-alias-btn]')
    await page.waitForSelector('[data-alias-row="quick"]')

    // Save models and verify disk YAML preserved comments, unknown fields, longContext, undeclared providerType.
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
    assert(savedYaml.includes('longContext:'), 'pricing.longContext preserved on disk')
    assert(savedYaml.includes('above: 200000'), 'pricing.longContext.above preserved on disk')
    assert(savedYaml.includes('cacheWrite: 7') && savedYaml.includes('webSearchPerCall: 0.01'))
    assert(!savedYaml.includes(`contextLimit: ${sampleModel.settings.contextLimit}`), 'redundant contextLimit removed')
    assert(savedYaml.includes('  idleCompactSessions: ["*/main"]'), 'default Session list retained')
    assert(!savedYaml.includes('        idleCompactSessions:'), 'redundant model Session list removed')
    assert(savedYaml.includes('quick:'), 'new alias saved')
    const undeclaredSection = savedYaml.slice(savedYaml.indexOf('undeclared:'), savedYaml.indexOf('advisor:'))
    assert(undeclaredSection.includes('contextLimit: 250000'), 'provider contextLimit saved')
    assert(undeclaredSection.includes('idleCompactSessions: []'), 'explicit opt-out preserved')
    assert(!undeclaredSection.includes('providerType:'), 'undeclared providerType stayed undeclared')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('Overview edits mixed model lists through cleanup, provider settings, YAML save and reopen', async () => {
  const fixture = await createHostFixture('setup-models-member-lists')
  const peer = await startLoopbackListServer([{ id: 'added' }])
  try {
    const yaml = `default: primary
defaults:
  imageInput: true
models:
  primary: relay/shared-id
  relay:
    provider: openai-ws # keep protocol key
    baseUrl: ${peer.baseUrl}
    contextLimit: 300000
    model:
      - id: shared-id
        contextLimit: 330000 # window
        imageInput: true
      - remove-me
  other:
    providerType: openai-completions
    models:
      - id: shared-id
        imageInput: true
`
    await writeFile(fixture.modelPath, yaml)
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1100, height: 860 })
    const openModels = async () => {
      await waitForWebUiReady(page)
      await page.evaluate(() => { location.hash = 'setup' })
      await chooseManagementSection(page, 'models')
      await page.waitForSelector('[data-provider-add-models="relay"]:enabled')
    }
    const row = '[data-model-row="relay/shared-id"]'
    const ctx = '[data-sheet-row="contextLimit"]'
    const waitWindow = (value) => page.waitForFunction((sel, v) => document.querySelector(sel)?.innerText.includes(v), {}, ctx, value)
    await openModels()
    await page.click('[data-cleanup-review]')
    await page.waitForSelector('[data-cleanup-dialog]')
    assert.equal((await page.$$('[data-cleanup-dialog] input:checked')).length, 2)
    await page.click('[data-cleanup-apply]')
    await page.waitForSelector('[data-cleanup-dialog]', { hidden: true })
    await page.waitForSelector('[data-provider-add-models="relay"]:enabled')
    assert.equal(await page.$('[data-cleanup-banner]'), null)

    await page.click(row)
    await waitWindow('330K')
    await page.click('[data-sheet-reset="contextLimit"]')
    await waitWindow('300K')
    await page.click('[data-sheet-edit="contextLimit"]')
    await page.click(`${ctx} input`, { clickCount: 3 })
    await page.keyboard.type('350000')
    await page.click(`${ctx} button`)
    await waitWindow('350K')
    await page.keyboard.press('Escape')

    await page.click('[data-provider-settings="relay"]')
    const protocol = '[data-provider-settings-dialog] [role="combobox"][value="openai-ws"]'
    await page.waitForSelector(protocol)
    assert.match(await page.$eval('[data-provider-advanced]', (el) => el.textContent), /Context window: 300K/, 'closed Advanced shows a set value')
    await page.click('[data-provider-advanced]')
    const fields = await page.$$eval('[data-provider-settings-dialog] :is(input[type="number"], [role="combobox"])', (els) =>
      els.map((el) => ({ value: el.value, height: el.getBoundingClientRect().height })))
    const windowHeight = fields.find((f) => f.value === '300000').height
    assert(fields.every((f) => f.height === windowHeight), 'provider choices and number fields share a height')
    await chooseSelectOption(page, protocol, 'openai-responses')
    await page.click('[data-provider-settings-dialog] button[type="submit"]')
    const add = '[data-provider-add-models="relay"]:enabled'
    await page.waitForSelector(add)
    await page.click(add)
    await page.waitForSelector('[data-add-model-row="added"]')
    await page.click('[data-add-model-row="added"] input')
    await page.click('[data-add-confirm]')
    await page.waitForSelector('[data-model-row="relay/added"]')
    await page.click('[data-model-row="relay/remove-me"] button[aria-label="Remove model"]')
    await page.waitForSelector('[data-model-row="relay/remove-me"]', { hidden: true })
    await page.click('[data-overview-advisor-model]')
    const popup = '[data-model-selector-popup]'
    await page.waitForSelector(`${popup} [data-model-option-key="relay/added"]`)
    assert.deepEqual(await page.$$eval(`${popup} [data-model-option-key$="/shared-id"]`, rows =>
      rows.map(row => row.closest('[data-model-option-group]').dataset.modelOptionGroup)), ['relay', 'other'])
    assert.equal(await page.$(`${popup} [data-model-option-key="primary"], ${popup} [data-model-effort-footer]`), null)
    await chooseModelOption(page, '[data-overview-advisor-model]', 'relay/added')
    await page.click('[data-models-view="yaml"]')
    await page.waitForFunction(() => document.querySelector('[aria-label="Models YAML editor"]')?.textContent.includes('contextLimit: 350000'))
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save models').click())
    await page.waitForFunction(() => document.querySelector('[data-save-feedback="models"]')?.innerText.includes('Models saved'))
    const saved = await readFile(fixture.modelPath, 'utf8')
    assert.match(saved, /^default: primary\ndefaults:\n  imageInput: true\nmodels:\n  primary: relay\/shared-id/)
    assert.match(saved, /provider: openai-responses # keep protocol key/)
    assert.match(saved, /model:\n      - id: shared-id\n        contextLimit: 350000\n      - added/)
    assert.match(saved, /other:\n    providerType: openai-completions\n    models:\n      - shared-id/)
    assert.doesNotMatch(saved, /providers:|remove-me|^        imageInput:|providerType: openai-responses/m)
    await page.reload({ waitUntil: 'networkidle0' })
    await openModels()
    assert.equal(await page.$eval('[data-overview-advisor-model]', (el) => el.value), 'relay/added')
    await page.click(row)
    await waitWindow('350K')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await peer.close()
    await fixture.cleanup()
  }
})

test('Stale preview hides/blocks cleanup when /effective fails after an edit', async () => {
  const fixture = await createHostFixture('setup-models-stale-preview')
  try {
    await fixture.start()
    const servicesRes = await fixture.api('GET', '/api/setup/models/services')
    const sampleService = servicesRes.body.services.find((s) => s.listModels && s.requiresKey)
    const sampleModel = servicesRes.body.models.find(
      (m) => m.service === sampleService.id && typeof m.settings?.contextLimit === 'number'
    )
    const initialYaml = `default: p/${sampleModel.id}\nproviders:\n  p:\n    service: ${sampleService.id}\n    apiKey: stale-test-key-123456\n    models:\n      - id: ${sampleModel.id}\n        contextLimit: ${sampleModel.settings.contextLimit}\n`
    await writeFile(fixture.modelPath, initialYaml)
    await fixture.api('POST', '/api/setup/models', { yaml: initialYaml })

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-cleanup-banner]', { visible: true })

    // Fail subsequent /effective requests, then edit contextLimit in Model Sheet.
    let failEffective = true
    await page.setRequestInterception(true)
    page.on('request', (req) => {
      if (failEffective && req.method() === 'POST' && req.url().endsWith('/api/setup/models/effective')) {
        void req.respond({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Simulated preview error' }) })
        return
      }
      void req.continue()
    })

    await page.click(`[data-model-row="p/${sampleModel.id}"]`)
    await page.waitForSelector(`[data-model-sheet="p/${sampleModel.id}"]`)
    await page.click('[data-sheet-edit="contextLimit"]')
    await page.evaluate(() => {
      const input = document.querySelector('[data-sheet-row="contextLimit"] input[type="number"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '333333')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-sheet-row="contextLimit"] button')].find((b) => b.textContent?.trim() === 'Apply')
      btn?.click()
    })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-model-sheet] button')].find((b) => b.textContent?.trim() === 'Done')
      btn?.click()
    })

    // Wait for the failed /effective response to settle, and confirm cleanup banner is hidden
    // AND Test connection / Add models are disabled while preview is stale/failed.
    await page.waitForSelector('[data-effective-error]', { visible: true })
    assert.equal(await page.$('[data-cleanup-banner]'), null, 'stale cleanup banner must not be shown after edit + /effective error')
    const testDisabled = await page.$eval('[data-provider-test="p"]', (b) => b.disabled)
    const addModelsDisabled = await page.$eval('[data-provider-add-models="p"]', (b) => b.disabled)
    assert.equal(testDisabled, true, 'Test connection must be disabled while preview is stale/failed')
    assert.equal(addModelsDisabled, true, 'Add models must be disabled while preview is stale/failed')
    failEffective = false
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('Add provider handles secret collisions, no-recommended preselection and /list race cancellation', async () => {
  const fixture = await createHostFixture('setup-models-add-flow')
  let slowLoopback = null
  let fastLoopback = null
  try {
    const seedYaml = `default: seed/m1\nproviders:\n  seed:\n    providerType: openai-completions\n    baseUrl: http://127.0.0.1:1/v1\n    apiKey: seed-key-123456\n    models:\n      - m1\n`
    await writeFile(fixture.modelPath, seedYaml)
    await fixture.start()

    // Pre-create `local-key` so adding a loopback provider must create `local-key-2` instead of overwriting.
    const existingSecret = await fixture.api('PUT', '/api/setup/secrets/local-key', {
      value: 'sk-existing-secret-must-not-overwrite',
    })
    assert.equal(existingSecret.status, 200)

    // Slow loopback returns non-recommended models after 700ms (tests /list race cancellation).
    slowLoopback = await startLoopbackListServer(async () => {
      await new Promise((r) => setTimeout(r, 700))
      return [{ id: 'stale-slow-model', object: 'model' }]
    })

    // Pick a built-in text-only model (imageInput: false) so we can verify declared imageInput: true
    // over built-in false is preserved in models.yaml (D-setup-models-declared-limits).
    const servicesRes = await fixture.api('GET', '/api/setup/models/services')
    const textOnlyKnown = servicesRes.body.models.find((m) => m.settings?.imageInput === false && !m.recommended)
      ?? servicesRes.body.models.find((m) => m.settings?.imageInput === false)
    assert(textOnlyKnown, 'built-in text-only model exists in catalog')

    // Fast loopback returns non-recommended models + a text-only built-in model declared with image support.
    fastLoopback = await startLoopbackListServer([
      { id: 'audio-only', object: 'model' },
      { id: 'custom-chat-model', object: 'model', context_length: 65536 },
      {
        id: textOnlyKnown.id,
        object: 'model',
        architecture: { input_modalities: ['text', 'image'] },
      },
    ])

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-add-provider-btn]', { visible: true })

    // 1. Trigger slow /list, then immediately hit Back and paste fastLoopback instead.
    await page.click('[data-add-provider-btn]')
    await page.waitForSelector('[data-add-provider-dialog]')
    await page.type('[data-add-provider-search]', slowLoopback.baseUrl)
    await page.waitForSelector('[data-paste-continue]')
    await page.click('[data-paste-continue]')
    await page.waitForSelector('[data-add-back]')
    await page.click('[data-add-back]')

    // Replace search with fastLoopback URL and continue.
    await page.evaluate(() => {
      const input = document.querySelector('[data-add-provider-search]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.type('[data-add-provider-search]', fastLoopback.baseUrl)
    await page.waitForSelector('[data-paste-continue]')
    await page.click('[data-paste-continue]')

    // Wait for fastLoopback models, then wait past slowLoopback's 700ms to confirm race was aborted.
    await page.waitForSelector('[data-add-model-row="custom-chat-model"]')
    await new Promise((r) => setTimeout(r, 850))
    assert.equal(await page.$('[data-add-model-row="stale-slow-model"]'), null, 'aborted slow /list must not overwrite newer state')

    // Enter API key, re-list models so the key is authenticated on /models, then verify
    // no non-recommended models are preselected and declared contextLimit is preserved.
    const pastedSecret = 'synthetic-loopback-secret-99887766'
    await page.type('[data-add-api-key]', pastedSecret)
    await page.click('[data-add-list-models]')
    await page.waitForSelector('[data-add-model-row="custom-chat-model"]')

    const initiallyDisabled = await page.$eval('[data-add-confirm]', (b) => b.disabled)
    assert.equal(initiallyDisabled, true, 'no non-recommended models preselected')

    // Tick a listed model, then change API key: the listing goes, and with it the tick on a model
    // only that listing offered.
    await page.click('[data-add-model-row="custom-chat-model"] input[type="checkbox"]')
    assert.equal(await page.$eval('[data-add-confirm]', (b) => b.disabled), false)
    await page.type('[data-add-api-key]', 'x')
    assert.equal(
      await page.$eval('[data-add-confirm]', (b) => b.disabled),
      true,
      'changing API key must clear selected models and default'
    )
    // Restore original key, re-list, select both custom-chat-model and textOnlyKnown (imageInput: true), and confirm.
    await page.evaluate((val) => {
      const input = document.querySelector('[data-add-api-key]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, val)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, pastedSecret)
    await page.click('[data-add-list-models]')
    await page.waitForSelector('[data-add-model-row="custom-chat-model"]')

    await page.click('[data-add-model-row="custom-chat-model"] input[type="checkbox"]')
    await page.click(`[data-add-model-row="${textOnlyKnown.id}"] input[type="checkbox"]`)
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
    assert(savedYaml.includes(fastLoopback.baseUrl), 'loopback baseUrl written to models.yaml')
    assert(savedYaml.includes('${secret:local-key-2}'), 'colliding secret name stepped to local-key-2')
    assert(!savedYaml.includes(pastedSecret), 'plaintext secret not written to models.yaml')
    assert(savedYaml.includes('contextLimit: 65536'), 'declared contextLimit preserved on unknown model')
    assert(savedYaml.includes('imageInput: true'), 'declared imageInput: true over built-in false preserved')
    assert(
      fastLoopback.requests.some((r) => r.auth === `Bearer ${pastedSecret}`),
      'loopback /models received the entered Bearer key'
    )
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    if (slowLoopback) await slowLoopback.close()
    if (fastLoopback) await fastLoopback.close()
    await fixture.cleanup()
  }
})

test('Typing a key keeps the built-in picks; Add models ticks only the user’s choices and flags IDs the service does not list', async () => {
  const fixture = await createHostFixture('setup-models-add-selection')
  const listed = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']
  const loopback = await startLoopbackListServer(listed.map((id) => ({ id, object: 'model' })))
  try {
    await writeFile(fixture.modelPath, `default: custom/gpt-6-luna\nproviders:\n  custom:\n    providerType: openai-responses\n    baseUrl: ${loopback.baseUrl}\n    apiKey: synthetic-key\n    models: [gpt-6-luna, gpt-6.1-terra]\n`)
    await fixture.start()
    const setup = await catalog('setup')
    const openai = (await fixture.api('GET', '/api/setup/models/services')).body.services.find((s) => s.id === 'openai')
    assert(openai?.recommendedModels.length > 0, 'the catalog recommends OpenAI models')
    const page = await fixture.openApp()
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    const ticked = () => page.$$eval('[data-add-provider-dialog] [data-add-model-row] input:checked:not(:disabled)', (inputs) => inputs.map((input) => input.closest('[data-add-model-row]').dataset.addModelRow).sort())

    // A built-in service starts with its recommended models ticked; typing the key keeps them.
    await page.waitForSelector('[data-add-provider-btn]', { visible: true })
    await page.click('[data-add-provider-btn]')
    await page.click('[data-service-tile="openai"]')
    await page.waitForSelector('[data-add-api-key]')
    const picks = await ticked()
    assert.deepEqual(picks, [...openai.recommendedModels].sort())
    await page.type('[data-add-api-key]', 'x')
    assert.deepEqual(await ticked(), picks, 'a key keystroke keeps the built-in picks')
    assert.equal(await page.$eval('[data-add-confirm]', (b) => b.disabled), false)
    // Advanced names only what it holds, and points a compatible service at its own address to Other service.
    assert((await page.$eval('[data-add-advanced]', (b) => b.textContent)).endsWith(setup.text('setup.models.add.providerName')))
    await page.click('[data-add-advanced]')
    assert.equal(await page.$eval('[data-add-custom-url-hint]', (p) => p.textContent), setup.text('setup.models.add.customUrlHint', {
      back: setup.text('setup.models.add.back'), other: setup.text('setup.models.otherService'), group: setup.text('setup.models.add.groupLocal'),
    }))
    await page.click('[data-add-provider-dialog] [aria-label="' + setup.text('setup.models.sheet.cancel') + '"]')
    // A key was typed, so closing asks first.
    await page.waitForSelector('[data-confirm-dialog]')
    await page.click('[data-confirm-dialog-confirm]')
    await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })

    // Add models lists the service but ticks nothing the user left out of the provider.
    await page.waitForSelector('[data-provider-add-models="custom"]:enabled', { visible: true })
    await page.click('[data-provider-add-models="custom"]')
    await page.waitForSelector('[data-add-model-row="gpt-6.2-sol"]')
    assert.deepEqual(await ticked(), [])
    assert.equal(await page.$eval('[data-add-confirm]', (b) => b.disabled), true)

    // A mistyped ID: the filter says how to add it, and once added it is the only tick, not
    // Recommended, and marked as missing from the service's list.
    await page.type('[data-add-model-filter]', 'gpt-6-luna-typo')
    await page.waitForSelector('[data-add-model-no-match]')
    await page.keyboard.press('Enter')
    const row = await page.waitForSelector('[data-add-model-row="gpt-6-luna-typo"]')
    assert.deepEqual(await ticked(), ['gpt-6-luna-typo'])
    assert(await row.$('[data-add-model-not-listed]'))
    assert(!(await row.evaluate((r) => r.textContent)).includes(setup.text('setup.models.badge.recommended')))
    await page.click('[data-add-confirm]')
    await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })

    // Test connection names the provider's model the listing leaves out.
    await until(() => page.$eval('[data-provider-test="custom"]', (b) => !b.disabled), 'Test enabled')
    await page.click('[data-provider-test="custom"]')
    const notListed = await page.waitForSelector('[data-provider-not-listed="custom"]')
    assert.equal(await notListed.evaluate((n) => n.textContent), setup.text('setup.models.notListedDetail', { count: 1, listed: setup.text('setup.models.modelsCount', { count: listed.length }), models: 'gpt-6-luna-typo' }))

    // The result follows the provider's current models: removing the typo clears the warning.
    await page.click(`[data-model-row="custom/gpt-6-luna-typo"] button[aria-label="${setup.text('setup.models.removeModel')}"]`)
    await page.waitForSelector('[data-model-row="custom/gpt-6-luna-typo"]', { hidden: true })
    await page.waitForSelector('[data-provider-not-listed="custom"]', { hidden: true })
    assert((await page.$eval('[data-provider-row="custom"]', (r) => r.textContent)).includes(setup.text('setup.models.add.connectedListed', { count: listed.length })))
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await loopback.close()
    await fixture.cleanup()
  }
})

test('Add models keeps one candidate set across a slow or failed listing, and declared limits are saved', async () => {
  const fixture = await createHostFixture('setup-models-add-relist')
  let release
  const held = new Promise((resolve) => { release = resolve })
  let mode = 'hold'
  const loopback = await startLoopbackListServer(async (req, res) => {
    if (mode === 'fail') { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not found"}'); return }
    if (mode === 'hold') await held
    return [{ id: 'base', object: 'model' }, { id: 'gpt-6.3-astra', object: 'model', context_length: 12345 }]
  })
  try {
    await writeFile(fixture.modelPath, `default: custom/base\nproviders:\n  custom:\n    providerType: openai-responses\n    baseUrl: ${loopback.baseUrl}\n    apiKey: synthetic-key\n    models: [base]\n`)
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    const ticked = () => page.$$eval('[data-add-provider-dialog] [data-add-model-row] input:checked:not(:disabled)', (inputs) => inputs.map((input) => input.closest('[data-add-model-row]').dataset.addModelRow).sort())
    await page.waitForSelector('[data-provider-add-models="custom"]:enabled', { visible: true })
    await page.click('[data-provider-add-models="custom"]')
    await page.waitForSelector('[data-add-provider-dialog] [data-add-model-filter]')

    // An ID typed while the listing runs stays ticked when the listing arrives.
    await page.type('[data-add-model-filter]', 'manual')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-add-model-row="manual"]')
    assert.deepEqual(await ticked(), ['manual'])
    // The listing arriving leaves the filter and the Add ID button where they are.
    await page.type('[data-add-model-filter]', 'another')
    await page.waitForSelector('[data-add-list-status="loading"]')
    const places = () => Promise.all(['[data-add-model-filter]', '[data-add-custom-model]']
      .map((selector) => page.$eval(selector, (node) => JSON.stringify(node.getBoundingClientRect()))))
    const whileListing = await places()
    release()
    await page.waitForSelector('[data-add-list-status="listed"]')
    assert.deepEqual(await places(), whileListing)
    await page.$eval('[data-add-model-filter]', (input) => input.select())
    await page.keyboard.press('Backspace')
    await page.waitForSelector('[data-add-model-row="gpt-6.3-astra"]')
    assert.deepEqual(await ticked(), ['manual'])

    // A failed refresh keeps the last listing: the ticked model stays visible, and is saved with its declared limit.
    await page.click('[data-add-model-row="gpt-6.3-astra"] input[type="checkbox"]')
    mode = 'fail'
    await page.click('[data-add-refresh-models]')
    await until(() => page.$eval('[data-add-refresh-models]', (b) => !b.disabled), 'refresh finished')
    assert(await page.$('[data-add-model-row="gpt-6.3-astra"]'), 'the listed model stays after a failed refresh')
    // The error shows, but the kept rows came from the service, so they aren't called built-in models.
    await page.waitForSelector('[data-add-list-error]')
    assert.equal(await page.$('[data-add-list-fallback]'), null)
    assert.deepEqual(await ticked(), ['gpt-6.3-astra', 'manual'])
    await page.click('[data-add-confirm]')
    await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save models')?.click())
    await until(async () => (await readFile(fixture.modelPath, 'utf8')).includes('manual'), 'models saved')
    const saved = YAML.parse(await readFile(fixture.modelPath, 'utf8'))
    assert.deepEqual(saved.providers.custom.models, ['base', 'manual', { id: 'gpt-6.3-astra', contextLimit: 12345 }])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    release()
    await loopback.close()
    await fixture.cleanup()
  }
})

test('A failed listing on a service without built-in models keeps a typed ID without calling it built in', async () => {
  const fixture = await createHostFixture('setup-models-add-failed-typed')
  const loopback = await startLoopbackListServer(async (req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"unavailable"}')
  })
  try {
    await writeFile(fixture.modelPath, `default: custom/base\nproviders:\n  custom:\n    providerType: openai-responses\n    baseUrl: ${loopback.baseUrl}\n    apiKey: synthetic-key\n    models: [base]\n`)
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-provider-add-models="custom"]:enabled', { visible: true })
    await page.click('[data-provider-add-models="custom"]')
    await page.waitForSelector('[data-add-list-error]')
    await page.type('[data-add-model-filter]', 'manual')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-add-model-row="manual"]')
    assert(await page.$('[data-add-list-error]'), 'the listing error stays')
    assert.equal(await page.$('[data-add-list-fallback]'), null, 'a typed ID is not a built-in model')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await loopback.close()
    await fixture.cleanup()
  }
})

test('First run saves a typed model when the service has no matching row', async () => {
  const fixture = await createHostFixture('setup-typed-model')
  try {
    await fixture.start()
    const page = await fixture.openApp()
    await page.waitForSelector('[data-service-tile="custom"]')
    await page.click('[data-service-tile="custom"]')
    await page.type('[data-add-base-url]', 'http://127.0.0.1:8080/v1')
    await page.type('[data-add-model-filter]', ' my-chat ')
    assert.equal(await page.$('[data-add-yaml-preview]'), null, 'the YAML starts folded away')
    await page.click('[data-add-yaml-toggle]')
    const preview = await page.$eval('[data-add-yaml-preview]', node => node.innerText)
    assert.match(preview, /default: custom\/my-chat/)
    await page.click('[data-add-confirm]')
    await page.waitForSelector('[data-mode-choice]')
    const saved = YAML.parse(await readFile(fixture.modelPath, 'utf8'))
    assert.deepEqual(saved.providers.custom.models, ['my-chat'])
    assert.equal(saved.default, 'custom/my-chat')
  } finally {
    await fixture.cleanup()
  }
})

test('Overview shows the effective default and lets the user clear Advisor after removing the last provider', async () => {
  const fixture = await createHostFixture('setup-missing-default')
  const setup = await catalog('setup')
  try {
    await writeFile(fixture.modelPath, 'default: old/chat\nproviders:\n  local: { models: [chat] }\n  advisor: local/chat\n')
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    const picker = '[data-overview-default-model]'
    await page.waitForSelector(`${picker}[value="local/chat"]`)
    const warning = await page.$eval('[data-model-keys] [role="status"]', node => node.innerText)
    assert.ok(warning.includes('old/chat') && warning.includes('local/chat'))
    await chooseModelOption(page, picker, 'local/chat')
    await page.waitForSelector('[data-model-keys] [role="status"]', { hidden: true })
    await page.click('[data-provider-settings="local"]')
    await page.waitForSelector('[data-provider-settings-dialog]')
    await page.$eval('[data-provider-settings-dialog]', (dialog, label) =>
      [...dialog.querySelectorAll('button')].find(button => button.innerText.trim() === label).click(), setup.text('setup.models.providerDialog.removeProvider'))
    await page.waitForSelector('[data-effective-error]')
    assert.ok((await page.$eval('[data-effective-error]', node => node.innerText)).includes(setup.text('setup.error.advisorModel')))
    await chooseModelOption(page, '[data-overview-advisor-model]', '__default__')
    await page.waitForSelector('[data-effective-error]', { hidden: true })
  } finally {
    await fixture.cleanup()
  }
})

test('First run preserves a pasted key across YAML, ignores Ctrl+S and saves a typed ID alongside recommendations', async () => {
  const fixture = await createHostFixture('setup-models-first-run-flow')
  try {
    await fixture.start()
    const servicesRes = await fixture.api('GET', '/api/setup/models/services')
    // Pick a service with a distinctive keyPrefix and mock /api/setup/models/list so no external call occurs.
    const prefixService = servicesRes.body.services.find(
      (s) => Array.isArray(s.keyPrefix) && s.keyPrefix.some((p) => p.length >= 4) && s.recommendedModels?.length > 0
    )
    assert(prefixService, 'service with distinctive keyPrefix exists')
    const prefix = prefixService.keyPrefix.find((p) => p.length >= 4)
    const fakeKey = `${prefix}synthetic-first-run-key-00112233`

    const page = await fixture.openApp()
    await page.setRequestInterception(true)
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/setup/models/list')) {
        void req.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            models: prefixService.recommendedModels.map((id) => ({ id, known: { id, name: id, recommended: true } })),
          }),
        })
        return
      }
      void req.continue()
    })
    await page.setViewport({ width: 1280, height: 820 })
    await page.waitForSelector('[data-setup-first-run]')
    await page.waitForSelector('[data-first-run-add-flow]')

    // Paste API key into first-run search/paste field and verify masking.
    await page.type('[data-add-provider-search]', fakeKey)
    await page.waitForSelector('[data-paste-detected]')
    const maskedSearchValue = await page.$eval('[data-add-provider-search]', (el) => el.value)
    assert(maskedSearchValue.includes('…'), 'detected key is masked in search/paste input')
    assert(!maskedSearchValue.includes('synthetic-first-run-key'), 'detected key is not in clear text')

    // Pressing Ctrl+S in the first-run wizard input must NOT bypass the wizard and save the template.
    await page.keyboard.down('Control')
    await page.keyboard.press('KeyS')
    await page.keyboard.up('Control')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(await page.$('[data-mode-choice]'), null, 'Ctrl+S in first-run wizard must not bypass wizard')

    // Switch to YAML and back: wizard input and paste detection must survive the round trip.
    await page.click('[data-models-view="yaml"]')
    await page.waitForSelector('[aria-label="Models YAML editor"]', { visible: true })
    await page.click('[data-models-view="overview"]')
    await page.waitForSelector('[data-paste-detected]', { visible: true })
    assert.equal(
      await page.$eval('[data-add-provider-search]', (el) => el.value),
      maskedSearchValue,
      'first-run wizard input preserved after switching to YAML and back'
    )

    await page.click('[data-paste-continue]')
    await page.waitForSelector('[data-add-confirm]:enabled')
    const readPreview = () => page.$eval('[data-add-yaml-preview]', node => node.innerText).then(text => YAML.parse(text))
    await page.click('[data-add-yaml-toggle]')
    const before = await readPreview()
    const ids = doc => Object.values(doc.providers)[0].models.map(model => model.id || model)
    assert.ok(ids(before).length > 0)
    await page.type('[data-add-model-filter]', 'private-chat-2026')
    const preview = await readPreview()
    assert.deepEqual(ids(preview), [...ids(before), 'private-chat-2026'])
    assert.equal(preview.default, before.default)
    await page.click('[data-add-confirm]')

    // First-run save transitions to mode choice.
    await page.waitForSelector('[data-mode-choice]', { timeout: 15000 })
    const savedYaml = await readFile(fixture.modelPath, 'utf8')
    assert(savedYaml.includes(`service: ${prefixService.id}`), 'first-run wrote minimal service shorthand')
    const saved = YAML.parse(savedYaml)
    assert.deepEqual(ids(saved), ids(preview))
    assert.equal(saved.default, before.default)
    assert(savedYaml.includes('${secret:'), 'first-run stored pasted key as secret')
    assert(!savedYaml.includes(fakeKey), 'first-run did not write raw key into models.yaml')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('A direct official endpoint without service: shows its resolved mark in Provider settings and saves no service', async () => {
  const fixture = await createHostFixture('setup-models-direct-mark')
  try {
    await fixture.start()
    const services = (await fixture.api('GET', '/api/setup/models/services')).body.services
    const openai = services.find((s) => s.id === 'openai')
    assert(openai, 'built-in openai service exists')
    const directYaml = `default: direct/gpt-direct-test
providers:
  direct:
    providerType: ${openai.providerType}
    baseUrl: ${openai.baseUrl}
    apiKey: synthetic-direct-key-123456
    models:
      - gpt-direct-test
`
    await writeFile(fixture.modelPath, directYaml)
    const seedRes = await fixture.api('POST', '/api/setup/models', { yaml: directYaml })
    assert.equal(seedRes.status, 200)

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-provider-row="direct"] [data-service-mark="openai"]')
    // A lone provider starts expanded.
    if ((await page.$eval('[data-provider-row="direct"] > button', (b) => b.getAttribute('aria-expanded'))) !== 'true') {
      await page.click('[data-provider-row="direct"] > button')
    }
    await page.waitForSelector('[data-provider-settings="direct"]', { visible: true })

    const dialog = '[data-provider-settings-dialog="direct"]'
    const setUrl = (value) => page.$eval(`${dialog} input[type="url"]`, (input, next) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, next)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, value)
    const cancel = async () => {
      await page.$eval(`${dialog} button[aria-label="Cancel"]`, (b) => b.click())
      await until(async () => !(await page.$(dialog)), 'provider dialog closed')
    }

    // The dialog keeps the source form (no service, editable URL) and shows the mark Overview shows.
    await page.click('[data-provider-settings="direct"]')
    await page.waitForSelector(`${dialog} [data-service-mark="openai"]`, { visible: true })
    assert(await page.$(`${dialog} input[type="url"]`), 'the URL field stays for an undeclared service')
    await setUrl('https://relay.example.net/v1')
    await page.waitForSelector(`${dialog} [data-service-mark="generic"]`)
    await setUrl(openai.baseUrl)
    await page.waitForSelector(`${dialog} [data-service-mark="openai"]`)
    await cancel()

    // Applying an unrelated change writes no service and keeps the explicit connection.
    // Observe every DOM update through debounce and refresh, including the interval before Save.
    await page.evaluate(() => {
      const count = () => document.querySelectorAll('[data-provider-row="direct"] [data-model-row]').length
      window.rowCounts = new Set([count()])
      window.rowObserver = new MutationObserver(() => window.rowCounts.add(count()))
      window.rowObserver.observe(document.body, { childList: true, subtree: true })
    })
    await page.click('[data-provider-settings="direct"]')
    await page.waitForSelector(`${dialog} [data-service-mark="openai"]`, { visible: true })
    await page.$eval(`${dialog} input[type="number"]`, (input) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '250000')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.$eval(`${dialog} button[type="submit"]`, (b) => b.click())
    await until(async () => !(await page.$(dialog)), 'provider dialog applied')
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save models')
      btn?.click()
    })
    await until(async () => {
      const fb = await page.$('[data-save-feedback="models"]')
      return fb && (await fb.evaluate((n) => n.textContent || '')).includes('Models saved')
    }, 'models saved feedback shown')

    const saved = await readFile(fixture.modelPath, 'utf8')
    assert(saved.includes('contextLimit: 250000'), 'the edited field is saved')
    assert.equal(saved.replace(/^ *contextLimit: 250000\n/m, ''), directYaml, 'nothing else changes, and no service is declared')

    // The same provider key now points at a relay. A failed preview cannot identify it as OpenAI.
    await page.waitForSelector('[data-provider-row="direct"] [data-service-mark="openai"]')
    assert.deepEqual(await page.evaluate(() => {
      window.rowObserver.disconnect()
      return [...window.rowCounts]
    }), [1])
    await page.click('[data-models-view="yaml"]')
    const editor = '[aria-label="Models YAML editor"] [role="textbox"]'
    await page.waitForSelector(editor, { visible: true })
    await page.focus(editor)
    await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    await page.keyboard.sendCharacter(saved.replace(openai.baseUrl, 'https://relay.example.net/v1'))
    await page.waitForFunction(() => document.querySelector('[aria-label="Models YAML editor"]').textContent.includes('relay.example.net'))
    await page.setRequestInterception(true)
    page.on('request', req => req.url().endsWith('/api/setup/models/effective')
      ? req.respond({ status: 500, contentType: 'application/json', body: '{"error":"Preview failed"}' })
      : req.continue())
    await page.click('[data-models-view="overview"]')
    await page.waitForSelector('[data-effective-error]', { visible: true })
    assert.ok(await page.$('[data-provider-row="direct"] [data-service-mark="generic"]'))
    assert.equal((await page.$$('[data-provider-row="direct"] [data-model-row]')).length, 1)
    await page.click('[data-provider-settings="direct"]')
    await page.waitForSelector(dialog, { visible: true })
    assert.ok(await page.$(`${dialog} [data-service-mark="generic"]`))
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('Overview Test honors legacy llm.openaiApiKey/BaseUrl, and shared field anchors / providers:*t lock edits to YAML', async () => {
  const fixture = await createHostFixture('setup-models-legacy-and-anchors')
  let loopback = null
  try {
    loopback = await startLoopbackListServer([{ id: 'legacy-m', object: 'model' }])
    const appKey = 'sk-e2e-legacy-app-key-554433'
    const explicitKey = 'sk-e2e-explicit-key-112233'
    const configPath = join(fixture.data, 'state/config.yaml')
    const baseConfig = await readFile(configPath, 'utf8')
    await writeFile(
      configPath,
      `${baseConfig.trimEnd()}\n  openaiApiKey: ${appKey}\n  openaiBaseUrl: ${loopback.baseUrl}\n`
    )
    const legacyYaml = `default: legacy-url/legacy-m
providers:
  legacy-url:
    providerType: openai-completions
    apiKey: &sharedKey ${explicitKey}
    models:
      - id: legacy-m
        contextLimit: &win 180000
      - id: legacy-n
        contextLimit: *win
  legacy-key:
    providerType: openai-completions
    baseUrl: ${loopback.baseUrl}
    models: &sharedRows
      - legacy-m
  sibling:
    providerType: openai-completions
    baseUrl: ${loopback.baseUrl}
    apiKey: *sharedKey
    models: *sharedRows
`
    await writeFile(fixture.modelPath, legacyYaml)
    await fixture.start()

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-provider-row="legacy-url"]', { visible: true })

    // 1. Expand legacy-url and run Test connection: must use resolved llm.openaiBaseUrl + explicitKey.
    await page.click('[data-provider-row="legacy-url"] > button')
    await page.waitForSelector('[data-provider-test="legacy-url"]', { visible: true })
    await until(
      async () => !(await page.$eval('[data-provider-test="legacy-url"]', (b) => b.disabled)),
      'Test enabled after /effective'
    )
    await page.click('[data-provider-test="legacy-url"]')
    await until(
      () => loopback.requests.some((r) => r.auth === `Bearer ${explicitKey}`),
      'legacy-url Test reached llm.openaiBaseUrl with explicit key'
    )

    // 2. Open ModelSheet for legacy-url/legacy-m: anchored contextLimit must show Edit in YAML instead of Edit.
    await page.click('[data-model-row="legacy-url/legacy-m"]')
    await page.waitForSelector('[data-model-sheet="legacy-url/legacy-m"]', { visible: true })
    assert(await page.$('[data-sheet-field-yaml="contextLimit"]'), 'anchored contextLimit shows Edit in YAML')
    assert.equal(await page.$('[data-sheet-edit="contextLimit"]'), null, 'anchored contextLimit hides Edit button')
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-model-sheet] button')].find((b) => b.textContent?.trim() === 'Done')
      btn?.click()
    })
    await until(async () => !(await page.$('[data-model-sheet]')), 'model sheet closed')

    // 3. Open ProviderSettings for legacy-url: shared apiKey shows shared-fields notice and disables input.
    await page.click('[data-provider-settings="legacy-url"]')
    await page.waitForSelector('[data-provider-settings-dialog="legacy-url"]', { visible: true })
    assert(await page.$('[data-provider-shared-fields]'), 'shared apiKey shows shared fields banner')
    assert.equal(await page.$eval('#provider-dialog-apikey', (el) => el.disabled), true, 'shared apiKey input is disabled')
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-provider-settings-dialog] button')].find((b) => b.textContent?.trim() === 'Cancel')
      btn?.click()
    })

    // 4. Expand legacy-key (anchored models: &sharedRows, no apiKey -> llm.openaiApiKey):
    // Add models must be read-only, and Test connection must send llm.openaiApiKey to loopback.
    await page.click('[data-provider-row="legacy-key"] > button')
    await page.waitForSelector('[data-provider-test="legacy-key"]', { visible: true })
    assert(await page.$('[data-provider-models-readonly="legacy-key"]'), 'models: &sharedRows definition side hides Add models')
    assert.equal(await page.$('[data-provider-add-models="legacy-key"]'), null, 'Add models button absent on models: &sharedRows')
    await page.click('[data-provider-test="legacy-key"]')
    await until(
      () => loopback.requests.some((r) => r.auth === `Bearer ${appKey}`),
      'legacy-key Test reached loopback with llm.openaiApiKey'
    )

    // 5. Switch to a `providers: *t` config and verify Add provider is replaced by YAML link.
    const rootAliasYaml = `template: &t
  a:
    providerType: openai-completions
    baseUrl: ${loopback.baseUrl}
    apiKey: ${explicitKey}
    models:
      - legacy-m
default: a/legacy-m
providers: *t
`
    await fixture.api('POST', '/api/setup/models', { yaml: rootAliasYaml })
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-providers-shared-yaml]', { visible: true })
    assert.equal(await page.$('[data-add-provider-btn]'), null, 'Add provider hidden when providers: *t')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    if (loopback) await loopback.close()
    await fixture.cleanup()
  }
})

test('Model Sheet edits compact prewarm and Reset returns to the provider default', async () => {
  const fixture = await createHostFixture('setup-models-compact-prewarm')
  try {
    const initialYaml = `default: p/m
providers:
  p:
    providerType: openai-responses
    baseUrl: https://relay.example/v1
    compactPrewarm: busy
    models:
      - m
`
    await writeFile(fixture.modelPath, initialYaml)
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/setup/models', { yaml: initialYaml })).status, 200)

    const page = await fixture.openApp()
    await waitForWebUiReady(page)
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-model-row="p/m"]', { visible: true })
    await page.click('[data-model-row="p/m"]')
    const row = '[data-sheet-row="compactPrewarm"]'
    const rowText = () => page.$eval(row, (el) => el.textContent || '')
    await page.waitForSelector(row, { visible: true })
    await until(async () => (await rowText()).includes('While busy'), 'provider prewarm shown')

    const applyOverride = async () => {
      await page.click(`${row} [data-sheet-edit="compactPrewarm"]`)
      await chooseSelectOption(page, `${row} [role="combobox"]`, 'always')
      await page.$eval(row, (el) => [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Apply').click())
      await page.waitForSelector(`${row} [data-sheet-reset="compactPrewarm"]:enabled`, { visible: true })
      await until(async () => (await rowText()).includes('Always'), 'model prewarm override applied')
    }
    await applyOverride()
    await page.click(`${row} [data-sheet-reset="compactPrewarm"]`)
    await until(async () => (await rowText()).includes('While busy') && !(await page.$(`${row} [data-sheet-reset="compactPrewarm"]`)), 'reset restores provider prewarm')

    await applyOverride()
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('[data-model-sheet] button')].find((b) => b.textContent?.trim() === 'Done')
      button?.click()
    })
    await until(async () => !(await page.$('[data-model-sheet]')), 'model sheet closed')
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save models')
      button?.click()
    })
    await until(async () => {
      const feedback = await page.$('[data-save-feedback="models"]')
      return feedback && (await feedback.evaluate((node) => node.textContent || '')).includes('Models saved')
    }, 'models saved')

    const saved = await readFile(fixture.modelPath, 'utf8')
    assert.match(saved, /compactPrewarm: busy/)
    assert.match(saved, /models:\n      - id: m\n        compactPrewarm: always/)
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('the Provider web search switch follows the protocol, keeps options and leaves model settings alone', async () => {
  const fixture = await createHostFixture('setup-models-web-search')
  try {
    await fixture.start()
    const yaml = `default: tuned/b
providers:
  tuned:
    providerType: openai-responses
    baseUrl: http://127.0.0.1:9/v1
    apiKey: synthetic-key
    webSearch: # tuned by hand
      enabled: false
      allowedDomains: [example.com]
    models:
      - b
      - id: own
        webSearch: false
  chat:
    providerType: openai-completions
    baseUrl: http://127.0.0.1:9/v1
    apiKey: synthetic-key
    models: [c]
`
    await fixture.save(yaml)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    await page.setViewport({ width: 1360, height: 860 })
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'models')
    const badge = (key) => page.$(`[data-model-row="${key}"] [data-model-web-search]`)
    const open = async (key) => {
      const row = `[data-provider-row="${key}"] > button`
      await page.waitForSelector(row, { visible: true })
      if ((await page.$eval(row, (b) => b.getAttribute('aria-expanded'))) !== 'true') await page.click(row)
      await page.waitForSelector(`[data-provider-settings="${key}"]:not(:disabled)`, { visible: true })
      await page.click(`[data-provider-settings="${key}"]`)
      await page.waitForSelector(`[data-provider-settings-dialog="${key}"]`, { visible: true })
    }
    const control = '[data-provider-web-search] [role="switch"]'
    const apply = async () => {
      await page.$eval('[data-provider-settings-dialog] button[type="submit"]', (b) => b.click())
      await until(async () => !(await page.$('[data-provider-settings-dialog]')), 'provider dialog applied')
    }

    await open('chat')
    assert.equal(await page.$('[data-provider-web-search]'), null)
    // Closed Advanced lists what the draft sets, and opens on a value the browser refuses.
    const advanced = '[data-provider-advanced]', values = '[data-provider-advanced-values]'
    const contextWindow = '#provider-advanced-fields input[type="number"]'
    assert.equal(await page.$eval(values, (el) => el.dataset.providerAdvancedValues), '0')
    await page.click(advanced)
    await page.type(contextWindow, '-5')
    await page.click(advanced)
    await page.waitForSelector(contextWindow, { hidden: true })
    await page.click('[data-provider-settings-dialog] button[type="submit"]')
    await page.waitForSelector(contextWindow, { visible: true })
    assert.equal(await page.$eval(contextWindow, (input) => input === document.activeElement), true)
    await page.click(contextWindow, { clickCount: 3 })
    await page.keyboard.type('250000')
    await chooseSelectOption(page, '#provider-advanced-fields [role="combobox"][value="unset"]', 'retry')
    await page.click(advanced)
    assert.equal(await page.$eval(values, (el) => el.textContent), 'Context window: 250K · Empty responses: Retry')
    await chooseSelectOption(page, '[data-provider-settings-dialog] [role="combobox"][value="openai-completions"]', 'anthropic')
    await page.waitForSelector(control)
    await chooseSelectOption(page, '[data-provider-settings-dialog] [role="combobox"][value="anthropic"]', 'openai-completions')
    await until(async () => !(await page.$(control)), 'switch hidden again')
    await page.$eval('[data-provider-settings-dialog] button[aria-label="Cancel"]', (b) => b.click())

    await open('tuned')
    assert.equal(await page.$eval(control, (b) => b.getAttribute('aria-checked')), 'false')
    assert.equal(await badge('tuned/b'), null)
    await page.click(control)
    await apply()
    await until(async () => await badge('tuned/b'), 'badge follows the draft')
    assert.equal(await badge('tuned/own'), null)
    assert.equal(await readFile(fixture.modelPath, 'utf8'), yaml, 'applying only changes the draft')
    await page.click('[data-save-bar-save]')
    const on = yaml.replace('enabled: false', 'enabled: true')
    await until(async () => (await readFile(fixture.modelPath, 'utf8')) === on, 'switch saved')

    // The file keeps search on under Chat Completions, whose requests carry no search tool.
    const protocol = async (from, to) => {
      await open('tuned')
      await chooseSelectOption(page, `[data-provider-settings-dialog] [role="combobox"][value="${from}"]`, to)
      await apply()
    }
    await protocol('openai-responses', 'openai-completions')
    await until(async () => !(await badge('tuned/b')), 'badge goes with the protocol')
    await protocol('openai-completions', 'openai-responses')
    await until(async () => await badge('tuned/b'), 'badge returns with the protocol')

    await open('tuned')
    await page.click(control)
    await apply()
    await until(async () => !(await badge('tuned/b')), 'badge goes with the draft')
    await page.click('[data-save-bar-save]')
    await until(async () => (await readFile(fixture.modelPath, 'utf8')) === yaml, 'options and comment survive')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
