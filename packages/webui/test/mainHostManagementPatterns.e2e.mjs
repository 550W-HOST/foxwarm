// The shared Management page patterns on real sections: header primary actions, the add and
// delete dialogs, empty states, the bottom-right Cancel / Save bar, narrow model cards and the
// phone details Back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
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

    const composerText = () => page.evaluate(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].find(editor => editor.getClientRects().length)?.textContent ?? '')
    // Timers without any: examples that start in main's composer, and no detail pane.
    await chooseManagementSection(page, 'timers')
    await visible('[data-empty-state="section"]')
    assert.equal((await page.$$('[data-system-timer-example]')).length, 4)
    assert.equal(await page.$('[data-system-split-detail]'), null)
    assert.equal(await page.$('[data-system-summary="timers"]'), null, 'no filters for an empty list')
    await shot('timers-empty')
    await page.click('[data-system-timers-create]')
    await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')]
      .some(editor => editor.getClientRects().length && editor.textContent.startsWith('/timer')))

    // With timers too, New timer in the header starts from an example without sending it.
    const messages = async () => (await fixture.api('GET', '/api/sessions/main/history')).body
    const before = JSON.stringify(await messages())
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'timers')
    await page.click('[data-management-actions] [data-system-timers-new]')
    await visible('[role="menu"]')
    await shot('timers-new-menu')
    await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.startsWith('Disks and backups')).click())
    await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')]
      .some(editor => editor.getClientRects().length && editor.textContent.startsWith('Check disks and backups')))
    assert.match(await composerText(), /\/timer/, 'the earlier draft is kept after it')
    assert.equal(JSON.stringify(await messages()), before, 'nothing is sent')
    await shot('timers-example-composer')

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
    await visible('[data-model-row="local/model-b"]')
    await page.click('[data-add-alias-btn]')
    await page.type('[data-new-alias-name]', 'quick')
    await page.waitForFunction(() => document.querySelector('[data-new-alias-name]')?.value === 'quick')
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
    await waitForWebUiReady(page)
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

