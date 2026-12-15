// Setup › Agent transfers and the frozen state in System › Agents, against a fixture backend that
// follows the administrator transfer contract (agentTransferFixture.mjs): both export modes, the
// download to disk, busy refusals, discard and Unfreeze after expiry; the resumable upload with
// retries and a resume after reload, the preview with conflicts and Import as, confirmation through
// the restart; a denied principal, the capability absent, file mode and paused admissions.
// The main flows run in English on a desktop and in Chinese on a phone. AGENT_TRANSFERS_SCREENSHOT_DIR
// runs every combination and collects screenshots of every state.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { catalog } from './i18nCatalog.mjs'
import { createTransferBackend } from './agentTransferFixture.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const entry = (path) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const screenshotDir = process.env.AGENT_TRANSFERS_SCREENSHOT_DIR
const en = await catalog('agentTransfers'), zh = await catalog('agentTransfers', 'zh-CN')
const agentsEn = await catalog('systemAgents')
const PART = 1_048_576
/** [locale, catalog, phone] combinations of the main flows. */
const layouts = screenshotDir
  ? [['en', en, false], ['en', en, true], ['zh-CN', zh, false], ['zh-CN', zh, true]]
  : [['en', en, false], ['zh-CN', zh, true]]
let backend, browser, server, origin, scratch

async function fixtureBundle() {
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import SetupView from ${entry('../src/components/SetupView.tsx')}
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
      React.createElement('div', { style: { height: '100vh' } }, view === 'agents' ? React.createElement(Agents) : React.createElement(SetupView, { tabRequest: { tab: 'transfers', nonce: 1 } }))))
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

async function startExport(page, agent, mode) {
  await page.waitForSelector('#agent-transfer-export-agent')
  await page.select('#agent-transfer-export-agent', agent)
  await page.click(`[data-transfer-mode="${mode}"] input`)
  await page.click('[data-transfer-export-submit]')
}

/** A file of `size` bytes with content that differs per seed. */
async function scratchFile(name, size, seed = 1) {
  const bytes = Buffer.alloc(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 13 + seed * 101 + (index >> 11)) & 0xff
  const path = join(scratch, name)
  await writeFile(path, bytes)
  return { path, bytes }
}
const partHashes = (bytes) => [...Array(Math.ceil(bytes.length / PART)).keys()].map(index => createHash('sha256').update(bytes.subarray(index * PART, (index + 1) * PART)).digest('hex'))

