// Management › Agent transfers › Import, against the fixture backend with its import endpoints
// (agentTransferImportFixture.mjs): the section only where the server offers import, an upload whose
// parts are retried and resumed after a reload, the preview with conflicts, Import as, the display
// name, the review and paging, refusals at confirmation, a confirmation that comes back to review,
// preparing and applying through the restart, the receipt, and stale cards that act only on what
// they show. The main flow runs in English on a desktop and in Chinese on a phone;
// FOXWARM_SCREENSHOT_DIR runs every combination and collects screenshots of every state.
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
import { withImport } from './agentTransferImportFixture.mjs'
import { screenshotDir as screenshotDirFor } from './screenshots.mjs'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const entry = (path) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
const screenshotDir = screenshotDirFor(import.meta.url)
/** The shared transfer copy and the import area, as one catalog per language. */
async function messagesFor(locale) {
  const shared = await catalog('agentTransfers', locale), imported = await catalog('agentTransferImport', locale)
  return { text: (key, params) => (key.startsWith('agentTransferImport.') ? imported : shared).text(key, params) }
}
const en = await messagesFor('en'), zh = await messagesFor('zh-CN')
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
  if (fresh) backend = withImport(createTransferBackend())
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

/** A file of `size` bytes with content that differs per seed. */
async function scratchFile(name, size, seed = 1) {
  const bytes = Buffer.alloc(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 13 + seed * 101 + (index >> 11)) & 0xff
  const path = join(scratch, name)
  await writeFile(path, bytes)
  return { path, bytes }
}
const partHashes = (bytes) => [...Array(Math.ceil(bytes.length / PART)).keys()].map(index => createHash('sha256').update(bytes.subarray(index * PART, (index + 1) * PART)).digest('hex'))
const deletes = () => backend.state.requests.filter(request => request.method === 'DELETE').length

