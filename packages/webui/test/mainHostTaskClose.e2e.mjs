// Completing and cancelling a Task from its details, on a desktop and a phone.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR
const models = 'default: local/m\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    models: [m]\n'

test('a Task without an owner completes with a result, and an owned Task cancels with a reason', { timeout: 120_000 }, async () => {
  const fixture = await createHostFixture('task-close')
  try {
    await fixture.start()
    await fixture.save(models)
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    const session = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'worker' })).body.sessionId
    const create = async body => (await fixture.api('POST', '/api/tasks', { notifySession: false, ...body })).body.task
    const unowned = await create({ title: 'Tidy the old notes' })
    const owned = await create({ title: 'Compare the exports', ownerSessionId: session })
    const read = async id => (await fixture.api('GET', `/api/tasks/${id}`)).body
    const shot = async name => {
      if (!shots) return
      await mkdir(shots, { recursive: true })
      await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false })
    }
    const open = async task => {
      await page.waitForSelector(`[data-task-row="${task.id}"] .tasks-title-button`, { visible: true })
      await click(`[data-task-row="${task.id}"] .tasks-title-button`)
      await page.waitForFunction(title => document.querySelector('[data-task-details] .tasks-detail-title')?.textContent === title, {}, task.title)
    }

    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector) }
    await page.setViewport({ width: 1440, height: 900 })
    if (shots) {
      await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
      await page.reload()
      await waitForWebUiReady(page)
    }
    await click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'tasks')
    await open(unowned)
    await click('[data-task-complete]')
    await page.waitForSelector('[data-task-close="complete"] textarea:focus')
    // Escape leaves only the dialog.
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-task-close]', { hidden: true })
    assert.ok(await page.$('[data-task-details]'))
    await click('[data-task-complete]')
    await page.waitForSelector('[data-task-close="complete"] textarea:focus')
    await page.keyboard.type('Merged into the handbook')
    await shot('26-complete-desktop')
    await click('[data-confirm-dialog-confirm]')
    await until(async () => (await read(unowned.id)).task.status === 'completed', 'completed Task')
    assert.equal((await read(unowned.id)).task.result, 'Merged into the handbook')
    await page.waitForFunction(() => document.querySelector('[data-task-details]')?.textContent.includes('Merged into the handbook'))
    assert.equal(await page.$('[data-task-complete], [data-task-cancel]'), null, 'a closed Task has no close actions')

    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.goto(fixture.origin + '/', { waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    await click('#mobile-tab-manage')
    await click('[data-management-nav="tasks"]')
    await open(owned)
    const sizes = await page.$$eval('[data-task-complete], [data-task-cancel]', buttons => buttons.map(button => button.getBoundingClientRect().height))
    assert.ok(sizes.length === 2 && sizes.every(height => height >= 44), sizes.join())
    await click('[data-task-cancel]')
    await page.waitForSelector('[data-task-close="cancel"] textarea:focus')
    await page.keyboard.type('Superseded')
    await shot('26-cancel-phone')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('[data-confirm-dialog-confirm]')
    await until(async () => (await read(owned.id)).task.status === 'cancelled', 'cancelled Task')
    assert.ok((await read(owned.id)).notes.some(note => note.text === 'Superseded' && note.authorKind === 'user'))
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