test('without the capability there is no tab and no transfer request; a denied principal sees why', async () => {
  backend = createTransferBackend()
  backend.state.capability = null
  let page = await open({ fresh: false })
  try {
    await page.waitForSelector('[data-setup-tab="appearance"]')
    await page.waitForSelector('[data-setup-tab="models"] [data-setup-tab-status]')
    assert.equal(await page.$('[data-setup-tab="transfers"]'), null)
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
        assert.equal(await text(page, '[data-setup-tab="transfers"]'), messages.text('agentTransfers.tab'))
        assert.equal(await text(page, '[data-transfer-credentials] p'), messages.text('agentTransfers.export.credentialsTitle'))
        assert.match(await text(page, '[data-transfer-credentials]'), new RegExp(messages.text('agentTransfers.export.credentialsBody').slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        assert.ok(await page.$('[data-transfer-frozen-agent="archive"]'), 'an Agent frozen by an earlier transfer is listed')
        assert.equal(await page.$eval('[data-transfer-export-submit]', button => button.disabled), true)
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
    const discard = confirmNext(page, true)
    await page.click('[data-transfer-discard]')
    assert.equal(await discard, en.text('agentTransfers.job.discardConfirm'))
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
      await page.waitForSelector('#agent-transfer-export-agent')
      await page.select('#agent-transfer-export-agent', 'archive')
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
      await shot(page, `transfers-export-refused-desktop-${locale}`)

      await startExport(page, 'research', 'migrate')
      await waitState(page, 'ready')
      const job = backend.state.jobs[0]
      backend.set(job.id, { state: 'expired', retryable: true, report: null, expiresAt: Date.now() - 1000 })
      await page.reload()
      await waitState(page, 'expired')
      assert.equal(await text(page, '[data-transfer-job] [data-transfer-actions]').then(value => value.length > 0), true)
      assert.ok(await page.$('[data-transfer-retry]'))
      assert.ok(await page.$('[data-transfer-discard]'))
      assert.ok(await page.$('[data-transfer-unfreeze="research"]'))
      assert.equal(await page.$('[data-transfer-download]'), null)
      await shot(page, `transfers-export-expired-desktop-${locale}`)

      backend.state.capability = { export: true, import: true, admissions: false }
      await page.reload()
      await waitText(page, '[data-transfer-admissions-closed]', messages.text('agentTransfers.admissionsClosed'))
      assert.equal(await page.$('[data-transfer-retry]'), null, 'no retries while admissions are closed')
      assert.ok(await page.$('[data-transfer-unfreeze="research"]'), 'Unfreeze stays available')
      assert.equal(await page.$eval('[data-transfer-import-choose]', button => button.disabled), true)
      await shot(page, `transfers-admissions-closed-desktop-${locale}`)
    } finally { await page.close() }
  }
})

test('file mode offers export only', async () => {
  for (const [locale, messages] of [['en', en], ['zh-CN', zh]]) {
    backend = createTransferBackend()
    backend.state.capability = { export: true, import: false, admissions: true }
    const page = await open({ locale, fresh: false })
    try {
      await waitText(page, '[data-transfer-import-unavailable]', messages.text('agentTransfers.import.unavailable'))
      assert.equal(await page.$('[data-transfer-import-choose]'), null)
      assert.ok(await page.$('[data-transfer-export-submit]'))
      await shot(page, `transfers-file-mode-desktop-${locale}`)
    } finally { await page.close() }
  }
})

test('import: parts retried after 503 and 429 with Retry-After, the preview with conflicts, Import as, review and confirmation through the restart', async () => {
  for (const [locale, messages, mobile] of layouts) {
      const page = await open({ locale, mobile })
      const suffix = `${mobile ? 'mobile' : 'desktop'}-${locale}`
      try {
        const { path, bytes } = await scratchFile(`main-${locale}-${mobile}.fwagent`, 3 * PART + PART / 2)
        backend.state.failParts = { 1: [{ status: 503, retryAfter: 1 }], 2: [{ status: 429, code: 'capacity', retryAfter: 1 }] }
        await page.waitForSelector('[data-transfer-import-file]')
        await (await page.$('[data-transfer-import-file]')).uploadFile(path)
        await page.waitForSelector('[data-transfer-upload-waiting]', { timeout: 15000 })
        await shot(page, `transfers-import-uploading-${suffix}`)
        await waitState(page, 'preview')
        const job = backend.state.jobs[0]
        assert.deepEqual(job.partSha256, partHashes(bytes))
        const sent = backend.state.parts.filter(part => part.job === job.id)
        assert.deepEqual(sent.map(part => part.index), [0, 1, 1, 2, 2, 3], 'one request at a time, each failure retried')

        // `main` needs a new name: the preview is blocked until one is chosen.
        await page.waitForSelector('[data-transfer-conflict="name_required"]')
        assert.equal(await text(page, '[data-transfer-preview] [id$="-name-hint"]'), messages.text('agentTransfers.preview.mainNeedsName'))
        assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true)
        assert.ok(await page.$('[data-transfer-detail-kind="futureKind"]'), 'an unfamiliar kind shows as text')
        assert.match(await text(page, '[data-transfer-left-out] > p'), /futureStore/)
        await shot(page, `transfers-import-preview-name-required-${suffix}`)

        // A collision with an existing Agent.
        await page.type('[data-transfer-import-as]', 'research')
        await page.click('[data-transfer-check-name]')
        await page.waitForSelector('[data-transfer-conflict="agent_conflict"]', { timeout: 15000 })
        assert.equal(await page.$eval('[data-transfer-import-as]', input => input.value), 'research')
        await shot(page, `transfers-import-preview-conflict-${suffix}`)

        // A free name: conflict-free, renamed, review required.
        await page.$eval('[data-transfer-import-as]', input => input.select())
        await page.keyboard.press('Backspace')
        await page.type('[data-transfer-import-as]', 'previous')
        await page.click('[data-transfer-check-name]')
        await page.waitForSelector('[data-transfer-renamed]', { timeout: 15000 })
        assert.equal(await page.$('[data-transfer-conflicts]'), null)
        assert.equal(await text(page, '[data-transfer-renamed]'), messages.text('agentTransfers.preview.renamed', { source: 'main', agent: 'previous' }))
        // The package's display name is used here already, so the suggestion adds the new ID.
        assert.equal(await page.$eval('[data-transfer-display-name]', input => input.value), 'Research desk (previous)')
        assert.equal(await text(page, '[data-transfer-display-taken]'), messages.text('agentTransfers.preview.displayNameTaken'))
        assert.match(await text(page, '[data-transfer-review-memory]'), /memory\/MEMORY\.md/)
        assert.match(await text(page, '[data-transfer-review-rules]'), /^\D*3\D*$/)
        assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true, 'Import waits for the review')
        // Renames that all follow Import as start collapsed, with one expander for the list's own total.
        assert.equal(await page.$$eval('[data-transfer-detail-kind="remap"] li', items => items.length), 0)
        assert.equal(await text(page, '[data-transfer-detail-toggle="remap"]'), messages.text('agentTransfers.report.showAll', { count: 124 }))
        // The exception keeps its names visible.
        assert.equal(await page.$$eval('[data-transfer-detail-kind="droppedIdentity"] li', items => items.length), 1)
        await page.click('[data-transfer-detail-toggle="remap"]')
        await page.waitForFunction(() => document.querySelectorAll('[data-transfer-detail-kind="remap"] li').length === 124)
        assert.equal(await text(page, '[data-transfer-detail-toggle="remap"]'), messages.text('agentTransfers.report.showLess'))
        await page.click('[data-transfer-detail-toggle="remap"]')
        await page.waitForFunction(() => document.querySelectorAll('[data-transfer-detail-kind="remap"] li').length === 0)
        await page.click('[data-transfer-reviewed]')
        assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), false)
        assert.ok(await noHorizontalScroll(page))
        await shot(page, `transfers-import-preview-ready-${suffix}`)

        // Transfers are busy: the preview stays, with the review kept, and Import can be sent again.
        backend.state.commitCapacity = 1
        await page.click('[data-transfer-commit]')
        await waitText(page, '[data-transfer-preview] p[role=alert]', messages.text('agentTransfers.error.capacity'))
        await page.waitForFunction(() => document.querySelector('[data-transfer-commit]')?.disabled === false)
        assert.equal(await page.$eval('[data-transfer-reviewed]', input => input.checked), true)
        assert.equal(await page.$eval('[data-transfer-import-as]', input => input.value), 'previous')
        await shot(page, `transfers-import-capacity-${suffix}`)

        // Work running here refuses the confirmation at once; the preview stays as it is.
        backend.state.commitBusy = ['research/review']
        await page.click('[data-transfer-commit]')
        await waitText(page, '[data-transfer-preview] p[role=alert]', messages.text('agentTransfers.job.notStartedBusy'))
        assert.match(await text(page, '[data-transfer-commit-busy]'), /research\/review/)
        await page.waitForFunction(() => document.querySelector('[data-transfer-commit]')?.disabled === false)

        // Accepted, but work here doesn't settle: the import comes back as a fresh preview to review again.
        backend.state.commitReturns = [{ code: 'busy', sessionIds: ['research/review'] }]
        await page.click('[data-transfer-commit]')
        await page.waitForSelector('[data-transfer-not-started="busy"]', { timeout: 15000 })
        assert.equal(await text(page, '[data-transfer-not-started] p'), messages.text('agentTransfers.job.notStartedBusy'))
        assert.match(await text(page, '[data-transfer-busy]'), /research\/review/)
        assert.equal(await page.$eval('[data-transfer-reviewed]', input => input.checked), false)
        assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true)
        assert.equal(await page.$eval('[data-transfer-display-name]', input => input.value), 'Research desk (previous)')
        await shot(page, `transfers-import-returned-busy-${suffix}`)
        await page.click('[data-transfer-reviewed]')

        backend.state.outage = 3
        await page.click('[data-transfer-commit]')
        await page.waitForSelector('[data-transfer-reconnecting]', { timeout: 15000 })
        await shot(page, `transfers-import-applying-${suffix}`)
        await waitState(page, 'complete')
        assert.equal(await text(page, '[data-transfer-imported] p'), messages.text('agentTransfers.job.imported', { agent: 'previous' }))
        // The secrets to add again, from the completed receipt; no report body after the import.
        assert.match(await text(page, '[data-transfer-imported]'), /OPENAI_API_KEY/)
        assert.equal(await page.$('[data-transfer-report]'), null)
        assert.ok(backend.state.agents.some(agent => agent.id === 'previous'))
        const commits = backend.state.requests.filter(request => request.path.endsWith('/commit'))
        // The refused confirmation and the accepted one are the same request; after the new review, a new one.
        assert.equal(commits.length, 4)
        assert.equal(commits[1].body, commits[0].body)
        assert.equal(commits[2].body, commits[0].body)
        assert.notEqual(JSON.parse(commits[3].body).requestId, JSON.parse(commits[2].body).requestId)
        assert.equal(JSON.parse(commits[3].body).planRevision, `${JSON.parse(commits[2].body).planRevision}-again`)
        assert.deepEqual(Object.keys(JSON.parse(commits[0].body)).sort(), ['displayName', 'planRevision', 'requestId', 'reviewed'])
        assert.equal(JSON.parse(commits[3].body).displayName, 'Research desk (previous)')
        assert.equal(backend.state.agents.find(agent => agent.id === 'previous').displayName, 'Research desk (previous)')
        await shot(page, `transfers-import-complete-${suffix}`)
      } finally { await page.close() }
    }
})

