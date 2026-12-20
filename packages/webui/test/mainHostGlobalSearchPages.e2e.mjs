// Global search finds pages on a real Main (D-webui-global-search, pages): a page's exact name
// goes first so Enter opens it, through the Management center's own navigation; a setting inside
// a section scrolls to it; English names work in the Chinese interface; a Session with that exact
// name still opens on Enter; other matches follow the Messages actions. The mobile Search page
// and Simple mode's search list pages too. Screenshots go to FOXWARM_SCREENSHOT_DIR when it is set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostFixture } from './mainHostFixture.mjs'
import { INPUT, chatOpen, closed, highlighted, openPalette, route, seedSessions, shot as capture, standIn, typeQuery } from './globalSearchHelpers.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const shot = (page, name) => capture(page, shots, name)
const groupOrder = page => page.$$eval('[data-global-search-group]', groups => groups.map(group => group.dataset.globalSearchGroup))
const pageRows = (page, scope = '') => page.$$eval(`${scope} [data-page-key]`, rows => rows.map(row => row.dataset.pageKey))
const chinese = page => page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
// The setting has focus and sits inside the visible part of its scrolling section.
const focusedInView = (page, selector) => page.waitForFunction(selector => {
  const field = document.activeElement
  if (!field?.matches(selector)) return false
  const scroller = field.closest('[data-models-scroll], .overflow-y-auto')
  const rect = field.getBoundingClientRect(), view = (scroller || document.documentElement).getBoundingClientRect()
  return rect.top >= view.top && rect.bottom <= view.bottom
}, { timeout: 15_000 }, selector)

async function namedSession(fixture, id, name) {
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name })).status, 200)
  return created.body.sessionId
}

