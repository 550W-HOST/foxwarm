import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { screenshotDir } from './screenshots.mjs'

// The component gallery (src/gallery, served by `npm run dev` at /gallery.html) in every built-in
// theme and both color modes: the menu highlight stands apart from its popover for the pointer and
// the keyboard alike, a chosen row stays readable while highlighted, and a popover opened over a
// dialog is a separate layer. The shared MultiSelect keeps its list open while the user checks
// rows, works from the keyboard and opens as a sheet on a phone.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes the gallery of every theme and mode there.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
const THEMES = ['foxwarm.default', 'foxwarm.foxwarm', 'foxwarm.fox-den', 'foxwarm.paper', 'foxwarm.seaglass', 'foxwarm.vector', 'foxwarm.catppuccin', 'foxwarm.550a', 'foxwarm.550a-mono']
const DESKTOP = { width: 1440, height: 1000, deviceScaleFactor: 1 }
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
let browser, page, server, origin

before(async () => {
  const assets = join(webui, 'dist/assets')
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the component gallery browser test')
  const css = await readFile(join(assets, cssName), 'utf8')
  const bundle = await build({
    absWorkingDir: webui,
    stdin: { contents: `import './src/gallery/main.tsx'`, loader: 'tsx', resolveDir: webui, sourcefile: 'component-gallery-fixture.tsx' },
    jsx: 'automatic', bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, outdir: 'out',
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js')).text
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function open({ theme = 'foxwarm.default', mode = 'light', locale = 'en', section = '', viewport = DESKTOP } = {}) {
  await page.setViewport(viewport)
  await page.goto(`${origin}/?theme=${theme}&mode=${mode}&locale=${locale}${section ? `&section=${section}` : ''}`)
  await page.waitForSelector('[data-component-gallery]')
  // Forced states are read at once, not after the theme's transition.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' })
  await page.evaluate(() => document.fonts.ready)
}

/** Forces pseudo-classes on the elements matching each selector, as hovering or tabbing would. */
async function force(states) {
  const client = await page.createCDPSession()
  await client.send('DOM.enable')
  await client.send('CSS.enable')
  const { root } = await client.send('DOM.getDocument', { depth: -1 })
  for (const [selector, classes] of states) {
    const { nodeIds } = await client.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector })
    for (const nodeId of nodeIds) await client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: classes })
  }
  return client
}

/**
 * WCAG contrast ratios between computed colors, read back through a canvas so any CSS color
 * syntax (color-mix results, `color(srgb …)`) resolves to opaque sRGB over the popover.
 */
