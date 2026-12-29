// Original App with an owned normal Main: the desktop Chat header's parent link opens the parent Session,
// the Node label opens Code and terminal actions for the Session's Node and working directory, and the
// Session options menu opens Search.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const SUBTITLE = id => `[data-chat-session-id="${id}"] [data-session-header-subtitle]`

async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  if (!name.includes('menu')) await page.mouse.move(640, 400)
  await sleep(250)
  await page.screenshot({ path: join(shots, name + '.png') })
}

const MODELS = JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } })

async function createFamily(fixture) {
  assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'header-parent' })).status, 200)
  assert.equal((await fixture.api('POST', '/api/sessions/header-parent/name', { name: 'Release coordinator' })).status, 200)
  const child = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'header-parent_child', parentSessionId: 'header-parent' })
  assert.equal(child.status, 200, JSON.stringify(child.body))
  assert.equal((await fixture.api('POST', '/api/sessions/header-parent_child/name', { name: 'Changelog draft' })).status, 200)
}

async function openSession(page, id) {
  await page.evaluate(sessionId => window.foxwarmTest.switchToSession(sessionId), id)
  await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, SUBTITLE(id))
}

test('compaction prewarm follows the Session across switches and warns only for inline compaction', async () => {
  const fixture = await createHostFixture('session-prewarm')
  try {
    const config = JSON.parse(MODELS)
    config.providers.local.models = [{ id: 'wire', asyncCompact: false }, { id: 'background', asyncCompact: true }]
    await writeFile(fixture.modelPath, JSON.stringify(config))
    await fixture.start()
    await createFamily(fixture)
    const page = await fixture.openApp()
    const menu = '[data-session-ui-settings-menu]'
    const choice = value => `${menu} [data-compact-prewarm="${value}"]`
    const open = async (id, selected, label = 'Open session options') => {
      await page.evaluate(sessionId => window.foxwarmTest.switchToSession(sessionId), id)
      const trigger = `[data-chat-session-id="${id}"] button[aria-label="${label}"]`
      await page.waitForSelector(trigger, { visible: true })
      await page.click(trigger)
      await page.waitForSelector(`${menu} [data-session-ui-advanced] summary`, { visible: true })
      await page.click(`${menu} [data-session-ui-advanced] summary`)
      await page.waitForSelector(`${choice(selected)}[aria-pressed="true"]`, { visible: true })
    }
    const change = async (mode, warning) => {
      await page.click(choice(mode))
      await page.waitForSelector(`${choice(mode)}[aria-pressed="true"]`)
      assert.equal(!!await page.$(`${menu} [data-prewarm-warning]`), warning)
    }
    await page.setViewport({ width: 1440, height: 900 })
    await open('header-parent', 'default')
    await change('busy', true)
    await shot(page, 'prewarm-menu-en-light')
    await page.keyboard.press('Escape')
    await open('header-parent_child', 'default')
    await change('off', false)
    await page.keyboard.press('Escape')
    await open('header-parent', 'busy')
    await change('always', true)
    const changed = await fixture.api('POST', '/api/sessions/header-parent/model', { model: 'local/background' })
    assert.equal(changed.body.compactPrewarm, 'always')
    await page.waitForSelector(`${menu} [data-prewarm-warning]`, { hidden: true })
    await change('busy', false)
    await page.evaluate(selection => {
      localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
      localStorage.setItem('foxwarm_theme_selection_v3', selection)
    }, theme('dark'))
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForFunction(() => !!window.foxwarmTest?.switchToSession)
    await open('header-parent_child', 'off', '打开会话选项')
    await change('always', true)
    await page.$eval(`${menu} [data-session-prewarm]`, element => element.scrollIntoView({ block: 'center' }))
    await shot(page, 'prewarm-menu-zh-dark-phone')
    await change('default', false)
  } finally {
    await fixture.cleanup()
  }
})

