// A hosted tenant's original App without master: with no Node, terminal entries say how to get
// one, and a terminal tab for master kept from an earlier layout closes without reconnecting.
// Once a sandbox-like Provider Node is granted, the same entry opens a terminal there. No request
// of the whole run targets master.
// Needs the hosted fixtures (FOXWARM_TEST_PG_PREFIX, FOXWARM_TEST_VERSITYGW), a Debug build of
// Main with the current WebUI, and Chromium. FOXWARM_SCREENSHOT_DIR keeps the screenshots.
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
testEnvironment.initializeTestEnvironment()
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { processEnvironment } from '../../../deploy/hosted/drills/env-process.mjs'
import { chooseManagementSection, codeChromeArgs, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'
import { INPUT, openPalette } from './globalSearchHelpers.mjs'
import { readSelectOptions } from './selectDriver.mjs'
import { screenshotDir } from './screenshots.mjs'

const repo = resolve(new URL('../../..', import.meta.url).pathname)
const build = join(repo, 'dotnet/Foxwarm/bin/Debug/net10.0')
const missing = !process.env.FOXWARM_TEST_PG_PREFIX || !process.env.FOXWARM_TEST_VERSITYGW ? 'Needs FOXWARM_TEST_PG_PREFIX and FOXWARM_TEST_VERSITYGW.' : false
// CI sets FOXWARM_HOSTED_TERMINAL_E2E_REQUIRED where the fixtures are provisioned: missing ones fail there.
if (missing && process.env.FOXWARM_HOSTED_TERMINAL_E2E_REQUIRED) throw new Error(missing)
const shots = screenshotDir(import.meta.url)
const workbench = { en: await catalog('workbench'), 'zh-CN': await catalog('workbench', 'zh-CN') }
const sidebar = { en: await catalog('sidebar'), 'zh-CN': await catalog('sidebar', 'zh-CN') }
const system = { en: await catalog('system'), 'zh-CN': await catalog('system', 'zh-CN') }
const agentCreation = { en: await catalog('agentCreation'), 'zh-CN': await catalog('agentCreation', 'zh-CN') }
const node = 'sandbox/svc'
const WORKBENCH_STATE = 'foxwarm_workbench_state_v4'

/** Whether a browser request names master as a terminal or Code target, by name or by default. */
function targetsMaster(request, oldTerminalId) {
  const url = new URL(request.url())
  if (url.searchParams.get('nodeId') === 'master') return true
  if (url.pathname.endsWith('/api/terminals') && request.method() === 'POST') {
    const body = JSON.parse(request.postData() || '{}')
    return !body.nodeId || body.nodeId === 'master'
  }
  return url.pathname.endsWith('/api/terminals/' + encodeURIComponent(oldTerminalId))
}

test('hosted terminal entries without a Node, then with a sandbox Node, never target master', { skip: missing, timeout: 300_000 }, async () => {
  const root = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'fw-hosted-terminal-'))
  await mkdir(join(root, 'provider'), { recursive: true })
  const provider = {
    type: 'executable', command: 'python3', tenancy: 'per-tenant', timeoutSeconds: 10,
    args: [join(repo, 'dotnet/Foxwarm.Tests/Tools/Fixtures/node-provider-services.py'), join(root, 'provider'), 'per-tenant'],
  }
  const env = await processEnvironment({ binary: join(build, 'Foxwarm'), deploymentExtra: 'nodeProviders:\n  sandbox: ' + JSON.stringify(provider) })
  let browser
  try {
    await env.setup()
    // A freshly approved tenant: the deployment has a sandbox Provider, but the tenant has no grant yet.
    await env.sql(`WITH t AS (INSERT INTO tenants(name,limits) VALUES ('${env.tenant}', '{"requestBurst":60}') RETURNING tenant_id)
      INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
      INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.1','primary' FROM tenants WHERE name='${env.tenant}';
      INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.11','custom' FROM tenants WHERE name='${env.tenant}'`)
    await env.start('r1')
    const origin = env.replicaUrl('r1')
    await until(async () => {
      if (!env.running('r1')) throw new Error(`Replica exited during activation: ${env.logs('r1')}`)
      return (await fetch(origin + '/api/sessions').catch(() => null))?.status === 401
    }, 'the tenant activates', 60_000)
    const token = (await env.token()).stdout.trim()
    const api = async (method, path, body) => {
      const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, body: await response.json().catch(() => ({})) }
    }
    assert.deepEqual((await api('GET', '/api/nodes')).body.nodes, [])
    const models = JSON.stringify({ default: 'mock/wire', providers: { mock: { providerType: 'openai-responses', apiKey: 'synthetic', baseUrl: env.modelBaseUrl, models: ['wire'] } } }, null, 2) + '\n'
    assert.equal((await api('POST', '/api/setup/models', { yaml: models })).status, 200)

    browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', ...codeChromeArgs], userDataDir: join(root, 'browser') })
    const page = await browser.newPage(); await page.setViewport({ width: 1280, height: 800 })
    const errors = []; page.on('pageerror', error => errors.push(error.message))
    const oldTerminalId = 'old-master-terminal'
    const masterRequests = []
    page.on('request', request => { if (targetsMaster(request, oldTerminalId)) masterRequests.push(request.method() + ' ' + request.url()) })
    const shot = async (name, clip) => {
      if (shots) await page.screenshot({ path: join(shots, name), captureBeyondViewport: false, ...(clip ? { clip } : {}) })
    }

    await page.goto(origin, { waitUntil: 'networkidle0' })
    await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page)
    await page.waitForSelector('[data-mode-choice]')
    await page.click('[data-mode-option="full"]')
    await page.click('[data-mode-choice-continue]')
    await page.waitForSelector('[data-mode-choice]', { hidden: true })
    // The full-mode choice creates the default Session with the hosted welcome, which names no
    // computer Foxwarm is installed on.
    const welcome = (await readFile(join(repo, 'templates/main/welcome/hosted-en.md'), 'utf8')).trim()
    const history = await until(async () => (await api('GET', '/api/sessions/main/history')).body.messages, 'the default Session', 10_000)
    assert.equal(history.filter(row => row.role === 'model').at(-1)?.parts?.[0]?.text, welcome)

    // Even a Session with no Node is searchable. The live topology, like the
    // directory, must have no master target for that Session.
    await openPalette(page)
    await page.type(INPUT, 'main')
    await page.waitForSelector('[data-global-search-row="session"][data-session-id="main"]')
    await page.keyboard.press('Escape')
    await page.waitForSelector(INPUT, { hidden: true })
    await page.click('[data-status-running]')
    await page.waitForSelector('[data-system-overview][data-overview-ready]')
    assert.equal(await page.$('[data-ov-target="node:master"]'), null)
    assert.doesNotMatch(await page.$$eval('[data-ov-target^="node:"], [data-ov-idle="node"]', nodes => nodes.map(node => node.textContent).join(' ')), /master/i)

    // The reported state: terminal tabs for master kept from an earlier layout, one still creating
    // its terminal and one attached to a master terminal by ID, from a layout that named no Node.
    await page.evaluate((key, terminalId) => {
      const tabsById = {
        'terminal-draft:old': { id: 'terminal-draft:old', type: 'terminal', nodeId: 'master', cwd: '/', createMode: 'new', title: '/' },
        ['terminal:' + terminalId]: { id: 'terminal:' + terminalId, type: 'terminal', terminalId, cwd: '/', title: '/' },
      }
      const root = { id: 'pane-old', kind: 'pane', tabIds: Object.keys(tabsById), activeTabId: 'terminal-draft:old', collapsed: false }
      localStorage.setItem(key, JSON.stringify({ state: { version: 4, tabsById, root, focusedPaneId: root.id, recentPaneIds: [root.id] }, version: 1 }))
    }, WORKBENCH_STATE, oldTerminalId)
    // While the Node directory fails, whether master exists is unknown: the restored tabs neither
    // close nor connect. A failing Code roots request decides nothing either way.
    let failDirectory = true
    let directoryFailures = 0
    await page.setRequestInterception(true)
    const intercept = request => {
      const path = new URL(request.url()).pathname
      if (path.endsWith('/api/vscode-web/fs/workspace-roots')) return void request.respond({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' })
      if (failDirectory && path.endsWith('/api/nodes')) { directoryFailures++; return void request.respond({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' }) }
      void request.continue()
    }
    page.on('request', intercept)
    const terminalTabsKept = () => page.evaluate(key => Object.keys(JSON.parse(localStorage.getItem(key) || '{}').state?.tabsById || {}).filter(id => id.startsWith('terminal')).length, WORKBENCH_STATE)
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await until(async () => directoryFailures >= 2, 'a retried directory failure', 15_000)
    assert.equal(await terminalTabsKept(), 2)
    failDirectory = false
    await page.waitForFunction(() => !document.querySelector('[data-tab-id^="terminal"]'))
    await until(async () => await terminalTabsKept() === 0, 'the master terminal tabs closed', 15_000)

    // The status bar's terminal panel entry explains how to get a Node instead of opening master.
    const statusTerminal = '[data-workbench-status-bar] [data-status-terminal-panel]'
    const showNotice = async () => {
      await page.click(statusTerminal)
      await page.waitForSelector('[data-workbench-status-popup] [data-status-terminal-no-node]')
    }
    await showNotice()
    assert.equal(await page.$eval('[data-status-terminal-no-node]', el => el.textContent), workbench.en.text('workbench.terminal.noNode'))
    assert.equal(await page.$('[data-tab-id^="terminal"]'), null)
    const popupClip = async () => {
      const box = await page.$eval('[data-workbench-status-popup]', el => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height } })
      const bar = await page.$eval('[data-workbench-status-bar]', el => el.getBoundingClientRect().bottom)
      return { x: 0, y: Math.max(0, box.y - 16), width: Math.min(1280, box.x + box.width + 120), height: bar - Math.max(0, box.y - 16) + 4 }
    }
    await shot('hosted-terminal-no-node-status-en.png', await popupClip())
    await page.keyboard.press('Escape')
    page.off('request', intercept)
    await page.setRequestInterception(false)

    // The Nodes menu lists no Node and says the same.
    await page.click('[data-sidebar-nav="nodes"]')
    await page.waitForSelector('[data-nodes-popover] [data-terminal-no-node]')
    assert.equal(await page.$('[data-nodes-row]'), null)
    await shot('hosted-terminal-no-node-nodes-en.png')
    await page.keyboard.press('Escape')

    // The same in Chinese.
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await showNotice()
    assert.equal(await page.$eval('[data-status-terminal-no-node]', el => el.textContent), workbench['zh-CN'].text('workbench.terminal.noNode'))
    await shot('hosted-terminal-no-node-status-zh-CN.png', await popupClip())
    await page.keyboard.press('Escape')
    await page.click('[data-sidebar-nav="nodes"]')
    await page.waitForSelector('[data-nodes-popover] [data-terminal-no-node]')
    await shot('hosted-terminal-no-node-nodes-zh-CN.png')
    await page.keyboard.press('Escape')

    // The phone layout's Terminal tool shows it in place of the new-terminal form.
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    for (const locale of ['zh-CN', 'en']) {
      await page.evaluate(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale)
      // Without a route the phone layout opens on its home page with the Session list.
      await page.goto(origin + '/', { waitUntil: 'networkidle0' })
      await waitForWebUiReady(page)
      const tools = `button[aria-label="${sidebar[locale].text('sidebar.mobile.tools')}"]`
      await page.waitForSelector(tools, { visible: true })
      await page.click(tools)
      await page.waitForSelector('[data-workspace-tool="terminal"]')
      await page.$eval('[data-workspace-tool="terminal"]', el => (el.closest('[role="menuitem"], button') || el).click())
      await page.waitForSelector('dialog [data-terminal-no-node]')
      assert.equal(await page.$eval('dialog [data-terminal-no-node]', el => el.textContent), workbench[locale].text('workbench.terminal.noNode'))
      assert.equal(await page.$('dialog [data-workbench-node-select], dialog select, dialog input'), null)
      await shot(`hosted-terminal-no-node-mobile-${locale}.png`)
      await page.keyboard.press('Escape')
    }
    await page.setViewport({ width: 1280, height: 800 })

    // The operator grants the sandbox Provider while the page stays open: the same entry refreshes
    // the Node directory and opens a terminal on the new Node.
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.waitForSelector(statusTerminal + '[aria-haspopup]')
    await env.sql(`INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'sandbox' FROM tenants WHERE name='${env.tenant}';
      UPDATE tenants SET settings_revision=settings_revision+1 WHERE name='${env.tenant}';
      SELECT pg_notify('foxwarm_tenants','')`)
    await until(async () => (await api('GET', '/api/nodes')).body.nodes?.some(item => item.id === node && item.services?.['vscode-pty']), 'the sandbox Node with a terminal service', 60_000)
    // The live directory can replace the notice button with the toggle between lookup
    // and activation. Activate whichever version is showing in one browser task.
    await page.evaluate(selector => document.querySelector(selector).click(), statusTerminal)
    const terminal = await until(async () => (await api('GET', '/api/terminals')).body.terminals?.find(item => item.nodeId === node), 'a terminal on the sandbox Node', 30_000)
    await page.waitForFunction(id => !!document.querySelector(`[data-terminal-header] [data-terminal-node="${CSS.escape(id)}"]`), {}, node)
    assert.equal(await page.$('[data-status-terminal-no-node]'), null)
    await page.click('[data-sidebar-nav="nodes"]')
    await page.waitForSelector(`[data-nodes-row="${node}"]`)
    assert.equal(await page.$('[data-nodes-popover] [data-terminal-no-node]'), null)
    await page.keyboard.press('Escape')
    assert.equal((await api('DELETE', '/api/terminals/' + encodeURIComponent(terminal.id))).status, 200)

    // With the Agent files workspace focused, which is on no Node, the entry falls back to the
    // Session's choice, here the directory's Node.
    await page.evaluate(key => {
      const tabsById = { 'vscode-web:@agent': { id: 'vscode-web:@agent', type: 'vscode', title: 'Agent', path: '/', agentFiles: true } }
      const root = { id: 'pane-agent', kind: 'pane', tabIds: Object.keys(tabsById), activeTabId: 'vscode-web:@agent', collapsed: false }
      localStorage.setItem(key, JSON.stringify({ state: { version: 4, tabsById, root, focusedPaneId: root.id, recentPaneIds: [root.id] }, version: 1 }))
    }, WORKBENCH_STATE)
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.waitForSelector('[data-tab-id="vscode-web:@agent"]')
    await page.waitForSelector(statusTerminal + ':not([aria-haspopup])')
    await page.click(statusTerminal)
    const agentTerminal = await until(async () => (await api('GET', '/api/terminals')).body.terminals?.find(item => item.nodeId === node), 'a terminal from the Agent files workspace', 30_000)
    await page.waitForFunction(id => !!document.querySelector(`[data-terminal-header] [data-terminal-node="${CSS.escape(id)}"]`), {}, node)
    assert.equal((await api('DELETE', '/api/terminals/' + encodeURIComponent(agentTerminal.id))).status, 200)

    // Management › Sessions: the default Session, which still has no Node, is on no Node rather
    // than master, in its row, its inspector and the Node filter.
    for (const locale of ['en', 'zh-CN']) {
      // A fresh layout without the Agent files tab of the step above.
      await page.evaluate((locale, key) => { localStorage.setItem('foxwarm_locale_v1', locale); localStorage.removeItem(key) }, locale, WORKBENCH_STATE)
      await page.reload({ waitUntil: 'networkidle0' })
      await waitForWebUiReady(page)
      await page.click('[data-sidebar-nav="management"]')
      await chooseManagementSection(page, 'sessions')
      await (await page.waitForSelector('[data-system-section="sessions"] [data-architecture-session-id="main"]')).click()
      const inspector = '[data-architecture-inspector-session-id="main"]'
      assert.equal(await (await page.waitForSelector(inspector + ' [data-inspector-no-node]')).evaluate(el => el.textContent), system[locale].text('system.sessions.inspector.noNode'))
      assert.doesNotMatch(await page.$eval(inspector, el => el.textContent), /master/i)
      assert.doesNotMatch(await page.$eval('[data-architecture-session-id="main"]', el => el.textContent), /master/i)
      const nodeFilter = `[role="combobox"][aria-label="${system[locale].text('system.sessions.filter.node')}"]`
      const nodeOptions = (await readSelectOptions(page, nodeFilter)).map(option => option.value)
      assert.ok(nodeOptions.includes(node) && !nodeOptions.includes('master'), JSON.stringify(nodeOptions))
      await shot(`hosted-sessions-inspector-no-node-${locale}.png`)
      // Agent settings: unset means no Node, master isn't a choice and the directory names no Node.
      await chooseManagementSection(page, 'agents')
      await (await page.waitForSelector('[data-architecture-agent-id="main"]')).click()
      await (await page.waitForSelector('[data-agent-tab="settings"]')).click()
      const defaultNode = '[data-agent-default-node]'
      assert.equal(await (await page.waitForSelector(defaultNode + ' [data-select-value]')).evaluate(el => el.textContent), agentCreation[locale].text('agentCreation.settings.noDefaultNode'))
      assert.equal(await page.$eval('[data-agent-default-cwd]', el => el.placeholder), '')
      assert.ok(!(await readSelectOptions(page, defaultNode)).some(option => option.value === 'master'))
      await shot(`hosted-agent-settings-no-node-${locale}.png`)
    }
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'en'))

    assert.deepEqual(masterRequests, [])
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close().catch(() => {})
    await env.teardown({ keep: !!process.env.FOXWARM_KEEP_HOSTED_TERMINAL })
    if (!process.env.FOXWARM_KEEP_HOSTED_TERMINAL) await rm(root, { recursive: true, force: true })
  }
})