test('an interrupted upload resumes after reload with only the missing parts; another file sends nothing', async () => {
  for (const [locale, messages] of screenshotDir ? [['en', en], ['zh-CN', zh]] : [['en', en]]) {
    const page = await open({ locale })
    try {
      const { path } = await scratchFile('resume.fwagent', 3 * PART + 1234, 7)
      const { path: other } = await scratchFile('other.fwagent', 3 * PART + 1234, 8)
      backend.state.holdPart = 2
      await page.waitForSelector('[data-transfer-import-file]')
      await (await page.$('[data-transfer-import-file]')).uploadFile(path)
      while (!backend.state.heldPart) await sleep(20)
      const job = backend.state.jobs[0]
      // Reload while part 2 is in flight; the server never acknowledges it.
      await page.reload()
      await page.waitForSelector('[data-transfer-upload="waiting"]', { timeout: 15000 })
      assert.equal(await text(page, '[data-transfer-upload="waiting"] p'), messages.text('agentTransfers.upload.resume', { name: 'resume.fwagent', size: '3 MB' }))
      await shot(page, `transfers-import-interrupted-desktop-${locale}`)
      const before = backend.state.parts.length

      // A different file is refused before any part is sent.
      await (await page.$('[data-transfer-file-again]')).uploadFile(other)
      await page.waitForSelector('[data-transfer-upload="mismatch"]', { timeout: 15000 })
      assert.equal(backend.state.parts.length, before)
      await shot(page, `transfers-import-mismatch-desktop-${locale}`)

      await (await page.$('[data-transfer-file-again]')).uploadFile(path)
      await waitState(page, 'preview')
      const resumed = backend.state.parts.slice(before).filter(part => part.job === job.id).map(part => part.index)
      assert.deepEqual(resumed, [2, 3], 'only the missing parts are sent again')
    } finally {
      backend.releasePart()
      await page.close()
    }
  }
})

