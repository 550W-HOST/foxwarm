// Original App with an owned normal Main: System › Nodes with Node IDs that Sessions and start
// Nodes name but the directory doesn't list. Sessions follow their Agent's start Node, so the IDs
// are real placements: `gone-start` is still Agent builder's start Node, `old-default` is the
// installation default and Agent dupe's own start Node (dupe's main Session is there), and `retired-a`
// was Agent temp's start Node until it was cleared, so only its Sessions still name it.
// - Nodes keeps the start Nodes as marked rows and folds `retired-a`.
// - New nodes treats only directory Nodes as taken: a missing start Node's ID is free.
// - The Sessions node filter keeps showing its value after the ID leaves the catalog and the loaded rows.
// - Agent settings offers a missing Node named by both the Agent and the installation once.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'

const host = await createHostFixture('system-nodes')
await writeFile(join(host.data, 'state/config.yaml'), `bot:\n  httpPort: ${host.port}\nagentDefaultNode: old-default\n`)
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'], contextLimit: 100000 } } }))
const errors = []
let page

async function ok(method, path, body) {
  const response = await host.api(method, path, body)
  assert.ok(response.status < 300, `${method} ${path}: ${JSON.stringify(response)}`)
  return response.body
}
const route = id => '/api/sessions/' + encodeURIComponent(id)
const rowIds = () => page.$$eval('[data-system-node-id]', rows => rows.map(row => row.getAttribute('data-system-node-id')))
const openSection = async id => { await chooseManagementSection(page, id); await page.waitForSelector(`[data-system-section="${id}"]`) }

before(async () => {
  await host.start()
  await ok('POST', '/api/agents', { agentId: 'builder', defaultNode: 'gone-start' })
  await ok('POST', '/api/sessions', { agentId: 'builder', sessionId: 'one' })
  await ok('POST', '/api/agents', { agentId: 'temp', defaultNode: 'retired-a' })
  await ok('POST', '/api/sessions', { agentId: 'temp', sessionId: 'x' })
  await ok('PUT', '/api/agents/temp', { defaultNode: null })
  await ok('POST', '/api/agents', { agentId: 'dupe', defaultNode: 'old-default' })
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1280, height: 1000 })
  await page.evaluate(() => { location.hash = '#nodes' })
  await page.waitForSelector('[data-system-node-missing]', { timeout: 20000 })
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup() }
})

test('start Nodes outside the directory stay as rows; the other IDs fold', async () => {
  assert.deepEqual((await rowIds()).filter(id => id !== 'master'), ['gone-start', 'old-default'])
  const notes = await page.$$eval('[data-node-start-note]', items => items.map(item => item.textContent))
  assert.ok(notes.includes('Start Node of Agent builder'), JSON.stringify(notes))
  assert.ok(notes.some(note => note.includes('Default start Node of the installation') && note.includes('dupe')), JSON.stringify(notes))
  assert.equal(await page.$eval('[data-system-node-missing]', button => button.getAttribute('data-system-node-missing')), '1')
  await page.click('[data-system-node-missing]')
  assert.ok((await rowIds()).includes('retired-a'))
})

test('New nodes treats only directory Nodes as taken', async () => {
  await page.click('[data-node-onboarding-open]')
  await page.locator('[data-node-platform="windows"]:enabled').click()
  const name = await page.waitForSelector('input[aria-label="Node name"]')
  const enter = async value => { await name.click({ clickCount: 3 }); await page.keyboard.press('Backspace'); await name.type(value) }
  await enter('master')
  await page.waitForSelector('[data-node-exists]')
  await enter('old-default')
  await until(async () => !(await page.$('[data-node-exists]')), 'a missing start Node ID is free')
  await enter('gone-start')
  assert.equal(await page.$('[data-node-exists]'), null)
  await page.keyboard.press('Escape')
  await until(async () => !(await page.$('input[aria-label="Node name"]')), 'New nodes closes')
})

test('the Sessions node filter keeps an ID that left the catalog and the loaded rows', async () => {
  if (!(await page.$('[data-node-sessions-link="retired-a"]'))) await page.click('[data-system-node-missing]')
  await page.click('[data-node-sessions-link="retired-a"]')
  await page.waitForSelector('[data-system-section="sessions"]')
  const nodeFilter = () => page.$$eval('[role="combobox"]', boxes => boxes.map(box => box.textContent).find(text => /retired-a|All nodes/.test(text)))
  await until(async () => /retired-a/.test(await nodeFilter() || ''), 'the filter shows retired-a')
  await page.waitForSelector('[data-architecture-session-id="temp/x"]')
  // The catalog's next answer no longer counts retired-a.
  const replayed = page.waitForResponse(async response => response.url().includes('/session-list/architecture')
    && await response.text().then(body => body.includes('"nodeCounts"') && !body.includes('"node":"retired-a"'), () => false), { timeout: 20000 })
  for (const id of ['temp/x', 'temp/main']) await ok('DELETE', route(id))
  await until(async () => !(await page.$('[data-architecture-session-id="temp/x"]')), 'the deleted Session leaves the list')
  await replayed
  await new Promise(done => setTimeout(done, 300))
  assert.match(await nodeFilter(), /retired-a/)
  // The options are the directory, the loaded Sessions' Nodes and the filter, not every catalog ID.
  const box = (await page.$$('[role="combobox"]'))[2]
  await box.click()
  const options = await page.$$eval('[role="option"]', items => items.map(item => item.textContent))
  await page.keyboard.press('Escape')
  assert.deepEqual(options.map(option => option.split(' · ')[0]).sort(), ['All nodes', 'gone-start', 'master', 'old-default', 'retired-a'])
})

test('Agent settings offers a missing Node named twice once', async () => {
  await openSection('agents')
  await page.click('[data-architecture-agent-id="dupe"]')
  await page.click('[data-agent-tab="settings"]')
  const labels = await (await page.waitForSelector('[data-agent-default-node]')).$$eval('.foxwarm-select-sizer', items => items.map(item => item.getAttribute('data-label')))
  assert.equal(labels.filter(label => label.startsWith('old-default')).length, 1, JSON.stringify(labels))
  assert.deepEqual(errors, [])
})
