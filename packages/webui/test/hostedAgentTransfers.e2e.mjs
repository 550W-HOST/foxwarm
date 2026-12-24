// A hosted tenant's original App, on PostgreSQL and S3, with the real Agent transfer routes:
// Setup › Agent transfers exports an Agent with Migrate (downloaded to disk with the job's digest,
// resumable by Range), then imports packages into the populated tenant through the UI: the
// exported Agent under a free name after a refused collision, and `main` from another
// installation renamed after an upload interrupted by a reload resumes with only the missing parts.
// Each import is reviewed and confirmed, the tenant restarts briefly while the page reconnects, and
// the imported Sessions arrive with history, paused timers and the secrets to add again; an
// imported Session answers a new message.
// Needs the hosted fixtures (FOXWARM_TEST_PG_PREFIX, FOXWARM_TEST_VERSITYGW), a Debug build of
// Main and Chromium. FOXWARM_SCREENSHOT_DIR=<dir> writes screenshots of the import states.
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
testEnvironment.initializeTestEnvironment()
import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { processEnvironment } from '../../../deploy/hosted/drills/env-process.mjs'
import { chooseManagementSection, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { buildMainPackage } from './agentTransferSource.mjs'
import { catalog } from './i18nCatalog.mjs'
import { chooseSelectOption } from './selectDriver.mjs'
import { screenshotDir } from './screenshots.mjs'
import { answerConfirm } from './confirmDialogDriver.mjs'

const repo = resolve(new URL('../../..', import.meta.url).pathname)
const build = join(repo, 'dotnet/Foxwarm/bin/Debug/net10.0')
const missing = !process.env.FOXWARM_TEST_PG_PREFIX || !process.env.FOXWARM_TEST_VERSITYGW ? 'Needs FOXWARM_TEST_PG_PREFIX and FOXWARM_TEST_VERSITYGW.' : false
const screenshots = screenshotDir(import.meta.url)
/** The shared transfer copy and the import area, as one catalog per language. */
async function messagesFor(locale) {
  const shared = await catalog('agentTransfers', locale), imported = await catalog('agentTransferImport', locale)
  return { text: (key, params) => (key.startsWith('agentTransferImport.') ? imported : shared).text(key, params) }
}
const en = await messagesFor('en'), zh = await messagesFor('zh-CN')
const timersEn = await catalog('systemTimers')

let root, env, browser, page, origin, token, exported, sourcePackage, source
const errors = []
const completed = []
const findings = {}

const api = async (method, path, body) => {
  const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: response.status, body: await response.json().catch(() => ({})) }
}
const frozen = async agent => !!(await api('GET', '/api/agents')).body.agents.find(entry => entry.id === agent)?.frozenForTransfer
const latestJob = async () => (await api('GET', '/api/agent-transfers')).body.jobs[0]
const text = selector => page.$eval(selector, element => element.textContent)
const waitState = (state, timeout = 60_000) => page.waitForSelector(`[data-transfer-job] [data-transfer-state="${state}"]`, { timeout })
const confirmNext = () => new Promise(resolve => page.once('dialog', dialog => { resolve(dialog.message()); void dialog.accept() }))
const history = async id => JSON.stringify((await api('GET', `/api/sessions/${encodeURIComponent(id)}/history`)).body)

