import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Management › Appearance's space time zone, mounted from the real component over a fetch stub of
// the WebUI settings: the searchable Select with readable zone names, search in both languages,
// keyboard choice, a saved alias the browser doesn't list, saving, and the coarse-pointer sheet.
const webui = new URL('..', import.meta.url).pathname
let browser, page, server, fixtureUrl

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the time zone browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import SpaceTimeZoneSettings from './src/components/SpaceTimeZoneSettings'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { initializeLocale } from './src/i18n'
    import { setSpaceTimeZone } from './src/webUiMode'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    const params = new URLSearchParams(location.search)
    window.__posts = []
    window.__status = 200
    window.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith('/webui/settings') && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        window.__posts.push(body)
        if (window.__status !== 200) return new Response(JSON.stringify({ error: 'Choose a valid time zone.' }), { status: window.__status })
        return new Response(JSON.stringify({ settings: { timeZone: body.timeZone } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }
    setSpaceTimeZone(params.get('zone'))
    initializeLocale().then(() => createRoot(document.getElementById('root')).render(<div style={{ maxWidth: 720, margin: '24px auto', padding: '0 16px' }}><SpaceTimeZoneSettings /></div>))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'time-zone-fixture.tsx', loader: 'tsx' }, bundle: true, splitting: false, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent', loader: { '.ttf': 'dataurl' } })
  server = createServer((request, response) => {
    const locale = new URL(request.url, 'http://fixture').searchParams.get('locale') || 'en'
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%}</style></head><body><div id="root"></div><script>localStorage.setItem('foxwarm_locale_v1', ${JSON.stringify(locale)})</script><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

const trigger = '#webui-time-zone'
const search = '[data-select-search]'
const save = '[data-space-time-zone] button[type="submit"]'

async function load({ zone, device = 'America/New_York', locale = 'en', touch = false }) {
  await page.emulateTimezone(device)
  await page.setViewport(touch ? { width: 390, height: 844, hasTouch: true, isMobile: true } : { width: 1100, height: 800 })
  await page.goto(`${fixtureUrl}/?locale=${locale}&zone=${encodeURIComponent(zone)}`, { waitUntil: 'load' })
  await page.waitForSelector(trigger)
}

const triggerState = () => page.$eval(trigger, element => ({
  value: element.value,
  label: element.querySelector('[data-select-value]').textContent,
  detail: element.querySelector('[data-select-detail]')?.textContent,
  expanded: element.getAttribute('aria-expanded'),
}))
const listed = () => page.$$eval('[data-select-list] [role="option"]', rows => rows.map(row => row.getAttribute('data-select-option')))
const activeOption = () => page.$eval('[data-select-list] [data-active="true"]', row => row.getAttribute('data-select-option')).catch(() => null)
const focused = () => page.evaluate(() => document.activeElement?.matches('[data-select-search]') ? 'search' : document.activeElement?.id || document.activeElement?.tagName)

async function typeSearch(text) {
  await page.$eval(search, input => input.select())
  if (text) await page.keyboard.sendCharacter(text)
  else await page.keyboard.press('Backspace')
}

test('names zones by offset, name and city; this device first; search in English', async () => {
  await load({ zone: 'Asia/Shanghai', device: 'America/New_York' })
  assert.deepEqual(await triggerState(), { value: 'Asia/Shanghai', label: 'UTC+08:00 · China Standard Time · Shanghai', detail: 'Asia/Shanghai', expanded: 'false' })
  await page.click(trigger)
  await page.waitForSelector(search)
  assert.equal(await focused(), 'search')
  const rows = await listed()
  assert.ok(rows.length > 400, `lists every zone (${rows.length})`)
  assert.equal(rows[0], 'America/New_York', 'the device zone leads')
  assert.equal(await page.$eval('[data-select-list] [role="option"]', row => row.querySelector('[data-select-tag]')?.textContent), 'This device')
  assert.equal(await activeOption(), 'Asia/Shanghai', 'opens on the saved zone')
  // By offset after the device zone: west to east.
  const offsets = await page.$$eval('[data-select-list] [role="option"]', items => items.slice(1).map(item => item.textContent.match(/^UTC([+\u2212])(\d\d):(\d\d)/)).map(([, sign, h, m]) => (sign === '+' ? 1 : -1) * (Number(h) * 60 + Number(m))))
  assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b))

  await typeSearch('new york')
  assert.deepEqual(await listed(), ['America/New_York'])
  await typeSearch('pacific')
  const pacific = await listed()
  assert.ok(pacific.includes('America/Los_Angeles') && pacific.includes('Pacific/Auckland'), pacific.join(', '))
  await typeSearch('utc+5:30')
  assert.ok((await listed()).includes('Asia/Calcutta'))
  await typeSearch('beijing')
  assert.deepEqual(await listed(), ['Asia/Shanghai'])
  await typeSearch('zzzz')
  assert.deepEqual(await listed(), [])
  assert.equal(await page.$eval('[data-select-empty]', element => element.textContent), 'No matches')
  await page.keyboard.press('Escape')
  await page.waitForFunction(selector => document.querySelector(selector).getAttribute('aria-expanded') === 'false', {}, trigger)
  assert.equal(await focused(), 'webui-time-zone', 'Escape returns focus to the trigger')
  assert.equal((await triggerState()).value, 'Asia/Shanghai', 'Escape keeps the saved zone')
})