const contrasts = pairs => page.evaluate(list => {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const rgb = (color, under = '#ffffff') => {
    context.fillStyle = under
    context.fillRect(0, 0, 1, 1)
    context.fillStyle = color
    context.fillRect(0, 0, 1, 1)
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data
    return `rgb(${r}, ${g}, ${b})`
  }
  const luminance = color => {
    const [r, g, b] = color.match(/\d+/g).map(Number).map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ratio = (a, b) => { const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (high + 0.05) / (low + 0.05) }
  const style = (selector, property) => getComputedStyle(document.querySelector(selector))[property]
  return list.map(({ name, a, b, under }) => {
    const base = under ? rgb(style(under.selector, under.property)) : '#ffffff'
    const first = rgb(style(a.selector, a.property), base)
    const second = rgb(style(b.selector, b.property), base)
    return { name, ratio: Math.round(ratio(first, second) * 100) / 100 }
  })
}, pairs)

// The gallery's context menu opens on load, portaled to the body.
const POPOVER = '.fw-popover[role="menu"]'
const item = key => `${POPOVER} [data-context-menu-key="${key}"]`

for (const theme of THEMES) {
  test(`${theme}: the menu highlight and the popover stand apart in light and dark`, async () => {
    const consoleTreatment = theme.startsWith('foxwarm.550a')
    for (const mode of ['light', 'dark']) {
      await open({ theme, mode, section: 'buttons,fields,menus', viewport: { width: 1440, height: 1700, deviceScaleFactor: 1 } })
      await page.waitForSelector(item('grouped'))
      const client = await force([
        [item('rename'), ['hover']],
        [item('grouped'), ['hover']],
        [item('fork'), ['focus', 'focus-visible']],
        ['[data-gallery-force="hover"]', ['hover']],
        ['[data-gallery-force="focus-visible"]', ['focus', 'focus-visible', 'focus-within']],
        ['[data-gallery-force="active"]', ['hover', 'active']],
      ])
      const popover = { selector: POPOVER, property: 'backgroundColor' }
      const results = await contrasts([
        { name: 'pointer highlight / popover', a: { selector: item('rename'), property: 'backgroundColor' }, b: popover, under: popover },
        { name: 'keyboard highlight / popover', a: { selector: item('fork'), property: 'backgroundColor' }, b: popover, under: popover },
        { name: 'text / highlight', a: { selector: `${item('rename')} [data-menu-label]`, property: 'color' }, b: { selector: item('rename'), property: 'backgroundColor' }, under: popover },
        { name: 'unchecked box / popover', a: { selector: `${item('nodes')} [data-context-menu-mark="toggle"]`, property: 'borderTopColor' }, b: popover, under: popover },
        { name: 'chosen label / highlight', a: { selector: `${item('grouped')} [data-menu-label]`, property: 'color' }, b: { selector: item('grouped'), property: 'backgroundColor' }, under: popover },
      ])
      const ratio = name => results.find(result => result.name === name).ratio
      const label = `${theme} ${mode}: ${JSON.stringify(results)}`
      // Pointer and keyboard share one highlight.
      assert.equal(ratio('pointer highlight / popover'), ratio('keyboard highlight / popover'), label)
      // Console themes keep flat edge-to-edge rows but take the same derived highlight.
      assert.ok(ratio('pointer highlight / popover') >= 1.15, label)
      assert.ok(ratio('text / highlight') >= 4.5, label)
      assert.ok(ratio('chosen label / highlight') >= 4.5, label)
      assert.ok(ratio('unchecked box / popover') >= 3, label)
      if (consoleTreatment) assert.equal(await page.$eval(item('rename'), element => getComputedStyle(element).borderTopLeftRadius), '0px', label)
      if (shots) await page.screenshot({ path: join(shots, `overview-${theme.replace('foxwarm.', '')}-${mode}.png`), fullPage: true, captureBeyondViewport: false })
      await client.detach()
    }
  })
}

test('dark popovers over a dialog are a separate layer, and fields take the theme control radius', async () => {
  await open({ mode: 'dark', section: 'dialogs,select' })
  await page.click('[data-gallery-open="form"]')
  const trigger = await page.waitForSelector('[data-gallery-dialog="form"] .foxwarm-select', { visible: true })
  await trigger.click()
  await page.waitForSelector('[data-select-panel], [role="listbox"]', { visible: true })
  const results = await contrasts([
    { name: 'popover / dialog', a: { selector: '.fw-popover', property: 'backgroundColor' }, b: { selector: '[data-gallery-dialog="form"]', property: 'backgroundColor' } },
    { name: 'popover border / popover', a: { selector: '.fw-popover', property: 'borderTopColor' }, b: { selector: '.fw-popover', property: 'backgroundColor' } },
  ])
  assert.ok(results[0].ratio >= 1.1, JSON.stringify(results))
  assert.ok(results[1].ratio >= 1.3, JSON.stringify(results))
  assert.equal(await trigger.evaluate(element => getComputedStyle(element).borderTopLeftRadius), '8px')
  if (shots) await page.screenshot({ path: join(shots, 'dialog-select-dark.png'), captureBeyondViewport: false })
})

const multi = '[data-gallery-select="multi"]'
const chips = () => page.$$eval(`${multi} [data-multi-select-chip]`, items => items.map(item => item.dataset.multiSelectChip))

test('MultiSelect: rows check and uncheck with the list open, from the pointer and the keyboard', async () => {
  await open({ section: 'select' })
  assert.deepEqual(await chips(), ['research', 'support', 'main'])
  // The locked chip has a note instead of a remove button.
  assert.equal(await page.$(`${multi} [data-multi-select-remove="main"]`), null)
  const trigger = await page.waitForSelector(`${multi} [data-multi-select-trigger]`)
  await trigger.click()
  await page.waitForSelector('[data-multi-select-panel] [data-multi-select-option="release"]', { visible: true })
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-multi-select-search')), true)
  await page.click('[data-multi-select-option="release"]')
  assert.deepEqual(await chips(), ['research', 'support', 'main', 'release'])
  assert.ok(await page.$('[data-multi-select-panel]'), 'the list stays open after a check')
  await page.click('[data-multi-select-option="support"]')
  assert.deepEqual(await chips(), ['research', 'main', 'release'])
  // A locked row can't be unchecked.
  await page.click('[data-multi-select-option="main"]')
  assert.deepEqual(await chips(), ['research', 'main', 'release'])
  // Search, then the keyboard: Down moves, Enter checks, Escape closes and returns focus.
  await page.type('[data-multi-select-search]', 'inf')
  await page.waitForFunction(() => [...document.querySelectorAll('[data-multi-select-option]')].map(row => row.dataset.multiSelectOption).join() === 'infra')
  await page.keyboard.press('Enter')
  assert.deepEqual(await chips(), ['research', 'main', 'release', 'infra'])
  await page.click('[data-multi-select-search]', { clickCount: 3 })
  await page.keyboard.press('Backspace')
  // Home skips the locked row; Down and Up move between rows that can change.
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowDown')
  assert.equal(await page.$eval('[data-multi-select-option][data-active="true"]', row => row.dataset.multiSelectOption), 'sandbox')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  assert.equal(await page.$eval('[data-multi-select-option][data-active="true"]', row => row.dataset.multiSelectOption), 'research')
  await page.keyboard.press('Enter')
  assert.deepEqual(await chips(), ['main', 'release', 'infra'])
  if (shots) await page.screenshot({ path: join(shots, 'multi-select-open.png'), captureBeyondViewport: false })
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-multi-select-panel]', { hidden: true })
  assert.equal(await trigger.evaluate(element => element === document.activeElement), true)
  // A chip's remove button removes it without opening the list.
  await page.click(`${multi} [data-multi-select-remove="release"]`)
  assert.deepEqual(await chips(), ['main', 'infra'])
  assert.equal(await page.$('[data-multi-select-panel]'), null)
  // Typing on the closed field opens the list with that search.
  await trigger.focus()
  await page.keyboard.type('doc')
  await page.waitForSelector('[data-multi-select-panel]', { visible: true })
  assert.equal(await page.$eval('[data-multi-select-search]', input => input.value), 'doc')
  await page.keyboard.press('Tab')
  await page.waitForSelector('[data-multi-select-panel]', { hidden: true })
  // Tab moves on from the field to the next control, not to the start of the page.
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[data-gallery-select="multi-saving"]')), true)
})

