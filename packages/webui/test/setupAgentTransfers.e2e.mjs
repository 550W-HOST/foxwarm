// Setup › Agent transfers and the frozen state in System › Agents, against a fixture backend that
// follows the administrator transfer contract (agentTransferFixture.mjs): both export modes, the
// download to disk, busy refusals, discard and Unfreeze after expiry; a denied principal, the
// capability absent and paused admissions.
// The main flows run in English on a desktop and in Chinese on a phone. FOXWARM_SCREENSHOT_DIR
// runs every combination and collects screenshots of every state.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { catalog } from './i18nCatalog.mjs'
import { createTransferBackend } from './agentTransferFixture.mjs'
import { chooseSelectOption, readSelectOptions } from './selectDriver.mjs'
import { screenshotDir as screenshotDirFor } from './screenshots.mjs'
import { answerConfirm } from './confirmDialogDriver.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const entry = (path) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const screenshotDir = screenshotDirFor(import.meta.url)
const en = await catalog('agentTransfers'), zh = await catalog('agentTransfers', 'zh-CN')
const agentsEn = await catalog('systemAgents')
/** [locale, catalog, phone] combinations of the main flows. */
const layouts = screenshotDir
  ? [['en', en, false], ['en', en, true], ['zh-CN', zh, false], ['zh-CN', zh, true]]
  : [['en', en, false], ['zh-CN', zh, true]]
let backend, browser, server, origin, scratch

