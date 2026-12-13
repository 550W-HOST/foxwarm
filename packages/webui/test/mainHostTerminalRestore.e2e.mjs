// File mode restores terminal tabs for master from an earlier layout. While the Node directory
// fails, whether master exists is unknown: the tab stays and doesn't connect. Once the directory
// answers it connects; a tab of an older layout that names no Node is a master tab and, its
// terminal gone, still offers New terminal, which starts one on master.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const WORKBENCH_STATE = 'foxwarm_workbench_state_v4'
const fixture = await createHostFixture('terminal-restore', {})
let failed = false
try {
  // Configured models keep Setup from opening over the restored layout.
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:1', models: ['wire'] } } }))
  await fixture.start()
  const page = await fixture.openApp()
  await page.setViewport({ width: 1200, height: 800 })
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  let failDirectory = true, directoryFailures = 0
  const lookups = []
  await page.setRequestInterception(true)
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/api/terminals/ended')) lookups.push(request.method())
    if (failDirectory && url.pathname.endsWith('/api/nodes')) { directoryFailures++; return void request.respond({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' }) }
    void request.continue()
  })
  await page.evaluate(key => {
    const tabsById = { 'terminal:ended': { id: 'terminal:ended', type: 'terminal', terminalId: 'ended', cwd: '/', title: '/' } }
    const root = { id: 'pane-old', kind: 'pane', tabIds: Object.keys(tabsById), activeTabId: 'terminal:ended', collapsed: false }
    localStorage.setItem(key, JSON.stringify({ state: { version: 4, tabsById, root, focusedPaneId: root.id, recentPaneIds: [root.id] }, version: 1 }))
  }, WORKBENCH_STATE)
  await page.reload({ waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
  await until(async () => directoryFailures >= 2, 'a retried directory failure', 15_000)
  assert.ok(await page.evaluate(key => !!JSON.parse(localStorage.getItem(key) || '{}').state?.tabsById?.['terminal:ended'], WORKBENCH_STATE))
  assert.deepEqual(lookups, [])

  failDirectory = false
  await page.waitForSelector('[data-terminal-new]', { timeout: 20_000 })
  assert.ok(lookups.length > 0)
  const before = new Set(((await fixture.api('GET', '/api/terminals')).body.terminals || []).map(item => item.id))
  await page.click('[data-terminal-new]')
  const created = await until(async () => ((await fixture.api('GET', '/api/terminals')).body.terminals || []).find(item => !before.has(item.id)), 'a new master terminal', 30_000)
  assert.equal(created.nodeId ?? 'master', 'master')
  assert.equal((await fixture.api('DELETE', '/api/terminals/' + encodeURIComponent(created.id))).status, 200)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ result: 'A restored master terminal tab waits while the directory fails, then connects; a tab naming no Node keeps New terminal on master.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error }
}