test('the Chat header links a child to its parent and offers its Node actions', async () => {
  const fixture = await createHostFixture('chat-header')
  try {
    // A configured model skips the first-run surface; no request reaches it.
    await writeFile(fixture.modelPath, MODELS)
    await fixture.start()
    await createFamily(fixture)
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

    // The view switch shows the three Timeline views as icons: each is named by its label, with a
    // tooltip line on what it shows, and a press switches at once.
    const viewSwitch = '[data-chat-session-id="header-parent"] [role="group"][aria-label="Timeline view"]:has([data-timeline-view-switch])'
    const views = () => page.$$eval(`${viewSwitch} button`, elements => elements.map(element => [element.dataset.timelineViewSwitch, element.getAttribute('aria-label'), element.dataset.tooltipDetail, element.getAttribute('aria-pressed')]))
    assert.deepEqual(await views(), [
      ['conversation', 'Conversation', 'Messages, with work folded into one line', 'true'],
      ['grouped', 'Grouped', 'Tool calls grouped between messages', 'false'],
      ['detailed', 'Detailed', 'Every message and tool call', 'false'],
    ])
    await page.click(`${viewSwitch} [data-timeline-view-switch="grouped"]`)
    await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'true', {}, `${viewSwitch} [data-timeline-view-switch="grouped"]`)
    assert.deepEqual((await views()).map(view => view[3]), ['false', 'true', 'false'])
    assert.equal(await page.$('[role="menu"]'), null)
    await page.click(`${viewSwitch} [data-timeline-view-switch="conversation"]`)
    await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'true', {}, `${viewSwitch} [data-timeline-view-switch="conversation"]`)

    // In a Chat narrower than 640px the header drops the switch and the Session options panel shows the
    // views instead. Resizing moves the entry at once, with the panel still open.
    const menuViews = '[data-session-ui-settings-menu] [data-session-ui-timeline-view]'
    const visible = selector => page.$eval(selector, element => element.checkVisibility())
    await page.click('[data-chat-session-id="header-parent"] button[aria-label="Open session options"]')
    await page.waitForSelector('[data-session-ui-settings-menu]', { visible: true })
    assert.deepEqual([await visible(viewSwitch), await visible(menuViews)], [true, false])
    await page.setViewport({ width: 800, height: 700 })
    await page.waitForFunction(selector => !document.querySelector(selector).checkVisibility(), {}, viewSwitch)
    assert.equal(await visible(menuViews), true)
    assert.equal(await page.$eval(`${menuViews} [role="group"]`, element => element.getAttribute('aria-label')), 'Timeline view')
    await page.click(`${menuViews} [data-timeline-view="grouped"]`)
    await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'true', {}, `${menuViews} [data-timeline-view="grouped"]`)
    await page.setViewport({ width: 1280, height: 800 })
    await page.waitForFunction(selector => document.querySelector(selector).checkVisibility(), {}, viewSwitch)
    assert.deepEqual([await visible(menuViews), await visible('[data-session-ui-settings-menu]')], [false, true])
    assert.deepEqual((await views()).map(view => view[3]), ['false', 'true', 'false'])
    await page.keyboard.press('Escape')
    await page.click(`${viewSwitch} [data-timeline-view-switch="conversation"]`)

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

