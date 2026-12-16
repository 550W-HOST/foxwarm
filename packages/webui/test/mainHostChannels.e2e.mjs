import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import { catalog } from './i18nCatalog.mjs'
import { createHostFixture, chooseManagementSection, sleep } from './mainHostFixture.mjs'
import { chooseSelectOption, readSelectOptions } from './selectDriver.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const shots = process.env.FOXWARM_E2E_SCREENSHOT_DIR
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
