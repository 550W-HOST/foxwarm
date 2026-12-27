// Management navigation and section ownership through the built Workbench and real Main.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const models = `default: local/model-a
providers:
  local:
    providerType: openai-responses
    baseUrl: http://127.0.0.1:9/v1
    apiKey: synthetic-key
    models: [model-a]
`

test('Management: moving back into an unmounted center keeps drafts, and hidden surfaces release their overlays', async () => {
  const fixture = await createHostFixture('management-owner')
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    await page.setViewport({ width: 1440, height: 940 })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const choose = section => chooseManagementSection(page, section)
    const center = '[data-management-center="center"]'
    const detached = '[data-management-center="detached"]'
    const close = id => click(`[data-tab-id="${id}"] button[aria-label="Close tab"]`)
    const split = () => click('[data-management-open-beside]')
    const back = () => click('[data-management-move-back]')
    const search = '[data-history-search-view]'
    const go = id => page.evaluate(id => { location.hash = 'tab/' + id }, id)
    await click('[data-sidebar-nav="management"]')
    await choose('config')
    const yaml = '#setup-panel-config [role="textbox"]'
    await visible(yaml)
    await page.focus(yaml)
    await page.keyboard.sendCharacter('# unsaved settings\n')
    await page.$eval(yaml, editor => { window.configEditor = editor })
    for (const action of ['close', 'collapse']) {
      await split()
      await visible(`${detached} ${yaml}`)
      if (action === 'close') await close('system:agents')
      else await click('[data-pane-id]:has([data-tab-id="system:agents"]) [data-workbench-pane-collapse]')
      await hidden(center)
      await back()
      await visible(`${center} ${yaml}`)
      assert.ok(await page.$eval(yaml, editor => editor === window.configEditor && editor.textContent.includes('unsaved settings')), action)
    }

    // A background center has no body slot either. Explicitly closing the owner still releases the form.
    await go('system:search'); await visible(search)
    await go('system:agents'); await visible(center)
    await choose('mcp')
    const name = '[data-mcp-field="name"]'
    await click('[data-mcp-add]')
    await page.type(name, 'pending-connection')
    await split()
    await visible(`${detached} ${name}`)
    await go('system:search'); await visible(search); await hidden(center)
    await back()
    await visible(`${center} ${name}`)
    assert.equal(await page.$eval(name, node => node.value), 'pending-connection')
    await split(); await visible(`${detached} ${name}`)
    await close('manage:mcp'); await hidden(detached)
    // The split disappears before the widened center replaces its picker with the navigation column.
    await visible(`${center}[data-management-nav-visible]`)
    await choose('mcp'); await visible('[data-mcp-add]')
    assert.equal(await page.$(name), null)

    // Leave a dialog using browser history. Escape in Search belongs to Search alone.
    await go('system:search'); await visible(search)
    await click('[data-sidebar-nav="management"]')
    await choose('models')
    await click('[data-add-provider-btn]')
    const provider = '[data-add-provider-search]'
    await page.type(provider, 'provider-draft')
    await page.goBack(); await visible(search)
    assert.equal(await page.$('[data-add-provider-dialog]'), null)
    await page.keyboard.press('Escape')
    // Returning refreshes the effective preview. During the debounce a previously
    // enabled Add models button can still become disabled between press and release.
    const returnToModels = () => Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/setup/models/effective')),
      page.goForward(),
    ])
    await returnToModels(); await visible(provider)
    assert.equal(await page.$eval(provider, node => node.value), 'provider-draft')
    await page.keyboard.press('Escape'); await hidden(provider)
    // The existing-provider form keeps its edits across the same refresh.
    await click('[data-provider-add-models="local"]:enabled')
    await visible('[data-add-model-filter]')
    await page.type('[data-add-model-filter]', 'draft-model')
    await page.goBack(); await visible(search)
    await returnToModels()
    await visible('[data-provider-add-models="local"]:enabled')
    assert.equal(await page.$eval('[data-add-model-filter]', node => node.value), 'draft-model')
    await page.keyboard.press('Escape'); await hidden('[data-add-provider-dialog]')
    await page.focus('[data-overview-default-model]')
    await page.keyboard.press('Enter'); await visible('[data-model-selector-popup]')
    await page.goBack(); await visible(search)
    await hidden('[data-model-selector-popup]')
    await page.goForward(); await visible(center)
    await choose('agents')
    await click('[data-management-actions] button[aria-label="New agent"]')
    await visible('#creation-dialog-title')
    await page.goBack(); await visible(search)
    assert.equal(await page.$('#creation-dialog-title'), null)
    await page.goForward(); await visible('#creation-dialog-title')
  } finally { await fixture.cleanup() }
})

test('Management: desktop, narrow picker, split and restored sections, direct links and phone home', { timeout: 150_000 }, async () => {
  const errors = [], requests = []
  const fixture = await createHostFixture('management', { onPage: page => {
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => requests.push(new URL(request.url()).pathname))
  } })
  const shot = async (page, name) => {
    if (!shots) return
    await mkdir(shots, { recursive: true })
    await sleep(180)
    await page.screenshot({ path: join(shots, `${name}.png`) })
  }
  let page
  try {
    await fixture.start()
    await fixture.save(models)
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    const title = 'Compare delivery schedules'
    const task = (await fixture.api('POST', '/api/tasks', { title })).body.task
    page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    const desktop = { width: 1440, height: 940 }
    await page.setViewport(desktop)
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const choose = section => chooseManagementSection(page, section)
    const center = '[data-management-center="center"]'
    const detached = '[data-management-center="detached"]'
    const section = id => `[data-management-section-content="${id}"]`
    const inputValue = selector => page.$eval(selector, input => input.value)
    const hash = async value => page.evaluate(value => { location.hash = value }, value)
    const currentHash = () => page.evaluate(() => decodeURIComponent(location.hash))
    const remember = selector => page.$eval(selector, node => { window.previousEditor = node })
    const sameEditor = async selector => assert.equal(await page.$eval(selector, node => window.previousEditor === node), true, selector)
    const reload = async () => { await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page) }

    await click('[data-sidebar-nav="management"]')
    await visible('[data-system-overview][data-overview-ready]')
    await visible('[data-management-nav="tasks"] [data-management-badge]')
    assert.equal(await page.$('[data-sidebar-nav="tasks"], [data-management-nav="webhooks"], [data-management-nav="members"]'), null)
    for (const [query, section] of [['import', 'transfers'], ['platform', 'models']]) {
      await page.type('[data-management-search]', query)
      assert.equal(await page.$(`[data-management-nav-anchor="${section}"]`), null)
      await page.keyboard.press('Escape')
    }
    assert.equal(requests.some(path => path === '/api/setup/authorization' || path.startsWith('/api/agent-transfers')), false)
    await shot(page, 'overview')
    const collapse = '[data-management-group="runtime"] > button'
    await click(collapse)
    assert.equal(await page.$('[data-management-nav="tasks"]'), null)
    await click(collapse)
    await click('[data-status-task-counts]')
    await click(`[data-status-task="${task.id}"]`)
    await visible('.tasks-detail-title')
    assert.equal(await page.$eval('.tasks-detail-title', el => el.textContent), title)
    assert.ok(await page.$('[data-tasks-view] [data-task-details]:not([role="dialog"])'))
    await shot(page, 'tasks')
    await click('[data-task-details-close]')
    await click('[aria-label="Open settings"]')
    await click('[data-open-appearance]')
    await visible('[data-setup-section="appearance"]')
    assert.equal(await page.$('[data-management-nav="general"]'), null)
    await visible('#webui-instance-name')
    // The interface mode is in Appearance, and search finds it by either mode's name.
    assert.equal(await page.$eval('[data-interface-mode="full"]', node => node.getAttribute('aria-pressed')), 'true')
    for (const query of ['simple', '简洁']) {
      await page.type('[data-management-search]', query)
      await visible('[data-management-nav-anchor="appearance"]')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.activeElement?.matches('[data-interface-mode="full"]'))
    }
    await page.type('[data-management-search]', 'weixin')
    await visible('[data-management-nav-anchor="channels"]')
    await page.keyboard.press('Enter')
    await visible('[data-channel-add]')
    assert.equal(await page.$eval('[data-channels-destination]', node => node.textContent), 'Each chat becomes a new Session.')
    assert.equal(await page.$('[data-setup-weixin]'), null)
    const channelLabel = await page.$eval('[data-setup-channel="webui"]', node => node.innerText)
    assert.equal(channelLabel.match(/webui/gi)?.length, 1)
    assert.doesNotMatch(channelLabel, /Registered transport/)
    await shot(page, 'channels')
    await click('[data-setup-edit-config]')
    const yaml = '#setup-panel-config [role="textbox"]'
    await visible(yaml)
    await page.focus(yaml)
    await page.keyboard.down('Control'); await page.keyboard.press('Home'); await page.keyboard.up('Control')
    await page.keyboard.sendCharacter('# management-draft\n')
    await remember(yaml)
    await choose('mcp')
    await click('[data-mcp-add]')
    const mcp = '[data-mcp-field="name"]'
    await page.type(mcp, 'draft-one')
    await choose('config')
    await sameEditor(yaml)
    await click('[data-management-open-beside]')
    await visible(`${detached} ${yaml}`)
    await visible(`${center} ${mcp}`)
    await sameEditor(yaml)
    assert.equal(await inputValue(mcp), 'draft-one')
    await shot(page, 'split')
    const refreshed = page.waitForResponse(response => response.url().endsWith('/api/setup/mcp'))
    await click(`${center} [data-setup-refresh]`)
    await refreshed
    await choose('config')
    await until(async () => await currentHash() === '#tab/manage:config', 'the existing detached section has focus')
    assert.equal(await page.$$eval(yaml, nodes => nodes.length), 1)
    await page.focus(yaml)
    await page.keyboard.down('Control'); await page.keyboard.press('s'); await page.keyboard.up('Control')
    await until(async () => (await readFile(join(fixture.data, 'state/config.yaml'), 'utf8')).includes('management-draft'), 'the focused section saved its YAML')
    await click('[data-management-move-back]')
    await visible(`${center} ${yaml}`)
    await sameEditor(yaml)
    await choose('mcp')
    assert.equal(await inputValue(mcp), 'draft-one')
    await choose('agents')
    await click('[data-agent-tab="settings"]')
    const agent = '[data-agent-display-name]'
    await visible(agent)
    await page.type(agent, 'Draft agent')
    await remember(agent)
    await choose('mcp')
    await choose('agents')
    await sameEditor(agent)
    await click('[data-management-open-beside]')
    await visible(`${detached} [data-system-split-layout="list"]`)
    await click('[data-architecture-agent-id="main"]')
    await visible(agent)
    await sameEditor(agent)
    assert.equal(await inputValue(agent), 'Draft agent')
    await click('[data-management-move-back]')
    await visible(`${center} ${agent}`)
    await sameEditor(agent)
    // A normal tab switch hides the host. Its editor still belongs to this open tab.
    await hash('tab/system:search')
    await visible('[data-history-search-view]')
    await hash('tab/system:agents')
    await visible(`${center} ${agent}`)
    await sameEditor(agent)
    await page.setViewport({ width: 1080, height: 800 })
    await click('[data-management-switcher]')
    await visible('[data-management-switcher-menu]')
    await shot(page, 'picker')
    await click('[data-management-nav="tasks"]')
    await click('[data-management-open-beside]')
    await visible(`${detached} [data-tasks-view]`)
    await reload()
    await visible(`${detached} [data-tasks-view]`)
    await hash('tab/system:tasks')
    await until(async () => await currentHash() === '#tab/manage:tasks', 'legacy task link reveals the saved detached location')
    await click('[data-management-move-back]')
    for (const [link, target] of [['tab/system:setup', 'appearance'], ['tab/system:nodes', 'nodes'], ['tab/manage:general', 'appearance'], ['tab/system:logs', 'logs'], ['tab/system:proposals', 'proposals'], ['tab/system:tasks', 'tasks'], ['webhooks', 'webhooks']]) {
      await hash(link)
      await visible(section(target))
    }
    await click('[data-webhooks-edit-config]')
    await visible(yaml)
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.goto(fixture.origin + '/', { waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    await click('#mobile-tab-manage')
    assert.deepEqual(await page.$$eval('[data-sidebar-footer] [role="tab"]', tabs => tabs.map(tab => tab.id)), ['mobile-tab-sessions', 'mobile-tab-search', 'mobile-tab-manage'])
    await visible('[data-management-index]')
    await shot(page, 'phone-index')
    await click('[data-management-nav="tasks"]')
    await click(`[data-task-row="${task.id}"] .tasks-title-button`)
    await visible('[data-task-details][role="dialog"] .tasks-detail-title')
    await click('[data-task-details-close]')
    await shot(page, 'phone-tasks')
    await click('[aria-label="Back to Management"]')
    await click('[data-management-nav="mcp"]')
    await click('[data-mcp-add]')
    await page.type(mcp, 'phone-draft')
    await click('#mobile-tab-search')
    await click('#mobile-tab-manage')
    await visible(mcp)
    assert.equal(await inputValue(mcp), 'phone-draft')
    await click('[aria-label="Back to Management"]')
    await click('[data-management-nav="channels"]')
    await visible('[data-channel-add]')
    assert.equal(await page.$('[data-setup-weixin]'), null)
    await shot(page, 'phone-channels')

    // A task assignment in Chat leads back into the same phone page and opens that Task.
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'delivery' })
    const ownerSessionId = created.body.sessionId
    assert.ok((await fixture.api('POST', `/api/tasks/${task.id}/assign`, { ownerSessionId, notifySession: true })).status < 300)
    await hash(`tab/chat:${ownerSessionId}`)
    await page.locator(`[data-task-link="${task.id}"]`).click()
    await visible('[data-task-details][role="dialog"] .tasks-detail-title')
    assert.equal(await page.$eval('#mobile-tab-manage', node => node.ariaSelected), 'true')
    await click('[data-task-details-close]')
    await choose('mcp')
    assert.equal(await inputValue(mcp), 'phone-draft')

    // Earlier standalone leaves open their original destinations. The Setup bridge and
    // Simple mode only offer settings, with the host retaining the outer close control.
    await page.setViewport(desktop)
    const open = async query => {
      await page.goto(`${fixture.origin}/${query}`, { waitUntil: 'domcontentloaded' })
      await waitForWebUiReady(page)
    }
    for (const [kind, target] of Object.entries({ agents: 'overview', setup: 'appearance', tasks: 'tasks', nodes: 'nodes', 'manage&section=general': 'appearance', 'manage&section=config': 'config' })) {
      await open(`?foxwarmPopupVersion=1&foxwarmPopup=${kind}`)
      await visible(section(target))
      if (target === 'appearance') await visible('#webui-instance-name')
      assert.equal(await page.$('[data-sidebar-nav]'), null)
    }
    const nonce = 'abcdefghijklmnopqrstuv'
    await open(`?foxwarmEmbed=setup&foxwarmEmbedNonce=${nonce}`)
    await visible('[data-setup-section="appearance"]')
    await visible('#webui-instance-name')
    assert.equal(await page.$('[data-management-nav="tasks"]'), null)
    await page.evaluate(nonce => window.postMessage({ channel: 'foxwarm-webui-host', version: 1, nonce, type: 'focus-models' }, location.origin), nonce)
    await visible('[data-models-view]')
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    await open('')
    await click('[data-simple-account-card]')
    await click('[data-simple-menu-model]')
    await visible('[data-simple-setup] [data-models-view]')
    // Simple mode's Settings: its whitelist only, under simple names, without the instance identity.
    assert.deepEqual(await page.$$eval('[data-simple-setup] [data-management-nav]', nodes => nodes.map(node => [node.dataset.managementNav, node.textContent])),
      [['models', 'Model'], ['channels', 'Chat apps'], ['appearance', 'Appearance'], ['notifications', 'Notifications']])
    await choose('appearance')
    await visible('[data-simple-setup] [data-interface-mode="simple"][aria-pressed="true"]')
    assert.equal(await page.$('[data-simple-setup] #webui-tab-icon, [data-simple-setup] #webui-instance-name'), null)
    await page.type('[data-simple-setup] [data-management-search]', 'tab icon')
    assert.equal(await page.$('[data-simple-setup] [data-management-nav-anchor]'), null)
    await page.keyboard.press('Escape')
    // The interface mode row switches this page to full mode.
    await click('[data-simple-setup] [data-interface-mode="full"]')
    await page.waitForFunction(() => !document.querySelector('[data-simple-app]') && !!document.querySelector('[data-sidebar-nav="management"]'), { timeout: 15_000 })
    assert.equal((await fixture.api('GET', '/api/webui/settings')).body.settings.mode, 'full')
    assert.deepEqual(errors, [])
  } catch (error) {
    if (page) await shot(page, 'failure')
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
