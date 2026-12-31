// A hosted tenant's original App, through a replica that doesn't own the tenant, opens the Code
// workbench for a Provider Node, saves a file there and uses a Node terminal. The runtime has no
// master Node: no master Code tab, no App/Data commands and no Main-local terminal.
// Needs the hosted fixtures (FOXWARM_TEST_PG_PREFIX, FOXWARM_TEST_VERSITYGW), a Debug build of
// Main with the prepared Code assets installed beside it, and Chromium.
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
testEnvironment.initializeTestEnvironment()
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { processEnvironment } from '../../../deploy/hosted/drills/env-process.mjs'
import { chooseManagementSection, codeChromeArgs, createHostFixture, until } from './mainHostFixture.mjs'
import { checkHostedAgentFiles, checkHostedAgentSkills, openPromptMemory, showAgentPrompt } from './codeAgentFiles.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const repo = resolve(new URL('../../..', import.meta.url).pathname)
const build = join(repo, 'dotnet/Foxwarm/bin/Debug/net10.0')
const fixtures = process.env.FOXWARM_TEST_PG_PREFIX && process.env.FOXWARM_TEST_VERSITYGW
const assets = await access(join(build, 'packages/vscode-web/assets/vscode-web/out/vs/workbench/workbench.web.main.internal.js')).then(() => true, () => false)
const missing = !fixtures ? 'Needs FOXWARM_TEST_PG_PREFIX and FOXWARM_TEST_VERSITYGW.'
  : !assets ? 'Needs the prepared Code assets installed beside the Main build.' : false
// CI sets FOXWARM_HOSTED_CODE_E2E_REQUIRED where the prerequisites are provisioned: missing ones fail there.
if (missing && process.env.FOXWARM_HOSTED_CODE_E2E_REQUIRED) throw new Error(missing)
const skip = missing
const node = 'sandbox/svc'