async function shoot(name) {
  if (!screenshots) return
  await mkdir(screenshots, { recursive: true })
  // Setup scrolls inside its panel, so the viewport grows by the panel's overflow for the shot.
  const viewport = page.viewport()
  const extra = await page.evaluate(() => {
    const panel = document.querySelector('[data-setup-section="transfers"]:not([hidden])')
    return panel ? panel.scrollHeight - panel.clientHeight : 0
  })
  if (extra > 0) await page.setViewport({ ...viewport, height: viewport.height + extra })
  await sleep(250)
  await page.screenshot({ path: join(screenshots, name + '.png'), captureBeyondViewport: false })
  if (extra > 0) await page.setViewport(viewport)
}
const DESKTOP = { width: 1280, height: 860 }, MOBILE = { width: 390, height: 844, isMobile: true, hasTouch: true }
async function layout(locale, viewport = DESKTOP) {
  await page.setViewport(viewport)
  await page.evaluate(value => value ? localStorage.setItem('foxwarm_locale_v1', value) : localStorage.removeItem('foxwarm_locale_v1'), locale === 'en' ? null : locale)
  await page.reload({ waitUntil: 'networkidle0' })
  await openTransfers()
}
async function openTransfers() {
  await page.evaluate(() => { location.hash = 'setup' })
  await page.waitForSelector('[data-setup-section="appearance"]', { visible: true })
  await chooseManagementSection(page, 'transfers')
  await page.waitForSelector('#agent-transfer-export-agent')
}
async function openSession(id) {
  await page.evaluate(() => { location.hash = '' })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`[data-chat-session-id="${id}"] [data-composer-action]`)
}
/** Records the tenant's availability from outside the browser until stopped. */
function watchAvailability() {
  const samples = []
  let active = true
  const loop = (async () => {
    while (active) {
      const at = Date.now()
      let status = 0
      try { status = (await fetch(origin + '/api/agents', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10_000) })).status } catch { /* unreachable */ }
      samples.push([at, status, Date.now() - at])
      await sleep(50)
    }
  })()
  return async () => {
    active = false
    await loop
    const down = samples.filter(([, status]) => status !== 200)
    // Requests held through the hand-off show as latency; refused ones as other statuses.
    return { samples: samples.length, unavailableMs: down.length ? down.at(-1)[0] - down[0][0] : 0, statuses: [...new Set(down.map(([, status]) => status))], slowestMs: Math.max(0, ...samples.map(([, , took]) => took)) }
  }
}
const mock = async (path, body) => (await fetch(env.mockUrl + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()

/**
 * Confirms the reviewed preview while work here can't settle: a table lock holds the import's file
 * preparation, a turn starts in evals/runner meanwhile and stays open, then the lock is released.
 * The import comes back as a preview naming the busy Session and needing a new review; the turn is
 * then released and the preview reviewed again.
 */
async function returnedBusy() {
  const prefix = process.env.FOXWARM_TEST_PG_PREFIX
  const lock = spawn(join(prefix, 'usr/lib/postgresql/18/bin/psql'), ['-X', '-q', '-At', env.replicaEnv('r1').FOXWARM_MIGRATE_DATABASE_URL], {
    env: { ...process.env, LD_LIBRARY_PATH: join(prefix, 'usr/lib/x86_64-linux-gnu'), LC_ALL: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let output = ''
  lock.stdout.on('data', chunk => (output += chunk))
  lock.stderr.on('data', chunk => (output += chunk))
  lock.stdin.write("BEGIN;\nLOCK TABLE agent_import_charges IN ACCESS EXCLUSIVE MODE;\nSELECT 'locked';\n")
  await until(() => output.includes('locked') || null, 'the table lock: ' + output, 15_000)
  await mock('/__drill/script', { key: 'busyhold', rounds: [{ hold: true }] })
  const commits = []
  const record = request => { if (request.method() === 'POST' && request.url().endsWith('/commit')) commits.push(JSON.parse(request.postData())) }
  page.on('request', record)
  await page.click('[data-transfer-commit]')
  await until(async () => (await latestJob()).state === 'confirmed' || null, 'the confirmation', 30_000)
  assert.equal((await api('POST', `/api/sessions/${encodeURIComponent('evals/runner')}/message`, { text: 'DRILL:busyhold Keep working.' })).status, 202)
  await until(async () => (await mock('/__drill/requests')).some(row => row.key === 'busyhold') || null, 'the held turn', 30_000)
  lock.stdin.end('COMMIT;\n')
  await once(lock, 'exit')
  const started = Date.now()
  await page.waitForSelector('[data-transfer-not-started="busy"]', { timeout: 120_000 })
  findings.returnedAfterMs = Date.now() - started
  assert.equal(await text('[data-transfer-not-started] p'), en.text('agentTransferImport.job.notStartedBusy'))
  assert.match(await text('[data-transfer-busy]'), /evals\/runner/)
  // The destination's busy Sessions, with the import's own advice rather than the export's.
  assert.equal(await text('[data-transfer-busy] p'), en.text('agentTransferImport.job.busy'))
  assert.equal(await page.$eval('[data-transfer-reviewed]', input => input.checked), false)
  assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true)
  const returned = await latestJob()
  assert.equal(returned.state, 'preview')
  assert.notEqual(returned.planRevision, commits[0].planRevision)
  await shoot('hosted-import-returned-busy-desktop-en')
  await mock('/__drill/release', { key: 'busyhold' })
  await until(async () => (await history('evals/runner')).includes('FINAL:busyhold') || null, 'the held reply', 30_000)
  page.off('request', record)
  await page.click('[data-transfer-reviewed]')
  return commits[0].requestId
}

/** Names the import (and its display name when given), waits for the server's plan, reviews and confirms, and follows it to complete. */
async function confirmImport(name, label, { displayName, expectDisplayName, taken = false, returnBusy = false } = {}) {
  await page.$eval('[data-transfer-import-as]', input => input.select())
  await page.type('[data-transfer-import-as]', name)
  await page.click('[data-transfer-check-name]')
  await page.waitForSelector('[data-transfer-renamed]', { timeout: 60_000 })
  assert.equal(await page.$('[data-transfer-conflicts]'), null)
  if (expectDisplayName !== undefined) assert.equal(await page.$eval('[data-transfer-display-name]', input => input.value), expectDisplayName)
  assert.equal(!!(await page.$('[data-transfer-display-taken]')), taken)
  if (displayName !== undefined) {
    await page.$eval('[data-transfer-display-name]', input => input.select())
    await page.keyboard.press('Backspace')
    if (displayName) await page.type('[data-transfer-display-name]', displayName)
  }
  assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true, 'Import waits for the review')
  await page.click('[data-transfer-reviewed]')
  assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), false)
  const firstRequest = returnBusy ? await returnedBusy() : null
  const confirmations = []
  const recordConfirmation = request => { if (request.method() === 'POST' && request.url().endsWith('/commit')) confirmations.push(JSON.parse(request.postData())) }
  page.on('request', recordConfirmation)
  await shoot(`hosted-import-${label}-reviewed-desktop-en`)
  const job = await latestJob()
  const stop = watchAvailability()
  const reconnecting = page.waitForSelector('[data-transfer-reconnecting]', { timeout: 60_000 }).then(() => true, () => false)
  // Files are prepared while the tenant keeps serving; the card shows it when a poll catches it.
  const preparing = page.waitForSelector('[data-transfer-progress="preparing"]', { timeout: 30_000 }).then(async () => {
    const restartNote = !!(await page.$('[data-transfer-restart-note]'))
    await shoot(`hosted-import-${label}-preparing-desktop-en`)
    return { seen: true, restartNote }
  }, () => ({ seen: false }))
  const started = Date.now()
  await page.click('[data-transfer-commit]')
  await page.waitForSelector('[data-transfer-imported]', { timeout: 180_000 })
  const done = Date.now() - started
  page.off('request', recordConfirmation)
  // After a returned preview, the new review is a new confirmation.
  if (firstRequest) assert.notEqual(confirmations[0]?.requestId, firstRequest)
  const availability = await stop()
  findings[label] = { confirmToCompleteMs: done, ...availability, reconnectingShown: await Promise.race([reconnecting, sleep(100).then(() => false)]), preparing: await Promise.race([preparing, sleep(100).then(() => ({ seen: false }))]) }
  assert.equal(await text('[data-transfer-imported] p'), en.text('agentTransferImport.job.imported', { agent: name }))
  const final = (await api('GET', `/api/agent-transfers/${job.id}`)).body
  assert.equal(final.state, 'complete', JSON.stringify(final))
  return final
}

before(async () => {
  if (missing) return
  root = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'fw-hosted-transfers-'))
  // `main` from another installation, with a secret, a timer and a large file.
  sourcePackage = join(root, 'main.fwagent')
  source = await buildMainPackage(sourcePackage)
  env = await processEnvironment({ binary: join(build, 'Foxwarm') })
  await env.setup()
  await env.sql(`WITH t AS (INSERT INTO tenants(name,limits) VALUES ('${env.tenant}', '{"requestBurst":120}') RETURNING tenant_id)
    INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
    INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.1','primary' FROM tenants WHERE name='${env.tenant}';
    INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.11','custom' FROM tenants WHERE name='${env.tenant}'`)
  await env.start('r1')
  await until(async () => (await fetch(env.publicUrl + '/api/sessions').catch(() => null))?.status === 401, 'the tenant activates', 60_000)
  // The browser talks to the replica on the tenant's own hostname, so its Origin matches the Host.
  origin = env.replicaUrl('r1')
  await until(async () => (await fetch(origin + '/api/sessions').catch(() => null))?.status === 401, 'the replica serves the tenant', 30_000)
  token = (await env.token()).stdout.trim()
  // A populated tenant: a model, the full workbench, an Agent with a Session and history.
  const models = JSON.stringify({ default: 'mock/wire', providers: { mock: { providerType: 'openai-responses', apiKey: 'synthetic', baseUrl: env.modelBaseUrl, models: ['wire'] } } }, null, 2) + '\n'
  assert.equal((await api('POST', '/api/setup/models', { yaml: models })).status, 200)
  assert.equal((await api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
  assert.equal((await api('POST', '/api/agents', { agentId: 'evals', displayName: 'Evaluations' })).status, 201)
  assert.equal((await api('POST', '/api/sessions', { agentId: 'evals', sessionId: 'runner' })).status, 200)
  assert.equal((await api('POST', `/api/sessions/${encodeURIComponent('evals/runner')}/message`, { text: 'DRILL:seed Start the evaluation.' })).status, 202)
  await until(async () => (await history('evals/runner')).includes('FINAL:seed'), 'the seed reply', 30_000)

  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'], userDataDir: join(root, 'browser') })
  page = await browser.newPage()
  await page.setViewport(DESKTOP)
  page.on('pageerror', error => errors.push(error.message))
  const cdp = await browser.target().createCDPSession()
  await mkdir(join(root, 'downloads'), { recursive: true })
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: join(root, 'downloads'), eventsEnabled: true })
  cdp.on('Browser.downloadProgress', event => { if (event.state === 'completed') completed.push(event.guid) })
  await page.goto(origin, { waitUntil: 'networkidle0' })
  await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', token); await page.click('button[type="submit"]')
  await waitForWebUiReady(page)
  await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
  await page.reload({ waitUntil: 'networkidle0' })
})
after(async () => {
  if (Object.keys(findings).length) console.log('Import timing:', JSON.stringify(findings))
  await browser?.close()
  await env?.teardown()
  if (root) await rm(root, { recursive: true, force: true })
})

