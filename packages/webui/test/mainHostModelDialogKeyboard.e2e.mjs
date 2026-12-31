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
  const setup = await catalog('setup')
  const focused = (selector) => page.evaluate((s) => document.activeElement === document.querySelector(s), selector)
  const waitForEdit = selector => page.waitForFunction(`document.activeElement === document.querySelector(${JSON.stringify(selector + ":enabled")})`)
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
  assert.deepEqual([row.tag, row.label, row.popup], ['BUTTON', setup.text('setup.models.openModel', { name: 'second-model' }), 'dialog'])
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

  // Model setting buttons name their setting for assistive technology; Apply and Cancel return
  // focus to that row's button once the refreshed preview enables it again.
  await page.keyboard.press('Enter')
  await page.waitForSelector(SHEET)
  const maxOutputEdit = `${SHEET} [data-sheet-row="maxOutput"] [data-sheet-edit="maxOutput"]`
  const maxOutputInput = `${SHEET} [data-sheet-row="maxOutput"] input[type="number"]`
  const connectionEdit = `${SHEET} [data-sheet-row="connection"] [data-sheet-edit="connection"]`
  const action = await page.$eval(maxOutputEdit, (el) => el.textContent.trim())
  assert.equal(await page.$eval(maxOutputEdit, (el) => el.getAttribute('aria-label')),
    setup.text('setup.models.sheet.actionSetting', { action, setting: setup.text('setup.models.sheet.output') }))
  assert.equal(await page.$eval(connectionEdit, (el) => el.getAttribute('aria-label')),
    setup.text('setup.models.sheet.actionSetting', { action: setup.text('setup.models.sheet.setForModel'), setting: setup.text('setup.models.sheet.connection') }))
  await page.focus(connectionEdit)
  await page.keyboard.press('Enter')
  await page.waitForSelector(`${SHEET} [data-sheet-row="connection"] [data-sheet-connection-url]`)
  assert.ok(await focused(`${SHEET} [data-sheet-row="connection"] [data-sheet-connection-url]`))
  await page.evaluate(({ row, label }) => {
    [...document.querySelectorAll(`${row} button`)].find((button) => button.textContent?.trim() === label)?.focus()
  }, { row: `${SHEET} [data-sheet-row="connection"]`, label: setup.text('setup.models.sheet.cancel') })
  await page.keyboard.press('Enter')
  await waitForEdit(connectionEdit)

  await page.focus(maxOutputEdit)
  await page.keyboard.press('Enter')
  await page.waitForSelector(maxOutputInput)
  assert.ok(await focused(maxOutputInput), 'editing Max output focuses its input')
  const maxOutputBefore = Number(await page.$eval(maxOutputInput, (el) => el.value))
  await page.$eval(maxOutputInput, (el) => el.select())
  await page.keyboard.type(String(maxOutputBefore + 100))
  await page.keyboard.press('Enter')
  await waitForEdit(maxOutputEdit)

  await page.keyboard.press('Enter')
  await page.waitForSelector(maxOutputInput)
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab')
    if (await page.evaluate((label) => document.activeElement?.textContent?.trim() === label, setup.text('setup.models.sheet.cancel'))) break
  }
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), setup.text('setup.models.sheet.cancel'))
  await page.keyboard.press('Enter')
  await waitForEdit(maxOutputEdit)
  await page.keyboard.press('Escape')
  await gone(SHEET)

  // SaveBar Cancel discards the draft and leaves focus in the save bar.
  const bar = '[data-models-save-bar]'
  const barSave = `${bar} [data-save-bar-save]`
  const barCancel = `${bar} [data-save-bar-cancel]`
  await page.waitForSelector(`${barCancel}:not(:disabled)`)
  await page.focus(barCancel)
  await page.keyboard.press('Enter')
  await page.waitForSelector(`${barCancel}:disabled`)
  await page.waitForFunction(() => document.activeElement === document.querySelector('[data-models-save-bar]'))
  await page.waitForSelector(`[data-model-row="local/second-model"] button[aria-label="${setup.text('setup.models.removeModel')}"]`)

  // Saving from the keyboard keeps focus in the save bar after its button turns off.
  await page.focus(ROW)
  await page.keyboard.press('Enter')
  await page.waitForSelector(SHEET)
  await page.focus(maxOutputEdit)
  await page.keyboard.press('Enter')
  await page.waitForSelector(maxOutputInput)
  await page.$eval(maxOutputInput, (el) => el.select())
  await page.keyboard.type(String(maxOutputBefore + 100))
  await page.keyboard.press('Enter')
  await waitForEdit(maxOutputEdit)
  await page.keyboard.press('Escape')
  await gone(SHEET)
  await page.waitForSelector(`${barSave}:not(:disabled)`)
  await page.focus(barSave)
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-save-feedback="models"][role="status"]')
  await page.waitForFunction(() => document.activeElement === document.querySelector('[data-models-save-bar]'))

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

  // Removing a model row hands focus to the neighbouring model row's open button.
  const removeThird = `[data-model-row="local/third-model"] button[aria-label="${setup.text('setup.models.removeModel')}"]`
  await page.waitForSelector(removeThird)
  await page.focus(removeThird)
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement === document.querySelector('[data-model-row="local/second-model"] [data-model-open]'))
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
