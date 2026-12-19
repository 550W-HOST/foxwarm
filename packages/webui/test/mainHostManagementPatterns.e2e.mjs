// The shared Management page patterns on real sections: a header primary action, the in-app
// confirmation for deletes, empty states, the bottom-right Cancel / Save bar and narrow model cards.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const models = `default: local/model-a
providers:
  local:
    providerType: openai-responses
    baseUrl: http://127.0.0.1:9/v1
    apiKey: synthetic-key
    models: [model-a, model-b]
`

test('Management patterns: Timers empty state and delete confirmation, Nodes header action, Models save bar and cards', { timeout: 150_000 }, async () => {
  const fixture = await createHostFixture('management-patterns')
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    await page.setViewport({ width: 1440, height: 900 })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const shot = async name => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) }
    await page.click('[data-sidebar-nav="management"]')

    // Timers without any: one empty state that offers to set one up in main, and no detail pane.
    await chooseManagementSection(page, 'timers')
    await visible('[data-empty-state="section"] [data-system-timers-create]')
    assert.equal(await page.$('[data-system-split-detail]'), null)
    await shot('timers-empty')
    await page.click('[data-system-timers-create]')
    await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')]
      .some(editor => editor.getClientRects().length && editor.textContent.startsWith('/timer')))

    // Deleting a timer asks in the page: Cancel has focus, Escape keeps the timer, Delete removes it.
    assert.equal((await fixture.api('POST', '/api/sessions/main/message', { text: '/timer create --at 2099-01-01T09:00 Check the project digest' })).status, 200)
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'timers')
    await visible('[data-system-timer-delete]')
    await page.click('[data-system-timer-delete]')
    await visible('[data-confirm-dialog]')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel')
    assert.match(await page.$eval('[data-confirm-dialog]', dialog => dialog.textContent), /Check the project digest/)
    await shot('timers-delete')
    await page.keyboard.press('Escape')
    await hidden('[data-confirm-dialog]')
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-system-timer-delete')), true, 'focus returns to Delete…')
    assert.equal((await fixture.api('GET', '/api/timers')).body.timers.length, 1)
    await page.click('[data-system-timer-delete]')
    await page.click('[data-confirm-dialog-confirm]')
    await hidden('[data-confirm-dialog]')
    await visible('[data-empty-state="section"]')
    assert.equal((await fixture.api('GET', '/api/timers')).body.timers.length, 0)

    // Nodes: the section's one creation action sits in the shared header.
    await chooseManagementSection(page, 'nodes')
    await visible('[data-management-actions] [data-node-onboarding-open]')

    // Models: Save stays off until something changes; Cancel returns to the saved file.
    await chooseManagementSection(page, 'models')
    const bar = '[data-models-save-bar]'
    await visible(`${bar} [data-save-bar-save]:disabled`)
    assert.ok(await page.$(`${bar} [data-save-bar-cancel]:disabled`))
    assert.equal(await page.$eval('[data-management-actions] [data-models-view="overview"]', button => button.getAttribute('aria-pressed')), 'true')
    await page.click('[data-add-alias-btn]')
    await page.type('[data-new-alias-name]', 'quick')
    await page.click('[data-save-alias-btn]')
    await visible('[data-alias-row="quick"]')
    await visible(`${bar} [data-models-unsaved]`)
    await shot('models-unsaved')
    await page.click(`${bar} [data-save-bar-cancel]`)
    await hidden('[data-alias-row="quick"]')
    assert.equal(await page.$(`${bar} [data-models-unsaved]`), null)
    assert.ok(await page.$(`${bar} [data-save-bar-save]:disabled`))

    // A phone shows each model as a card: no sideways scrolling, and Remove stays in reach.
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.waitForSelector('[data-model-cards] [data-model-row="local/model-b"]', { visible: true })
    assert.equal(await page.$('[data-models-overview] table'), null)
    const overflow = await page.$eval('[data-models-overview]', element => element.scrollWidth - element.clientWidth)
    assert.ok(overflow <= 1, `the overview fits the phone (${overflow}px over)`)
    const remove = await page.$eval('[data-model-row="local/model-b"] button[aria-label]', button => button.getBoundingClientRect().right)
    assert.ok(remove <= 390, 'Remove is on screen')
    await shot('models-phone')
  } finally {
    await fixture.cleanup()
  }
})
