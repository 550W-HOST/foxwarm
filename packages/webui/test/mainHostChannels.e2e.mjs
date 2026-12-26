import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import { catalog } from './i18nCatalog.mjs'
import { answerConfirm } from './confirmDialogDriver.mjs'
import { createHostFixture, chooseManagementSection, sleep, until } from './mainHostFixture.mjs'
import { chooseSelectOption, readSelectOptions } from './selectDriver.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const yaml = '#setup-panel-config [role="textbox"]'
const channel = id => `[data-setup-channel="${id}"]`
const action = (id, name) => `${channel(id)} [data-channel-action="${name}"]`
const fixtureChannel = `  qq:
    type: qqbot
    enabled: false
    appId: '00991'
    clientSecret: 'original-literal' # owned by the file
    custom: { untouched: yes }
`

test('channel setup sends incompatible fields to the file editor and can complete a missing credential', async () => {
  const host = await createHostFixture('channel-fields')
  const path = join(host.data, 'state/config.yaml')
  const read = () => readFile(path, 'utf8')
  const invalid = {
    numeric: '{type: qqbot, appId: 00123, clientSecret: fixture}',
    quotedPort: '{type: wework, listenPort: "8080", listenPath: /callback, token: t, encodingAESKey: k}',
    zeroPort: '{type: wework, listenPort: 0, listenPath: /callback, token: t, encodingAESKey: k}',
    implicitSocket: '{type: wework, aibot: {websocket: {botId: bot, secret: fixture}}}',
    offSocket: '{type: wework, aibot: {websocket: {enabled: false, botId: bot, secret: fixture}}}',
  }
  try {
    const rows = Object.entries(invalid).map(([id, value]) => `  ${id}: ${value}`).join('\n')
    await writeFile(path, (await read()) + `channels:\n${rows}\n  partial: {type: qqbot, enabled: false, appId: '00123'}\n`)
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const status = async () => (await host.api('GET', '/api/setup/status')).body.channels
    assert.ok((await status()).filter(row => row.managed).every(row => !row.configured))
    const page = await host.openApp()
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'channels')
    await page.waitForSelector(action('partial', 'form'))
    const editable = await page.$$eval('[data-setup-channel] [data-channel-action="form"]', buttons => buttons.map(button => button.closest('[data-setup-channel]').dataset.setupChannel))
    assert.deepEqual(editable, ['partial'])
    await page.click(`${channel('numeric')} button`)
    await page.waitForSelector(yaml, { visible: true })
    assert.match(await page.$eval(yaml, node => node.textContent), /appId: 00123/)
    await chooseManagementSection(page, 'channels')
    await page.click(action('partial', 'form'))
    await page.waitForSelector('#channel-clientSecret')
    assert.equal(await page.$eval('#channel-appId', input => input.value), '00123')
    await page.type('#channel-clientSecret', 'synthetic-qq-credential')
    await page.click('[data-channel-save]')
    await page.waitForSelector('[data-channel-saved="partial"]')
    const row = (await status()).find(row => row.channelId === 'partial')
    assert.ok(row.configured && !row.enabled)
    assert.ok((await read()).includes(rows))
  } finally { await host.cleanup() }
})

