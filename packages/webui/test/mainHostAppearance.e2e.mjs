import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { createHostFixture, chooseManagementSection } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'

const shots = screenshotDir(import.meta.url)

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
    // The browser tab names the Session or page shown, then this Foxwarm.
    await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await page.waitForFunction(() => document.title === 'main · Studio')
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
    assert.equal(await page.title(), 'Management Center · Studio')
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
    await page.waitForFunction(url => document.title.endsWith(' · Sample team') && document.querySelector('#foxwarm-custom-favicon')?.href === url, {}, draftIcon)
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

test('Space time zone: a searchable picker with readable names, and the Timers label', async () => {
  const fixture = await createHostFixture('appearance-time-zone')
  const appearance = { en: await catalog('appearance'), zh: await catalog('appearance', 'zh-CN') }
  const timers = { en: await catalog('systemTimers'), zh: await catalog('systemTimers', 'zh-CN') }
  try {
    await fixture.start()
    await fixture.save(models)
    const settings = '/api/webui/settings'
    await fixture.api('POST', settings, { mode: 'full' })
    assert.equal((await fixture.api('POST', '/api/sessions/main/message', { text: '/timer create --at 2099-01-01T09:00 Check the project digest' })).status, 200)
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    // Main presents the space time zone only to hosted spaces; this page sees one as a hosted space
    // would, holding Asia/Kolkata, which Chromium lists as Asia/Calcutta. Saves of the zone answer here.
    let zone = 'Asia/Kolkata', reject = false
    const posted = []
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (!request.url().endsWith(settings)) return void request.continue()
      const body = request.method() === 'POST' ? JSON.parse(request.postData() || '{}') : null
      if (body && !('timeZone' in body)) return void request.continue()
      if (body) posted.push(body)
      if (body && reject) return void request.respond({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Choose a valid time zone.' }) })
      if (body) zone = body.timeZone
      void fixture.api('GET', settings).then(real => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...real.body, settings: { ...real.body.settings, timeZone: zone } }) }))
    })
    await page.emulateTimezone('Asia/Shanghai')
    await page.setViewport({ width: 1440, height: 900 })
    await page.reload()
    await waitForWebUiReady(page)

    const field = '#webui-time-zone', search = '[data-select-search]', save = '[data-space-time-zone] button[type="submit"]'
    const shot = async name => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) }
    const trigger = () => page.$eval(field, el => [el.value, el.querySelector('[data-select-value]').textContent, el.querySelector('[data-select-detail]')?.textContent])
    const listed = () => page.$$eval('[data-select-list] [role="option"]', rows => rows.map(row => row.getAttribute('data-select-option')))
    const typeSearch = async text => { await page.$eval(search, input => input.select()); await page.keyboard.sendCharacter(text) }
    const closed = () => page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-expanded') === 'false', {}, field)
    // New York's offset today, read independently from the browser, so the test holds in summer too.
    const newYork = await page.evaluate(() => {
      const text = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' }).formatToParts(new Date()).find(part => part.type === 'timeZoneName').value
      const [, sign, hours, minutes] = /^GMT([+-])(\d\d):(\d\d)$/.exec(text)
      return `UTC${sign === '-' ? '\u2212' : '+'}${hours}:${minutes}`
    })
    const timerZone = async () => {
      await chooseManagementSection(page, 'timers')
      const label = await page.waitForSelector('[data-system-summary="timers"] [data-time-zone]', { visible: true })
      return label.evaluate(el => [el.textContent, el.title])
    }

    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'appearance')
    await page.waitForSelector(field, { visible: true })
    assert.deepEqual(await trigger(), ['Asia/Kolkata', 'UTC+05:30 · India Standard Time · Kolkata', 'Asia/Kolkata'])
    assert.equal(await page.$('[data-space-time-zone] input, [data-space-time-zone] datalist, [data-space-time-zone] select'), null)
    await shot('time-zone-closed-en')
    // Management search focuses the field; Enter opens it with the search field focused.
    await page.click('[data-management-search]')
    await page.keyboard.sendCharacter('time zone')
    await page.waitForSelector('[data-management-nav-anchor="appearance"]', { visible: true })
    await page.keyboard.press('Enter')
    await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, field)
    await page.keyboard.press('Enter')
    await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, search)
    const rows = await listed()
    assert.equal(rows[0], 'Asia/Shanghai')
    assert.equal(await page.$eval('[data-select-option="Asia/Shanghai"] [data-select-tag]', el => el.textContent), appearance.en.text('appearance.timeZoneDevice'))
    assert.ok(rows.includes('Asia/Kolkata') && !rows.includes('Asia/Calcutta'), 'the saved alias stands in for the browser entry')
    assert.equal(await page.$eval('[data-select-list] [aria-selected="true"]', el => el.dataset.selectOption), 'Asia/Kolkata')
    await shot('time-zone-list-en')
    await typeSearch('new york')
    assert.deepEqual(await listed(), ['America/New_York'])
    await shot('time-zone-search-en')
    await page.keyboard.press('Enter')
    await closed()
    assert.deepEqual(await trigger(), ['America/New_York', `${newYork} · Eastern Time · New York`, 'America/New_York'])
    assert.equal(await page.$eval(save, el => el.disabled), false)
    await shot('time-zone-chosen-en')
    await page.click(save)
    await page.waitForFunction(selector => document.querySelector(selector).disabled, {}, save)
    assert.deepEqual(posted, [{ timeZone: 'America/New_York' }])
    assert.deepEqual(await timerZone(), [timers.en.text('systemTimers.timeZone', { zone: `${newYork} · New York` }), 'America/New_York'])
    await shot('time-zone-timers-en')

    // Chinese: localized names and cities; 上海 and 北京时间 find Shanghai.
    await chooseManagementSection(page, 'appearance')
    await page.click('[data-language-option="zh-CN"]')
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN')
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('纽约'), {}, field)
    assert.deepEqual(await trigger(), ['America/New_York', `${newYork} · 北美东部时间 · 纽约`, 'America/New_York'])
    await shot('time-zone-closed-zh')
    await page.click(field)
    await page.waitForSelector(search, { visible: true })
    assert.equal(await page.$eval(search, el => el.placeholder), appearance.zh.text('appearance.timeZoneSearch'))
    await shot('time-zone-list-zh')
    await typeSearch('上海')
    assert.deepEqual(await listed(), ['Asia/Shanghai'])
    await shot('time-zone-search-zh')
    await typeSearch('北京时间')
    assert.deepEqual(await listed(), ['Asia/Shanghai'])
    await page.keyboard.press('Enter')
    await closed()
    assert.deepEqual(await trigger(), ['Asia/Shanghai', 'UTC+08:00 · 中国标准时间 · 上海', 'Asia/Shanghai'])
    await shot('time-zone-chosen-zh')
    // A rejected zone keeps the choice and says so; Cancel returns to the saved zone.
    reject = true
    await page.click(save)
    await page.waitForSelector('[data-space-time-zone] [role="alert"]', { visible: true })
    assert.equal(await page.$eval('[data-space-time-zone] [role="alert"]', el => el.textContent), appearance.zh.text('appearance.invalidTimeZone'))
    assert.equal((await trigger())[0], 'Asia/Shanghai')
    await page.click('[data-space-time-zone-cancel]')
    assert.equal((await trigger())[0], 'America/New_York')
    reject = false
    await page.click(field)
    await page.waitForSelector(search, { visible: true })
    await page.keyboard.sendCharacter('上海')
    await page.keyboard.press('Enter')
    await closed()
    await page.click(save)
    await page.waitForFunction(selector => document.querySelector(selector).disabled, {}, save)
    assert.deepEqual(posted.slice(1), [{ timeZone: 'Asia/Shanghai' }, { timeZone: 'Asia/Shanghai' }])
    assert.deepEqual(await timerZone(), [timers.zh.text('systemTimers.timeZone', { zone: 'UTC+08:00 · 上海' }), 'Asia/Shanghai'])
    await shot('time-zone-timers-zh')

    // A phone opens the list as a full-screen sheet.
    await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true })
    await waitForWebUiReady(page)
    await page.evaluate(() => { location.hash = '' })
    await page.click('#mobile-tab-manage')
    await chooseManagementSection(page, 'appearance')
    await page.waitForSelector(field, { visible: true })
    assert.equal(await page.$eval(field, el => el.dataset.selectMode), 'sheet')
    await shot('time-zone-phone-closed-zh')
    await page.tap(field)
    await page.waitForSelector('dialog[data-select-sheet][open]', { visible: true })
    await shot('time-zone-phone-sheet-zh')
    await page.tap(search)
    await page.keyboard.sendCharacter('纽约')
    assert.deepEqual(await listed(), ['America/New_York'])
    await shot('time-zone-phone-search-zh')
    await page.tap('[data-select-option="America/New_York"]')
    await page.waitForSelector('dialog[data-select-sheet]', { hidden: true })
    assert.equal((await trigger())[0], 'America/New_York')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally { await fixture.cleanup() }
})