test('keyboard: type to search, arrows and Enter choose; save sends the IANA name', async () => {
  await load({ zone: 'Asia/Shanghai' })
  await page.focus(trigger)
  await page.keyboard.type('tokyo')
  await page.waitForSelector(search)
  assert.equal(await page.$eval(search, input => input.value), 'tokyo', 'typing on the trigger starts the search')
  assert.equal(await activeOption(), 'Asia/Tokyo')
  await typeSearch('america')
  const first = (await listed())[0]
  assert.equal(await activeOption(), first)
  await page.keyboard.press('ArrowDown')
  const second = (await listed())[1]
  assert.equal(await activeOption(), second)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.waitForFunction(selector => document.querySelector(selector).getAttribute('aria-expanded') === 'false', {}, trigger)
  assert.equal((await triggerState()).value, second)
  assert.equal(await focused(), 'webui-time-zone')

  // Enter on the trigger reopens it on the draft; Tab closes without a change.
  await page.keyboard.press('Enter')
  await page.waitForSelector(search)
  assert.equal(await activeOption(), second)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Tab')
  await page.waitForFunction(selector => document.querySelector(selector).getAttribute('aria-expanded') === 'false', {}, trigger)
  assert.equal((await triggerState()).value, second)
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-space-time-zone-cancel')), true, 'Tab moves on from the trigger')

  // Cancel returns to the saved zone; choosing again and saving posts it.
  await page.click('[data-space-time-zone-cancel]')
  assert.equal((await triggerState()).value, 'Asia/Shanghai')
  assert.equal(await page.$eval(save, button => button.disabled), true)
  await page.click(trigger)
  await page.waitForSelector(search)
  await page.keyboard.sendCharacter('new york')
  await page.keyboard.press('Enter')
  assert.equal(await page.$eval(save, button => button.disabled), false)
  await page.click(save)
  await page.waitForFunction(selector => document.querySelector(selector).disabled, {}, save)
  assert.deepEqual(await page.evaluate(() => window.__posts), [{ timeZone: 'America/New_York' }])
  assert.equal((await triggerState()).value, 'America/New_York')

  // A rejected zone keeps the draft and shows the error.
  await page.evaluate(() => { window.__status = 400 })
  await page.click(trigger)
  await page.waitForSelector(search)
  await page.keyboard.sendCharacter('berlin')
  await page.keyboard.press('Enter')
  await page.click(save)
  await page.waitForSelector('[data-space-time-zone] [role="alert"]')
  assert.equal(await page.$eval('[data-space-time-zone] [role="alert"]', element => element.textContent), 'Choose a valid time zone.')
  assert.equal((await triggerState()).value, 'Europe/Berlin')
})

