// Selecting several Sessions on the Sessions page to archive or unarchive them together.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR
const models = 'default: local/m\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    models: [m]\n'
let fixture, page
const row = id => `[data-architecture-session-id="${id}"]`
const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector) }
const ok = async (method, path, body) => { const result = await fixture.api(method, path, body); assert.ok(result.status < 300, `${path}: ${JSON.stringify(result)}`); return result.body }
const archived = async () => (await ok('GET', '/api/session-list/archived?limit=100')).sessions.map(item => item.id).sort().join()
const checked = () => page.$$eval('[data-architecture-session-id][aria-checked="true"]', items => items.map(item => item.dataset.architectureSessionId).sort().join())
const text = selector => page.$eval(selector, item => item.textContent)
const status = value => page.waitForFunction(expected => document.querySelector('[data-selection-status]')?.textContent === expected, {}, value)
const shot = async name => {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await new Promise(resolve => setTimeout(resolve, 300))
  await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false })
}

before(async () => {
  fixture = await createHostFixture('session-selection')
  await fixture.start()
  await fixture.save(models)
  await ok('POST', '/api/webui/settings', { mode: 'full' })
  for (const id of ['one', 'two', 'three']) await ok('POST', '/api/sessions', { agentId: 'main', sessionId: id })
  await ok('POST', '/api/sessions', { agentId: 'main', sessionId: 'two-a', parentSessionId: 'two' })
  await ok('POST', '/api/sessions', { agentId: 'main', sessionId: 'two-b', parentSessionId: 'two-a' })
  page = await fixture.openApp()
  page.setDefaultTimeout(9000)
  await page.setViewport({ width: 1440, height: 900 })
})
after(async () => { await fixture?.cleanup() })

test('the bulk routes check their input and change all or nothing', async () => {
  const many = Array.from({ length: 201 }, (_, index) => `s${index}`)
  for (const body of [{}, { sessionIds: [], archived: true }, { sessionIds: many, archived: true }, { sessionIds: ['one'] }])
    assert.equal((await fixture.api('POST', '/api/session-list/archive', body)).status, 400)
  assert.equal((await fixture.api('POST', '/api/session-list/archive', { sessionIds: ['one', 'gone'], archived: true })).status, 404)
  assert.equal(await archived(), '')
  assert.deepEqual(await ok('POST', '/api/session-list/archive/preview', { sessionIds: ['two', 'two-a', 'one'] }), { descendants: 1 })
})

test('selected Sessions archive together, with their descendants on request, and return', async () => {
  await click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'sessions')
  await click(row('three'))
  await page.waitForSelector('[data-architecture-inspector-session-id="three"]')
  await click('[data-session-select]')
  // Rows select instead of opening; the open details stay.
  await click(row('one')); await click(row('three'))
  assert.equal(await checked(), 'one,three')
  assert.ok(await page.$('[data-architecture-inspector-session-id="three"]'))
  await click(row('three'))
  await click('[data-selection-action="archive"]')
  await status('1 session archived')
  assert.equal(await archived(), 'one')
  assert.equal(await checked(), '')

  // Shift extends from the last picked row to the clicked one.
  const order = await page.$$eval('[data-architecture-session-id]', items => items.map(item => item.dataset.architectureSessionId))
  await click(row(order[0]))
  await page.keyboard.down('Shift'); await click(row(order[2])); await page.keyboard.up('Shift')
  assert.equal(await checked(), order.slice(0, 3).sort().join())
  // A row the search hides leaves the selection.
  await page.type('[data-system-section="sessions"] input[aria-label]', order[0])
  await until(async () => (await text('[data-session-selection-bar] strong')) === `${await page.$$eval('[data-architecture-session-id][aria-checked="true"]', items => items.length)} selected`, 'the count follows')
  await until(async () => !(await checked()).split(',').includes(order[2]) || order[2].includes(order[0]), 'hidden rows leave')
  await page.$eval('[data-system-section="sessions"] input[aria-label]', input => input.select()); await page.keyboard.press('Backspace')
  await until(async () => (await page.$$('[data-architecture-session-id]')).length === order.length, 'every row is back')
  while (await checked()) await click(row((await checked()).split(',')[0]))

  // A mixed selection offers each action with its own number.
  await click(row('two')); await click(row('one'))
  assert.equal(await text('[data-selection-action="archive"]'), ' Archive 1'.trim())
  assert.equal(await text('[data-selection-action="unarchive"]'), 'Unarchive 1')
  await shot('24-select-desktop')
  await click('[data-selection-action="archive"]')
  await page.waitForSelector('[data-archive-descendants] input')
  assert.match(await text('[data-archive-descendants]'), /2 descendant sessions/)
  await click('[data-archive-descendants] input')
  assert.equal(await text('[data-confirm-dialog-confirm]'), 'Archive 3 sessions')
  await click('[data-confirm-dialog-confirm]')
  await status('3 sessions archived')
  assert.equal(await archived(), 'one,two,two-a,two-b')

  await click(row('one')); await click(row('two'))
  await click('[data-selection-action="unarchive"]')
  await status('2 sessions unarchived')
  assert.equal(await archived(), 'two-a,two-b')

  // A failed change keeps the selection and says why.
  await until(async () => !(await page.$eval(row('one'), item => item.textContent)).includes('archived'), 'the row shows its new state')
  await click(row('one'))
  await page.setRequestInterception(true)
  const refuse = request => request.url().endsWith('/session-list/archive') ? request.respond({ status: 500, contentType: 'application/json', body: '{"error":"Disk full"}' }) : request.continue()
  page.on('request', refuse)
  await click('[data-selection-action="archive"]')
  await page.waitForFunction(() => document.querySelector('[data-session-selection-bar] [role="alert"]')?.textContent === 'Disk full')
  assert.equal(await checked(), 'one')
  page.off('request', refuse); await page.setRequestInterception(false)
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-session-selection-bar]', { hidden: true })
})

