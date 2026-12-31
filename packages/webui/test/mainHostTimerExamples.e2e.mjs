// A timer example on a new installation, where `main` doesn't exist yet: choosing one creates it,
// and what is in the composer can be sent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { shot } from './screenshots.mjs'

test('an example works before main exists, also when clicked twice or in two tabs', async () => {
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
    await shot(page, { journey: 'J17', step: 'timer-examples', caption: 'Timers start from an example when none exist: each card names its schedule' })
    // Another tab creates main between this page's check and its request, which then gets a 409.
    const creations = [], alerts = []
    page.on('dialog', dialog => { alerts.push(dialog.message()); void dialog.dismiss() })
    await page.setRequestInterception(true)
    page.on('request', async request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/sessions') {
        creations.push(request)
        assert.ok((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'main' })).status < 300)
      }
      await request.continue()
    })
    await page.click('[data-system-timer-example="disks"]', { count: 2 })
    const shown = text => page.waitForFunction(start => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].some(editor => editor.getClientRects().length && editor.textContent.startsWith(start)), {}, text)
    await shown('Check disks and backups')
    await shot(page, { journey: 'J17', step: 'timer-examples', caption: 'Choosing an example opens a chat with the timer request ready to send' })
    assert.equal(creations.length, 1)
    assert.equal(creations[0].response()?.status(), 409)
    assert.deepEqual(alerts, [])
    const send = await page.waitForSelector('.foxwarm-chat-composer-form button[aria-label="Send message"]:not([disabled])', { visible: true })
    await send.click()
    await until(async () => JSON.stringify((await fixture.api('GET', '/api/sessions/main/history')).body).includes('Check disks and backups'), 'the request to arrive in main')
  } finally { await fixture.cleanup() }
})
