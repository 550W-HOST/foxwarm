import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostFixture, chooseManagementSection } from './mainHostFixture.mjs'

const models = `default: local/test
providers:
  local:
    providerType: openai-responses
    baseUrl: http://127.0.0.1:9/v1
    apiKey: synthetic-key
    models: [test]
`
const section = '[data-setup-section="appearance"]'
const form = '[data-webui-branding-settings]'
const name = '#webui-instance-name'
const icon = '#webui-tab-icon'
const preview = '[data-tab-preview]'
const save = `${form} button[type="submit"]`
const search = '[data-management-search]'
const enabled = `${save}:enabled`

test('Appearance keeps local preferences separate from the shared identity draft', async () => {
  const fixture = await createHostFixture('appearance')
  try {
    await fixture.start()
    await fixture.save(models)
    const original = { instanceName: 'Studio', tabIcon: 'S' }
    const settings = '/api/webui/settings'
    await fixture.api('POST', settings, { mode: 'full', ...original })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    const saved = []
    page.on('request', req => {
      if (req.url().endsWith(settings) && req.method() === 'POST') saved.push(JSON.parse(req.postData()))
    })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const choose = id => chooseManagementSection(page, id)
    const replace = async (selector, text) => {
      await click(selector)
      await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control')
      if (text) await page.keyboard.sendCharacter(text)
      else await page.keyboard.press('Backspace')
    }
    const state = () => page.$eval(form, el => ({
      instanceName: el.querySelector('#webui-instance-name').value, tabIcon: el.querySelector('#webui-tab-icon').value,
    }))
    const searchFor = async (query, field) => {
      await click(search)
      await page.keyboard.sendCharacter(query)
      await visible('[data-management-nav-anchor="appearance"]')
      await page.keyboard.press('Enter')
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, field)
    }
    const checkLayout = async () => {
      const measured = await page.$eval(section, node => ({
        overflow: node.scrollWidth - node.clientWidth,
        name: node.querySelector('#webui-instance-name').getBoundingClientRect().top,
        icon: node.querySelector('#webui-tab-icon').getBoundingClientRect().top,
      }))
      assert.equal(measured.overflow, 0)
      assert.equal(measured.name, measured.icon)
    }
    await page.setViewport({ width: 1440, height: 900 })
    await click('[data-sidebar-nav="management"]')
    await visible('[data-management-nav-visible]')
    await searchFor('general', name)
    assert.equal(await page.$('#webui-time-zone'), null)
    await replace(search, 'time zone')
    assert.equal(await page.$('[data-management-nav-anchor="appearance"]'), null)
    await replace(search, '')
    assert.deepEqual(await state(), original)
    await checkLayout()
    await replace(name, '  Sample   team  ')
    await replace(icon, '🌿')
    const draft = await state()
    assert.equal(await page.$eval(preview, el => el.textContent), 'Sample team · Foxwarm')
    assert.match(await page.title(), /^Studio · Foxwarm$/)
    const draftIcon = await page.$eval(`${preview} img`, el => el.src)
    assert.notEqual(draftIcon, await page.$eval('#foxwarm-custom-favicon', el => el.href))
    await click('[data-theme-color-mode="dark"]')
    await click('[data-language-option="zh-CN"]')
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN')
    await choose('overview')
    await searchFor('图标', icon)
    assert.deepEqual(await state(), draft)
    await searchFor('名称', name)
    await click('[data-management-open-beside]')
    await visible(`[data-management-center="detached"] ${form}`)
    await checkLayout()
    await click('[data-management-switcher]')
    await searchFor('图标', icon)
    assert.deepEqual(await state(), draft)
    await click('[data-management-move-back]')
    await visible(`[data-management-nav-visible] ${form}`)
    await searchFor('常规', name)
    assert.deepEqual(saved, [])
    await click(enabled)
    await page.waitForFunction(url => document.title === 'Sample team · Foxwarm' && document.querySelector('#foxwarm-custom-favicon')?.href === url, {}, draftIcon)
    const canonical = { instanceName: 'Sample team', tabIcon: '🌿' }
    assert.deepEqual(saved, [draft])
    assert.deepEqual(await state(), canonical)
    assert.equal((await fixture.api('GET', settings)).body.settings.mode, 'full')
    // A rejection keeps both fields editable; Cancel restores the server's normalized pair.
    await replace(name, 'Discard me')
    await replace(icon, 'abcdefghijklmnopq')
    await click(enabled)
    await visible(`${form} [role="alert"]`)
    assert.equal((await state()).instanceName, 'Discard me')
    assert.equal((await fixture.api('GET', settings)).body.settings.instanceName, canonical.instanceName)
    await click(`${form} button[type="button"]`)
    assert.deepEqual(await state(), canonical)
    await page.setViewport({ width: 390, height: 844 })
    await page.evaluate(() => { location.hash = '' })
    await click('#mobile-tab-manage')
    await choose('appearance')
    await visible(name)
    await checkLayout()
    await replace(name, ''); await replace(icon, '')
    assert.equal(await page.$eval(preview, el => el.textContent), 'Foxwarm')
    assert.match(await page.$eval(`${preview} img`, el => el.src), /\/favicon\.svg$/)
    assert.equal(await page.title(), 'Sample team · Foxwarm')
    await click(enabled)
    await page.waitForFunction(() => document.title === 'Foxwarm' && !document.querySelector('#foxwarm-custom-favicon'))
    assert.deepEqual(saved[2], { instanceName: '', tabIcon: '' })
    assert.equal(saved.length, 3)

    // Proxy errors and incomplete receipts keep the draft and use the local failure message.
    await page.setRequestInterception(true)
    let reply
    page.on('request', req => {
      if (req.method() === 'POST' && req.url().endsWith(settings)) void req.respond(reply)
      else void req.continue()
    })
    for (reply of [
      { status: 502, contentType: 'text/html', body: '<h1>Bad Gateway</h1>' },
      { status: 403, body: '' },
      { status: 200, contentType: 'application/json', body: JSON.stringify({ settings: { instanceName: '' } }) },
    ]) {
      await replace(name, `Draft ${reply.status}`)
      await click(enabled)
      const alert = `${form} [role="alert"]`
      await visible(alert)
      assert.match(await page.$eval(alert, el => el.textContent), /\p{Script=Han}/u)
      assert.equal((await state()).instanceName, `Draft ${reply.status}`)
      assert.ok(await page.$(enabled))
    }
  } finally { await fixture.cleanup() }
})
