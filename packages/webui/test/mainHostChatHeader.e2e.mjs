// Original App with an owned normal Main: the desktop Chat header's parent link opens the parent Session,
// and the Node label opens Code and terminal actions for the Session's Node and working directory.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep } from './mainHostFixture.mjs'

const shots = process.env.CHAT_HEADER_SCREENSHOT_DIR
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const SUBTITLE = id => `[data-chat-session-id="${id}"] [data-session-header-subtitle]`

async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  if (!name.includes('menu')) await page.mouse.move(640, 400)
  await sleep(250)
  await page.screenshot({ path: join(shots, name + '.png') })
}

async function openSession(page, id) {
  await page.evaluate(sessionId => window.foxwarmTest.switchToSession(sessionId), id)
  await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, SUBTITLE(id))
}

test('the Chat header links a child to its parent and offers its Node actions', async () => {
  const fixture = await createHostFixture('chat-header')
  try {
    // A configured model skips the first-run surface; no request reaches it.
    await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'header-parent' })).status, 200)
    assert.equal((await fixture.api('POST', '/api/sessions/header-parent/name', { name: 'Release coordinator' })).status, 200)
    const child = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'header-parent_child', parentSessionId: 'header-parent' })
    assert.equal(child.status, 200, JSON.stringify(child.body))
    assert.equal((await fixture.api('POST', '/api/sessions/header-parent_child/name', { name: 'Changelog draft' })).status, 200)
    const cwd = await fixture.api('POST', '/api/sessions/header-parent_child/cwd', { cwd: fixture.root })
    assert.equal(cwd.status, 200, JSON.stringify(cwd.body))

    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    await openSession(page, 'header-parent_child')

    // The parent link names the parent; the Node label names the Session's Node.
    const parentLink = `${SUBTITLE('header-parent_child')} [data-session-header-parent="header-parent"]`
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Release coordinator', {}, parentLink)
    assert.equal(await page.$eval(parentLink, element => element.tagName), 'BUTTON')
    assert.equal(await page.$eval(parentLink, element => element.getAttribute('aria-label')), 'Parent session: Release coordinator')
    const nodeLabel = `${SUBTITLE('header-parent_child')} [data-session-header-node="master"]`
    assert.equal(await page.$eval(nodeLabel, element => element.textContent), 'master')
    assert.equal(await page.$eval(SUBTITLE('header-parent_child'), element => element.textContent), `Release coordinator·session header-parent_child·master${fixture.root}`)

    // The Node label opens Code and terminal actions for the Session's Node.
    await page.click(nodeLabel)
    await page.waitForSelector('[role="menu"]')
    const items = await page.$$eval('[role="menu"] [data-context-menu-key]', elements => elements.map(element => element.dataset.contextMenuKey))
    assert.deepEqual(items, ['code', 'terminal'])
    // Both open at the Session's working directory.
    const labels = await page.$$eval('[role="menu"] [data-context-menu-key]', elements => elements.map(element => element.textContent))
    assert.deepEqual(labels, [`Open Code in ${fixture.root}`, `New terminal in ${fixture.root}`])
    assert.equal(await page.$eval(nodeLabel, element => element.getAttribute('aria-expanded')), 'true')
    await shot(page, 'child-node-menu-light')
    // A second press on the label closes the menu rather than reopening it.
    await page.click(nodeLabel)
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
    await sleep(100)
    assert.equal(await page.$('[role="menu"]'), null)
    await shot(page, 'child-light')

    // The parent link opens the parent; a top-level Session has no parent link.
    await page.click(parentLink)
    await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, SUBTITLE('header-parent'))
    assert.equal(decodeURIComponent(await page.evaluate(() => location.hash)), '#tab/chat:header-parent')
    assert.equal(await page.$(`${SUBTITLE('header-parent')} [data-session-header-parent]`), null)
    assert.ok(await page.$(`${SUBTITLE('header-parent')} [data-session-header-node="master"]`))
    await shot(page, 'top-level-light')

    if (shots) {
      await page.evaluate(selection => localStorage.setItem('foxwarm_theme_selection_v3', selection), theme('dark'))
      await page.reload({ waitUntil: 'networkidle0' })
      await openSession(page, 'header-parent')
      await shot(page, 'top-level-dark')
      await openSession(page, 'header-parent_child')
      await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Release coordinator', {}, parentLink)
      await shot(page, 'child-dark')
      await page.setViewport({ width: 900, height: 700 })
      await shot(page, 'child-dark-narrow')
      await page.setViewport({ width: 1280, height: 800 })
      await page.click(nodeLabel)
      await page.waitForSelector('[role="menu"]')
      await shot(page, 'child-node-menu-dark')
      await page.keyboard.press('Escape')
      await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
      await page.reload({ waitUntil: 'networkidle0' })
      await openSession(page, 'header-parent_child')
      await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Release coordinator', {}, parentLink)
      await shot(page, 'child-dark-zh')
    }
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
