// Original App with an owned normal Main on a phone: the installer's `#token=` sign-in link, opened
// again once signed in, shows the same home as the root address and leaves no token in the address
// or history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const MODELS = JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } })
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

test('a signed-in phone opens the sign-in link like the root address', async () => {
  const fixture = await createHostFixture('login-link')
  try {
    await writeFile(fixture.modelPath, MODELS)
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'login-link' })).status, 200)
    const page = await fixture.openApp()
    await page.setUserAgent(IPHONE)
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    const link = `${fixture.origin}/#token=${fixture.token}`
    const history = await page.createCDPSession()

    const open = async url => {
      await page.goto('about:blank')
      await page.goto(url)
      await waitForWebUiReady(page)
    }
    const assertNoToken = async label => {
      assert.equal(await page.evaluate(() => location.href), fixture.origin + '/', label)
      const { entries } = await history.send('Page.getNavigationHistory')
      assert.deepEqual(entries.map(entry => entry.url).filter(url => url.includes('token=')), [], label + ': history')
    }
    const assertHome = async label => {
      await sleep(500)
      // The Session list loads after the page is ready.
      for (const selector of ['[data-mobile-session-home]', '[data-mobile-page-header]', 'nav[data-sidebar-footer]', '[data-session-id="login-link"]']) {
        await page.waitForFunction(value => [...document.querySelectorAll(value)].some(element => element.checkVisibility()), {}, selector)
          .catch(cause => { throw new Error(`${label}: ${selector}`, { cause }) })
      }
      await assertNoToken(label)
    }
    const screenshot = async name => {
      const directory = process.env.FOXWARM_E2E_SCREENSHOT_DIR
      if (directory) await page.screenshot({ path: join(directory, name + '.png'), captureBeyondViewport: false })
    }

    // Signed out, the link still signs in and lands on the home.
    // Leave the app first: while it is still signing in it renews its cookie, and a renewal that
    // overlaps the clearing puts the cookie back.
    await page.goto('about:blank')
    await history.send('Storage.clearDataForOrigin', { origin: fixture.origin, storageTypes: 'local_storage' })
    await history.send('Network.clearBrowserCookies')
    await page.goto(fixture.origin + '/')
    await page.waitForSelector('input[type="password"]')
    await page.goto('about:blank')
    await page.goto(link)
    await page.waitForFunction(root => location.href === root, {}, fixture.origin + '/')
    await waitForWebUiReady(page)
    await assertHome('signed out')

    // Signed in, opened afresh and then reloaded.
    await history.send('Page.resetNavigationHistory')
    await open(link)
    await assertHome('signed in')
    await screenshot('login-link-full')
    await page.reload()
    await waitForWebUiReady(page)
    await assertHome('reload')

    // Opened in the tab already showing a conversation: only the fragment changes, nothing reloads.
    await page.click('[data-session-id="login-link"]')
    await page.waitForFunction(() => location.hash.length > 1)
    await page.evaluate(() => { window.__sameDocument = true })
    await page.goto(link)
    await assertHome('same document')
    assert.equal(await page.evaluate(() => window.__sameDocument), true)

    // A link with another token leaves the signed-in identity as it is.
    const cookie = await page.evaluate(() => document.cookie)
    await open(fixture.origin + '/#token=another-token')
    await assertHome('another token')
    assert.equal(await page.evaluate(() => document.cookie), cookie)

    // Simple mode.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    await open(link)
    await page.waitForSelector('[data-simple-app]')
    await sleep(500)
    await assertNoToken('simple mode')
    await screenshot('login-link-simple')
    await page.goto(fixture.origin + '/#token=another-token')
    await sleep(500)
    await assertNoToken('simple mode, same document')
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