test('MultiSelect in a form dialog: a chip removal, Escape and Tab stay with the field', async () => {
  await open({ section: 'dialogs' })
  await page.click('[data-gallery-open="form"]')
  const dialog = await page.waitForSelector('[data-gallery-dialog="form"][open]', { visible: true })
  const field = '[data-gallery-select="dialog-multi"]'
  const dialogChips = () => page.$$eval(`${field} [data-multi-select-chip]`, items => items.map(item => item.dataset.multiSelectChip))
  const activeRow = () => page.evaluate(() => {
    const id = document.querySelector('[data-multi-select-search]')?.getAttribute('aria-activedescendant')
    const row = id && document.getElementById(id)
    return row ? { value: row.dataset.multiSelectOption, disabled: row.getAttribute('aria-disabled') === 'true' } : null
  })
  await page.focus('#gallery-work')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-multi-select-panel]', { visible: true })
  // The locked assistant row comes first; the keyboard starts on, and returns to, the first row it can change.
  assert.deepEqual(await activeRow(), { value: 'research', disabled: false })
  await page.keyboard.press('End')
  await page.keyboard.press('Home')
  assert.deepEqual(await activeRow(), { value: 'research', disabled: false })
  await page.click(`${field} [data-multi-select-remove="support"]`)
  assert.deepEqual(await dialogChips(), ['main', 'research'])
  assert.ok(await page.$('[data-multi-select-panel]'), 'the list stays open after a chip removal')
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-multi-select-search')), true)
  // Escape closes the list only; the form and its draft stay.
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-multi-select-panel]', { hidden: true })
  assert.equal(await dialog.evaluate(element => element.open), true)
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'gallery-work')
  // Tab and Shift+Tab from the list move to the fields after and before it.
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-multi-select-panel]', { visible: true })
  await page.keyboard.press('Tab')
  await page.waitForSelector('[data-multi-select-panel]', { hidden: true })
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'gallery-handle')
  await page.focus('#gallery-work')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-multi-select-panel]', { visible: true })
  await page.keyboard.down('Shift')
  await page.keyboard.press('Tab')
  await page.keyboard.up('Shift')
  await page.waitForSelector('[data-multi-select-panel]', { hidden: true })
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-multi-select-remove')), 'research')
  assert.equal(await dialog.evaluate(element => element.open), true)
})

test('MultiSelect that saves each change keeps its list open and waits for each save', async () => {
  await open({ section: 'select' })
  const field = '[data-gallery-select="multi-saving"]'
  const savingChips = () => page.$$eval(`${field} [data-multi-select-chip]`, items => items.map(item => item.dataset.multiSelectChip))
  await page.click(`${field} [data-multi-select-trigger]`)
  await page.waitForSelector('[data-multi-select-panel]', { visible: true })
  await page.click('[data-multi-select-option="sandbox"]')
  await page.waitForSelector('[data-multi-select-list][aria-busy="true"]')
  // A change while one is saving waits; the list stays open throughout.
  await page.click('[data-multi-select-option="infra"]')
  await page.waitForSelector('[data-multi-select-list]:not([aria-busy])')
  assert.deepEqual(await savingChips(), ['research', 'sandbox'])
  assert.ok(await page.$('[data-multi-select-panel]'), 'the list stays open after a save')
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-multi-select-search')), true)
  await page.click('[data-multi-select-option="infra"]')
  await page.waitForSelector('[data-multi-select-list]:not([aria-busy])')
  await page.waitForFunction(selector => document.querySelectorAll(`${selector} [data-multi-select-chip]`).length === 3, {}, field)
  assert.deepEqual(await savingChips(), ['research', 'sandbox', 'infra'])
  assert.ok(await page.$('[data-multi-select-panel]'))
})