test('a later Models reload cannot manufacture a Config draft after saving a channel in a split', async () => {
  const host = await createHostFixture('channel-split')
  try {
    const path = join(host.data, 'state/config.yaml')
    await writeFile(path, (await readFile(path, 'utf8')) + 'channels:\n  office: {type: wework, webhookUrl: "https://example.invalid/hook"}\n')
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await host.openApp()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1620, height: 900 })
    const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector) }
    await click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'models')
    await click('[data-models-view="yaml"]')
    await chooseManagementSection(page, 'channels')
    await click('[data-management-open-beside]')
    await page.waitForSelector('[data-management-center="detached"] [data-setup-channels]')
    const models = '#setup-panel-models [role="textbox"]'
    await click(models)
    await page.keyboard.down('Control'); await page.keyboard.press('Home'); await page.keyboard.up('Control')
    await page.keyboard.sendCharacter('# edited in the adjacent pane\n')
    let saveModels, channelReload
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith('/api/setup/models') && request.method() === 'POST') saveModels = request
      else if (saveModels && !channelReload && request.url().endsWith('/api/setup/status')) channelReload = request
      else void request.continue()
    })
    const save = '[data-models-save-bar] [data-save-bar-save]:enabled'
    await click(save)
    await until(() => saveModels, 'pending Models save')
    await click(action('office', 'more'))
    await click('[data-context-menu-key="disable"]')
    await click('[data-channel-confirm]')
    await until(() => channelReload, 'channel installed, status pending')
    await saveModels.continue()
    await page.waitForSelector('[data-models-save-bar] [data-save-feedback][role="status"]')
    await channelReload.continue()
    await page.waitForSelector('[data-channel-saved="office"]')
    await page.waitForSelector(action('office', 'toggle'))
    await click('[data-channel-add]')
    assert.ok(await page.$('[data-channel-pick]'), 'a clean Config still allows adding channels')
    await page.keyboard.press('Escape')
    await click('[data-setup-edit-config]')
    await page.waitForSelector(yaml, { visible: true })
    assert.equal(parse(await page.$eval(yaml, node => node.innerText)).channels.office.enabled, false)
  } finally { await host.cleanup() }
})