test('validation, a refused file, preparing and applying, and cleanup after a cancel', async () => {
  const size = 3 * PART + PART / 2
  const cases = [
    ['import-validating', { operation: 'import', state: 'validating', bytes: size, cancellable: true, progress: { phase: 'checking', bytes: 2 * PART, totalBytes: size, records: 0 } }, async (page) => {
      await page.waitForSelector('[data-transfer-progress="checking"]')
      assert.ok(await page.$('[data-transfer-cancel]'))
    }],
    ['import-failed', { operation: 'import', state: 'failed', bytes: size, error: { code: 'unsupported_agent', error: 'Sessions that use an external runtime: helper/claude.' } }, async (page, messages) => {
      await waitText(page, '[data-transfer-failure] p', messages.text('agentTransfers.error.unsupportedAgent'))
      assert.equal(await text(page, '[data-transfer-failure] p + p'), 'Sessions that use an external runtime: helper/claude.')
      assert.ok(await page.$('[data-transfer-discard]'))
      assert.equal(await page.$('[data-transfer-retry]'), null)
    }],
    ['import-preparing', { operation: 'import', state: 'confirmed', agent: 'main', importAs: 'previous', bytes: size, progress: { phase: 'preparing', bytes: 0, records: 0 } }, async (page, messages) => {
      await page.waitForSelector('[data-transfer-progress="preparing"]')
      assert.match(await text(page, '[data-transfer-progress="preparing"]'), new RegExp(messages.text('agentTransfers.phase.preparing')))
      assert.equal(await page.$('[data-transfer-restart-note]'), null, 'no restart while the files are prepared')
      assert.equal(await page.$('[data-transfer-actions]'), null, 'nothing to do while the import is confirmed')
    }],
    ['import-applying', { operation: 'import', state: 'applying', agent: 'main', importAs: 'previous', bytes: size, progress: { phase: 'publishing', bytes: 0, records: 21_000 } }, async (page, messages) => {
      await waitText(page, '[data-transfer-restart-note]', messages.text('agentTransfers.job.applying'))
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
        await check(page, messages)
        await shot(page, `transfers-${name}-desktop-${locale}`)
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