test('the header follows Node changes after load, works from the keyboard and in the leaf and popup Chats', async () => {
  const fixture = await createHostFixture('chat-header-nodes')
  const node = 'workspace-linux-code-integration'
  let client
  try {
    await writeFile(fixture.modelPath, MODELS)
    await fixture.start()
    await createFamily(fixture)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    await openSession(page, 'header-parent_child')
    const parentLink = `${SUBTITLE('header-parent_child')} [data-session-header-parent="header-parent"]`
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Release coordinator', {}, parentLink)

    // Keyboard: Enter and ArrowDown open the menu with focus on its first item; Escape returns focus.
    const masterLabel = `${SUBTITLE('header-parent_child')} [data-session-header-node="master"]`
    const menuFocused = () => page.waitForFunction(() => !!document.activeElement?.closest('[role="menu"]'))
    await page.focus(masterLabel)
    await page.keyboard.press('Enter')
    await menuFocused()
    await page.keyboard.press('Escape')
    await page.waitForFunction(selector => !document.querySelector('[role="menu"]') && document.activeElement === document.querySelector(selector), {}, masterLabel)
    await page.keyboard.press('ArrowDown')
    await menuFocused()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

    // The Code leaf Chat sends its parent link to the host as an open-session request.
    await page.evaluate(() => {
      window.__embedMessages = []
      window.addEventListener('message', event => { if (event.data?.channel === 'foxwarm-webui-embed') window.__embedMessages.push(event.data) })
      const frame = document.createElement('iframe')
      frame.id = 'leaf-chat'
      frame.src = '/?foxwarmEmbed=chat&foxwarmEmbedNonce=header-leaf-nonce-0001&sessionId=header-parent_child'
      frame.style.cssText = 'position:fixed;left:0;top:0;width:1000px;height:700px;z-index:9999;background:white'
      document.body.append(frame)
    })
    const leaf = await until(() => page.frames().find(frame => new URL(frame.url() || 'about:blank').searchParams.get('foxwarmEmbed') === 'chat'), 'leaf Chat frame')
    await leaf.waitForSelector('[data-session-header-parent="header-parent"]', { timeout: 20000 })
    await leaf.click('[data-session-header-parent="header-parent"]')
    await page.waitForFunction(() => window.__embedMessages.some(message => message.type === 'open-session' && message.sessionId === 'header-parent' && message.nonce === 'header-leaf-nonce-0001'))
    await page.evaluate(() => document.getElementById('leaf-chat').remove())

    // The popup Chat navigates its own window to the parent.
    const popup = await page.browser().newPage()
    await popup.setViewport({ width: 1100, height: 760 })
    await popup.goto(`${fixture.origin}/?foxwarmPopup=chat&foxwarmPopupVersion=1&sessionId=header-parent_child`, { waitUntil: 'networkidle0' })
    await popup.waitForSelector('[data-session-header-parent="header-parent"]', { timeout: 20000 })
    await popup.click('[data-session-header-parent="header-parent"]')
    await popup.waitForFunction(() => new URL(location.href).searchParams.get('sessionId') === 'header-parent')
    await popup.close()

    // A Node that connects after the page loaded: the menu reloads the directory when it opens.
    const home = join(fixture.root, 'late-node')
    await mkdir(join(home, 'agents'), { recursive: true })
    const credentials = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: node })).body
    client = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', fixture.origin, '--id', node, '--auth-token', credentials.authToken, '--credentials-file', join(home, 'credentials.json'), '--no-local-trigger'], { cwd: home, stdio: 'ignore', env: { ...process.env, FOXWARM_AGENTS_DIR: join(home, 'agents') } })
    const listed = async () => (await fixture.api('GET', '/api/nodes')).body.nodes?.find(value => value.id === node)
    const online = await until(async () => { const value = await listed(); return value?.online && value }, 'CLI Node online', 30000)
    // Management reads the new directory before any launcher or Chat has refreshed it.
    await page.evaluate(() => { location.hash = '#nodes' })
    await page.waitForSelector(`[data-system-node-id="${node}"]`, { visible: true })
    const footerNodes = '[data-workbench-status-bar] button[aria-label^="Nodes:"]'
    assert.equal(await page.$eval(footerNodes, button => button.lastElementChild.textContent), '2/2')
    await openSession(page, 'header-parent_child')
    const switched = await fixture.api('POST', '/api/sessions/header-parent_child/node', { nodeId: node })
    assert.equal(switched.status, 200, JSON.stringify(switched.body))
    const nodeLabel = `${SUBTITLE('header-parent_child')} [data-session-header-node="${node}"]`
    await page.waitForSelector(nodeLabel)
    const item = key => `[role="menu"] [data-context-menu-key="${key}"]`
    const enabled = key => page.$eval(item(key), element => !element.disabled)
    await page.click(nodeLabel)
    await page.waitForFunction(selector => !document.querySelector(selector)?.disabled, {}, item('code'))
    assert.equal(await enabled('terminal'), Number(online.services?.['vscode-pty'] || 0) > 0, 'Terminal follows the Node\'s advertised service')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

    // At a narrow desktop width a long Node name gives way before the parent and the Session ID.
    await page.setViewport({ width: 800, height: 700 })
    await page.waitForFunction(selector => document.querySelector(selector)?.checkVisibility(), {}, nodeLabel)
    const widths = await page.$eval(SUBTITLE('header-parent_child'), element => ({
      parent: element.querySelector('[data-session-header-parent]').getBoundingClientRect().width,
      id: [...element.children].find(child => child.textContent.startsWith('session ')).getBoundingClientRect().width,
      node: element.querySelector('[data-session-header-node]').getBoundingClientRect().width,
    }))
    assert.ok(widths.parent >= 40 && widths.id >= 40 && widths.node >= 30, JSON.stringify(widths))
    await page.setViewport({ width: 1280, height: 800 })

    // The Node goes offline: reopening the menu shows both actions unavailable.
    client.kill('SIGTERM')
    await once(client, 'exit')
    client = null
    await until(async () => !(await listed())?.online, 'CLI Node offline', 30000)
    await page.click(nodeLabel)
    await page.waitForFunction(selector => document.querySelector(selector)?.disabled, {}, item('code'))
    assert.equal(await enabled('terminal'), false)
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    if (client) { client.kill('SIGKILL'); await once(client, 'exit').catch(() => {}) }
    await fixture.cleanup()
  }
})