test('a changed or ended selection drops the archive that was still being prepared', async () => {
  const state = await archived()
  let held = []
  let commits = 0
  const hold = request => {
    if (request.url().endsWith('/session-list/archive/preview')) { held.push(request); return }
    if (request.url().endsWith('/session-list/archive')) commits++
    void request.continue()
  }
  await page.setRequestInterception(true)
  page.on('request', hold)
  const start = async id => {
    held = []
    await click(row(id))
    await click('[data-selection-action="archive"]')
    await until(async () => held.length === 1, 'the preview is asked')
  }
  const answer = async descendants => {
    await held[0].respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ descendants }) })
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(await page.$('[data-confirm-dialog]'), null)
    assert.equal(commits, 0)
    assert.equal(await archived(), state)
  }
  const search = '[data-system-section="sessions"] input[aria-label]'
  for (const descendants of [0, 2]) {
    // Done, and starting over with the same row: the earlier click doesn't act on it.
    await click('[data-session-select]')
    await start('one')
    await click('[data-selection-done]')
    await click('[data-session-select]')
    await click(row('one'))
    await answer(descendants)
    assert.equal(await checked(), 'one')
    assert.equal(await page.$eval('[data-selection-action="archive"]', button => button.disabled), false)
    // The search hides the selected row.
    await click(row('one'))
    await start('one')
    await page.type(search, 'three')
    await until(async () => await page.$(row('one')) === null, 'the row is hidden')
    await answer(descendants)
    await page.$eval(search, input => input.select()); await page.keyboard.press('Backspace')
    await page.waitForSelector(row('one'))
    // Another row joins.
    await start('one')
    await click(row('three'))
    await answer(descendants)
    assert.equal(await checked(), 'one,three')
    await click('[data-selection-done]')
  }
  page.off('request', hold)
  await page.setRequestInterception(false)
})

test('a phone selects by long press and acts at the bottom', async () => {
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(fixture.origin + '/', { waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page)
  await click('#mobile-tab-manage')
  await click('[data-management-nav="sessions"]')
  const button = await page.waitForSelector('[data-session-select]', { visible: true })
  const size = await button.boundingBox()
  assert.ok(size.width >= 44 && size.height >= 44, JSON.stringify(size))
  const target = await page.waitForSelector(row('one'), { visible: true })
  const box = await target.boundingBox()
  await page.touchscreen.touchStart(box.x + 80, box.y + box.height / 2)
  await page.waitForSelector('[data-session-selection-actions]', { visible: true })
  await page.touchscreen.touchEnd()
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(await checked(), 'one')
  await page.tap(row('three'))
  assert.equal(await checked(), 'one,three')
  const actions = await page.$$eval('[data-selection-action]', items => items.map(item => { const rect = item.getBoundingClientRect(); const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); return { height: rect.height, bottom: rect.bottom, reachable: item.contains(top) } }))
  assert.equal(actions.length, 2)
  for (const action of actions) assert.ok(action.height >= 44 && action.bottom <= 844 && action.reachable, JSON.stringify(actions))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await shot('24-select-phone')
  await page.tap('[data-selection-action="archive"]')
  await status('2 sessions archived')
  await page.tap('[data-selection-done]')
  await page.waitForSelector('[data-session-selection-bar]', { hidden: true })
})