test('Migrate export: the file on disk has the job\'s digest, Range resumes it, and the freeze holds until Unfreeze', { skip: missing, timeout: 300_000 }, async () => {
  await openTransfers()
  // The shared Select: a drawn list with a mouse, the system picker on a touch screen.
  if (await (await page.waitForSelector('#agent-transfer-export-agent')).evaluate(element => element.tagName === 'SELECT')) await page.select('#agent-transfer-export-agent', 'evals')
  else await chooseSelectOption(page, '#agent-transfer-export-agent', 'evals')
  await page.click('[data-transfer-mode="migrate"] input')
  await page.click('[data-transfer-export-submit]')
  await waitState('ready')
  await page.waitForSelector('[data-transfer-still-frozen]')
  await page.waitForSelector('[data-transfer-frozen-agent="evals"]')
  assert.equal(await frozen('evals'), true, 'Migrate keeps the freeze')
  const job = await latestJob()
  await shoot('hosted-migrate-ready-desktop-en')

  await page.click('[data-transfer-download]')
  const guid = await until(() => completed[0], 'download completed', 30_000)
  exported = join(root, 'downloads', guid)
  const saved = await readFile(exported)
  assert.equal(saved.length, job.bytes)
  assert.equal(createHash('sha256').update(saved).digest('hex'), job.sha256)
  const half = Math.floor(job.bytes / 2)
  const ranged = await page.evaluate(async (url, half) => {
    const read = async response => [...new Uint8Array(await response.arrayBuffer())]
    const first = await fetch(url, { headers: { Range: `bytes=0-${half - 1}` } })
    const etag = first.headers.get('etag')
    const firstBytes = await read(first)
    const rest = await fetch(url, { headers: { Range: `bytes=${half}-`, 'If-Range': etag } })
    return { statuses: [first.status, rest.status], bytes: [...firstBytes, ...await read(rest)] }
  }, `/api/agent-transfers/${job.id}/content`, half)
  assert.deepEqual(ranged.statuses, [206, 206])
  assert.ok(Buffer.from(ranged.bytes).equals(saved))

  await page.waitForSelector('[data-session-group="evals"] [data-session-group-frozen]')
  const question = confirmNext()
  await page.click('[data-transfer-unfreeze="evals"]')
  await question
  await page.waitForFunction(() => !document.querySelector('[data-transfer-still-frozen]'))
  assert.equal(await frozen('evals'), false)
  const discard = answerConfirm(page, true)
  await page.click('[data-transfer-discard]')
  await discard
  await until(async () => (await api('GET', '/api/agent-transfers')).body.occupiedJobId == null, 'slot freed', 30_000)
  assert.equal((await api('GET', `/api/agent-transfers/${job.id}`)).body.state, 'cancelled')
  assert.deepEqual(errors, [])
})

