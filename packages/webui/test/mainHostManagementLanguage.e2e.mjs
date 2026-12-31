// Management pages, workbench surfaces and first run in English and Chinese, on a desktop and a
// phone viewport. Expected text comes from the catalogs; server-produced text stays as received.
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { catalog } from './i18nCatalog.mjs'
import { createHostFixture } from './mainHostFixture.mjs'
import { shot } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const viewports = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
}

test('MCP, Tool authorization, Secrets and Logs follow the chosen language', async () => {
  const host = await createHostFixture('management-language')
  try {
    const now = Date.now()
    await writeFile(join(host.data, 'state/secret-exposures.json'), JSON.stringify({ version: 1, labels: {
      'deploy-token': { count: 2, firstSeenAt: now - 1000, lastSeenAt: now, lastSource: 'input', lastSessionId: 'main' },
    } }))
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const added = await host.api('PUT', '/api/setup/mcp/docs-search', { server: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp', enable: true }, revision: 'absent' })
    assert.equal(added.status, 200, JSON.stringify(added.body))
    // A refused connection leaves a failed observation with the server's own reason.
    await host.api('POST', '/api/setup/mcp/docs-search/check', {})
    const secret = await host.api('PUT', '/api/setup/secrets/deploy-token', { value: 'synthetic-deploy-token-0123456789', description: 'CI deploy token' })
    assert.equal(secret.status, 200, JSON.stringify(secret.body))

    const page = await host.openApp()
    page.setDefaultTimeout(15_000)
    const open = async section => {
      await page.evaluate(target => { location.hash = `tab/manage:${target}` }, section)
      await page.waitForSelector(`[data-management-section-content="${section}"]`, { visible: true })
    }
    const textOf = selector => page.$eval(selector, node => node.textContent.trim())

    for (const locale of ['en', 'zh-CN']) {
      await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
      const mcp = await catalog('mcp', locale)
      const authorization = await catalog('toolAuthorization', locale)
      const secrets = await catalog('secrets', locale)
      const logs = await catalog('logs', locale)
      for (const [device, viewport] of Object.entries(viewports)) {
        await page.setViewport(viewport)
        await page.reload({ waitUntil: 'domcontentloaded' })
        await waitForWebUiReady(page)
        await page.waitForFunction(value => document.documentElement.lang === value, {}, locale)
        const capture = (step, caption) => shot(page, { journey: 'J10', step, caption, name: `${step}-${locale}-${device}` })

        await open('mcp')
        await page.waitForSelector('[data-mcp-status="failing"]')
        assert.equal(await textOf('[data-mcp-check-all]'), mcp.text('mcp.checkAll'))
        assert.equal(await textOf('[data-mcp-add]'), mcp.text('mcp.add'))
        // The whole status line is one localized sentence around the server's reason.
        assert.match(await textOf('[data-mcp-status="failing"]'), mcp.pattern('mcp.status.failed'))
        assert.equal(await page.$('[data-setup-mcp] h2'), null, 'the page header already names the section')
        await capture('mcp', 'MCP servers with a failed connection')

        await open('authorization')
        await page.waitForSelector('[data-authorization-absent]')
        assert.equal(await textOf('[data-authorization-absent]'), authorization.text('toolAuthorization.absent'))
        await page.waitForFunction(text => document.querySelector('#setup-panel-authorization .cm-content')?.textContent.includes(text), {}, authorization.text('toolAuthorization.examples.start'))
        assert.equal(await page.$('[data-management-section-content="authorization"] h2'), null)
        await capture('authorization', 'Tool authorization without a policy')

        await open('secrets')
        await page.waitForSelector('[data-secret="deploy-token"]')
        assert.equal(await textOf('[data-secret="deploy-token"] [data-secret-action="replace"]'), secrets.text('secrets.replaceValue'))
        assert.match(await page.$eval('[data-secret="deploy-token"]', node => node.innerText), new RegExp(secrets.text('secrets.notUsed')))
        assert.deepEqual(await page.$$eval('[data-setup-secrets] h2', nodes => nodes.map(node => node.textContent)), [secrets.text('secrets.exposures.title')])
        const detection = await textOf('[data-secret-exposure="deploy-token"] p')
        const latest = secrets.text('secrets.exposures.inSession', { session: 'main', source: secrets.text('secrets.source.input') })
        assert.ok(detection.includes(secrets.text('secrets.exposures.times', { count: 2 })))
        assert.ok(detection.includes(latest))
        assert.equal(await textOf('[data-management-actions] [data-secret-add]'), secrets.text('secrets.add.title'))
        await capture('secrets', 'Saved secrets')
        await page.click('[data-management-actions] [data-secret-add]')
        await page.waitForSelector('dialog[data-secret-add-dialog][open] #setup-secret-name', { visible: true })
        assert.equal(await page.$eval('dialog[data-secret-add-dialog] h2', node => node.textContent), secrets.text('secrets.add.title'))
        await page.keyboard.press('Escape')
        await page.waitForSelector('dialog[data-secret-add-dialog]', { hidden: true })

        await open('logs')
        await page.waitForSelector('[data-logs-line-count]')
        const toolbar = await page.$$eval('[data-logs-toolbar] button', nodes => nodes.map(node => node.textContent.trim()))
        assert.deepEqual(toolbar, ['logs.older', 'logs.newer', 'logs.latest', 'logs.jump'].map(key => logs.text(key)))
        await capture('logs', 'Logs toolbar')
      }
    }
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
  }
})

const WORKBENCH_STATE = 'foxwarm_workbench_state_v4'
const layoutWith = tabsById => {
  const root = { id: 'pane-language', kind: 'pane', tabIds: Object.keys(tabsById), activeTabId: Object.keys(tabsById)[0] ?? null, collapsed: false }
  return JSON.stringify({ state: { version: 4, tabsById, root, focusedPaneId: root.id, recentPaneIds: [root.id] }, version: 1 })
}

test('terminal, empty workbench, theme preview and New session follow the chosen language', async () => {
  const host = await createHostFixture('workbench-language')
  try {
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await host.openApp()
    page.setDefaultTimeout(20_000)
    const textOf = selector => page.$eval(selector, node => node.textContent.trim())
    const restart = async (locale, layout, hash = '') => {
      // Leave the app first: an open WebUI saves its own layout as it unloads.
      await page.goto(host.origin + '/favicon.svg', { waitUntil: 'domcontentloaded' })
      await page.evaluate((value, key, state) => {
        localStorage.setItem('foxwarm_locale_v1', value)
        if (state) localStorage.setItem(key, state)
      }, locale, WORKBENCH_STATE, layout ?? null)
      await page.goto(host.origin + '/' + hash, { waitUntil: 'domcontentloaded' })
      await waitForWebUiReady(page)
      await page.waitForFunction(value => document.documentElement.lang === value, {}, locale)
    }

    for (const locale of ['en', 'zh-CN']) {
      const terminal = await catalog('terminal', locale)
      const nodes = await catalog('nodes', locale)
      const workbench = await catalog('workbench', locale)
      const appearance = await catalog('appearance', locale)
      const management = await catalog('management', locale)
      const sidebar = await catalog('sidebar', locale)
      const agentCreation = await catalog('agentCreation', locale)
      for (const [device, viewport] of Object.entries(viewports)) {
        await page.setViewport(viewport)
        const capture = (journey, step, caption) => shot(page, { journey, step, caption, name: `${step}-${locale}-${device}` })

        // The terminal header: a status word, the Node and the process, localized controls.
        await restart(locale, layoutWith({ 'terminal:language': { id: 'terminal:language', type: 'terminal', nodeId: 'master', cwd: '/', title: '/' } }), '#tab/terminal:language')
        await page.waitForSelector('[data-terminal-status="ready"]')
        assert.equal(await textOf('[data-terminal-status]'), terminal.text('terminal.status.ready'))
        assert.equal(await textOf('[data-terminal-node="master"]'), terminal.text('terminal.node', { node: 'master' }))
        assert.equal(await page.$eval('[data-terminal-kill]', node => node.getAttribute('aria-label')), nodes.text('nodes.terminals.kill'))
        await capture('J14', 'terminal', 'Terminal header')

        if (device === 'desktop') {
          // A pane without tabs.
          await restart(locale, layoutWith({}))
          await page.waitForSelector('[data-empty-pane-new-session]')
          assert.equal(await textOf('[data-empty-pane-new-session]'), workbench.text('workbench.empty.newSession'))
          await capture('J16', 'empty-workbench', 'A pane without tabs')

          await page.click(`button[aria-haspopup="dialog"]:is([aria-label="${sidebar.text('sidebar.newSession')}"], [aria-label="${sidebar.text('sidebar.newSessionOptions')}"])`)
          await page.waitForSelector('#creation-dialog-title')
          assert.equal(await textOf('#creation-dialog-title'), agentCreation.text('agentCreation.title.session'))
          await capture('J03', 'new-session', 'New session dialog')
          await page.keyboard.press('Escape')

          await page.evaluate(() => { location.hash = 'tab/manage:appearance' })
          await page.waitForSelector('[data-management-column-title]')
          assert.equal(await textOf('[data-management-column-title]'), management.text('management.columnTitle'))
          const titleLines = await page.$eval('[data-management-column-title]', node => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)))
          assert.equal(titleLines, 1, 'the column title fits one line')
        } else {
          await page.evaluate(() => { location.hash = 'tab/manage:appearance' })
        }

        // The theme preview's sample workbench and its parallel footer actions.
        await page.waitForSelector('[data-theme-preview]')
        await page.click('[data-theme-preview]')
        await page.waitForSelector('[data-theme-preview-dialog] [data-theme-workbench-preview]')
        assert.equal(await page.$eval('[data-theme-workbench-preview]', node => node.getAttribute('aria-label')), appearance.text('appearance.sample.label'))
        assert.match(await page.$eval('[data-theme-workbench-preview]', node => node.textContent), new RegExp(appearance.text('appearance.sample.composer')))
        await capture('J10', 'theme-preview', 'Theme preview')
        await page.keyboard.press('Escape')
      }
    }
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
  }
})