test('MultiSelect on a phone: a full-screen sheet with Done, and touch-sized chips', async () => {
  await open({ section: 'select', viewport: PHONE })
  const removeBox = await page.$eval(`${multi} [data-multi-select-remove="research"]`, element => { const box = element.getBoundingClientRect(); return { width: box.width, height: box.height } })
  assert.ok(removeBox.width >= 36 && removeBox.height >= 36, JSON.stringify(removeBox))
  await page.tap(`${multi} [data-multi-select-trigger]`)
  const sheet = await page.waitForSelector('[data-multi-select-sheet]', { visible: true })
  const box = await sheet.evaluate(element => { const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height } })
  assert.equal(box.width, PHONE.width)
  await page.tap('[data-multi-select-sheet] [data-multi-select-option="release"]')
  assert.ok(await page.$('[data-multi-select-sheet]'), 'the sheet stays open after a check')
  if (shots) await page.screenshot({ path: join(shots, 'multi-select-phone.png'), captureBeyondViewport: false })
  await page.tap('[data-multi-select-done]')
  await page.waitForSelector('[data-multi-select-sheet]', { hidden: true })
  assert.deepEqual(await chips(), ['research', 'support', 'main', 'release'])
})

test('icon segments are squares as tall as the track, with their icons centred', async () => {
  for (const viewport of [DESKTOP, PHONE]) {
    await open({ section: 'segmented', viewport })
    const groups = await page.$$eval('[data-segmented-display="icon"]', elements => elements.map(group => ({
      size: group.dataset.segmentedControl,
      inner: group.getBoundingClientRect().height - 2 * parseFloat(getComputedStyle(group).paddingTop),
      segments: [...group.querySelectorAll('button')].map(button => {
        const box = button.getBoundingClientRect(), icon = button.querySelector('svg').getBoundingClientRect()
        return { width: box.width, height: box.height, offset: icon.left + icon.width / 2 - box.left - box.width / 2 }
      }),
    })))
    assert.deepEqual(groups.map(group => group.size).sort(), ['compact', 'default', 'toolbar'])
    for (const group of groups) for (const segment of group.segments) {
      assert.ok(Math.abs(segment.width - group.inner) < 0.5 && Math.abs(segment.height - group.inner) < 0.5 && Math.abs(segment.offset) < 0.5, JSON.stringify(group))
    }
  }
})

test('MultiSelect sheet in a form dialog: the close request and a navigation close only the sheet', async () => {
  await open({ section: 'dialogs', viewport: PHONE })
  await page.tap('[data-gallery-open="form"]')
  const dialog = await page.waitForSelector('[data-gallery-dialog="form"][open]', { visible: true })
  const field = '[data-gallery-select="dialog-multi"]'
  await page.tap('#gallery-work')
  const sheet = await page.waitForSelector('[data-multi-select-sheet]', { visible: true })
  // The trigger names the sheet it opened; the focused list names its highlighted row.
  assert.equal(await page.$eval('#gallery-work', (trigger, id) => trigger.getAttribute('aria-controls') === id, await sheet.evaluate(element => element.id)), true)
  await page.keyboard.press('ArrowDown')
  assert.equal(await page.evaluate(() => {
    const list = document.activeElement
    const row = list?.getAttribute('aria-activedescendant') && document.getElementById(list.getAttribute('aria-activedescendant'))
    return list?.hasAttribute('data-multi-select-list') && row?.getAttribute('data-active') === 'true'
  }), true)
  await page.tap('[data-multi-select-sheet] [data-multi-select-option="sandbox"]')
  // The platform's close request (Back, a swipe, Escape) arrives as the dialog's cancel.
  await page.focus('[data-multi-select-done]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-multi-select-sheet]', { hidden: true })
  assert.equal(await dialog.evaluate(element => element.open), true)
  assert.ok((await page.$$eval(`${field} [data-multi-select-chip]`, items => items.map(item => item.dataset.multiSelectChip))).includes('sandbox'))
  // A navigation (Back, or leaving a retained page) closes the sheet and leaves no modal behind it.
  await page.tap('#gallery-work')
  await page.waitForSelector('[data-multi-select-sheet]', { visible: true })
  await page.evaluate(() => { location.hash = '#elsewhere' })
  await page.waitForSelector('[data-multi-select-sheet]', { hidden: true })
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('dialog')].filter(element => element.matches(':modal')).every(element => element.hasAttribute('data-gallery-dialog'))), true)
})