test('the exported Agent imports into the populated tenant: its own name is refused, a free one is accepted, and its Sessions arrive with history', { skip: missing, timeout: 600_000 }, async () => {
  assert.ok(exported, 'the export test saved a file')
  await openTransfers()
  await (await page.$('[data-transfer-import-file]')).uploadFile(exported)
  await waitState('preview', 120_000)
  // `evals` exists here: the plan refuses the name until another one is chosen.
  await page.waitForSelector('[data-transfer-conflicts]')
  // One blocking conflict for the name; Session and reference conflicts wait for a free name.
  assert.deepEqual(await page.$$eval('[data-transfer-conflict]', items => items.map(item => item.getAttribute('data-transfer-conflict'))), ['agent_conflict'])
  assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true)
  await shoot('hosted-import-collision-desktop-en')
  if (screenshots) {
    await layout('zh-CN')
    await waitState('preview')
    await shoot('hosted-import-collision-desktop-zh-CN')
    await layout('en')
    await waitState('preview')
  }
  // `Evaluations` is taken here too, so the suggested display name adds the new ID.
  await confirmImport('evals-copy', 'copy', { expectDisplayName: 'Evaluations (evals-copy)', taken: true, returnBusy: true })
  await shoot('hosted-import-copy-complete-desktop-en')

  // The imported Agent and its Session, with the history it had.
  const copy = await until(async () => (await api('GET', '/api/agents')).body.agents.find(agent => agent.id === 'evals-copy'), 'the imported Agent', 30_000)
  assert.equal(copy.displayName, 'Evaluations (evals-copy)')
  assert.ok((await history('evals-copy/runner')).includes('FINAL:seed'), 'the Session keeps its history')
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-session-group="evals-copy"]', { timeout: 30_000 })
  assert.match(await text('[data-session-group="evals-copy"]'), /Evaluations \(evals-copy\)/)
  await openSession('evals-copy/runner')
  await page.waitForFunction(() => document.querySelector('[data-chat-session-id="evals-copy/runner"]')?.textContent.includes('FINAL:seed'), { timeout: 30_000 })
  // The original is untouched.
  assert.ok((await history('evals/runner')).includes('FINAL:seed'))
  assert.deepEqual(errors, [])
})

