// Keyboard focus against a real Main: a Session row reached with Tab shows the theme's focus ring,
// not the browser's default outline, and Tab stays inside the New session dialog.
// FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots. All data is fictional.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, NEW_SESSION_DIALOG_TRIGGER, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const fixture = await createHostFixture('focus', {})
const errors = []
try {
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await fixture.start()
  for (const sessionId of ['release-notes', 'trip-plan']) assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId })).status, 200)
  if (shots) await mkdir(shots, { recursive: true })

  const page = await fixture.openApp()
  page.on('pageerror', error => errors.push(error.message))
  for (const [lang, width, height] of [['en', 1440, 900], ['zh-CN', 1440, 900]]) {
    await page.setViewport({ width, height })
    await page.evaluate(lang => localStorage.setItem('foxwarm_locale_v1', lang), lang)
    await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
    const row = '[data-session-id="release-notes"][tabindex="0"]'
    await page.waitForSelector(row, { visible: true })

    // Reach the row with the keyboard: focus the row before it, then Tab.
    await page.$eval(row, element => {
      const rows = [...document.querySelectorAll('[data-session-id][tabindex="0"]')]
      ;(rows[rows.indexOf(element) - 1] ?? element.previousElementSibling ?? document.body).focus()
    })
    await until(async () => {
      if (await page.evaluate(selector => document.activeElement?.matches(selector), row)) return true
      await page.keyboard.press('Tab')
      return false
    }, 'Tab reaches the Session row', 5000)
    const ring = await page.$eval(row, element => {
      const style = getComputedStyle(element)
      const probe = document.createElement('div')
      probe.style.color = 'var(--foxwarm-color-focus-ring)'
      document.body.append(probe)
      const expected = getComputedStyle(probe).color
      probe.remove()
      return { style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor, expected }
    })
    assert.deepEqual([ring.style, ring.width, ring.color], ['solid', '2px', ring.expected], JSON.stringify(ring))
    if (shots) await page.screenshot({ path: join(shots, `session-row-focus-${lang}.png`), clip: { x: 0, y: 0, width: 520, height: 320 } })

    // Tab and Shift+Tab stay inside the New session dialog.
    await (await page.waitForSelector(lang === 'en' ? NEW_SESSION_DIALOG_TRIGGER : 'button[aria-haspopup="dialog"]:is([aria-label="新建会话"], [aria-label="新建会话选项"])')).click()
    const dialog = await page.waitForSelector('[role="dialog"][aria-modal="true"]', { visible: true })
    for (const key of [...Array(12).fill('Tab'), 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
      if (key === 'Shift+Tab') { await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift') }
      else await page.keyboard.press('Tab')
      assert.ok(await dialog.evaluate(element => element.contains(document.activeElement)), `focus left the dialog after ${key}`)
    }
    if (shots) await page.screenshot({ path: join(shots, `new-session-dialog-focus-${lang}.png`) })
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="dialog"][aria-modal="true"]', { hidden: true })
  }

  // Closing a Session's last tab stops the sidebar from marking it as the current Session.
  const current = id => page.$eval(`.session-row[data-session-id="${id}"]`, element => element.classList.contains('bg-fw-accent-surface'))
  await page.click('.session-row[data-session-id="trip-plan"]')
  await page.waitForSelector('[data-chat-session-id="trip-plan"]', { visible: true })
  await until(() => current('trip-plan'), 'the opened Session is current', 5000)
  await page.click('[data-workbench-tab-close="chat:trip-plan"], [data-tab-id="chat:trip-plan"] button[aria-label="Close tab"]')
  await page.waitForSelector('[data-chat-session-id="trip-plan"]', { hidden: true })
  await until(async () => !(await current('trip-plan')), 'the closed Session is no longer current', 5000)

  assert.deepEqual(errors, [])
  console.log('main host focus e2e passed')
} catch (error) {
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
}