test('Management patterns: add and delete dialogs, the authorization template and phone details Back', { timeout: 150_000 }, async () => {
  const fixture = await createHostFixture('management-patterns-dialogs')
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const added = await fixture.api('PUT', '/api/setup/mcp/docs-search', { server: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp', enable: false }, revision: 'absent' })
    assert.equal(added.status, 200, JSON.stringify(added.body))
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    await page.setViewport({ width: 1440, height: 900 })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const shot = async name => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false }) }
    await page.click('[data-sidebar-nav="management"]')

    // Secrets: Add secret is the header's action and opens a dialog; the new row's Delete confirms.
    await chooseManagementSection(page, 'secrets')
    await visible('[data-management-actions] [data-secret-add]:not(:disabled)')
    await page.click('[data-management-actions] [data-secret-add]')
    await visible('dialog[data-secret-add-dialog][open]')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'setup-secret-name')
    assert.ok(await page.$('[data-secret-add-dialog] [data-form-dialog-submit]:disabled'), 'nothing to save yet')
    await page.type('#setup-secret-name', 'ci-token')
    await page.type('#setup-secret-value', 'synthetic-ci-token-0123456789')
    await shot('secrets-add')
    await page.click('[data-secret-add-dialog] [data-form-dialog-submit]')
    await hidden('dialog[data-secret-add-dialog]')
    await visible('[data-secret="ci-token"]')
    await page.click('[data-secret="ci-token"] [data-secret-action="delete"]')
    await visible('[data-confirm-dialog]')
    assert.match(await page.$eval('[data-confirm-dialog]', dialog => dialog.textContent), /ci-token/)
    await page.click('[data-confirm-dialog-confirm]')
    await hidden('[data-confirm-dialog]')
    // The row stays while its retired value is kept, without a value to delete.
    await hidden('[data-secret="ci-token"] [data-secret-action="delete"]')

    // MCP: Add server sits in the header; Delete… from the row menu confirms in the dialog.
    await chooseManagementSection(page, 'mcp')
    await visible('[data-management-actions] [data-mcp-add]')
    await visible('[data-mcp-server="docs-search"] [data-mcp-action="more"]')
    assert.equal(await page.$('[data-mcp-check-all]'), null, 'nothing enabled to check')
    await page.click('[data-mcp-server="docs-search"] [data-mcp-action="more"]')
    await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.startsWith('Delete'))?.click())
    await visible('[data-confirm-dialog]')
    assert.match(await page.$eval('[data-confirm-dialog]', dialog => dialog.textContent), /docs-search/)
    await page.click('[data-confirm-dialog-confirm]')
    await visible('[data-mcp-empty]')
    assert.equal((await fixture.api('GET', '/api/setup/mcp')).body.servers.length, 0)

    // Without a policy file the editor starts from the written-out default; Save waits for an edit.
    await chooseManagementSection(page, 'authorization')
    await visible('[data-authorization-absent]')
    await page.waitForFunction(() => document.querySelector('[aria-label="Tool authorization YAML editor"]')?.textContent?.includes('defaultAction: allow'))
    assert.ok(await page.$('[data-management-section-content="authorization"] [data-save-bar-save]:disabled'))
    await page.focus('[aria-label="Tool authorization YAML editor"] [role="textbox"]')
    await page.keyboard.type('# draft\n')
    await visible('[data-management-section-content="authorization"] [data-save-bar-save]:not(:disabled)')
    await page.click('[data-management-section-content="authorization"] [data-save-bar-cancel]')
    await visible('[data-management-section-content="authorization"] [data-save-bar-save]:disabled')
    // Ctrl+S follows the button: the unedited template creates no file.
    await page.focus('[aria-label="Tool authorization YAML editor"] [role="textbox"]')
    await page.keyboard.down('Control'); await page.keyboard.press('KeyS'); await page.keyboard.up('Control')
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal((await fixture.api('GET', '/api/setup/authorization')).body.exists, false)
    // A save refused because the policy changed meanwhile: Cancel shows the current policy.
    await page.keyboard.type('# draft\n')
    const installed = await fixture.api('POST', '/api/setup/authorization', { yaml: 'version: 1\ndefaultAction: deny\n', revision: 'absent' })
    assert.equal(installed.status, 200, JSON.stringify(installed.body))
    await page.click('[data-management-section-content="authorization"] [data-save-bar-save]')
    await visible('[data-authorization-reload]')
    await page.click('[data-management-section-content="authorization"] [data-save-bar-cancel]')
    await page.waitForFunction(() => document.querySelector('[aria-label="Tool authorization YAML editor"]')?.textContent?.includes('defaultAction: deny'))
    await hidden('[data-authorization-absent]')
    assert.equal(await page.$('[data-authorization-reload]'), null)

    // Phone: a Session's details return to the list through the page header's Back alone.
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await waitForWebUiReady(page)
    await chooseManagementSection(page, 'sessions')
    await visible('[data-architecture-session-id="main"]')
    await page.click('[data-architecture-session-id="main"]')
    await visible('[data-system-split-layout="detail"]')
    assert.equal(await page.$('[data-system-split-back]'), null, 'no second Back in the content')
    const back = '.mobile-management-section .mobile-header-circle'
    assert.equal(await page.$eval(back, button => button.getAttribute('aria-label')), 'Back')
    await shot('sessions-phone-detail')
    await page.click(back)
    await visible('[data-system-split-layout="list"]')
    assert.equal(await page.$eval(back, button => button.getAttribute('aria-label')), 'Back to Management')

    // From an Agent's details into a Session's: each section's Back still leaves its own details.
    await chooseManagementSection(page, 'agents')
    await visible('[data-architecture-agent-id="main"]')
    await page.click('[data-architecture-agent-id="main"]')
    await visible('[data-agent-session-id="main"] button')
    await page.click('[data-agent-session-id="main"] button')
    await visible('[data-management-section-content="sessions"] [data-system-split-layout="detail"]')
    await page.click(back)
    await visible('[data-management-section-content="sessions"] [data-system-split-layout="list"]')
    await page.click(back)
    await visible('[data-management-index]')
    await page.click('[data-management-nav="agents"]')
    await visible('[data-management-section-content="agents"] [data-system-split-layout="detail"]')
    assert.equal(await page.$eval(back, button => button.getAttribute('aria-label')), 'Back')
    await page.click(back)
    await visible('[data-management-section-content="agents"] [data-system-split-layout="list"]')

    // Deleting the only timer from its details page shows the empty list, not a blank page.
    assert.equal((await fixture.api('POST', '/api/sessions/main/message', { text: '/timer create --at 2099-01-01T09:00 Check the project digest' })).status, 200)
    await page.click(back)
    await visible('[data-management-index]')
    await page.click('[data-management-nav="timers"]')
    await visible('[data-system-timer-id]')
    await page.click('[data-system-timer-id]')
    await visible('[data-system-timer-delete]')
    await page.click('[data-system-timer-delete]')
    await page.click('[data-confirm-dialog-confirm]')
    await visible('[data-system-timers-create]')
    await shot('timers-empty-phone')
    assert.equal(await page.$eval(back, button => button.getAttribute('aria-label')), 'Back to Management')
  } finally {
    await fixture.cleanup()
  }
})