// The browser build carries the optional Code assets. A Main without them runs from a view of
// that build: files are hard links, so the runtime resolves its own base directory to the view,
// directories are symbolic links, and packages/vscode-web/assets is left out.
async function buildWithoutCode() {
  const build = resolve('dotnet/Foxwarm/bin/Debug/net10.0')
  const view = await mkdtemp(join(dirname(build), 'without-code-'))
  const mirror = async (source, target, skip) => {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const from = join(source, entry.name), to = join(target, entry.name)
      if (skip.includes(from)) continue
      if (entry.isDirectory() && [join(build, 'packages'), join(build, 'packages/vscode-web')].includes(from)) {
        await mkdir(to)
        await mirror(from, to, skip)
      } else if (entry.isDirectory()) await symlink(from, to)
      else await link(from, to)
    }
  }
  await mirror(build, view, [join(build, 'packages/vscode-web/assets')])
  return view
}

test('the Code placeholder follows the chosen language', async () => {
  const view = await buildWithoutCode()
  const host = await createHostFixture('code-placeholder-language', { corePath: join(view, 'Foxwarm.dll') })
  try {
    await host.start()
    const page = await host.openApp()
    page.setDefaultTimeout(20_000)
    for (const locale of ['en', 'zh-CN']) {
      for (const [device, viewport] of Object.entries(viewports)) {
        await page.setViewport(viewport)
        await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
        // Main serves this page outside the bundle; its inline script picks the language.
        const response = await page.goto(host.origin + '/vscode-web/', { waitUntil: 'domcontentloaded' })
        assert.equal(response.status(), 503)
        await page.waitForFunction(value => document.documentElement.lang === value, {}, locale)
        const heading = await page.$eval('h1', node => node.innerText.trim())
        assert.equal(heading, locale === 'zh-CN' ? 'Code 未安装' : 'Code is not installed')
        await shot(page, { journey: 'J14', step: 'code-missing', caption: 'Code is not installed', name: `code-missing-${locale}-${device}` })
      }
      // The upper of two panes on a laptop screen shows the whole card.
      await page.setViewport({ width: 900, height: 300 })
      assert.ok(await page.evaluate(() => document.querySelector('main').getBoundingClientRect().bottom <= innerHeight), 'the card fits a low pane')
      await shot(page, { journey: 'J14', step: 'code-missing', caption: 'Code is not installed, in a low pane', name: `code-missing-${locale}-low` })
    }
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
    await rm(view, { recursive: true, force: true })
  }
})

