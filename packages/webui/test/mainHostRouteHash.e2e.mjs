// Original App with an owned normal Main: reloading the page restores the workbench and keeps the
// address bar on the focused tab. A terminal tab that a reload recreates as a new draft (the terminal
// panel below the Chat) never takes over the route.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, sleep } from './mainHostFixture.mjs'

const MODELS = JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } })
const SUBTITLE = id => `[data-chat-session-id="${id}"] [data-session-header-subtitle]`

test('a reload keeps the address on the focused Chat when the terminal panel is open', async () => {
  const fixture = await createHostFixture('route-hash')
  try {
    await writeFile(fixture.modelPath, MODELS)
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'route-hash' })).status, 200)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 900 })
    await page.evaluate(sessionId => window.foxwarmTest.switchToSession(sessionId), 'route-hash')
    await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, SUBTITLE('route-hash'))
    // The terminal panel opens below the Chat; the Chat is focused again afterwards.
    await page.click('[data-workbench-status-bar] [data-status-terminal-panel]')
    await page.waitForFunction(() => decodeURIComponent(location.hash).includes('terminal'))
    // Its shell has started (the tab now names its terminal) before the Chat takes focus back.
    await page.waitForFunction(() => /"terminalId":"/.test(localStorage.getItem('foxwarm_workbench_state_v4') || ''))
    await page.click(SUBTITLE('route-hash'))
    await page.waitForFunction(() => decodeURIComponent(location.hash) === '#tab/chat:route-hash')
    await sleep(500)

    for (let reload = 0; reload < 2; reload++) {
      await page.reload()
      await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, SUBTITLE('route-hash'))
      await sleep(1500)
      assert.equal(decodeURIComponent(await page.evaluate(() => location.hash)), '#tab/chat:route-hash', `reload ${reload + 1}`)
    }
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('a reload before the terminal first connects keeps the address on the focused Chat', async () => {
  const fixture = await createHostFixture('route-hash-slow')
  try {
    await writeFile(fixture.modelPath, MODELS)
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'route-slow' })).status, 200)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 900 })
    // Terminal creation stays pending until released: the tab is saved before it has a terminal.
    let hold = true
    const held = []
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (hold && request.method() === 'POST' && /\/api\/terminals(\?|$)/.test(request.url())) held.push(request)
      else request.continue()
    })
    await page.evaluate(sessionId => window.foxwarmTest.switchToSession(sessionId), 'route-slow')
    await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, SUBTITLE('route-slow'))
    await page.click('[data-workbench-status-bar] [data-status-terminal-panel]')
    await page.waitForFunction(() => decodeURIComponent(location.hash).includes('terminal'))
    await page.click(SUBTITLE('route-slow'))
    await page.waitForFunction(() => decodeURIComponent(location.hash) === '#tab/chat:route-slow')
    await sleep(500)
    assert(held.length > 0, 'terminal creation is pending')
    hold = false
    await page.reload()
    await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, SUBTITLE('route-slow'))
    // The restored tab now connects; that doesn't move the address.
    await page.waitForFunction(() => /"terminalId":"/.test(localStorage.getItem('foxwarm_workbench_state_v4') || ''), { timeout: 15_000 })
    await sleep(1000)
    assert.equal(decodeURIComponent(await page.evaluate(() => location.hash)), '#tab/chat:route-slow')
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