test('Management patterns: a confirmation over the theme preview owns Tab and Escape', { timeout: 120_000 }, async () => {
  const fixture = await createHostFixture('management-patterns-theme')
  const files = await mkdtemp(join(tmpdir(), 'theme-'))
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    await page.setViewport({ width: 1440, height: 900 })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const focused = () => page.evaluate(() => document.activeElement?.closest('[data-confirm-dialog]') ? document.activeElement.textContent : document.activeElement?.getAttribute('aria-label'))
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'appearance')

    // A custom theme: Classic exported under another ID, then imported.
    await visible('[data-theme-preview="foxwarm.default"]')
    await page.evaluate(() => {
      const create = URL.createObjectURL
      URL.createObjectURL = blob => { blob.text().then(text => { window.__exportedTheme = text }); return create.call(URL, blob) }
      HTMLAnchorElement.prototype.click = function () {}
    })
    await page.click('[data-theme-preview="foxwarm.default"]')
    await page.click('[data-theme-preview-dialog] [aria-label="Export theme"]')
    await page.waitForFunction(() => typeof window.__exportedTheme === 'string')
    const manifest = JSON.parse(await page.evaluate(() => window.__exportedTheme))
    manifest.id = 'example.review-copy'
    manifest.name = 'Review copy'
    const file = join(files, 'review-copy.foxwarm-theme.json')
    await writeFile(file, JSON.stringify(manifest))
    await page.keyboard.press('Escape')
    await hidden('[data-theme-preview-dialog]')
    const input = await page.$('[data-theme-manager] input[type="file"]')
    await input.uploadFile(file)
    await visible('[data-theme-preview-dialog] [aria-label="Delete theme"]')

    // Delete theme asks above the preview: Tab and Shift+Tab move between its buttons, Escape
    // closes only the confirmation and focus returns to Delete theme.
    await page.click('[data-theme-preview-dialog] [aria-label="Delete theme"]')
    await visible('[data-confirm-dialog]')
    assert.equal(await focused(), 'Cancel')
    await page.keyboard.press('Tab')
    assert.equal(await focused(), 'Delete')
    await page.keyboard.press('Tab')
    assert.equal(await focused(), 'Cancel', 'Tab wraps inside the confirmation')
    await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift')
    assert.equal(await focused(), 'Delete')
    await page.keyboard.press('Escape')
    await hidden('[data-confirm-dialog]')
    await visible('[data-theme-preview-dialog]')
    assert.equal(await focused(), 'Delete theme')
    await page.click('[data-theme-preview-dialog] [aria-label="Delete theme"]')
    await page.click('[data-confirm-dialog-confirm]')
    await hidden('[data-theme-preview-dialog]')
    assert.equal(await page.$('[data-theme-preview="example.review-copy"]'), null)
  } finally {
    await fixture.cleanup()
    await rm(files, { recursive: true, force: true })
  }
})
