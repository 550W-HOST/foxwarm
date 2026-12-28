// Keyboard use of Management › Models: model rows, dialog focus and IME Escape, with real key presses.
// FOXWARM_WEBKIT_MODULE (a Playwright module exporting `webkit`) runs the same steps in WebKit too.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { chooseManagementSection, createHostFixture } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'

const YAML = `default: local/first-model
providers:
  local:
    baseUrl: http://127.0.0.1:9/v1
    apiKey: synthetic-keyboard-key
    models:
      - first-model
      - second-model
`
const ROW = '[data-model-row="local/second-model"] [data-model-open]'
const SHEET = '[data-model-sheet="local/second-model"]'
const PROVIDER = '[data-provider-settings="local"]'
const PROVIDER_DIALOG = '[data-provider-settings-dialog="local"]'

const webkitModule = process.env.FOXWARM_WEBKIT_MODULE

async function steps(page, pressImeEscape) {
  const focused = (selector) => page.evaluate((s) => document.activeElement === document.querySelector(s), selector)
  const inside = (selector) => page.evaluate((s) => !!document.querySelector(s)?.contains(document.activeElement), selector)
  const gone = (selector) => page.waitForFunction(`!document.querySelector(${JSON.stringify(selector)})`)
  const tabStays = async (dialog) => {
    // Enough presses to pass both ends more than once.
    const count = await page.evaluate((s) => document.querySelectorAll(`${s} :is(button, input, select, textarea, a[href], [tabindex])`).length, dialog)
    for (const shift of [true, false]) {
      if (shift) await page.keyboard.down('Shift')
      for (let i = 0; i < count + 3; i++) {
        await page.keyboard.press('Tab')
        assert.ok(await inside(dialog), `${shift ? 'Shift+' : ''}Tab ${i + 1} left ${dialog}`)
      }
      if (shift) await page.keyboard.up('Shift')
    }
  }

  // A model row is a tab stop with a name, a visible focus ring, and opens with Enter or Space.
  await page.waitForSelector(ROW)
  await page.evaluate(() => document.querySelector('[data-provider-row="local"] > button').focus())
  for (let i = 0; i < 6 && !(await focused(ROW)); i++) await page.keyboard.press('Tab')
  assert.ok(await focused(ROW), 'Tab reaches the second model row')
  const row = await page.evaluate((s) => {
    const el = document.querySelector(s)
    return { tag: el.tagName, label: el.getAttribute('aria-label'), popup: el.getAttribute('aria-haspopup'), ring: getComputedStyle(el).boxShadow }
  }, ROW)
  assert.deepEqual([row.tag, row.label, row.popup], ['BUTTON', (await catalog('setup')).text('setup.models.openModel', { name: 'second-model' }), 'dialog'])
  assert.notEqual(row.ring, 'none', 'the focused row shows a ring')
  for (const key of ['Enter', 'Space']) {
    await page.keyboard.press(key)
    await page.waitForSelector(SHEET)
    assert.ok(await focused(SHEET), `${key} moves focus into the model dialog`)
    await tabStays(SHEET)
    await page.keyboard.press('Escape')
    await gone(SHEET)
    assert.ok(await focused(ROW), `closing after ${key} returns to the row`)
  }
  // Shift+Tab straight from the dialog itself wraps to its end.
  await page.keyboard.press('Enter')
  await page.waitForSelector(SHEET)
  await page.keyboard.down('Shift')
  await page.keyboard.press('Tab')
  await page.keyboard.up('Shift')
  assert.ok(await inside(SHEET) && !(await focused(SHEET)))
  await page.keyboard.press('Escape')
  await gone(SHEET)

  // Provider settings takes focus, and Escape, Cancel, the backdrop and Save give it back.
  for (const close of ['Escape', 'cancel', 'backdrop', 'save']) {
    await page.click(PROVIDER)
    await page.waitForSelector(PROVIDER_DIALOG)
    assert.ok(await focused(PROVIDER_DIALOG), 'focus moves into Provider settings')
    if (close === 'Escape') {
      await tabStays(PROVIDER_DIALOG)
      await page.keyboard.press('Escape')
    } else if (close === 'backdrop') await page.mouse.click(5, 5)
    else await page.click(`${PROVIDER_DIALOG} ${close === 'save' ? 'button[type="submit"]' : 'form > div:last-child button[type="button"]:not(.fw-button-danger)'}`)
    await gone(PROVIDER_DIALOG)
    assert.ok(await focused(PROVIDER), `${close} returns focus to the Provider settings button`)
  }

  // Escape while an input method composes keeps the dialog and what was typed.
  await page.click(PROVIDER)
  const input = `${PROVIDER_DIALOG} input[type="url"], ${PROVIDER_DIALOG} input:not([type])`
  await page.waitForSelector(input)
  await page.click(input)
  await page.keyboard.press('End')
  await page.keyboard.type('/typed')
  const value = await page.$eval(input, (el) => el.value)
  assert.ok(value.includes('/typed'))
  await pressImeEscape(page)
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.$eval(input, (el) => el.value), value)
  await page.keyboard.press('Escape')
  await gone(PROVIDER_DIALOG)

  // Add provider keeps its own autofocus, and the discard question hands focus back through both.
  const add = '[data-add-provider-btn]'
  await page.click(add)
  await page.waitForSelector('[data-add-provider-dialog]')
  assert.ok(await inside('[data-add-provider-dialog]'))
  await tabStays('[data-add-provider-dialog]')
  await page.keyboard.press('Escape')
  await gone('[data-add-provider-dialog]')
  assert.ok(await focused(add), 'closing Add provider returns to its button')

  // With something entered, closing still asks first; focus comes back through both dialogs.
  await page.click(add)
  await page.click('[data-service-tile="custom"]')
  await page.waitForSelector('[data-add-base-url]')
  await page.click('[data-add-base-url]')
  await page.keyboard.type('http://127.0.0.1:9/v1')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-confirm-dialog]')
  await page.keyboard.press('Escape')
  await gone('[data-confirm-dialog]')
  assert.ok(await focused('[data-add-base-url]'), 'keeping the draft returns to the field')
  await page.keyboard.press('Escape')
  await page.click('[data-confirm-dialog-confirm]')
  await gone('[data-add-provider-dialog]')
  assert.ok(await focused(add), 'discarding returns to the Add provider button')

  // Adding a model disables its button until the new preview arrives, so focus stays in the provider.
  const addModels = '[data-provider-add-models="local"]'
  const confirmAdd = '[data-add-confirm]'
  await page.waitForSelector(`${addModels}:enabled`)
  await page.focus(addModels)
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-add-model-filter]')
  await page.focus('[data-add-model-filter]')
  await page.keyboard.type('third-model')
  await page.keyboard.press('Enter')
  await page.waitForSelector(`${confirmAdd}:enabled`)
  await page.focus(confirmAdd)
  await page.keyboard.press('Enter')
  await gone('[data-add-provider-dialog]')
  assert.ok(await focused(PROVIDER), 'adding a model moves focus to the provider\'s settings button')
  await page.waitForSelector('[data-model-row="local/third-model"]')
  await page.waitForSelector(`${addModels}:enabled`)
  assert.ok(await focused(PROVIDER), 'the new preview leaves focus there')
}

