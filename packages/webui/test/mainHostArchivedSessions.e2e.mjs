// Finding archived Sessions on the Sessions page and taking them out of the archive.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR
const models = 'default: local/m\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    models: [m]\n'
const route = id => '/api/sessions/' + encodeURIComponent(id)
let fixture, page
const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector) }
const row = id => `[data-architecture-session-id="${id}"]`
const rows = () => page.$$eval('[data-architecture-session-id]', items => items.map(item => item.dataset.architectureSessionId).sort())
const ok = async (method, path, body) => { const result = await fixture.api(method, path, body); assert.ok(result.status < 300, `${path}: ${JSON.stringify(result)}`); return result.body }
const archived = async id => (await ok('GET', '/api/session-list/archived?limit=100')).sessions.some(item => item.id === id)
const shot = async name => {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await new Promise(resolve => setTimeout(resolve, 300))
  await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false })
}
async function chooseStatus(index) {
  const box = (await page.$$('[data-system-section="sessions"] [role="combobox"]'))[0]
  await box.click()
  await page.waitForSelector('[role="option"]', { visible: true })
  const options = await page.$$('[role="option"]')
  const labels = await Promise.all(options.map(option => option.evaluate(item => item.textContent)))
  await options[index].click()
  return labels
}

before(async () => {
  fixture = await createHostFixture('archived-sessions')
  await fixture.start()
  await fixture.save(models)
  await ok('POST', '/api/webui/settings', { mode: 'full' })
  await ok('POST', '/api/sessions', { agentId: 'main', sessionId: 'plan' })
  await ok('POST', '/api/sessions', { agentId: 'main', sessionId: 'old' })
  await ok('POST', '/api/sessions', { agentId: 'main', sessionId: 'old-child', parentSessionId: 'plan' })
  for (const id of ['old', 'old-child']) await ok('POST', route(id) + '/archive', { archived: true })
  page = await fixture.openApp()
  page.setDefaultTimeout(9000)
  await page.setViewport({ width: 1440, height: 900 })
})
after(async () => { await fixture?.cleanup() })

test('the archived list pages, searches and filters on the server', async () => {
  const first = await ok('GET', '/api/session-list/archived?limit=1')
  assert.equal(first.total, 2)
  const second = await ok('GET', '/api/session-list/archived?limit=1&offset=1')
  assert.deepEqual([first.sessions[0].id, second.sessions[0].id].sort(), ['old', 'old-child'])
  assert.deepEqual((await ok('GET', '/api/session-list/archived?q=old-child')).sessions.map(item => item.id), ['old-child'])
  assert.equal((await ok('GET', '/api/session-list/archived?agent=nobody')).total, 0)
  assert.equal((await fixture.api('GET', '/api/session-list/archived?limit=101')).status, 400)
})

test('the Sessions page lists every archived Session and takes one out of the archive', async () => {
  await click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'sessions')
  await page.waitForSelector(row('plan'))
  // Both menus count the whole installation, not the loaded rows.
  const total = (await ok('GET', '/api/session-list/architecture')).summary.total
  const labels = await chooseStatus(4)
  assert.equal(labels[0], `All · ${total}`)
  assert.equal(labels[4], 'Archived · 2')
  assert.ok((await page.$$eval('[data-system-section="sessions"] [role="combobox"]', boxes => boxes.map(box => box.textContent))).some(text => text.includes(`All agents · ${total}`)))
  await until(async () => (await rows()).join() === 'old,old-child', 'archived rows')
  await click(row('old-child'))
  await page.waitForFunction(() => document.querySelector('[data-architecture-inspector-session-id="old-child"]')?.textContent.includes('plan'))
  await click('[data-session-unarchive="old-child"]')
  await until(async () => (await rows()).join() === 'old', 'the row leaves the archived list')
  assert.equal(await archived('old-child'), false)
})

test('an archived Session opened from search says so and returns from the archive', async () => {
  for (const phone of [false, true]) {
    await ok('POST', route('old') + '/archive', { archived: true })
    await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1440, height: 900 })
    await page.goto(fixture.origin + '/', { waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    if (phone) await page.evaluate(() => window.foxwarmTest.switchToSession('old'))
    else {
      await page.keyboard.down('Control'); await page.keyboard.press('k'); await page.keyboard.up('Control')
      await page.waitForSelector('[data-global-search-overlay] input')
      await page.keyboard.type('old')
      await click('[data-global-search-row="session"][data-session-id="old"]')
    }
    await page.waitForSelector('[data-chat-archived]', { visible: true })
    await shot(`24-chat-${phone ? 'phone' : 'desktop'}`)
    if (phone) assert.ok(await page.$eval('[data-chat-unarchive]', button => button.getBoundingClientRect().height >= 44))
    await click('[data-chat-unarchive]')
    await page.waitForSelector('[data-chat-archived]', { hidden: true })
    assert.equal(await archived('old'), false)
  }
})