test('the import section and its subtitle appear only where the server offers import; a ready export file holds the slot', async () => {
  for (const [locale, messages] of [['en', en], ['zh-CN', zh]]) {
    backend = withImport(createTransferBackend())
    backend.state.capability = { export: true, import: false, admissions: true }
    let page = await open({ locale, fresh: false })
    try {
      await page.waitForSelector('[data-transfer-export-submit]')
      assert.equal(await page.$('[data-transfer-import]'), null)
      assert.equal(await text(page, '[data-agent-transfers] > section > p'), messages.text('agentTransfers.subtitle'))
    } finally { await page.close() }
    backend.state.capability = { export: true, import: true, admissions: true }
    page = await open({ locale, fresh: false })
    try {
      await page.waitForSelector('[data-transfer-import-choose]')
      assert.equal(await text(page, '[data-agent-transfers] > section > p'), messages.text('agentTransferImport.panelSubtitle'))
      assert.equal(await text(page, '[data-transfer-import] h2'), messages.text('agentTransferImport.title'))
      assert.equal(await page.$eval('[data-transfer-import-choose]', button => button.disabled), false)
      await shot(page, `transfers-import-offered-desktop-${locale}`)
    } finally { await page.close() }
    backend.seed({ operation: 'export', agent: 'research', mode: 'migrate', state: 'ready', bytes: 300 * 1024, sha256: 'a'.repeat(64), expiresAt: Date.now() + 3_600_000 })
    page = await open({ locale, fresh: false })
    try {
      await waitText(page, '[data-transfer-import] [data-transfer-occupied="ready"]', messages.text('agentTransfers.occupiedReady'))
      assert.equal(await page.$eval('[data-transfer-import-choose]', button => button.disabled), true)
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
        assert.equal(await text(page, '[data-transfer-preview] [id$="-name-hint"]'), messages.text('agentTransferImport.preview.mainNeedsName'))
        assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true)
        assert.ok(await page.$('[data-transfer-detail-kind="futureKind"]'), 'an unfamiliar kind shows as text')
        assert.match(await text(page, '[data-transfer-left-out] > p'), /futureStore/)
        assert.equal(await text(page, '[data-transfer-contents-note]'), messages.text('agentTransferImport.report.timersPaused'))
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
        assert.equal(await text(page, '[data-transfer-renamed]'), messages.text('agentTransferImport.preview.renamed', { source: 'main', agent: 'previous' }))
        // The package's display name is used here already, so the suggestion adds the new ID.
        assert.equal(await page.$eval('[data-transfer-display-name]', input => input.value), 'Research desk (previous)')
        assert.equal(await text(page, '[data-transfer-display-taken]'), messages.text('agentTransferImport.preview.displayNameTaken'))
        assert.match(await text(page, '[data-transfer-review-memory]'), /memory\/MEMORY\.md/)
        assert.match(await text(page, '[data-transfer-review-rules]'), /^\D*3\D*$/)
        assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true, 'Import waits for the review')
        // Renames that all follow Import as start collapsed, with one expander for the list's own total.
        assert.equal(await page.$$eval('[data-transfer-detail-kind="remap"] li', items => items.length), 0)
        assert.equal(await text(page, '[data-transfer-detail-toggle="remap"]'), messages.text('agentTransferImport.report.showAll', { count: 124 }))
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
        await waitText(page, '[data-transfer-preview] p[role=alert]', messages.text('agentTransferImport.job.notStartedBusy'))
        assert.match(await text(page, '[data-transfer-commit-busy]'), /research\/review/)
        // An import's busy Sessions are the destination's; its advice is its own, not the export's.
        assert.equal(await text(page, '[data-transfer-commit-busy] [data-transfer-busy] p'), messages.text('agentTransferImport.job.busy'))
        await page.waitForFunction(() => document.querySelector('[data-transfer-commit]')?.disabled === false)

        // Accepted, but work here doesn't settle: the import comes back as a fresh preview to review again.
        backend.state.commitReturns = [{ code: 'busy', sessionIds: ['research/review'] }]
        await page.click('[data-transfer-commit]')
        await page.waitForSelector('[data-transfer-not-started="busy"]', { timeout: 15000 })
        assert.equal(await text(page, '[data-transfer-not-started] p'), messages.text('agentTransferImport.job.notStartedBusy'))
        assert.match(await text(page, '[data-transfer-busy]'), /research\/review/)
        assert.equal(await text(page, '[data-transfer-busy] p'), messages.text('agentTransferImport.job.busy'))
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
        assert.equal(await text(page, '[data-transfer-imported] p'), messages.text('agentTransferImport.job.imported', { agent: 'previous' }))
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
      assert.equal(await text(page, '[data-transfer-upload="waiting"] p'), messages.text('agentTransferImport.upload.resume', { name: 'resume.fwagent', size: '3 MB' }))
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

test('validation, refused files with and without Sessions, preparing and applying', async () => {
  const size = 3 * PART + PART / 2
  const cases = [
    ['import-validating', { operation: 'import', state: 'validating', bytes: size, cancellable: true, progress: { phase: 'checking', bytes: 2 * PART, totalBytes: size, records: 0 } }, async (page) => {
      await page.waitForSelector('[data-transfer-progress="checking"]')
      assert.ok(await page.$('[data-transfer-cancel]'))
    }],
    // As the server reports a failed import: it keeps its upload, can be retried until it expires, and can be discarded.
    ['import-failed', { operation: 'import', state: 'failed', retryable: true, cancellable: true, expiresAt: Date.now() + 3_600_000, bytes: size, error: { code: 'unsupported_agent', error: 'Sessions that use an external runtime: helper/claude.' } }, async (page, messages) => {
      await waitText(page, '[data-transfer-failure] p', messages.text('agentTransfers.error.unsupportedAgent'))
      assert.equal(await text(page, '[data-transfer-failure] p + p'), 'Sessions that use an external runtime: helper/claude.')
      assert.ok(await page.$('[data-transfer-retry]'))
      assert.equal(await text(page, '[data-transfer-discard]'), messages.text('agentTransferImport.job.discardUpload'))
      assert.equal(await page.$('[data-transfer-dismiss]'), null)
      assert.equal(await page.$('[data-transfer-cancel]'), null)
    }],
    ['import-failed-sessions', { operation: 'import', state: 'failed', retryable: true, cancellable: true, expiresAt: Date.now() + 3_600_000, bytes: size, error: { code: 'invalid_package', error: 'A Session’s state is too large: main/huge.', sessionIds: ['main/huge'] } }, async (page, messages) => {
      await waitText(page, '[data-transfer-failure] p', messages.text('agentTransferImport.error.invalidPackage'))
      assert.equal(await text(page, '[data-transfer-failure] p + p'), 'A Session’s state is too large: main/huge.')
      // Sessions a refusal names without advice to wait or stop.
      assert.equal(await text(page, '[data-transfer-sessions="invalid_package"] p'), messages.text('agentTransfers.job.sessionsInvolved'))
      assert.equal(await page.$('[data-transfer-busy]'), null)
    }],
    ['import-preparing', { operation: 'import', state: 'confirmed', agent: 'main', importAs: 'previous', bytes: size, progress: { phase: 'preparing', bytes: 0, records: 0 } }, async (page, messages) => {
      await page.waitForSelector('[data-transfer-progress="preparing"]')
      assert.match(await text(page, '[data-transfer-progress="preparing"]'), new RegExp(messages.text('agentTransferImport.phase.preparing')))
      assert.equal(await page.$('[data-transfer-restart-note]'), null, 'no restart while the files are prepared')
      assert.equal(await page.$('[data-transfer-actions]'), null, 'nothing to do while the import is confirmed')
    }],
    ['import-applying', { operation: 'import', state: 'applying', agent: 'main', importAs: 'previous', bytes: size, progress: { phase: 'publishing', bytes: 0, records: 21_000 } }, async (page, messages) => {
      await waitText(page, '[data-transfer-restart-note]', messages.text('agentTransferImport.job.applying'))
    }],
  ]
  for (const [name, job, check] of cases)
    for (const [locale, messages] of screenshotDir ? [['en', en], ['zh-CN', zh]] : [['en', en]]) {
      backend = withImport(createTransferBackend())
      backend.seed(job)
      const page = await open({ locale, fresh: false })
      try {
        await page.waitForSelector('[data-transfer-job]')
        await check(page, messages)
        await shot(page, `transfers-${name}-desktop-${locale}`)
      } finally { await page.close() }
    }
})

test('a failed import holds the slot until its upload is discarded; a stale Discard over a retried attempt sends nothing', async () => {
  for (const [locale, messages] of screenshotDir ? [['en', en], ['zh-CN', zh]] : [['en', en]]) {
    backend = withImport(createTransferBackend())
    const failed = backend.seed({ operation: 'import', state: 'failed', retryable: true, cancellable: true, bytes: PART, agent: 'main', importAs: 'previous', expiresAt: Date.now() + 3_600_000, error: { code: 'digest_mismatch', error: 'damaged' } })
    const page = await open({ locale, fresh: false })
    try {
      // Both forms say how to free the slot.
      await waitText(page, '[data-transfer-export] [data-transfer-occupied="failed-upload"]', messages.text('agentTransferImport.occupiedFailed'))
      assert.equal(await text(page, '[data-transfer-import] [data-transfer-occupied="failed-upload"]'), messages.text('agentTransferImport.occupiedFailed'))
      assert.equal(await page.$eval('[data-transfer-import-choose]', button => button.disabled), true)
      assert.equal(await page.$eval('[data-transfer-export-submit]', button => button.disabled), true)
      assert.ok(await page.$('[data-transfer-retry]'))
      await shot(page, `transfers-import-failed-holds-desktop-${locale}`)

      // Retried elsewhere while the question is open: the old Discard sends nothing and shows attempt 2.
      const retried = new Promise((resolve, reject) => page.once('dialog', async dialog => {
        try {
          const response = await fetch(`${origin}/api/agent-transfers/${failed.id}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ attempt: 1 }) })
          assert.equal(response.status, 202)
          resolve(dialog.message())
          await dialog.accept()
        } catch (error) { reject(error) }
      }))
      await page.click('[data-transfer-discard]')
      assert.equal(await retried, messages.text('agentTransferImport.job.discardUploadConfirm'))
      await page.waitForSelector('[data-transfer-preview]', { timeout: 15000 })
      assert.ok((await text(page, '[data-transfer-job] header p')).includes(messages.text('agentTransfers.job.attempt', { attempt: 2 })))
      assert.equal(deletes(), 0)

      // Attempt 2 fails too; Discard upload releases it, and a new transfer can start.
      backend.set(failed.id, { state: 'failed', retryable: true, cancellable: true, planRevision: null, report: null, error: { code: 'digest_mismatch', error: 'damaged' } })
      await page.reload()
      await page.waitForSelector('[data-transfer-discard]', { timeout: 15000 })
      const question = confirmNext(page, true)
      await page.click('[data-transfer-discard]')
      await question
      await page.waitForFunction(() => !document.querySelector('[data-transfer-job]'), { timeout: 15000 })
      assert.equal(deletes(), 1)
      assert.equal(backend.state.jobs.find(job => job.id === failed.id).state, 'cancelled')
      await page.waitForFunction(() => document.querySelector('[data-transfer-import-choose]')?.disabled === false, { timeout: 15000 })
      assert.equal(await page.$('[data-transfer-occupied]'), null)
    } finally { await page.close() }
  }
})

test('stale import cards: Dismiss on an expired import stays on this page, and an old Cancel acts only on the plan it showed while it can', async () => {
  backend = withImport(createTransferBackend())
  const expired = backend.seed({ operation: 'import', state: 'expired', retryable: false, bytes: PART })
  let page = await open({ locale: 'en', fresh: false })
  try {
    await page.waitForSelector('[data-transfer-dismiss]')
    assert.equal(await page.$('[data-transfer-discard]'), null)
    await page.click('[data-transfer-dismiss]')
    await page.waitForFunction(() => !document.querySelector('[data-transfer-job]'))
    assert.equal(deletes(), 0)
    assert.equal(backend.state.jobs.find(job => job.id === expired.id).state, 'expired')
    assert.ok(await page.$(`[data-transfer-history-job="${expired.id}"]`))
  } finally { await page.close() }

  backend = withImport(createTransferBackend())
  const job = backend.seed({ operation: 'import', state: 'preview', cancellable: true, bytes: PART, agent: 'main', importAs: 'previous', planRevision: 'rev-a', report: backend.importReport('previous', backend.state.agents).report, expiresAt: Date.now() + 3_600_000 })
  page = await open({ locale: 'en', fresh: false })
  try {
    await page.waitForSelector('[data-transfer-preview] [data-transfer-cancel]')
    // While the question is open, another page plans the import again under another name.
    const replanned = new Promise((resolve, reject) => page.once('dialog', async dialog => {
      try {
        backend.set(job.id, { importAs: 'elsewhere', planRevision: 'rev-b', report: backend.importReport('elsewhere', backend.state.agents).report })
        resolve(dialog.message())
        await dialog.accept()
      } catch (error) { reject(error) }
    }))
    await page.click('[data-transfer-preview] [data-transfer-cancel]')
    assert.equal(await replanned, en.text('agentTransferImport.job.cancelConfirm'))
    // The card shows the new plan instead of cancelling it.
    await page.waitForFunction(() => document.querySelector('[data-transfer-import-as]')?.value === 'elsewhere', { timeout: 15000 })
    assert.equal(deletes(), 0)
    assert.equal(backend.state.jobs.find(entry => entry.id === job.id).state, 'preview')

    // Another page confirms it while the question is open: no longer cancellable, so it shows as it is.
    const confirmed = new Promise((resolve, reject) => page.once('dialog', async dialog => {
      try {
        backend.set(job.id, { state: 'confirmed', cancellable: false, progress: { phase: 'preparing', bytes: 0, records: 0 } })
        resolve()
        await dialog.accept()
      } catch (error) { reject(error) }
    }))
    await page.click('[data-transfer-preview] [data-transfer-cancel]')
    await confirmed
    await page.waitForSelector('[data-transfer-progress="preparing"]', { timeout: 15000 })
    assert.equal(deletes(), 0)

    // The same plan, still cancellable: Cancel import cancels it.
    backend.set(job.id, { state: 'preview', cancellable: true, progress: { phase: 'preview', bytes: PART, totalBytes: PART, records: 0 } })
    await page.reload()
    await page.waitForSelector('[data-transfer-preview] [data-transfer-cancel]', { timeout: 15000 })
    const question = confirmNext(page, true)
    await page.click('[data-transfer-preview] [data-transfer-cancel]')
    await question
    await waitState(page, 'cancelled')
    assert.equal(deletes(), 1)
  } finally { await page.close() }
})
