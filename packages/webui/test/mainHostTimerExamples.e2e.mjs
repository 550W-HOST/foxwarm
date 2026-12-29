// A timer example on a new installation, where `main` doesn't exist yet: choosing one creates it,
// and what is in the composer can be sent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'

test('an example works before main exists', async () => {
  const fixture = await createHostFixture('timer-examples')
  try {
    // The first Setup save would create main; an installation configured by file has none.
    await writeFile(join(fixture.data, 'state/models.yaml'), 'default: local/model-a\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    models: [model-a]\n')
    await fixture.start()
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    assert.equal((await fixture.api('GET', '/api/sessions/main/history')).status, 404)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 900 })
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'timers')
    await page.waitForSelector('[data-system-timer-example="disks"]')
    await page.click('[data-system-timer-example="disks"]')
    const shown = text => page.waitForFunction(start => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].some(editor => editor.getClientRects().length && editor.textContent.startsWith(start)), {}, text)
    await shown('Check disks and backups')
    const send = await page.waitForSelector('.foxwarm-chat-composer-form button[aria-label="Send message"]:not([disabled])', { visible: true })
    await send.click()
    await until(async () => JSON.stringify((await fixture.api('GET', '/api/sessions/main/history')).body).includes('Check disks and backups'), 'the request to arrive in main')
  } finally { await fixture.cleanup() }
})