test('slash command descriptions follow the chosen language', async () => {
  const host = await createHostFixture('slash-language')
  try {
    await host.start()
    await host.save({ default: 'local/test', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/v1', models: ['test'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const commands = JSON.parse(await readFile(new URL('../src/i18n/zh-CN/commands.json', import.meta.url), 'utf8'))
    const page = await host.openApp()
    page.setDefaultTimeout(20_000)
    const root = '[data-chat-session-id="main"]'
    for (const locale of ['en', 'zh-CN']) {
      const pick = entry => locale === 'zh-CN' ? entry.zh : entry.en
      for (const [device, viewport] of Object.entries(viewports)) {
        await page.setViewport(viewport)
        await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
        await page.goto(host.origin + '/', { waitUntil: 'domcontentloaded' })
        await waitForWebUiReady(page)
        await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
        await page.waitForSelector(`${root} [contenteditable="true"]`)
        await page.click(`${root} [contenteditable="true"]`)
        // The draft of the previous pass is restored with the page.
        const clear = async () => { await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace') }
        await clear()
        // A noun's verbs, then one verb's parameters: command summaries and parameter help.
        await page.keyboard.type('/session st')
        const overlay = `${root} [data-slash-command-overlay]`
        const expected = pick(commands.commands['session status'].summary)
        await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent.includes(text), {}, overlay, expected)
        await shot(page, { journey: 'J04', step: 'slash-commands', caption: 'Slash command menu', name: `slash-${locale}-${device}` })
        await page.keyboard.type('atus ')
        await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent.includes(text), {}, overlay, pick(commands.commands['session status'].params.sessionId))
        await clear()
        await page.keyboard.type('/')
        await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent.includes(text), {}, overlay, pick(commands.help))
        await page.keyboard.press('Escape')
      }
    }
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
  }
})

test('first run follows the chosen language', async () => {
  const host = await createHostFixture('first-run-language')
  try {
    await host.start()
    const page = await host.openApp()
    for (const locale of ['en', 'zh-CN']) {
      const setup = await catalog('setup', locale)
      await page.evaluate(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
      for (const [device, viewport] of Object.entries(viewports)) {
        await page.setViewport(viewport)
        await page.goto(host.origin + '/', { waitUntil: 'domcontentloaded' })
        await waitForWebUiReady(page)
        await page.waitForSelector('#setup-first-run-title')
        assert.equal(await page.$eval('#setup-first-run-title', node => node.textContent.trim()), setup.text('setup.firstRun.title'))
        await shot(page, { journey: 'J01', step: 'first-run', caption: 'First run', name: `first-run-${locale}-${device}` })
      }
    }
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
  }
})