test('main from another installation: an upload cut off by a reload resumes with only the missing parts, main is renamed, and the import brings paused timers, the secrets to add again and a Session that answers', { skip: missing, timeout: 600_000 }, async () => {
  await openTransfers()
  // The previous import's cleanup finishes before another transfer can start.
  const cleanup = Date.now()
  await until(async () => (await api('GET', '/api/agent-transfers')).body.occupiedJobId == null, 'the previous import cleaned up', 60_000)
  findings.cleanupAfterCompleteMs = Date.now() - cleanup
  await page.waitForFunction(() => document.querySelector('[data-transfer-import-choose]')?.disabled === false, { timeout: 30_000 })
  // Cut the upload after two parts: the third PUT never reaches the server, then the page reloads.
  const puts = []
  let cut = null
  const reachedCut = new Promise(resolve => { cut = resolve })
  let held = false
  const intercept = request => {
    const part = /\/api\/agent-transfers\/[^/]+\/parts\/(\d+)$/.exec(new URL(request.url()).pathname)
    if (part && request.method() === 'PUT') {
      puts.push(Number(part[1]))
      if (Number(part[1]) === 2 && !held) { held = true; cut(); return }
    }
    void request.continue().catch(() => {})
  }
  await page.setRequestInterception(true)
  page.on('request', intercept)
  await (await page.$('[data-transfer-import-file]')).uploadFile(sourcePackage)
  await Promise.race([reachedCut, sleep(90_000).then(async () => {
    throw new Error(`The upload never reached part 2: PUTs ${JSON.stringify(puts)}, jobs ${JSON.stringify((await api('GET', '/api/agent-transfers')).body).slice(0, 800)}`)
  })])
  const job = (await api('GET', '/api/agent-transfers')).body.jobs[0]
  assert.equal(job.operation, 'import')
  assert.deepEqual((await api('GET', `/api/agent-transfers/${job.id}`)).body.missingParts, [2, 3])
  // The held PUT dies with the page; nothing else is held back.
  await page.reload({ waitUntil: 'load', timeout: 60_000 })
  page.off('request', intercept)
  await page.setRequestInterception(false)
  assert.deepEqual(puts, [0, 1, 2])

  // After the reload the card names the file; choosing it again sends only parts 2 and 3.
  await openTransfers()
  await page.waitForSelector('[data-transfer-job]')
  await shoot('hosted-import-interrupted-desktop-en')
  const resumed = []
  const record = request => {
    const part = /\/api\/agent-transfers\/[^/]+\/parts\/(\d+)$/.exec(new URL(request.url()).pathname)
    if (part && request.method() === 'PUT') resumed.push(Number(part[1]))
  }
  page.on('request', record)
  await (await page.$('[data-transfer-file-again]')).uploadFile(sourcePackage)
  await waitState('preview', 120_000)
  page.off('request', record)
  assert.deepEqual(resumed, [2, 3], 'only the missing parts are sent')
  assert.equal((await latestJob()).id, job.id)

  // `main` must be imported under a new name.
  await page.waitForSelector('[data-transfer-conflict="name_required"]')
  assert.equal(await page.$eval('[data-transfer-commit]', button => button.disabled), true)
  assert.match(await text('[data-transfer-detail-kind="secret"]'), /field-api-token/)
  assert.match(await text('[data-transfer-report]'), new RegExp(en.text('agentTransferImport.report.timersPaused').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  findings.mainPreview = (await api('GET', `/api/agent-transfers/${job.id}`)).body.report
  await shoot('hosted-import-main-preview-desktop-en')
  if (screenshots) {
    for (const [locale, viewport, name] of [['zh-CN', DESKTOP, 'desktop-zh-CN'], ['zh-CN', MOBILE, 'mobile-zh-CN'], ['en', MOBILE, 'mobile-en']]) {
      await layout(locale, viewport)
      await waitState('preview')
      await shoot(`hosted-import-main-preview-${name}`)
    }
    await layout('en')
    await waitState('preview')
  }
  // This `main` has no display name; the administrator gives it one.
  assert.equal(await page.$eval('[data-transfer-display-name]', input => input.value), '')
  const final = await confirmImport('field', 'main', { expectDisplayName: '', displayName: 'Field notes' })
  assert.equal((await api('GET', '/api/agents')).body.agents.find(agent => agent.id === 'field')?.displayName, 'Field notes')
  await page.waitForFunction(() => document.querySelector('[data-transfer-imported]')?.textContent.includes('field-api-token'))
  assert.equal(await page.$$eval('[data-transfer-imported] p', items => items.length), 2, 'the secrets to add again')
  await shoot('hosted-import-main-complete-desktop-en')
  if (screenshots) {
    await layout('zh-CN')
    await page.waitForSelector('[data-transfer-imported]')
    await shoot('hosted-import-main-complete-desktop-zh-CN')
    await layout('en')
  }
  findings.mainComplete = { state: final.state, report: final.report?.totals }

  // The Session arrives with its history, its timer paused.
  assert.ok((await history('field/planning')).includes('Planning done.'))
  const timers = (await api('GET', '/api/timers')).body.timers.filter(timer => timer.sessionId === 'field/planning')
  assert.equal(timers.length, 1, JSON.stringify(timers))
  assert.equal(timers[0].paused, true)
  await page.evaluate(() => { location.hash = 'timers' })
  await page.waitForSelector('[data-system-timer-list]', { timeout: 30_000 })
  await page.waitForFunction(text => document.querySelector('[data-system-timer-list]')?.textContent.includes(text), { timeout: 30_000 }, timersEn.text('systemTimers.state.paused'))
  await shoot('hosted-import-timers-paused-desktop-en')

  // The imported Session answers a new message.
  await openSession('field/planning')
  await page.waitForFunction(() => document.querySelector('[data-chat-session-id="field/planning"]')?.textContent.includes('Planning done.'), { timeout: 30_000 })
  await page.click('[data-chat-session-id="field/planning"] [contenteditable="true"]')
  await page.keyboard.type('DRILL:imported Continue the checks.')
  await page.click('[data-chat-session-id="field/planning"] [data-composer-action="send"]')
  await page.waitForFunction(() => document.querySelector('[data-chat-session-id="field/planning"]')?.textContent.includes('FINAL:imported'), { timeout: 60_000 })
  await shoot('hosted-import-session-answers-desktop-en')
  assert.deepEqual(errors, [])
})
