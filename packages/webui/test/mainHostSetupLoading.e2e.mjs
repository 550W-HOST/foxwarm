// Setup's Models, Config and Authorization panels against a real Main server while their loads are
// slow or failing: nothing editable and no Save until the first successful load, never the default
// templates in place of the saved files, Retry after a failure, a later Refresh that keeps the
// loaded content, and first run, where the server reports no models file, still on the template.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence: loading and error states in light and dark.
const shots = screenshotDir(import.meta.url)
const savedModels = 'default: loadprobe/probe-model\nproviders:\n  loadprobe:\n    providerType: openai-completions\n    baseUrl: http://127.0.0.1:1/v1\n    apiKey: synthetic-setup-loading\n    models: [probe-model]\n'
// A model of the default template; it must never stand in for the saved file.
const templateModel = 'gpt-6.3-astra'

// Holds or fails GET /api/setup/status and /api/setup/authorization. With `setupViewOnly`, only
// requests the Setup view's own chunk starts are affected, so the page root's and App's first-run
// checks still pass.
const fromSetupView = request => {
  const frames = []
  for (let stack = request.initiator()?.stack; stack; stack = stack.parent) frames.push(...stack.callFrames)
  return frames.some(frame => /\/SetupView[-.][^/]*\.js/.test(frame.url))
}
async function interceptSetupLoads(page) {
  const control = { mode: 'pass', setupViewOnly: false, held: [], holdPreview: false }
  await page.setRequestInterception(true)
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (control.holdPreview && path.endsWith('/api/setup/models/effective')) return void control.held.push(request)
    const status = path.endsWith('/api/setup/status')
    if (request.method() !== 'GET' || !(status || path.endsWith('/api/setup/authorization'))) return void request.continue()
    if (control.setupViewOnly && !fromSetupView(request)) return void request.continue()
    if (control.mode === 'pass') return void request.continue()
    if (control.mode === 'hold') return void control.held.push(request)
    void fail(request)
  })
  const fail = request => request.respond({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic setup load failure' }) })
  control.release = async () => { for (const request of control.held.splice(0)) await request.continue() }
  control.failHeld = async () => { for (const request of control.held.splice(0)) await fail(request) }
  return control
}

const panelState = (page, section) => page.$eval(`[data-setup-section="${section}"]`, node => ({
  loading: !!node.querySelector('[data-setup-loading]'),
  error: !!node.querySelector('[data-setup-load-error] [role="alert"]'),
  retry: !!node.querySelector('[data-setup-load-retry]'),
  editors: node.querySelectorAll('[data-editor-model-uri]').length,
  fields: node.querySelectorAll('input, textarea, select').length,
  // Every button other than Retry: Save, view switches, form actions.
  actions: [...node.querySelectorAll('button')].filter(button => !button.matches('[data-setup-load-retry]')).length,
  inputValues: [...node.querySelectorAll('input')].map(input => input.value),
  text: node.textContent || '',
}))

function assertNothingEditable(state, label) {
  assert.equal(state.editors, 0, label + ': no editor')
  assert.equal(state.fields, 0, label + ': no form fields')
  assert.equal(state.actions, 0, label + ': no Save or other action')
  assert(!state.text.includes(templateModel), label + ': no default template')
}

async function openSection(page, section) {
  await chooseManagementSection(page, section)
  await page.waitForSelector(`[data-setup-section="${section}"]`, { visible: true })
}

const editorText = (page, label) => page.$$eval(`[aria-label="${label}"] .cm-line`, lines => lines.map(line => line.textContent).join('\n').replace(/\u00a0/g, ' '))

async function capture(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  for (const theme of ['light', 'dark']) {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
    await new Promise(resolve => setTimeout(resolve, 250))
    await page.screenshot({ path: join(shots, `${name}-${theme}.png`) })
  }
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
}

test('Setup shows no configuration until its loads succeed, retries failures and keeps content on Refresh', async () => {
  const fixture = await createHostFixture('setup-loading')
  try {
    await writeFile(join(fixture.data, 'state/config.yaml'), `# setup-loading-probe\nbot:\n  httpPort: ${fixture.port}\n`)
    await writeFile(fixture.modelPath, savedModels)
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 760 })
    const loads = await interceptSetupLoads(page)

    // Slow loads: each panel shows its loading state with nothing to edit or save.
    loads.mode = 'hold'
    await page.evaluate(() => { location.hash = 'setup' })
    await openSection(page, 'models')
    for (const section of ['models', 'config', 'authorization']) {
      if (section !== 'models') await openSection(page, section)
      const state = await panelState(page, section)
      assert.equal(state.loading, true, section + ' shows loading')
      assertNothingEditable(state, section + ' while loading')
    }
    await until(() => loads.held.length >= 2, 'status and first visit to authorization held')
    await openSection(page, 'models')
    await capture(page, 'setup-loading')

    // The YAML is available before the first model tables. Don't put provider controls under
    // the pointer until the preview has filled the space above them.
    loads.mode = 'pass'
    loads.holdPreview = true
    await loads.release()
    await page.waitForSelector('[data-management-actions] [data-models-view]')
    await until(() => loads.held.some(req => req.url().endsWith('/api/setup/models/effective')), 'initial preview held')
    assert.ok(await page.$('[data-add-provider-btn]'))
    assert.ok(await page.$('[data-overview-default-model]'))
    assert.equal(await page.$('[data-provider-row]'), null)
    loads.holdPreview = false
    await loads.release()
    await page.waitForSelector('[data-provider-settings="loadprobe"]', { visible: true })
    let models = await panelState(page, 'models')
    assert.equal(models.loading, false)
    assert(models.text.includes('loadprobe'), 'the saved provider is in the overview')
    assert(!models.text.includes(templateModel))
    await openSection(page, 'config')
    await until(async () => (await editorText(page, 'Application config YAML editor')).includes('setup-loading-probe'), 'saved config shown')
    await openSection(page, 'authorization')
    await page.waitForSelector('[aria-label="Tool authorization YAML editor"]', { visible: true })

    // A later Refresh keeps the loaded content while it reloads, and a failed reload doesn't replace it.
    await openSection(page, 'models')
    loads.mode = 'hold'
    await page.click('[data-setup-refresh]')
    await until(() => loads.held.length === 1, 'Models refresh only reloads the status, leaving authorization alone')
    models = await panelState(page, 'models')
    assert.equal(models.loading, false, 'no loading state on Refresh')
    assert(models.text.includes('loadprobe'), 'content kept during Refresh')
    loads.mode = 'fail'
    await loads.failHeld()
    await until(async () => (await page.$eval('.foxwarm-setup-root', node => node.textContent || '')).includes('Synthetic setup load failure'), 'refresh failure reported')
    models = await panelState(page, 'models')
    assert.equal(models.error, false, 'a failed Refresh keeps the panel content')
    assert(models.text.includes('loadprobe'), 'content kept after a failed Refresh')

    // A failed first load: an error with Retry, never the defaults, and no Save.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    await page.evaluate(() => { location.hash = 'setup' })
    await openSection(page, 'models')
    for (const section of ['models', 'config', 'authorization']) {
      if (section !== 'models') await openSection(page, section)
      await page.waitForSelector(`[data-setup-section="${section}"] [data-setup-load-error]`)
      const state = await panelState(page, section)
      assert.equal(state.retry, true, section + ' offers Retry')
      assertNothingEditable(state, section + ' after a failed load')
    }
    await openSection(page, 'models')
    await capture(page, 'setup-load-error')

    // Retry loads the real content.
    loads.mode = 'pass'
    await page.click('[data-setup-section="models"] [data-setup-load-retry]')
    await page.waitForSelector('[data-provider-row="loadprobe"]', { visible: true })
    assert((await panelState(page, 'models')).text.includes('loadprobe'))
    await openSection(page, 'authorization')
    await page.click('[data-setup-section="authorization"] [data-setup-load-retry]')
    await page.waitForSelector('[aria-label="Tool authorization YAML editor"]', { visible: true })
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('first run waits for its status, retries a failure and then offers the default template', async () => {
  const fixture = await createHostFixture('setup-loading-first-run')
  try {
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 760 })
    await page.waitForSelector('[data-setup-first-run]')
    const loads = await interceptSetupLoads(page)

    // A saved Management link must not start normal section loads in the gap between
    // the root's first-run check and the Models step's own request.
    const sectionRequests = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (['/api/agent-transfers', '/api/setup/members', '/api/webhooks', '/api/platform-usage'].includes(path)) sectionRequests.push(path)
    })
    await page.evaluate(() => { location.hash = 'tab/manage:members' })
    loads.setupViewOnly = true
    loads.mode = 'hold'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-setup-first-run] [data-setup-loading]')
    await until(() => loads.held.length >= 1, 'first-run load held')
    assertNothingEditable(await panelState(page, 'models'), 'first run while loading')
    await capture(page, 'first-run-loading')

    await loads.failHeld()
    await page.waitForSelector('[data-setup-first-run] [data-setup-load-error]')
    assertNothingEditable(await panelState(page, 'models'), 'first run after a failed load')
    await capture(page, 'first-run-load-error')

    // Retry: the server reports no models file, so the first-run add-provider flow is offered.
    loads.mode = 'pass'
    // The failure can show while the entry splash still covers the page after the reload.
    await waitForWebUiReady(page)
    await page.click('[data-setup-load-retry]')
    await page.waitForSelector('[data-setup-first-run] [data-models-view]')
    const state = await panelState(page, 'models')
    assert(await page.$('[data-first-run-add-flow]'), 'the first-run add-provider flow is offered')
    assert.deepEqual(sectionRequests, [])
    assert(state.actions > 0 && state.fields > 0, 'the add-provider flow and actions are available')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