async function fixtureWithModels(name) {
  const fixture = await createHostFixture(name)
  await writeFile(fixture.modelPath, YAML)
  await fixture.start()
  return fixture
}

async function openModels(page) {
  await page.evaluate(() => { location.hash = 'setup' })
  await chooseManagementSection(page, 'models')
  await page.waitForSelector('[data-models-overview]')
}

test('Models dialogs and rows work from the keyboard (Chromium)', async () => {
  const fixture = await fixtureWithModels('model-dialog-keyboard')
  try {
    const page = await fixture.openApp()
    await page.setViewport({ width: 1360, height: 860 })
    await openModels(page)
    const cdp = await page.createCDPSession()
    await steps(page, async () => {
      await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
      const escape = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...escape })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...escape })
      // The input method then drops its candidates.
      await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    })
  } finally {
    await fixture.cleanup()
  }
})

test('Models dialogs and rows work from the keyboard (WebKit)', { skip: !webkitModule && 'FOXWARM_WEBKIT_MODULE is not set' }, async () => {
  const { webkit } = await import(pathToFileURL(webkitModule))
  const fixture = await fixtureWithModels('model-dialog-keyboard-webkit')
  let browser
  try {
    browser = await webkit.launch()
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } })
    await page.goto(fixture.origin)
    await page.fill('input[type="password"]', fixture.token)
    await page.click('button[type="submit"]')
    await waitForWebUiReady(page)
    await openModels(page)
    // Headless WebKit has no input method, so this is the keydown it reports while one composes.
    await steps(page, () => page.evaluate(() => {
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    }))
  } finally {
    await browser?.close()
    await fixture.cleanup()
  }
})
