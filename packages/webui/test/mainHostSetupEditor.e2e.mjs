// Setup's YAML editors against a real Main and the real YAML language-server worker: schema completion
// inside conditional branches, enum values, scalar-token replacement on accept, the models editor's
// local model-key and provider-model completions, hover descriptions, diagnostics, Find, and the
// first key replacing a bottom-to-top selection.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence: completion, hover and diagnostics in light and dark.
const shots = screenshotDir(import.meta.url)
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const LABEL = { config: 'Application config YAML editor', models: 'Models YAML editor' }
const textbox = section => `[aria-label="${LABEL[section]}"] [role="textbox"]`

async function openSection(page, section) {
  await page.evaluate(() => { location.hash = 'setup' })
  await chooseManagementSection(page, section)
  if (section === 'models') { await page.waitForSelector('[data-models-view="yaml"]'); await page.click('[data-models-view="yaml"]') }
  await page.waitForSelector(textbox(section), { visible: true })
}

const editorText = (page, section) => page.$$eval(`[aria-label="${LABEL[section]}"] .cm-line`, lines => lines.map(line => line.textContent).join('\n'))

// Replaces the document and puts the caret at `|`.
async function setDocument(page, section, text) {
  const caret = text.indexOf('|')
  const plain = text.replace('|', '')
  await page.focus(textbox(section))
  await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
  await page.keyboard.press('Backspace')
  await page.keyboard.sendCharacter(plain)
  await until(async () => (await editorText(page, section)) === plain, 'document replaced')
  const before = plain.slice(0, caret).split('\n')
  const line = plain.split('\n')[before.length - 1]
  await page.keyboard.down('Control'); await page.keyboard.press('Home'); await page.keyboard.up('Control')
  for (let index = 1; index < before.length; index += 1) await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  for (let index = before.at(-1).length; index < line.length; index += 1) await page.keyboard.press('ArrowLeft')
}

async function complete(page) {
  await page.keyboard.down('Control'); await page.keyboard.press('Space'); await page.keyboard.up('Control')
  await page.waitForSelector('.cm-tooltip-autocomplete li', { visible: true, timeout: 15000 })
  await sleep(150)
  return page.$$eval('.cm-tooltip-autocomplete li', rows => rows.map(row => row.querySelector('.cm-completionLabel')?.textContent.trim()))
}
async function dismiss(page) {
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('.cm-tooltip-autocomplete'))
}

async function hover(page, section, token) {
  const point = await page.evaluate((label, token) => {
    for (const line of document.querySelectorAll(`[aria-label="${label}"] .cm-line`)) {
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.textContent.indexOf(token)
        if (index < 0) continue
        const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + 1)
        const rect = range.getBoundingClientRect()
        return { x: rect.right, y: rect.top + rect.height / 2 }
      }
    }
    return null
  }, LABEL[section], token)
  assert(point, 'token on screen: ' + token)
  await page.mouse.move(point.x + 40, point.y + 60)
  await page.mouse.move(point.x, point.y)
}

async function diagnostics(page, section) {
  await page.focus(textbox(section))
  await page.keyboard.down('Control'); await page.keyboard.down('Shift'); await page.keyboard.press('KeyM'); await page.keyboard.up('Shift'); await page.keyboard.up('Control')
  await page.waitForSelector('.cm-panel-lint')
  const messages = await page.$$eval('.cm-panel-lint li .cm-diagnosticText', rows => rows.map(row => row.textContent))
  await page.keyboard.press('Escape')
  return messages
}
// The Config save's response arrived (its feedback is shown) and its follow-up status load ended.
const configSaveSettled = page => page.evaluate(() => {
  const feedback = document.querySelector('[data-save-feedback="config"]')?.textContent.trim()
  const button = [...document.querySelectorAll('button')].find(node => ['Save config', 'Saving…'].includes(node.textContent.trim()))
  // Save is off again once the saved text is what the editor shows.
  return feedback === 'Config saved.' && button?.textContent.trim() === 'Save config' && button.disabled
})
const markerCount = (page, section) => page.$eval(`[aria-label="${LABEL[section]}"]`, node => Number(node.dataset.markerCount))

