// A hosted tenant's original App, on PostgreSQL and S3, exports an Agent from Setup › Agent
// transfers with Migrate: the browser downloads the package to disk with the digest the job
// names, ranged reads resume it, the Agent shows frozen until Unfreeze, and Discard frees the slot.
// Needs the hosted fixtures (FOXWARM_TEST_PG_PREFIX, FOXWARM_TEST_VERSITYGW), a Debug build of
// Main and Chromium. AGENT_TRANSFERS_SCREENSHOT_DIR=<dir> writes a screenshot of the ready export.
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
testEnvironment.initializeTestEnvironment()
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import { processEnvironment } from '../../../deploy/hosted/drills/env-process.mjs'
import { until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const repo = resolve(new URL('../../..', import.meta.url).pathname)
const build = join(repo, 'dotnet/Foxwarm/bin/Debug/net10.0')
const missing = !process.env.FOXWARM_TEST_PG_PREFIX || !process.env.FOXWARM_TEST_VERSITYGW ? 'Needs FOXWARM_TEST_PG_PREFIX and FOXWARM_TEST_VERSITYGW.' : false
const screenshots = process.env.AGENT_TRANSFERS_SCREENSHOT_DIR

test('a hosted tenant exports an Agent with Migrate, downloads it to disk and unfreezes it', { skip: missing, timeout: 600_000 }, async () => {
  const root = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'fw-hosted-transfers-'))
  const env = await processEnvironment({ binary: join(build, 'Foxwarm') })
  let browser
  try {
    await env.setup()
    await env.sql(`WITH t AS (INSERT INTO tenants(name,limits) VALUES ('${env.tenant}', '{"requestBurst":60}') RETURNING tenant_id)
      INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
      INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.1','primary' FROM tenants WHERE name='${env.tenant}';
      INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.11','custom' FROM tenants WHERE name='${env.tenant}'`)
    await env.start('r1')
    await until(async () => (await fetch(env.publicUrl + '/api/sessions').catch(() => null))?.status === 401, 'the tenant activates', 60_000)
    // The browser talks to the replica on the tenant's own hostname, so its Origin matches the Host.
    const origin = env.replicaUrl('r1')
    await until(async () => (await fetch(origin + '/api/sessions').catch(() => null))?.status === 401, 'the replica serves the tenant', 30_000)
    const token = (await env.token()).stdout.trim()
    const api = async (method, path, body) => {
      const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, body: await response.json().catch(() => ({})) }
    }
    // A configured model, so the App opens its workbench rather than first-run Setup.
    const models = JSON.stringify({ default: 'mock/wire', providers: { mock: { providerType: 'openai-responses', apiKey: 'synthetic', baseUrl: env.modelBaseUrl, models: ['wire'] } } }, null, 2) + '\n'
    assert.equal((await api('POST', '/api/setup/models', { yaml: models })).status, 200)
    assert.equal((await api('POST', '/api/agents', { agentId: 'evals', displayName: 'Evaluations' })).status, 201)
    assert.equal((await api('POST', '/api/sessions', { agentId: 'evals', sessionId: 'runner' })).status, 200)
    assert.equal((await api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    const frozen = async () => !!(await api('GET', '/api/agents')).body.agents.find(agent => agent.id === 'evals')?.frozenForTransfer

    browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'], userDataDir: join(root, 'browser') })
    const page = await browser.newPage()
    await page.setViewport({ width: 1280, height: 860 })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const transferResponses = []
    page.on('response', response => { if (/agent-transfers|unfreeze/.test(response.url())) void response.text().then(body => transferResponses.push(`${response.request().method()} ${response.url()} ${response.status()} ${body.slice(0, 300)}`), () => {}) })
    const downloads = join(root, 'downloads')
    await mkdir(downloads, { recursive: true })
    const completed = []
    const cdp = await browser.target().createCDPSession()
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true })
    cdp.on('Browser.downloadProgress', event => { if (event.state === 'completed') completed.push(event.guid) })

    await page.goto(origin, { waitUntil: 'networkidle0' })
    await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page)
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
    await page.reload({ waitUntil: 'networkidle0' })

    await page.evaluate(() => { location.hash = 'setup' })
    await page.waitForSelector('[data-setup-tab="transfers"]')
    await page.click('[data-setup-tab="transfers"]')
    await page.waitForSelector('#agent-transfer-export-agent option[value="evals"]')
    await page.select('#agent-transfer-export-agent', 'evals')
    await page.click('[data-transfer-mode="migrate"] input')
    await page.click('[data-transfer-export-submit]')
    await page.waitForSelector('[data-transfer-job] [data-transfer-state="ready"]', { timeout: 60_000 }).catch(async error => {
      // The job as the server reports it, and the owner's log, for a failed run.
      console.error('Transfer jobs:', JSON.stringify((await api('GET', '/api/agent-transfers')).body).slice(0, 2000))
      console.error('Transfer responses:', transferResponses.join('\n'))
      console.error(env.logs('r1').split('\n').filter(line => /transfer|export|error|fail|exception/i.test(line)).slice(-40).join('\n'))
      throw error
    })
    await page.waitForSelector('[data-transfer-still-frozen]')
    await page.waitForSelector('[data-transfer-frozen-agent="evals"]')
    assert.equal(await frozen(), true, 'Migrate keeps the freeze')
    const job = (await api('GET', '/api/agent-transfers')).body.jobs[0]
    assert.equal(job.state, 'ready')
    if (screenshots) {
      await mkdir(screenshots, { recursive: true })
      const extra = await page.evaluate(() => { const panel = document.querySelector('[data-setup-section="transfers"]:not([hidden])'); return panel ? panel.scrollHeight - panel.clientHeight : 0 })
      if (extra > 0) await page.setViewport({ width: 1280, height: 860 + extra })
      await page.screenshot({ path: join(screenshots, 'hosted-migrate-ready-desktop-en.png'), captureBeyondViewport: false })
      await page.setViewport({ width: 1280, height: 860 })
    }

    // The file on disk is the package whose digest the job names.
    await page.click('[data-transfer-download]')
    const guid = await until(() => completed[0], 'download completed', 30_000)
    const saved = await readFile(join(downloads, guid))
    assert.equal(saved.length, job.bytes)
    assert.equal(createHash('sha256').update(saved).digest('hex'), job.sha256)

    // An interrupted download resumes by Range, checked by If-Range.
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

    // The Agent group shows the freeze; Unfreeze from the job card releases it.
    await page.waitForSelector('[data-session-group="evals"] [data-session-group-frozen]')
    page.once('dialog', dialog => void dialog.accept())
    await page.click('[data-transfer-unfreeze="evals"]')
    await page.waitForFunction(() => !document.querySelector('[data-transfer-still-frozen]'))
    assert.equal(await frozen(), false)
    await page.waitForFunction(() => !document.querySelector('[data-session-group="evals"] [data-session-group-frozen]'))

    // Discard asks first and frees the slot.
    page.once('dialog', dialog => void dialog.accept())
    await page.click('[data-transfer-discard]')
    await until(async () => (await api('GET', '/api/agent-transfers')).body.occupiedJobId == null, 'slot freed', 30_000)
    await page.waitForFunction(() => !document.querySelector('[data-transfer-export-submit]')?.disabled)
    assert.equal((await api('GET', `/api/agent-transfers/${job.id}`)).body.state, 'cancelled')
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await env.teardown()
    await rm(root, { recursive: true, force: true })
  }
})