test('Find opens from the Session options menu with focus in Search, and Ctrl+F still opens it', async () => {
  const fixture = await createHostFixture('chat-header-find')
  try {
    await writeFile(fixture.modelPath, MODELS)
    await fixture.start()
    await createFamily(fixture)
    const page = await fixture.openApp()
    const chat = '[data-chat-session-id="header-parent"]'
    const menu = '[data-session-ui-settings-menu]'
    const trigger = `${chat} button[aria-expanded]:is([aria-label="Open session options"], [aria-label="打开会话选项"])`
    const input = `${chat} [data-chat-search] input`
    const focused = (target, selector) => target.waitForFunction(value => document.activeElement?.matches(value), {}, selector)
    // Search is open with focus in its input, the menu is gone, and focus doesn't move back.
    const searching = async target => {
      await focused(target, input)
      await sleep(150)
      assert.deepEqual(await target.evaluate((menu, input) => [!!document.querySelector(menu), !!document.activeElement?.matches(input)], menu, input), [false, true])
    }
    const openMenu = async target => {
      await target.waitForSelector(trigger, { visible: true })
      await target.click(trigger)
      await target.waitForSelector(`${menu} [data-session-action="find"]`, { visible: true })
    }
    const find = async target => {
      await openMenu(target)
      await target.click(`${menu} [data-session-action="find"]`)
      await searching(target)
    }
    const ctrlF = async () => { await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control') }
    const closed = () => page.waitForFunction(selector => !document.querySelector(selector), {}, `${chat} [data-chat-search]`)

    // The header has no Find button at either width; the menu row names the shortcut.
    for (const viewport of [{ width: 1280, height: 800 }, { width: 800, height: 700 }]) {
      await page.setViewport(viewport)
      await openSession(page, 'header-parent')
      assert.deepEqual(await page.$$eval(`${chat} button`, buttons => buttons.filter(button => /find/i.test(button.textContent + button.ariaLabel)).length), 0)
      await openMenu(page)
      assert.equal(await page.$eval(`${menu} [data-session-action="find"] kbd`, element => element.textContent), 'Ctrl+F')
      await page.click(`${menu} [data-session-action="find"]`)
      await searching(page)
      // The menu row is gone, so closing Search returns focus to the menu's button.
      await page.keyboard.press('Escape')
      await closed()
      await focused(page, trigger)
      assert.equal(await page.$eval(trigger, element => element.ariaExpanded), 'false')
    }

    // From the keyboard: open the menu, move to Find and choose it.
    await page.keyboard.press('Enter')
    await page.waitForSelector(`${menu} [data-session-action="find"]`, { visible: true })
    await page.keyboard.press('Tab')
    await focused(page, '[data-session-action="find"]')
    await page.keyboard.press('Enter')
    await searching(page)
    await page.click(`${chat} [data-chat-search] button[aria-label="Close search"]`)
    await closed()
    await focused(page, trigger)

    // Ctrl+F takes text selected in the conversation, and closing leaves the menu's button alone.
    const text = 'Check the changelog first.'
    assert.equal((await fixture.api('POST', '/api/sessions/header-parent/message', { text })).status, 202)
    const selected = await until(() => page.evaluate((selector, text) => {
      const timeline = document.querySelector(selector)
      const walker = timeline && document.createTreeWalker(timeline, NodeFilter.SHOW_TEXT)
      while (walker?.nextNode()) if (walker.currentNode.data.trim() === text) {
        document.activeElement.blur()
        getSelection().selectAllChildren(walker.currentNode.parentElement)
        return getSelection().toString().trim()
      }
      return null
    }, `${chat} [data-chat-timeline="committed"]`, text), 'the sent message')
    assert.equal(selected, text)
    await ctrlF()
    await searching(page)
    assert.equal(await page.$eval(input, element => element.value.trim()), text)
    await page.keyboard.press('Escape')
    await closed()
    assert.equal(await page.evaluate(selector => document.activeElement.matches(selector), trigger), false)
    // With Search already open, Find in the menu focuses it again.
    await ctrlF()
    await searching(page)
    await find(page)
    await page.keyboard.press('Escape')
    await closed()

    // The popup and the embedded Chat have the same row.
    const popup = await page.browser().newPage()
    await popup.setViewport({ width: 1000, height: 760 })
    await popup.goto(`${fixture.origin}/?foxwarmPopup=chat&foxwarmPopupVersion=1&sessionId=header-parent`, { waitUntil: 'networkidle0' })
    await find(popup)
    await shot(popup, 'find-popup')
    await popup.close()
    await page.bringToFront()
    await page.evaluate(() => {
      const frame = document.createElement('iframe')
      frame.id = 'find-leaf'
      frame.src = '/?foxwarmEmbed=chat&foxwarmEmbedNonce=header-find-nonce-0001&sessionId=header-parent'
      frame.style.cssText = 'position:fixed;left:0;top:0;width:790px;height:700px;z-index:9999;background:white'
      document.body.append(frame)
    })
    const leaf = await until(() => page.frames().find(frame => new URL(frame.url() || 'about:blank').searchParams.get('foxwarmEmbed') === 'chat'), 'leaf Chat frame')
    await find(leaf)
    await page.evaluate(() => document.getElementById('find-leaf').remove())

    if (shots) for (const locale of ['en', 'zh-CN']) for (const mode of ['light', 'dark']) for (const [name, viewport] of [['wide', { width: 1280, height: 800 }], ['narrow', { width: 800, height: 700 }]]) {
      await page.setViewport(viewport)
      await page.evaluate((locale, selection) => {
        localStorage.setItem('foxwarm_locale_v1', locale)
        localStorage.setItem('foxwarm_theme_selection_v3', selection)
      }, locale, theme(mode))
      await page.reload({ waitUntil: 'networkidle0' })
      await openSession(page, 'header-parent')
      await shot(page, `find-header-${name}-${mode}-${locale}`)
      await openMenu(page)
      await shot(page, `find-menu-${name}-${mode}-${locale}`)
      await page.click(`${menu} [data-session-action="find"]`)
      await searching(page)
      if (mode === 'dark') await shot(page, `find-open-${name}-${locale}`)
    }

    // On a phone the sheet has the same row, without a shortcut.
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'en'))
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForFunction(() => !!window.foxwarmTest?.switchToSession)
    await page.evaluate(() => window.foxwarmTest.switchToSession('header-parent'))
    await openMenu(page)
    assert.equal(await page.$(`${menu} [data-session-action="find"] kbd`), null)
    await shot(page, 'find-menu-phone')
    await page.click(`${menu} [data-session-action="find"]`)
    await searching(page)
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('the Session options panel scrolls inside a Chat shortened by the terminal panel', async () => {
  const fixture = await createHostFixture('chat-header-menu-room')
  try {
    await writeFile(fixture.modelPath, MODELS)
    await fixture.start()
    await createFamily(fixture)
    const page = await fixture.openApp()
    // A narrow Chat (the timeline view row is in the panel) above the terminal panel.
    await page.setViewport({ width: 800, height: 600 })
    await openSession(page, 'header-parent')
    const chat = '.foxwarm-chat-root[data-chat-session-id="header-parent"]'
    const chatBottom = () => page.$eval(chat, element => element.getBoundingClientRect().bottom)
    const fullBottom = await chatBottom()
    await page.click('[data-workbench-status-bar] [data-status-terminal-panel]')
    await page.waitForFunction((selector, before) => document.querySelector(selector).getBoundingClientRect().bottom < before - 100, {}, chat, fullBottom)
    await sleep(300)
    await page.click(`${chat} button[aria-label="Open session options"]`)
    const menu = '[data-session-ui-settings-menu]'
    await page.waitForSelector(`${menu} [data-session-ui-timeline-view]`, { visible: true })
    await page.waitForFunction(selector => getComputedStyle(document.querySelector(selector)).visibility === 'visible', {}, menu)
    // The panel ends above the Chat's bottom edge and scrolls the rest.
    const geometry = await page.$eval(menu, (element, selector) => ({ bottom: element.getBoundingClientRect().bottom, chatBottom: document.querySelector(selector).getBoundingClientRect().bottom, overflow: element.scrollHeight - element.clientHeight }), chat)
    assert.ok(geometry.bottom <= geometry.chatBottom, JSON.stringify(geometry))
    assert.ok(geometry.overflow > 0, JSON.stringify(geometry))
    // Scrolled to the end, its last row is the element at its own center, and a press there reaches it.
    await page.$eval(menu, element => { element.scrollTop = element.scrollHeight })
    await sleep(100)
    const point = await page.$eval(`${menu} [data-session-ui-advanced] summary`, element => { const rect = element.getBoundingClientRect(); return { x: rect.left + Math.min(40, rect.width / 2), y: rect.top + rect.height / 2 } })
    assert.equal(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('[data-session-ui-advanced] summary'), point), true, JSON.stringify(point))
    await page.mouse.click(point.x, point.y)
    await page.waitForFunction(selector => document.querySelector(selector)?.open, {}, `${menu} [data-session-ui-advanced]`)
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