test('a saved alias the browser does not list shows and is selected as saved', async () => {
  // Chromium lists India as Asia/Calcutta; a space saved from Firefox holds Asia/Kolkata.
  await load({ zone: 'Asia/Kolkata', device: 'Asia/Calcutta' })
  assert.deepEqual(await triggerState(), { value: 'Asia/Kolkata', label: 'UTC+05:30 · India Standard Time · Kolkata', detail: 'Asia/Kolkata', expanded: 'false' })
  await page.click(trigger)
  await page.waitForSelector(search)
  const rows = await listed()
  assert.equal(rows[0], 'Asia/Kolkata', 'the saved alias is the device zone, so it leads')
  assert.ok(!rows.includes('Asia/Calcutta'), 'the alias replaces the browser entry')
  assert.equal(await page.$eval('[data-select-list] [aria-selected="true"]', row => row.getAttribute('data-select-option')), 'Asia/Kolkata')
  await page.keyboard.press('Escape')

  // A deprecated alias of another zone.
  await load({ zone: 'Asia/Chongqing' })
  assert.equal((await triggerState()).label, 'UTC+08:00 · China Standard Time · Chongqing')
  await page.click(trigger)
  await page.waitForSelector(search)
  assert.ok(!(await listed()).includes('Asia/Shanghai'))
  assert.equal(await activeOption(), 'Asia/Chongqing')
})

test('Chinese names and cities; 上海, 北京时间, 纽约 and new york find their zones', async () => {
  await load({ zone: 'America/New_York', device: 'Asia/Shanghai', locale: 'zh-CN' })
  await page.waitForFunction(selector => document.querySelector(selector).textContent.includes('纽约'), {}, trigger)
  assert.deepEqual(await triggerState(), { value: 'America/New_York', label: 'UTC\u221205:00 · 北美东部时间 · 纽约', detail: 'America/New_York', expanded: 'false' })
  await page.click(trigger)
  await page.waitForSelector(search)
  assert.equal(await page.$eval(search, input => input.placeholder), '搜索城市或时区')
  assert.equal((await listed())[0], 'Asia/Shanghai')
  assert.equal(await page.$eval('[data-select-option="Asia/Shanghai"]', row => row.textContent), 'UTC+08:00 · 中国标准时间 · 上海Asia/Shanghai此设备')
  for (const [query, zone] of [['上海', 'Asia/Shanghai'], ['北京时间', 'Asia/Shanghai'], ['北京', 'Asia/Shanghai'], ['纽约', 'America/New_York'], ['new york', 'America/New_York'], ['加尔各答', 'Asia/Calcutta']]) {
    await typeSearch(query)
    assert.equal((await listed())[0], zone, query)
  }
  await typeSearch('不存在的地方')
  assert.equal(await page.$eval('[data-select-empty]', element => element.textContent), '没有匹配项')
})

test('a coarse pointer opens a full-screen sheet that searches and chooses', async () => {
  await load({ zone: 'Asia/Shanghai', touch: true })
  assert.equal(await page.$eval(trigger, element => element.getAttribute('data-select-mode')), 'sheet')
  await page.tap(trigger)
  await page.waitForSelector('[data-select-sheet] [role="dialog"]')
  const box = await page.$eval('[data-select-sheet] [role="dialog"]', element => { const rect = element.getBoundingClientRect(); return [rect.left, rect.top, rect.width, rect.height] })
  assert.deepEqual(box, [0, 0, 390, 844])
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'dialog', 'the keyboard waits for a tap on the search field')
  await page.tap(search)
  await page.keyboard.sendCharacter('tokyo')
  assert.deepEqual(await listed(), ['Asia/Tokyo'])
  await page.tap('[data-select-option="Asia/Tokyo"]')
  await page.waitForSelector('[data-select-sheet]', { hidden: true })
  assert.equal((await triggerState()).value, 'Asia/Tokyo')
  await page.tap(trigger)
  await page.waitForSelector('[data-select-sheet-close]')
  await page.tap('[data-select-sheet-close]')
  await page.waitForSelector('[data-select-sheet]', { hidden: true })
  assert.equal((await triggerState()).value, 'Asia/Tokyo')
})
