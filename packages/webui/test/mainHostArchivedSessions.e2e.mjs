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
const sessionRow = id => `[data-session-list-scroll-container] [data-session-id="${id}"]`
const menuItem = key => `[role="menu"] [data-context-menu-key="${key}"]`
const createSession = async (id, parentSessionId) => {
  const result = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
  assert.ok(result.status < 300, `${id}: ${JSON.stringify(result)}`)
}
async function openSessionMenu(id) {
  const selector = sessionRow(id)
  await page.waitForSelector(selector, { visible: true })
  await page.$eval(selector, element => element.scrollIntoView({ block: 'center' }))
  await page.focus(selector)
  await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift')
  await page.waitForSelector(menuItem('rename'), { visible: true })
}
async function closeSessionMenu() {
  if (await page.$('[role="menu"]')) await page.keyboard.press('Escape')
  await page.waitForSelector('[role="menu"]', { hidden: true })
}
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

test('the row menu Archive is available at once and asks nobody about descendants before the click', async () => {
  const leaf = 'menu-ready'
  await createSession(leaf)
  let queries = 0
  const countQuery = request => { if (request.url().includes('/api/session-list/descendants/')) queries++ }
  page.on('request', countQuery)
  try {
    await openSessionMenu(leaf)
    const enabled = () => page.$eval(menuItem('archive'), item => !item.disabled)
    assert.equal(await enabled(), true, 'Archive is clickable as soon as the menu opens')
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(queries, 0, 'opening the menu sends no descendant query')
    await createSession('menu-updated')
    await page.waitForSelector(sessionRow('menu-updated'), { visible: true })
    assert.ok(await page.$(menuItem('archive')), 'the menu stays open')
    assert.equal(await enabled(), true, 'a list update leaves Archive clickable')
    assert.equal(queries, 0, 'a list update sends no descendant query')
    await closeSessionMenu()
  } finally { page.off('request', countQuery) }
})

test('Archive previews once and archives at once without descendants', async () => {
  const leaf = 'menu-direct'
  await createSession(leaf)
  await page.waitForSelector(sessionRow(leaf), { visible: true })
  const preview = page.waitForRequest(request => request.url().endsWith('/api/session-list/archive/preview') && request.method() === 'POST')
  await openSessionMenu(leaf)
  await click(menuItem('archive'))
  const request = await preview
  assert.deepEqual(JSON.parse(request.postData()).sessionIds, [leaf])
  await until(async () => archived(leaf), 'the Session is archived')
  assert.equal(await page.$('[data-session-archive-dialog]'), null, 'no confirmation is shown without descendants')
  await closeSessionMenu()
})

test('Archive with descendants shows the preview count in the confirmation', async () => {
  await createSession('menu-parent')
  await createSession('menu-child', 'menu-parent')
  await createSession('menu-grandchild', 'menu-child')
  await page.waitForSelector(sessionRow('menu-parent'), { visible: true })
  await openSessionMenu('menu-parent')
  const preview = page.waitForRequest(request => request.url().endsWith('/api/session-list/archive/preview') && request.method() === 'POST')
  await click(menuItem('archive'))
  const request = await preview
  assert.deepEqual(JSON.parse(request.postData()).sessionIds, ['menu-parent'])
  await page.waitForSelector('[data-session-archive-dialog]', { visible: true })
  const descendants = await page.$eval('[data-session-archive-dialog] [data-archive-descendants]', item => item.textContent)
  assert.match(descendants, /Also archive 2 descendant sessions \(all levels\)/)
  assert.equal(await page.$eval('[data-session-archive-dialog] button:last-child', button => button.textContent.trim()), 'Archive session')
  await click('[data-session-archive-dialog] [data-archive-descendants] input')
  await until(async () => (await page.$eval('[data-session-archive-dialog] button:last-child', button => button.textContent.trim())) === 'Archive 3 sessions', 'the confirmation counts the descendants')
  await click('[data-session-archive-dialog] button:last-child')
  await until(async () => (await archived('menu-parent')) && (await archived('menu-child')) && (await archived('menu-grandchild')), 'all three Sessions are archived')
  await page.waitForSelector('[data-session-archive-dialog]', { hidden: true })
})

test('a failed descendant query says why and archives nothing', async () => {
  const target = 'menu-fail'
  await createSession(target)
  await page.waitForSelector(sessionRow(target), { visible: true })
  let archivePosts = 0
  await page.setRequestInterception(true)
  const refuse = request => {
    if (request.url().endsWith('/api/session-list/archive/preview')) return request.respond({ status: 500, contentType: 'application/json', body: '{"error":"Disk full"}' })
    if (request.url().endsWith('/sessions/' + encodeURIComponent(target) + '/archive')) archivePosts++
    return request.continue()
  }
  page.on('request', refuse)
  try {
    await openSessionMenu(target)
    const asked = new Promise(resolve => page.once('dialog', dialog => { resolve(dialog.message()); void dialog.accept() }))
    await click(menuItem('archive'))
    assert.equal(await asked, 'Failed to archive session: Disk full')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(archivePosts, 0, 'no archive request is sent')
    assert.equal(await archived(target), false)
    assert.equal(await page.$('[data-session-archive-dialog]'), null)
    await closeSessionMenu()
  } finally {
    page.off('request', refuse)
    await page.setRequestInterception(false)
  }
})

test('quick repeated clicks archive only once', async () => {
  const target = 'menu-once'
  await createSession(target)
  await page.waitForSelector(sessionRow(target), { visible: true })
  let previews = 0
  let archivePosts = 0
  let held
  await page.setRequestInterception(true)
  const hold = request => {
    if (request.url().endsWith('/api/session-list/archive/preview')) { previews++; held ??= request; return }
    if (request.url().endsWith('/sessions/' + encodeURIComponent(target) + '/archive')) archivePosts++
    return request.continue()
  }
  page.on('request', hold)
  try {
    await openSessionMenu(target)
    await page.$eval(menuItem('archive'), button => { button.click(); button.click() })
    await until(async () => previews === 1 && !!held, 'the preview is asked once')
    await held.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ descendants: 0 }) })
    await until(async () => archived(target), 'the Session is archived')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(previews, 1)
    assert.equal(archivePosts, 1)
    assert.equal(await page.$('[data-session-archive-dialog]'), null)
  } finally {
    page.off('request', hold)
    await page.setRequestInterception(false)
  }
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