test('the palette opens pages and settings, and keeps Enter on an exactly named Session', async () => {
  const fixture = await createHostFixture('global-search-pages', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    const { fix } = await seedSessions(fixture)
    const usage = await namedSession(fixture, 'usage-notes', 'Usage')
    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)

    // "models" names a page: Pages lead, and Enter opens Management › Models.
    await openPalette(page)
    assert.equal(await page.$eval(INPUT, input => input.placeholder), 'Search sessions, messages and pages')
    await page.keyboard.type('models')
    await page.waitForSelector('[data-global-search-group="pages"] [data-page-key="section:models"]')
    await page.waitForSelector('[data-global-search-group="sessions"] [data-global-search-no-sessions]')
    assert.equal((await groupOrder(page))[0], 'pages')
    assert.equal((await highlighted(page)).kind, 'page')
    assert.match(await page.$eval('[data-page-key="section:models"]', row => row.textContent), /Models.*Management Center/)
    await shot(page, 'palette-pages-desktop-en')
    await page.keyboard.press('Enter')
    await closed(page)
    await page.waitForSelector('[data-management-center][data-management-section="models"] [data-setup-section="models"]', { visible: true })

    // A setting's name opens its section scrolled to the setting, with focus on it.
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), fix)
    await chatOpen(page, fix)
    await openPalette(page)
    await page.keyboard.type('advisor model')
    await page.waitForSelector('[data-global-search-row="page"][aria-selected="true"][data-page-key="anchor:management.anchor.advisor"]')
    assert.match(await page.$eval('[data-page-key="anchor:management.anchor.advisor"]', row => row.textContent), /Management Center › Models/)
    await page.keyboard.press('Enter')
    await closed(page)
    await focusedInView(page, '[data-overview-advisor-model]')
    // An Appearance setting too.
    await openPalette(page)
    await page.keyboard.type('language')
    await page.waitForSelector('[data-global-search-row="page"][aria-selected="true"][data-page-key="anchor:management.anchor.language"]')
    await page.keyboard.press('Enter')
    await closed(page)
    await focusedInView(page, '[data-language-option][aria-pressed="true"]')

    // A Session named exactly like a page keeps Enter: the Sessions come first.
    await openPalette(page)
    await page.keyboard.type('usage')
    await page.waitForSelector(`[data-global-search-row="session"][data-session-id="${usage}"]`)
    await page.waitForSelector('[data-global-search-group="pages"] [data-page-key="section:usage"]')
    assert.deepEqual((await groupOrder(page)).slice(0, 2), ['sessions', 'messages'])
    assert.equal((await groupOrder(page)).at(-1), 'pages')
    await page.keyboard.press('Enter')
    await closed(page)
    await chatOpen(page, usage)

    // A synonym finds the page below the Messages actions; Enter still searches messages.
    await openPalette(page)
    await page.keyboard.type('api key')
    await page.waitForSelector('[data-global-search-group="sessions"] [data-global-search-no-sessions]')
    assert.deepEqual(await pageRows(page), ['section:models'])
    assert.equal((await groupOrder(page)).at(-1), 'pages')
    assert.equal((await highlighted(page)).kind, 'search-messages')
    // The Search page opens a blank Search tab.
    await typeQuery(page, 'search')
    await page.waitForSelector('[data-global-search-group="sessions"] [data-global-search-no-sessions]')
    assert.equal((await highlighted(page)).text.includes('Search'), true)
    assert.equal((await highlighted(page)).kind, 'page')
    await page.keyboard.press('Enter')
    await closed(page)
    await page.waitForFunction(() => [...document.querySelectorAll('[data-history-search-view]')].some(view => view.checkVisibility({ visibilityProperty: true }) && view.querySelector('[data-history-query-input]').value === ''))

    // Chinese: the Chinese name and the English one both find 模型; Management's own search agrees.
    await chinese(page)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-global-search-field]')
    await openPalette(page)
    assert.equal(await page.$eval(INPUT, input => input.placeholder), '搜索会话、消息和页面')
    await page.keyboard.type('models')
    await page.waitForSelector('[data-global-search-group="sessions"] [data-global-search-no-sessions]')
    assert.equal((await groupOrder(page))[0], 'pages')
    assert.match(await page.$eval('[data-page-key="section:models"]', row => row.textContent), /模型.*管理中心/)
    await shot(page, 'palette-pages-desktop-zh')
    await typeQuery(page, '顾问')
    await page.waitForSelector('[data-page-key="anchor:management.anchor.advisor"]')
    assert.match(await page.$eval('[data-page-key="anchor:management.anchor.advisor"]', row => row.textContent), /顾问模型.*管理中心 › 模型/)
    await typeQuery(page, 'models')
    await page.waitForSelector('[data-global-search-row="page"][aria-selected="true"][data-page-key="section:models"]')
    await page.keyboard.press('Enter')
    await closed(page)
    await page.waitForSelector('[data-management-center][data-management-section="models"] [data-setup-section="models"]', { visible: true })
    const nav = '[data-management-search]'
    if (await page.$(nav)) {
      await page.type(nav, 'models')
      await page.waitForSelector('[data-management-search-results] [data-management-nav="models"]')
      await page.keyboard.press('Escape')
    }
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('the mobile Search page and Simple mode search list pages', async () => {
  const fixture = await createHostFixture('global-search-pages-mobile', { onPage: page => page.evaluateOnNewDocument(standIn) })
  const errors = []
  try {
    await seedSessions(fixture)
    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-mobile-session-home]')
    const search = async text => {
      await page.tap('#mobile-tab-search')
      await page.waitForFunction(() => document.querySelector('#mobile-panel-search')?.style.display === 'flex')
      await page.$eval('#mobile-panel-search [data-history-query-input]', input => { input.focus(); input.select() })
      await page.keyboard.type(text)
      await page.waitForSelector('#mobile-panel-search [data-search-no-sessions]')
    }
    const sectionOrder = () => page.$$eval('#mobile-panel-search [data-search-section]', sections => sections.map(section => section.dataset.searchSection))

    await search('models')
    assert.equal((await sectionOrder())[0], 'pages')
    assert.equal((await pageRows(page, '#mobile-panel-search'))[0], 'section:models')
    // No Search or Code page on the phone.
    await shot(page, 'mobile-pages-en')
    await page.tap('#mobile-panel-search [data-page-key="section:models"]')
    await page.waitForSelector('[data-management-center="phone"][data-management-section="models"] [data-setup-section="models"]', { visible: true })
    await search('api key')
    assert.deepEqual(await sectionOrder(), ['sessions', 'pages', 'messages'])

    await chinese(page)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-mobile-session-home]')
    await search('models')
    assert.equal((await sectionOrder())[0], 'pages')
    assert.match(await page.$eval('#mobile-panel-search [data-page-key="section:models"]', row => row.textContent), /模型/)
    await shot(page, 'mobile-pages-zh')
    await page.evaluate(() => localStorage.removeItem('foxwarm_locale_v1'))

    // Simple mode: its Settings under their simple names; Enter on an exact name opens Settings there.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    await page.setViewport({ width: 1440, height: 900 })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-simple-app] [data-simple-search]')
    await page.click('[data-simple-search]')
    await page.waitForSelector(`${INPUT}[data-global-search-variant="simple"]`)
    assert.equal(await page.$eval(INPUT, input => input.placeholder), 'Search topics, conversations and settings')
    await page.keyboard.type('chat apps')
    await page.waitForSelector('[data-global-search-group="pages"] [data-page-key="section:channels"]')
    assert.equal((await groupOrder(page))[0], 'pages')
    assert.match(await page.$eval('[data-page-key="section:channels"]', row => row.textContent), /Chat apps.*Settings/)
    await shot(page, 'simple-pages-en')
    await page.keyboard.press('Enter')
    await closed(page)
    await page.waitForSelector('[data-simple-setup] [data-setup-section="channels"]', { visible: true })
    await page.click('[data-simple-setup-close]')
    // A setting's name: Settings opens at Appearance with the theme control focused.
    await page.click('[data-simple-search]')
    await page.waitForSelector(INPUT)
    await page.keyboard.type('theme')
    // Not the setting's exact name: Settings follow the conversation search, which keeps Enter.
    await page.waitForSelector('[data-global-search-group="pages"] [data-page-key="anchor:management.anchor.theme"]')
    assert.equal((await highlighted(page)).kind, 'search-messages')
    await page.click('[data-page-key="anchor:management.anchor.theme"]')
    await closed(page)
    await focusedInView(page, '[data-simple-setup] [data-theme-color-mode][aria-pressed="true"]')
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