async function fixtureBundle() {
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import StandaloneManagement from ${entry('../src/management/StandaloneManagement.tsx')}
    import SystemAgents from ${entry('../src/components/SystemAgents.tsx')}
    import { AGENTS_CHANGED_EVENT } from ${entry('../src/agentTransfers.ts')}
    import { initializeLocale } from ${entry('../src/i18n/index.ts')}
    import { initializeThemeRuntime } from ${entry('../src/theme/index.ts')}
    initializeThemeRuntime()
    function Agents() {
      const [agents, setAgents] = React.useState([])
      const [selected, setSelected] = React.useState('archive')
      const [tab, setTab] = React.useState('overview')
      const load = React.useCallback(() => fetch('/api/agents').then(response => response.json()).then(payload => setAgents(payload.agents)), [])
      React.useEffect(() => { void load(); window.addEventListener(AGENTS_CHANGED_EVENT, load); return () => window.removeEventListener(AGENTS_CHANGED_EVENT, load) }, [load])
      const noop = () => {}
      return React.createElement(SystemAgents, { phone: innerWidth < 640, now: Date.now(), agents, error: '', sessions: [], nodes: [], installDefaultNode: null, agentFiles: false,
        installationPrompt: null, selectedId: selected, onSelect: setSelected, tab, onTabChange: setTab, detailRequest: 0, toolbar: null, onCreateSession: noop,
        onInspectSession: noop, onOpenSession: noop, onShowAgentSessions: noop, onOpenInCode: noop, onCreateInstallationPrompt: async () => {}, onSave: async () => {}, onDelete: async () => {} })
    }
    const view = new URLSearchParams(location.search).get('view')
    void initializeLocale().then(() => createRoot(document.getElementById('root')).render(
      React.createElement('div', { style: { height: '100vh' } }, view === 'agents' ? React.createElement(Agents) : React.createElement(StandaloneManagement, { initialSection: 'transfers' }))))
  `
  const result = await build({
    absWorkingDir: packageRoot,
    stdin: { contents: source, loader: 'tsx', resolveDir: packageRoot, sourcefile: 'setup-agent-transfers-fixture.tsx' },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, loader: { '.css': 'empty' },
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

const json = (response, code, body) => { response.writeHead(code, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find((name) => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the Agent transfers test')
  const css = await readFile(new URL(cssAsset, assetsDirectory), 'utf8')
  const bundle = await fixtureBundle()
  scratch = await mkdtemp(join(tmpdir(), 'foxwarm-agent-transfers-'))
  server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    try {
      if (await backend.handle(request, response, path, body) !== false) return
    } catch (error) {
      if (!response.headersSent) json(response, 500, { error: String(error) })
      return
    }
    if (path === '/api/auth/methods') return json(response, 401, { error: 'Unauthorized' })
    if (path === '/api/setup/status') return json(response, 200, {
      oobe: false,
      models: { exists: true, path: 'models.yaml', templatePath: '', providerCount: 1, defaultModel: 'm/m', rawYaml: 'default: m/m\n', hasPlaceholderSecrets: false, placeholderProviders: [] },
      config: { appConfigPath: 'config.yaml', rawYaml: '', channelsYaml: '', channelCount: 0 }, channels: [],
      capabilities: backend.state.capability ? { agentTransfers: backend.state.capability } : {},
    })
    if (path === '/api/setup/authorization') return json(response, 200, { exists: false, yaml: '', revision: 'absent' })
    if (path.startsWith('/api/')) return json(response, 404, { error: 'Not found' })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server'] })
})

after(async () => {
  await browser?.close()
  await new Promise((resolve) => server?.close(resolve))
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

async function open({ locale, mobile = false, view = 'setup', fresh = true } = {}) {
  if (fresh) backend = createTransferBackend()
  const page = await browser.newPage()
  await page.emulateTimezone('Asia/Shanghai')
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1100, height: 900 })
  await page.evaluateOnNewDocument((value) => {
    if (value) localStorage.setItem('foxwarm_locale_v1', value)
    else localStorage.removeItem('foxwarm_locale_v1')
    // The download must be the browser's own, never a blob read into memory.
    window.__blobReads = 0
    const blob = Response.prototype.blob
    Response.prototype.blob = function () { window.__blobReads += 1; return blob.call(this) }
  }, locale ?? null)
  await page.goto(`${origin}/?view=${view}`)
  return page
}
const text = (page, selector) => page.$eval(selector, (element) => element.textContent)
const waitText = (page, selector, value) => page.waitForFunction((s, v) => document.querySelector(s)?.textContent === v, {}, selector, value)
const waitState = (page, state) => page.waitForSelector(`[data-transfer-job] [data-transfer-state="${state}"]`, { timeout: 15000 })
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
// Setup scrolls inside its panel, so the viewport grows by the panel's overflow for the shot.
async function shot(page, name) {
  if (!screenshotDir) return
  const viewport = page.viewport()
  const extra = await page.evaluate(() => {
    const panel = document.querySelector('[data-setup-section="transfers"]:not([hidden])')
    return panel ? panel.scrollHeight - panel.clientHeight : 0
  })
  if (extra > 0) await page.setViewport({ ...viewport, height: viewport.height + extra })
  await sleep(200)
  await page.screenshot({ path: `${screenshotDir}/${name}.png`, captureBeyondViewport: false })
  if (extra > 0) await page.setViewport(viewport)
}
const confirmNext = (page, accept) => new Promise(resolve => page.once('dialog', dialog => { resolve(dialog.message()); void (accept ? dialog.accept() : dialog.dismiss()) }))
const noHorizontalScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)

/** Chooses an Agent in the export form: the drawn list with a mouse, the system picker on a touch screen. */
async function chooseAgent(page, agent) {
  const native = await (await page.waitForSelector('#agent-transfer-export-agent')).evaluate(element => element.tagName === 'SELECT')
  if (native) await page.select('#agent-transfer-export-agent', agent)
  else await chooseSelectOption(page, '#agent-transfer-export-agent', agent)
}

async function startExport(page, agent, mode) {
  await chooseAgent(page, agent)
  await page.click(`[data-transfer-mode="${mode}"] input`)
  await page.click('[data-transfer-export-submit]')
}

test('without the capability there is no tab and no transfer request; a denied principal sees why', async () => {
  backend = createTransferBackend()
  backend.state.capability = null
  let page = await open({ fresh: false })
  try {
    await page.waitForSelector('[data-management-nav="appearance"]')
    await page.waitForFunction(() => !document.querySelector('[data-setup-loading]'))
    assert.equal(await page.$('[data-management-nav="transfers"]'), null)
    assert.equal(backend.state.requests.some(request => request.path.startsWith('/api/agent-transfers')), false)
  } finally { await page.close() }

  for (const [locale, messages] of [['en', en], ['zh-CN', zh]]) {
    backend = createTransferBackend()
    backend.state.forbidden = true
    page = await open({ locale, fresh: false })
    try {
      await waitText(page, '[data-agent-transfers-forbidden] [role=alert]', messages.text('agentTransfers.forbidden'))
      assert.equal(await page.$('[data-transfer-export]'), null)
      assert.equal(backend.state.requests.some(request => request.method !== 'GET'), false)
      await shot(page, `transfers-forbidden-desktop-${locale}`)
    } finally { await page.close() }
  }
})

test('Migrate export: credentials warning first, progress, a ready file downloaded to disk, and the Agent stays frozen until Unfreeze', async () => {
  for (const [locale, messages, mobile] of layouts) {
      const page = await open({ locale, mobile })
      const suffix = `${mobile ? 'mobile' : 'desktop'}-${locale}`
      try {
        await page.waitForSelector('[data-transfer-credentials]')
        assert.equal(await text(page, '[data-management-nav="transfers"]'), messages.text('agentTransfers.tab'))
        assert.equal(await text(page, '[data-transfer-credentials] p'), messages.text('agentTransfers.export.credentialsTitle'))
        assert.match(await text(page, '[data-transfer-credentials]'), new RegExp(messages.text('agentTransfers.export.credentialsBody').slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        assert.ok(await page.$('[data-transfer-frozen-agent="archive"]'), 'an Agent frozen by an earlier transfer is listed')
        assert.equal(await page.$('[data-transfer-import]'), null, 'export only')
        assert.equal(await page.$eval('[data-transfer-export-submit]', button => button.disabled), true)
        // The shared Select: a drawn list with a mouse, the system picker over the same trigger on a touch screen.
        const frozenLabel = messages.text('agentTransfers.export.frozenOption', { name: 'archive' })
        if (mobile) {
          await page.waitForSelector('[data-select-mode="native"] select#agent-transfer-export-agent')
          assert.deepEqual(await page.$$eval('#agent-transfer-export-agent option', options => options.map(option => option.textContent)).then(labels => labels.slice(-1)), [frozenLabel])
        } else {
          assert.equal(await page.$eval('#agent-transfer-export-agent', element => element.tagName), 'BUTTON')
          const options = await readSelectOptions(page, '#agent-transfer-export-agent')
          assert.deepEqual(options.map(option => option.value), ['', 'main', 'research', 'worker', 'archive'])
          assert.equal(options.at(-1).label, frozenLabel)
        }
        assert.ok(await noHorizontalScroll(page))
        await shot(page, `transfers-start-${suffix}`)
        await startExport(page, 'research', 'migrate')
        await page.waitForSelector('[data-transfer-progress]')
        await shot(page, `transfers-export-progress-${suffix}`)
        await waitState(page, 'ready')
        await page.waitForSelector('[data-transfer-download]')
        assert.equal(await text(page, '[data-transfer-job-title]'), messages.text('agentTransfers.job.export', { agent: 'Research desk' }))
        assert.match(await text(page, '[data-transfer-ready]'), messages.pattern('agentTransfers.job.ready'))
        assert.equal(await text(page, '[data-transfer-still-frozen]'), messages.text('agentTransfers.job.stillFrozen', { agent: 'Research desk' }))
        assert.ok(await page.$('[data-transfer-detail-kind="secret"]'))
        assert.ok(await page.$('[data-transfer-detail-kind="droppedIdentity"]'))
        assert.equal(await page.$eval('[data-transfer-export-submit]', button => button.disabled), true, 'one transfer at a time')
        // A ready file holds the slot even after it is downloaded.
        assert.equal(await text(page, '[data-transfer-occupied="ready"]'), messages.text('agentTransfers.occupiedReady'))
        assert.ok(await noHorizontalScroll(page))
        await shot(page, `transfers-export-ready-${suffix}`)
      } finally { await page.close() }
    }

  // The download in English, then Unfreeze.
  const page = await open()
  try {
    const downloads = join(scratch, 'downloads')
    await mkdir(downloads, { recursive: true })
    const cdp = await browser.target().createCDPSession()
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true })
    await startExport(page, 'research', 'migrate')
    await waitState(page, 'ready')
    const job = backend.state.jobs[0]
    assert.equal(await page.$eval('[data-transfer-download]', link => link.getAttribute('href')), `/api/agent-transfers/${job.id}/content`)
    assert.equal(await page.$eval('[data-transfer-download]', link => link.hasAttribute('download')), true)
    await page.click('[data-transfer-download]')
    const file = join(downloads, 'research.fwagent')
    for (let attempt = 0; attempt < 100; attempt += 1) { if ((await readdir(downloads).catch(() => [])).includes('research.fwagent')) break; await sleep(100) }
    assert.deepEqual(await readFile(file), backend.state.content)
    assert.equal(await page.evaluate(() => window.__blobReads), 0)
    assert.equal(backend.state.agents.find(agent => agent.id === 'research').frozenForTransfer, true, 'Migrate keeps the freeze')

    const question = confirmNext(page, true)
    await page.click('[data-transfer-unfreeze="research"]')
    assert.equal(await question, en.text('agentTransfers.unfreezeConfirm', { agent: 'Research desk' }))
    await page.waitForFunction(() => !document.querySelector('[data-transfer-still-frozen]'))
    assert.equal(backend.state.agents.find(agent => agent.id === 'research').frozenForTransfer, false)
    assert.equal(await page.$('[data-transfer-frozen-agent="research"]'), null)

    // Discard asks first; the file stops being offered.
    const discard = answerConfirm(page, true)
    await page.click('[data-transfer-discard]')
    assert.equal(await discard, en.text('agentTransfers.job.discardTitle'))
    await page.waitForFunction(() => !document.querySelector('[data-transfer-download]'))
    assert.ok(backend.state.requests.some(request => request.method === 'DELETE' && request.path === `/api/agent-transfers/${job.id}`))
    // The discarded transfer no longer occupies the slot.
    await page.waitForFunction(() => !document.querySelector('[data-transfer-export-submit]').disabled)
    assert.equal(await page.$('[data-transfer-job]'), null)
  } finally { await page.close() }
})

test('Backup export unfreezes once ready, and a frozen Agent cannot be backed up', async () => {
  for (const [locale, messages] of screenshotDir ? [['en', en], ['zh-CN', zh]] : [['en', en]]) {
    const page = await open({ locale })
    try {
      await chooseAgent(page, 'archive')
      await page.click('[data-transfer-mode="backup"] input')
      await waitText(page, '[data-transfer-backup-frozen]', messages.text('agentTransfers.export.backupFrozen'))
      assert.equal(await page.$eval('[data-transfer-export-submit]', button => button.disabled), true)
      await shot(page, `transfers-backup-frozen-desktop-${locale}`)

      await startExport(page, 'worker', 'backup')
      await waitState(page, 'failed')
      // Busy work is reported, never killed: the Sessions are listed and Retry starts attempt 2.
      await page.waitForSelector('[data-transfer-busy]')
      assert.deepEqual(await page.$$eval('[data-transfer-busy] li', items => items.map(item => item.textContent)), ['worker/nightly-build', 'worker/triage'])
      assert.equal(await text(page, '[data-transfer-failure] p'), messages.text('agentTransfers.error.busy'))
      await shot(page, `transfers-export-busy-desktop-${locale}`)
      await page.click('[data-transfer-retry]')
      await waitState(page, 'ready')
      const meta = (await text(page, '[data-transfer-job] header p')).split(' · ')
      assert.equal(meta[0], messages.text('agentTransfers.export.backup'))
      assert.equal(meta.at(-1), messages.text('agentTransfers.job.attempt', { attempt: 2 }))
      assert.ok(backend.state.requests.some(request => request.path.endsWith('/retry') && JSON.parse(request.body).attempt === 1))
      assert.equal(backend.state.agents.find(agent => agent.id === 'worker').frozenForTransfer, false, 'Backup releases the freeze')
      assert.equal(await page.$('[data-transfer-still-frozen]'), null)
    } finally { await page.close() }
  }
})

test('a synchronous busy refusal names the Sessions; an expired Migrate export keeps Retry, Discard and Unfreeze; paused admissions', async () => {
  for (const [locale, messages] of [['en', en], ['zh-CN', zh]]) {
    const page = await open({ locale })
    try {
      await startExport(page, 'main', 'migrate')
      await page.waitForSelector('[data-transfer-export-error] [data-transfer-busy]')
      assert.equal(await text(page, '[data-transfer-export-error] p'), messages.text('agentTransfers.error.busy'))
      assert.equal(await text(page, '[data-transfer-export-error] [data-transfer-busy] p'), messages.text('agentTransfers.job.busy'))
      await shot(page, `transfers-export-refused-desktop-${locale}`)

      await startExport(page, 'research', 'migrate')
      await waitState(page, 'ready')
      const job = backend.state.jobs[0]
      backend.set(job.id, { state: 'expired', retryable: true, report: null, expiresAt: Date.now() - 1000 })
      await page.reload()
      await waitState(page, 'expired')
      assert.equal(await text(page, '[data-transfer-job] [data-transfer-actions]').then(value => value.length > 0), true)
      assert.ok(await page.$('[data-transfer-retry]'))
      assert.ok(await page.$('[data-transfer-dismiss]'))
      assert.equal(await page.$('[data-transfer-discard]'), null, 'nothing left to discard')
      assert.ok(await page.$('[data-transfer-unfreeze="research"]'))
      assert.equal(await page.$('[data-transfer-download]'), null)
      await shot(page, `transfers-export-expired-desktop-${locale}`)

      backend.state.capability = { export: true, import: false, admissions: false }
      await page.reload()
      await waitText(page, '[data-transfer-admissions-closed]', messages.text('agentTransfers.admissionsClosed'))
      assert.equal(await page.$('[data-transfer-retry]'), null, 'no retries while admissions are closed')
      assert.ok(await page.$('[data-transfer-unfreeze="research"]'), 'Unfreeze stays available')
      assert.ok(await page.$('[data-transfer-dismiss]'), 'Dismiss stays available')
      await shot(page, `transfers-admissions-closed-desktop-${locale}`)
    } finally { await page.close() }
  }
})

test('waiting for running work, a failure with the server\'s detail, and cleanup after a cancel', async () => {
  const cases = [
    ['export-settling', { operation: 'export', agent: 'research', mode: 'migrate', state: 'exporting', cancellable: true, progress: { phase: 'settling', bytes: 0, records: 0 } }, async (page, messages) => {
      await page.waitForSelector('[data-transfer-progress="settling"]')
      assert.match(await text(page, '[data-transfer-progress="settling"]'), new RegExp(messages.text('agentTransfers.phase.settling')))
      assert.ok(await page.$('[data-transfer-cancel]'))
      assert.equal(await page.$('[data-transfer-unfreeze]'), null, 'no Unfreeze during the snapshot')
      assert.equal(await text(page, '[data-transfer-occupied="working"]'), messages.text('agentTransfers.occupied'))
    }],
    ['export-failed', { operation: 'export', agent: 'worker', mode: 'backup', state: 'failed', error: { code: 'unsupported_agent', error: 'Sessions that use an external runtime: worker/claude.' } }, async (page, messages) => {
      await waitText(page, '[data-transfer-failure] p', messages.text('agentTransfers.error.unsupportedAgent'))
      assert.equal(await text(page, '[data-transfer-failure] p + p'), 'Sessions that use an external runtime: worker/claude.')
      assert.ok(await page.$('[data-transfer-retry]'), 'a failed attempt is retryable')
      assert.ok(await page.$('[data-transfer-dismiss]'))
      assert.equal(await page.$('[data-transfer-discard]'), null)
      // After the screenshot: Dismiss only leaves this page.
      return async () => {
        const before = backend.state.requests.length
        await page.click('[data-transfer-dismiss]')
        await page.waitForFunction(() => !document.querySelector('[data-transfer-failure]'))
        assert.equal(backend.state.requests.slice(before).some(request => request.method === 'DELETE'), false)
      }
    }],
    ['export-collision', { operation: 'export', agent: 'research', mode: 'migrate', state: 'failed', error: { code: 'invalid_package', error: 'Two Sessions would get the same name.', sessionIds: ['research/MyWork', 'research/mywork'] } }, async (page, messages) => {
      await waitText(page, '[data-transfer-sessions] p', messages.text('agentTransfers.job.sessionsInvolved'))
      assert.deepEqual(await page.$$eval('[data-transfer-sessions] li', items => items.map(item => item.textContent)), ['research/MyWork', 'research/mywork'])
      assert.equal(await page.$('[data-transfer-busy]'), null, 'no advice to wait or stop')
    }],
    ['export-cancelled', { operation: 'export', agent: 'research', mode: 'backup', state: 'cancelled' }, async page => {
      await page.waitForSelector('[data-transfer-export-again]')
      assert.equal(await page.$('[data-transfer-retry]'), null, 'a cancelled export is exported again')
      assert.equal(await page.$('[data-transfer-dismiss]'), null)
    }],
    ['export-cleanup', { operation: 'export', agent: 'research', mode: 'migrate', state: 'cancelled', cleanupPending: true }, async (page, messages) => {
      await waitText(page, '[data-transfer-cleanup]', messages.text('agentTransfers.job.cleanup'))
      assert.equal(await page.$eval('[data-transfer-export-submit]', button => button.disabled), true)
    }],
  ]
  for (const [name, job, check] of cases)
    for (const [locale, messages] of screenshotDir ? [['en', en], ['zh-CN', zh]] : [['en', en]]) {
      backend = createTransferBackend()
      backend.seed(job)
      const page = await open({ locale, fresh: false })
      try {
        await page.waitForSelector('[data-transfer-job]')
        const after = await check(page, messages)
        await shot(page, `transfers-${name}-desktop-${locale}`)
        await after?.()
      } finally { await page.close() }
    }
})

test('System › Agents marks a frozen Agent and unfreezes it', async () => {
  for (const [locale, messages, agentMessages] of [['en', en, agentsEn], ['zh-CN', zh, await catalog('systemAgents', 'zh-CN')]]) {
    const page = await open({ locale, view: 'agents' })
    try {
      await page.waitForSelector('[data-architecture-agent-id="archive"] [data-agent-frozen]')
      await waitText(page, '[data-agent-frozen-notice] span', agentMessages.text('systemAgents.inspector.frozen'))
      assert.equal(await page.$('[data-architecture-agent-id="research"] [data-agent-frozen]'), null)
      await shot(page, `system-agents-frozen-desktop-${locale}`)
      const question = confirmNext(page, true)
      await page.click('[data-agent-unfreeze]')
      assert.equal(await question, messages.text('agentTransfers.unfreezeConfirm', { agent: 'archive' }))
      await page.waitForFunction(() => !document.querySelector('[data-agent-frozen-notice]'))
      assert.equal(await page.$('[data-architecture-agent-id="archive"] [data-agent-frozen]'), null)
    } finally { await page.close() }
  }
})