async function capture(page, name) {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

test('Setup YAML editors: schema and local assistance through the YAML language server', { timeout: 240_000 }, async () => {
  const listRequests = []
  const provider = createServer((request, response) => {
    listRequests.push(`${request.method} ${request.url}`)
    response.setHeader('content-type', 'application/json')
    // Under /slow/ the list takes long enough to keep typing while it loads.
    setTimeout(() => response.end(JSON.stringify({ object: 'list', data: ['gpt-6.1-terra', 'gpt-6.2-sol', 'o9-mini'].map(id => ({ id, object: 'model' })) })), request.url.startsWith('/slow/') ? 800 : 0)
  })
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`
  const slowBaseUrl = `http://127.0.0.1:${provider.address().port}/slow/v1`
  const fixture = await createHostFixture('setup-editor', {
    onPage: page => page.evaluateOnNewDocument(light => {
      if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
    }, theme('light')),
  })
  let failed = true
  try {
    if (shots) await mkdir(shots, { recursive: true })
    await fixture.start()
    await fixture.save(`default: prov/gpt-6.1-terra\nproviders:\n  prov:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-key\n    models: [gpt-6.1-terra]\n`)
    // Saving models completes first run; choosing the mode up front keeps the choice screen away.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1200, height: 820 })
    const listBodies = []
    page.on('request', request => { if (request.url().endsWith('/api/setup/models/list')) listBodies.push(request.postData() || '') })

    // Config: conditional channel branches, enum values and the replaced scalar on accept.
    await openSection(page, 'config')
    await setDocument(page, 'config', 'channels:\n  tg:\n    type: telegram\n    |')
    const telegram = await complete(page)
    assert(telegram.includes('botToken'), telegram.join())
    assert(!telegram.includes('homeserver'), telegram.join())
    await capture(page, 'completion-light')
    await dismiss(page)
    // Channel branches: two typed instances don't mix, an explicit type overrides the key, a
    // missing or empty type falls back to the key, and an unknown type keeps the common fields.
    const channelKeys = async document => {
      await setDocument(page, 'config', document)
      const keys = await complete(page)
      await dismiss(page)
      return { telegram: keys.includes('botToken'), matrix: keys.includes('homeserver'), common: keys.includes('enabled') }
    }
    assert.deepEqual(await channelKeys('channels:\n  tg:\n    type: telegram\n  mx:\n    type: matrix\n    |'), { telegram: false, matrix: true, common: true })
    assert.deepEqual(await channelKeys('channels:\n  telegram:\n    type: matrix\n    |'), { telegram: false, matrix: true, common: true })
    assert.deepEqual(await channelKeys('channels:\n  matrix:\n    enabled: true\n    |'), { telegram: false, matrix: true, common: false })
    assert.deepEqual(await channelKeys('channels:\n  matrix:\n    type: ""\n    |'), { telegram: false, matrix: true, common: true })
    assert.deepEqual(await channelKeys('channels:\n  custom:\n    type: my-bridge\n    |'), { telegram: false, matrix: false, common: true })
    await setDocument(page, 'config', 'channels:\n  tg:\n    type: |')
    assert.deepEqual((await complete(page)).sort(), ['matrix', 'qqbot', 'telegram', 'weixin', 'wework'])
    await dismiss(page)
    await setDocument(page, 'config', 'channels:\n  tg:\n    type: tele|')
    await complete(page); await page.keyboard.press('Enter')
    await until(async () => (await editorText(page, 'config')) === 'channels:\n  tg:\n    type: telegram', 'enum value replaces the typed prefix')

    // Hover descriptions and diagnostics (wrong type, unknown key), then a clean document.
    await setDocument(page, 'config', 'url: https://example.test\n|')
    await hover(page, 'config', 'url')
    await page.waitForSelector('.cm-lsp-hover-tooltip', { visible: true, timeout: 15000 })
    assert.match(await page.$eval('.cm-lsp-hover-tooltip', node => node.textContent), /Public HTTP\(S\) base URL/)
    await capture(page, 'hover-light')
    await page.mouse.move(5, 5)
    await setDocument(page, 'config', 'url: 5\naccess:\n  bogus: 1\n|')
    await until(async () => (await markerCount(page, 'config')) === 2, 'config diagnostics')
    const configMessages = await diagnostics(page, 'config')
    assert(configMessages.some(message => /Incorrect type\. Expected "string"/.test(message)), configMessages.join())
    assert(configMessages.some(message => /Property bogus is not allowed/.test(message)), configMessages.join())
    await hover(page, 'config', 'bogus')
    await page.waitForSelector('.cm-tooltip-lint', { visible: true, timeout: 15000 })
    await capture(page, 'diagnostic-light')
    await page.mouse.move(5, 5)
    await setDocument(page, 'config', 'url: https://example.test\n|')
    await until(async () => (await markerCount(page, 'config')) === 0, 'diagnostics cleared')

    // Find opens the search panel inside the editor.
    await page.keyboard.down('Control'); await page.keyboard.press('KeyF'); await page.keyboard.up('Control')
    await page.waitForSelector(`[aria-label="${LABEL.config}"] .cm-search`, { visible: true })
    await page.keyboard.press('Escape')
    await page.waitForFunction(label => !document.querySelector(`[aria-label="${label}"] .cm-search`), {}, LABEL.config)

    // A config file with Windows line endings: Refresh loads it over a longer draft with the cursor
    // past its LF length, the editor shows it without extra lines, and an edit saves with CRLF.
    const configPath = join(fixture.data, 'state/config.yaml')
    const configFile = (await readFile(configPath, 'utf8')).replace(/\r\n/g, '\n')
    assert(configFile.endsWith('\n') && configFile.split('\n').length > 3, configFile)
    await setDocument(page, 'config', configFile + '#\n|')
    const crlf = configFile.replace(/\n/g, '\r\n')
    await writeFile(configPath, crlf)
    await page.click('[data-setup-refresh]')
    await page.waitForSelector('[data-confirm-dialog-confirm]', { visible: true })
    await page.click('[data-confirm-dialog-confirm]')
    await until(async () => (await editorText(page, 'config')) === configFile, 'CRLF file shown as its lines')
    await page.focus(textbox('config'))
    await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
    await page.keyboard.type('# edited')
    await page.keyboard.down('Control'); await page.keyboard.press('KeyS'); await page.keyboard.up('Control')
    await until(async () => (await readFile(configPath, 'utf8')) === crlf + '# edited', 'edited config saved with CRLF')
    // The file is written before the save request finishes, and Ctrl+S during an in-flight save
    // starts no request: wait until Save is available again before the next save.
    await until(() => configSaveSettled(page), 'config save finished')
    // Clearing the document and undoing it keeps CRLF.
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    await until(async () => (await editorText(page, 'config')) === '', 'config cleared')
    await page.keyboard.down('Control'); await page.keyboard.press('KeyZ'); await page.keyboard.up('Control')
    await until(async () => (await editorText(page, 'config')) === configFile + '# edited', 'clear undone')
    await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
    await page.keyboard.type(' again')
    // Typing opens schema completion; close it so no late list stays open in this editor.
    await page.keyboard.press('Escape')
    await page.keyboard.down('Control'); await page.keyboard.press('KeyS'); await page.keyboard.up('Control')
    await until(async () => (await readFile(configPath, 'utf8')) === crlf + '# edited again', 'config saved with CRLF after clear and undo')

    // Models: providerType enum with punctuation, the models-specific branch, local keys and
    // provider model IDs.
    await openSection(page, 'models')
    await setDocument(page, 'models', 'providers:\n  p1:\n    providerType: openai-res|')
    await complete(page); await page.keyboard.press('Enter')
    await until(async () => (await editorText(page, 'models')) === 'providers:\n  p1:\n    providerType: openai-responses', 'punctuated enum value replaces the whole scalar')
    await setDocument(page, 'models', 'providers:\n  route:\n    providerType: failover\n    |')
    assert((await complete(page)).includes('targets'))
    await dismiss(page)
    const models = `providers:\n  prov:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-key\n    models: [gpt-6.1-terra, gpt-6.2-sol]\n  alias: prov/gpt-6.2-sol\n  route:\n    providerType: failover\n    targets:\n      - prov/gpt-6.1-terra\n`
    await setDocument(page, 'models', `default: |\n${models}`)
    assert.deepEqual(await complete(page), ['alias', 'prov/gpt-6.1-terra', 'prov/gpt-6.2-sol', 'route'])
    await dismiss(page)
    await setDocument(page, 'models', models.replace('      - prov/gpt-6.1-terra', '      - |'))
    assert.deepEqual(await complete(page), ['alias', 'prov/gpt-6.1-terra', 'prov/gpt-6.2-sol'])
    await dismiss(page)
    listRequests.length = 0; listBodies.length = 0
    await setDocument(page, 'models', `providers:\n  prov:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-key\n    models:\n      - gpt-6.|`)
    assert.deepEqual(await complete(page), ['gpt-6.1-terra', 'gpt-6.2-sol'])
    await capture(page, 'models-completion-light')
    await page.keyboard.press('Enter')
    await until(async () => (await editorText(page, 'models')).endsWith('\n      - gpt-6.1-terra'), 'provider model replaces the typed prefix')
    assert.deepEqual(listRequests, ['GET /v1/models'])
    assert.equal(listBodies.length, 1)
    assert.deepEqual(Object.keys(JSON.parse(listBodies[0])).sort(), ['apiKey', 'baseUrl', 'providerType'], 'only the provider connection is sent')

    // A diagnostic spanning lines that another one overlaps still counts once.
    await setDocument(page, 'models', 'providers:\n  p1:\n    providerType: openai-responses\n    contextLimit: lots\n    targets: [x]\n|')
    await until(async () => (await diagnostics(page, 'models')).length === 2, 'models diagnostics')
    await sleep(300)
    assert.equal(await markerCount(page, 'models'), 2)

    // Typing on while the provider's model list loads still gets the listed models, filtered.
    listRequests.length = 0
    await setDocument(page, 'models', `providers:\n  slow:\n    providerType: openai-responses\n    baseUrl: ${slowBaseUrl}\n    apiKey: synthetic-slow-key\n    models:\n      - |`)
    await page.keyboard.type('g')
    await sleep(150)
    await page.keyboard.type('pt')
    const typedOn = await until(async () => {
      const labels = await page.$$eval('.cm-tooltip-autocomplete li', rows => rows.map(row => row.querySelector('.cm-completionLabel')?.textContent.trim()))
      return labels.includes('gpt-6.1-terra') && labels
    }, 'provider models after typing on', 15000)
    // Schema keys of a model object may match `gpt` too; the provider's list is filtered by it.
    assert(typedOn.includes('gpt-6.2-sol') && !typedOn.includes('o9-mini'), typedOn.join())
    assert.deepEqual(listRequests, ['GET /slow/v1/models'])
    await dismiss(page)

    // The first key replaces a bottom-to-top selection.
    await setDocument(page, 'models', 'providers:\n  alpha: beta\n  gamma: delta|')
    await page.keyboard.down('Shift'); await page.keyboard.press('ArrowUp'); await page.keyboard.up('Shift')
    await page.keyboard.type('X')
    await until(async () => (await editorText(page, 'models')) === 'providers:\n  alpha: betaX', 'reverse selection replaced by the first key')
      .catch(async error => { throw new Error(error.message + ': ' + JSON.stringify(await editorText(page, 'models'))) })

    // Dark theme: the editor follows the runtime theme.
    if (shots) {
      await page.evaluate(selection => localStorage.setItem('foxwarm_theme_selection_v3', selection), theme('dark'))
      // The last completion case left an unsaved Models draft.
      page.once('dialog', dialog => { void dialog.accept() })
      await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
      await openSection(page, 'config')
      await setDocument(page, 'config', 'channels:\n  tg:\n    type: telegram\n    |')
      await complete(page); await capture(page, 'completion-dark'); await dismiss(page)
      await setDocument(page, 'config', 'url: https://example.test\n|')
      await hover(page, 'config', 'url'); await page.waitForSelector('.cm-lsp-hover-tooltip', { visible: true, timeout: 15000 })
      await capture(page, 'hover-dark'); await page.mouse.move(5, 5)
      await setDocument(page, 'config', 'url: 5\naccess:\n  bogus: 1\n|')
      await until(async () => (await markerCount(page, 'config')) === 2, 'dark diagnostics')
      await hover(page, 'config', 'bogus'); await page.waitForSelector('.cm-tooltip-lint', { visible: true, timeout: 15000 })
      await capture(page, 'diagnostic-dark')
    }
    failed = false
  } finally {
    if (failed) await fixture.retainDiagnostics()
    await fixture.cleanup()
    provider.close()
  }
})