test('file-mode Prompt opens the memory file in the master workspace', { skip: !assets }, async () => {
  const fixture = await createHostFixture('prompt-files', { chromeArgs: codeChromeArgs })
  try {
    await writeFile(fixture.modelPath, JSON.stringify({ default: 'mock/wire', providers: { mock: { providerType: 'openai-responses', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1', models: ['wire'] } } }))
    await fixture.start()
    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 1000 })
    await showAgentPrompt(page)
    const file = join(fixture.work, 'memory/MEMORY.md')
    const read = page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/fs/read-file') && new URL(res.url()).searchParams.get('path') === file)
    await openPromptMemory(page, false)
    assert((await read).ok())
  } finally { await fixture.cleanup() }
})

test('hosted Code opens Agent files and Node files and runs a Node terminal without master', { skip, timeout: 300_000 }, async () => {
  const root = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'fw-hosted-code-'))
  const work = join(root, 'provider', 'work')
  await mkdir(work, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' })
  git('init', '-q'); await writeFile(join(work, 'notes.txt'), 'first line\n'); git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base')
  const provider = {
    type: 'executable', command: 'python3', tenancy: 'per-tenant', timeoutSeconds: 10,
    args: [join(repo, 'dotnet/Foxwarm.Tests/Tools/Fixtures/node-provider-services.py'), join(root, 'provider'), 'per-tenant'],
  }
  const env = await processEnvironment({ binary: join(build, 'Foxwarm'), deploymentExtra: 'nodeProviders:\n  sandbox: ' + JSON.stringify(provider) })
  let browser
  try {
    await env.setup()
    // The tenant answers on the public entry and on each replica's own address, so the browser
    // can be pinned to the replica that doesn't own it.
    // A cold workbench also fetches its bundled extensions; their fan-out must not spend the API burst.
    await env.sql(`WITH t AS (INSERT INTO tenants(name,limits) VALUES ('${env.tenant}', '{"agentFileBytes":65536,"requestBurst":60}') RETURNING tenant_id)
      INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
      INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.1','primary' FROM tenants WHERE name='${env.tenant}';
      INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,h,'custom' FROM tenants, unnest(ARRAY['127.0.0.11','127.0.0.12']) h WHERE name='${env.tenant}';
      INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'sandbox' FROM tenants WHERE name='${env.tenant}'`)
    await env.start('r1'); await env.start('r2')
    await until(async () => (await fetch(env.publicUrl + '/api/sessions').catch(() => null))?.status === 401, 'the tenant activates', 60_000)
    const owner = await until(async () => (await env.sql("SELECT split_part(owner_replica,'/',1) FROM tenant_leases WHERE state='active'"))[0]?.[0], 'an owner', 30_000)
    const edge = owner === 'r1' ? 'r2' : 'r1'
    const origin = env.replicaUrl(edge)
    const token = (await env.token()).stdout.trim()
    const api = async (method, path, body) => {
      const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, body: await response.json().catch(() => ({})) }
    }
    await until(async () => (await api('GET', '/api/nodes')).body.nodes?.some(item => item.id === node && item.services?.['vscode-pty']), 'the Provider Node with its services', 30_000)
    // A configured model, so the App opens its workbench rather than first-run Setup.
    const models = JSON.stringify({ default: 'mock/wire', providers: { mock: { providerType: 'openai-responses', apiKey: 'synthetic', baseUrl: env.modelBaseUrl, models: ['wire'] } } }, null, 2) + '\n'
    assert.equal((await api('POST', '/api/setup/models', { yaml: models })).status, 200)

    browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', ...codeChromeArgs], userDataDir: join(root, 'browser') })
    const page = await browser.newPage(); await page.setViewport({ width: 1440, height: 1000 })
    const errors = []; page.on('pageerror', error => errors.push(error.message))
    page.on('response', response => {
      if (response.status() !== 429) return
      const asset = /^\/(assets|vscode-web\/(?:static|extensions|webview))\//.exec(new URL(response.url()).pathname)
      if (asset) errors.push('Deployment asset rate limited: ' + asset[1])
    })
    page.on('dialog', dialog => { errors.push('dialog: ' + dialog.message()); console.error(errors.at(-1)); void dialog.dismiss() })
    await page.goto(origin, { waitUntil: 'networkidle0' })
    await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page)

    await page.waitForSelector('[data-mode-choice]')
    await page.click('[data-mode-option="full"]')
    await page.click('[data-mode-choice-continue]')
    await page.waitForSelector('[data-mode-choice]', { hidden: true })

    // Code opens only a chosen Node: the launcher offers the Node list, never master.
    await page.click('[data-sidebar-nav="nodes"]')
    const nodeRow = `[data-nodes-row="${node}"]`
    await page.waitForSelector(nodeRow)
    assert.equal(await page.$('[data-nodes-row="master"]'), null)
    await page.click(`${nodeRow} [data-nodes-row-name]`)
    const path = await page.$(`${nodeRow} [data-nodes-path]`)
    await path.click({ clickCount: 3 }); await path.type(work)
    // Distinguish a response that Chrome hasn't finished consuming from an HTTP failure.
    const scripts = new Map()
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/vscode-web/') && path.endsWith('.js')) scripts.set(request, { path, started: Date.now() })
    })
    page.on('requestfinished', request => scripts.delete(request))
    page.on('requestfailed', request => {
      if (scripts.has(request)) console.error('Code script failed:', scripts.get(request).path, request.failure()?.errorText)
      scripts.delete(request)
    })
    await page.click(`${nodeRow} [data-nodes-path-open="code"]`)
    const tabId = 'vscode-web:' + node
    await page.waitForSelector(`[data-tab-id="${tabId}"]`)
    const code = await until(() => page.frames().find(frame => { const url = new URL(frame.url() || 'about:blank'); return url.pathname.endsWith('/vscode-web/') && url.searchParams.get('nodeId') === node }), 'the Node Code frame', 30_000)
    try {
      await code.waitForSelector('.monaco-workbench', { timeout: 60_000 })
    } catch (error) {
      console.error('Code workbench pending scripts:', [...scripts].map(([request, { path, started }]) => ({
        path, status: request.response()?.status() ?? 'awaiting headers', elapsedMs: Date.now() - started,
      })))
      throw error
    }
    await code.waitForFunction(() => [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].some(row => row.textContent.includes('notes.txt')), { timeout: 60_000 })
    assert.equal(await page.$('[data-tab-id="vscode-web:master"]'), null)

    // The workspace lives in the tenant's state document, not on any filesystem.
    const stored = JSON.parse((await env.sql("SELECT text FROM state_documents WHERE name='code-workspaces'"))[0][0])
    assert(stored.workspaces[node].text.includes('foxwarm://node+sandbox%2Fsvc'), 'the Node workspace entry')

    const palette = async (text, expectMatch = true) => {
      await code.click('.monaco-workbench')
      await page.keyboard.down('Control'); await page.keyboard.down('Shift'); await page.keyboard.press('P'); await page.keyboard.up('Shift'); await page.keyboard.up('Control')
      await code.waitForSelector('.quick-input-widget input', { visible: true })
      await code.type('.quick-input-widget input', text)
      if (!expectMatch) {
        await new Promise(done => setTimeout(done, 750))
        const rows = await code.$$eval('.quick-input-list .monaco-list-row', rows => rows.map(row => row.textContent))
        await page.keyboard.press('Escape')
        return rows
      }
      await code.waitForFunction(text => [...document.querySelectorAll('.quick-input-list .monaco-list-row.focused')].some(row => row.textContent.includes(text)), {}, text)
      await page.keyboard.press('Enter')
    }

    // No App or Data folder in a runtime without master.
    const rows = await palette('Open Foxwarm', false)
    assert(!rows.some(row => /app folder|data folder/i.test(row)), 'App/Data commands hidden: ' + rows.join(' | '))

    // Save a Node file through Code's editor.
    // Quick Open has no file search over a Foxwarm filesystem; open the file from Explorer.
    const row = await code.evaluateHandle(() => [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].find(row => row.textContent.includes('notes.txt')))
    await row.asElement().click()
    await code.waitForSelector('.editor-instance .view-lines', { timeout: 30_000 })
    await code.click('.editor-instance .view-lines')
    await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
    await page.keyboard.type('saved from hosted Code')
    await page.keyboard.down('Control'); await page.keyboard.press('S'); await page.keyboard.up('Control')
    await until(async () => (await readFile(join(work, 'notes.txt'), 'utf8')).includes('saved from hosted Code'), 'the Node file saved', 30_000)

    // A Node terminal from Code, attached through the non-owner front.
    await palette('Foxwarm: New Terminal')
    const terminal = await until(async () => (await api('GET', '/api/terminals')).body.terminals?.find(item => item.nodeId === node), 'the Node terminal', 30_000)
    await code.waitForSelector('.xterm-screen', { timeout: 30_000 })
    await code.click('.xterm-screen')
    await page.keyboard.type("printf 'HOSTED-PTY\\n' > pty.txt"); await page.keyboard.press('Enter')
    await until(async () => (await readFile(join(work, 'pty.txt'), 'utf8').catch(() => '')) === 'HOSTED-PTY\n', 'terminal input reached the Node', 30_000)
    assert((await api('GET', '/api/terminals')).body.terminals.every(item => item.nodeId !== 'master'))
    assert.equal((await api('POST', '/api/terminals', { nodeId: 'master', cwd: '/' })).status, 400)
    assert.equal((await api('DELETE', '/api/terminals/' + encodeURIComponent(terminal.id))).status, 200)
    await page.screenshot({ path: join(process.env.FOXWARM_TEST_ARTIFACT_DIR || root, 'hosted-code.png') }).catch(() => {})
    await checkHostedAgentFiles(page, api, env)
    await checkHostedAgentSkills(page, api)

    // Same-origin worker, through the non-owner replica. The hosted schema rejects local runtimes.
    const worker = page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/assets/yamlLanguageServer.worker-'))
    await page.evaluate(() => { location.hash = 'setup' })
    await page.waitForSelector('[data-setup-section="appearance"]', { visible: true })
    await chooseManagementSection(page, 'config')
    const config = '[data-editor-model-uri$="/foxwarm-hosted-config.yaml"]'
    const editor = `${config} .cm-content`
    await page.waitForSelector(editor, { visible: true })
    assert((await worker).ok())
    await page.focus(editor)
    await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    await page.keyboard.down('Control'); await page.keyboard.press('Space'); await page.keyboard.up('Control')
    await page.waitForSelector('.cm-tooltip-autocomplete .cm-completionLabel')
    const keys = await page.$$eval('.cm-tooltip-autocomplete .cm-completionLabel', labels => labels.map(label => label.textContent.trim()))
    assert(keys.includes('channels'), keys.join())
    assert(!keys.includes('claudeCode') && !keys.includes('acpRuntimes'), keys.join())
    await page.keyboard.press('Escape')
    await page.keyboard.sendCharacter('claudeCode: {}')
    await page.waitForFunction(selector => Number(document.querySelector(selector).dataset.markerCount) > 0, {}, config)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ result: 'passed', owner, edge, node, terminal: terminal.id, workspaceEntries: Object.keys(stored.workspaces) }))
  } finally {
    await browser?.close().catch(() => {})
    await env.teardown({ keep: !!process.env.FOXWARM_KEEP_HOSTED_CODE })
    if (!process.env.FOXWARM_KEEP_HOSTED_CODE) await rm(root, { recursive: true, force: true })
  }
})