test('visual channel setup shares the installed app document, keeps credentials private and protects neighboring drafts', { timeout: 100_000 }, async () => {
  const errors = [], saves = [], createdSecrets = []
  const host = await createHostFixture('channels', { onPage: page => {
    page.on('pageerror', err => errors.push(err.message))
    page.on('request', request => {
      if (request.url().includes('/api/setup/secrets/') && request.method() === 'PUT') createdSecrets.push(request.url())
      if (request.url().endsWith('/api/setup/config') && request.method() === 'POST') saves.push(JSON.parse(request.postData()))
    })
  } })
  const path = join(host.data, 'state/config.yaml')
  const read = () => readFile(path, 'utf8')
  const installed = async id => parse(await read()).channels[id]
  try {
    // A webhook-only channel never sends on startup. The other adapters have no
    // usable credentials, are disabled, or aren't configured until we choose them.
    await writeFile(path, (await read()) + `# keep this section
channels:
${fixtureChannel}  telegram: {enabled: false, botToken: "\${secret:team.bot}"}
  telegram-alerts: {type: telegram, botToken: "\${secret:missing.bot}"}
  matrix: {homeserver: 'http://127.0.0.1:9'}
  wework: {webhookUrl: 'https://example.invalid/team'}
  weixin: {}
# keep the last comment
`)
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await host.openApp()
    page.setDefaultTimeout(10_000)
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const choose = key => chooseManagementSection(page, key)
    const shot = async name => {
      if (!shots) return
      await mkdir(shots, { recursive: true })
      await sleep(200)
      await page.screenshot({ path: join(shots, `channels-${name}.png`), captureBeyondViewport: false })
    }
    const add = async type => { await click('[data-channel-add]'); await click(`[data-channel-pick="${type}"]`) }
    const saved = async id => {
      await visible(`[data-channel-saved="${id}"]`)
      assert.equal(saves.at(-1).channelId, id)
      assert.equal(await page.$('[data-channel-dialog]'), null)
    }
    const close = async () => { await page.keyboard.press('Escape'); await page.waitForSelector('[data-channel-dialog]', { hidden: true }) }
    await page.setViewport({ width: 1622, height: 955, deviceScaleFactor: 1.25 })
    await click('[data-sidebar-nav="management"]')
    await choose('appearance')
    await click('[data-theme-color-mode="dark"]')
    await click('[data-theme-option="foxwarm.foxwarm"][data-theme-option-mode="dark"]')
    await choose('channels')
    await visible(action('wework', 'form'))
    assert.equal(await page.$(`${channel('webui')} button, [data-setup-weixin]`), null)
    assert.deepEqual(await page.$$eval('[data-setup-channel] code', ids => ids.map(id => id.textContent)), ['telegram', 'telegram-alerts'])
    await shot('list-en')
    await click('[data-channel-add]')
    assert.equal((await page.$$('[data-channel-pick]')).length, 5)
    await shot('picker-en')
    await click('[data-channel-pick="telegram"]')
    await visible('#channel-botToken')
    assert.equal(await page.$eval('#channel-id', input => input.value), 'telegram-2')
    await close()

    await add('wework')
    assert.deepEqual((await readSelectOptions(page, '#channel-method')).map(o => o.value), ['socket', 'hook', 'callback'])
    await chooseSelectOption(page, '#channel-method', 'hook')
    assert.equal(await page.$('#channel-users'), null)
    const value = 'https://example.invalid/office-token'
    await page.type('#channel-webhookUrl', value)
    // A concurrent file change after the form opens must be kept, even if the
    // new credential has already been created. A retry reuses that credential.
    const original = await read()
    await writeFile(path, original + '# concurrent edit\n')
    await click('[data-channel-save]')
    await visible('[data-channel-dialog] [role="alert"]')
    assert.ok((await read()).endsWith('# concurrent edit\n'))
    assert.equal(createdSecrets.length, 1)
    await writeFile(path, original)
    await click('[data-channel-save]')
    const office = 'wework-2'
    await saved(office)
    assert.equal(createdSecrets.length, 1)
    assert.match((await installed(office)).webhookUrl, /^\$\{secret:channel\.wework-2\.webhookurl/)
    assert.equal(JSON.stringify(saves).includes(value), false)
    assert.equal((await read()).includes(value), false)
    assert.ok((await read()).includes(fixtureChannel))
    assert.ok((await page.$eval('[data-channel-saved]', node => node.textContent)).includes('matrix'))
    await click(action(office, 'more'))
    await click('[data-context-menu-key="disable"]')
    await click('[data-channel-confirm]')
    await saved(office)
    assert.equal((await installed(office)).enabled, false)
    assert.deepEqual(saves.at(-1).changes, { enabled: false })
    await click(action(office, 'toggle'))
    await click('[data-channel-confirm]')
    await saved(office)
    assert.equal((await installed(office)).enabled, true)

    await click(action('qq', 'more'))
    await click('[data-context-menu-key="edit"]')
    await visible('#channel-users')
    assert.doesNotMatch(await page.$eval('[data-channel-dialog]', node => node.innerHTML), /original-literal/)
    await page.keyboard.press('Escape')
    await click(action('telegram', 'more'))
    await click('[data-context-menu-key="edit"]')
    await visible('#channel-users')
    await page.type('#channel-users', '0012345')
    await click('[data-channel-save]')
    await saved('telegram')
    assert.deepEqual(saves.at(-1).changes, { allowedUsers: ['0012345'] })
    assert.equal((await installed('telegram')).enabled, false)
    assert.ok((await read()).includes('botToken: "${secret:team.bot}"'))
    assert.ok((await read()).endsWith('# keep the last comment\n'))
    await choose('appearance')
    await click('[data-language-option="zh-CN"]')
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN')
    await choose('channels')
    await visible(channel('qq'))
    const zh = await catalog('management', 'zh-CN')
    assert.equal(await page.$eval('[data-channel-add]', node => node.textContent), zh.text('management.channels.add'))
    await shot('list-zh')
    await click(action('telegram-alerts', 'form'))
    await visible('#channel-users')
    assert.equal(await page.$eval('[data-channel-dialog] [role="alert"]', node => node.textContent), zh.text('management.channels.missingCredential', { names: 'missing.bot' }))
    await shot('edit-zh')
    await close()

    await click('[data-setup-edit-config]')
    await visible(yaml)
    await page.focus(yaml)
    await page.keyboard.down('Control'); await page.keyboard.press('Home'); await page.keyboard.up('Control')
    await page.keyboard.sendCharacter('# draft only\n')
    await choose('channels')
    await click('[data-management-open-beside]')
    await visible('[data-management-center="detached"] [data-setup-channels]')
    await visible(yaml)
    await click('[data-management-center="detached"] [data-setup-refresh]')
    await click(action('matrix', 'form'))
    assert.equal(await page.$('#channel-users'), null)
    assert.match(await page.$eval(yaml, el => el.textContent), /draft only/)
    assert.doesNotMatch(await read(), /draft only/)
    await close()
    await click('[data-management-move-back]')
    await visible('[data-management-center="center"] [data-setup-channels]')
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.goto(host.origin + '/', { waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    await click('#mobile-tab-manage')
    await choose('channels')
    await visible(channel('qq'))
    await shot('phone-zh')
    assert.equal(await page.$eval('[data-setup-section="channels"]', node => node.scrollWidth - node.clientWidth), 0)
    await add('matrix')
    await visible('#channel-accessToken')
    await shot('phone-add-zh')
    assert.equal(await page.$eval('[data-channel-dialog]', node => node.scrollWidth - node.clientWidth), 0)
    assert.deepEqual(errors, [])
  } finally { await host.cleanup() }
})

test('config file keeps its draft on an external change and reloads only after confirmation', async () => {
  const host = await createHostFixture('config-conflict')
  try {
    const path = join(host.data, 'state/config.yaml')
    const read = () => readFile(path, 'utf8')
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const baseline = await read()
    const page = await host.openApp()
    page.setDefaultTimeout(10_000)
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const configText = () => page.$eval(yaml, node => node.textContent)

    await click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'config')
    await visible(yaml)
    await page.focus(yaml)
    await page.keyboard.down('Control'); await page.keyboard.press('Home'); await page.keyboard.up('Control')
    await page.keyboard.sendCharacter('# local config edit\n')
    assert.match(await configText(), /# local config edit/)

    // Another administrator updates the real file while this page holds the draft.
    const external = baseline + '# external admin edit\n'
    assert.equal((await host.api('POST', '/api/setup/config', { yaml: external, baseYaml: baseline })).status, 200)
    assert.equal(await read(), external)

    // A status refresh owned by another section advances status but not the draft's baseline.
    await chooseManagementSection(page, 'channels')
    const refreshed = page.waitForResponse(response => response.url().endsWith('/api/setup/status'))
    await click('[data-setup-refresh]')
    await refreshed
    await chooseManagementSection(page, 'config')
    await visible(yaml)
    assert.match(await configText(), /# local config edit/)

    const conflict = page.waitForResponse(response => response.url().endsWith('/api/setup/config') && response.request().method() === 'POST')
    await click('#setup-panel-config [data-save-bar-save]:not([disabled])')
    const response = await conflict
    const body = JSON.parse(response.request().postData())
    assert.equal(response.status(), 409)
    assert.equal(body.baseYaml, baseline)
    assert.match(body.yaml, /# local config edit/)
    await visible('[data-save-feedback="config"][role="alert"]')
    assert.match(await configText(), /# local config edit/)
    assert.equal(await read(), external)

    // Reload asks before discarding the draft; cancel keeps it, confirm replaces it with the file.
    await click('[data-config-reload]')
    await answerConfirm(page, false)
    await page.waitForFunction(() => !document.querySelector('[data-confirm-dialog][open]'))
    assert.match(await configText(), /# local config edit/)
    await click('[data-config-reload]')
    await answerConfirm(page, true)
    await until(async () => (await configText()).includes('# external admin edit'), 'reload shows the externally updated config')
    assert.doesNotMatch(await configText(), /# local config edit/)
    await page.waitForFunction(() => !document.querySelector('[data-save-feedback="config"]') && document.querySelector('#setup-panel-config [data-save-bar-save]')?.disabled)
    assert.equal(await page.$('[data-config-reload]'), null)
  } finally { await host.cleanup() }
})
