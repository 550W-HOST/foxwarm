// The Sidebar's tree view orders by activity only. A pinned parent with many old children, some
// still carrying a saved order from the retired manual ordering, opens with its recently active
// children first; a stored `default` view preference reads as `time` and is rewritten; the
// display menu offers Tree and Flat; and the list API no longer accepts the retired mode.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture } from './mainHostFixture.mjs'

const LIST = '[data-session-list-scroll-container]'
const HOUR = 60 * 60 * 1000

// Legacy Session files and catalog, as an installation that used manual ordering left them.
async function seedOrderedTree(data, now = Date.now()) {
  const sessions = join(data, 'state/sessions')
  await mkdir(sessions, { recursive: true })
  const rows = {}
  const add = async (id, name, time, extra = {}) => {
    const raw = {
      sessionStateVersion: 1, id, agent: 'main', busy: false, displayName: name, history: [
        { role: 'user', parts: [{ text: name }], __meta: { seq: 1, timestamp: time - 1000 } },
        { role: 'model', parts: [{ text: 'Done.' }], __meta: { seq: 2, timestamp: time } },
      ], queue: [], nextMessageSeq: 3, nextBlockId: 1, historyVersion: 0,
      stats: { totalCachedTokens: 0, totalInputTokens: 0, totalOutputTokens: 0 },
      meta: { messageCount: 2, lastMessageTime: time }, cwd: join(data, 'agents/main'),
      model: null, verbose: false, persistentMemorySnapshot: '', ...extra,
    }
    await writeFile(join(sessions, id + '.json'), JSON.stringify(raw))
    rows[id] = { id, agent: 'main', aliases: [], busy: false, queueLength: 0, displayName: name, meta: raw.meta, stats: raw.stats, cwd: raw.cwd, ...extra }
  }
  await add('lead', 'Release coordinator', now - 2 * HOUR, { pinned: true })
  const october = Date.UTC(2026, 9, 1)
  for (let index = 1; index <= 24; index++) {
    const id = 'lead-old-' + String(index).padStart(2, '0')
    // The first dozen were dragged into place in October; the rest never were.
    await add(id, `October task ${index}`, october + index * 24 * HOUR, { parentSessionId: 'lead', ...(index <= 12 ? { sidebarOrder: index * 1000 } : {}) })
  }
  await add('lead-active-a', 'Draft the 0.12.0 notes', now - 20 * 60 * 1000, { parentSessionId: 'lead' })
  await add('lead-active-b', 'Check the sidebar order', now - 5 * 60 * 1000, { parentSessionId: 'lead' })
  await add('triage', 'Weekly triage', now - 3 * HOUR, { sidebarOrder: 1000 })
  await add('notes', 'Meeting notes', now - HOUR)
  await add('notes-draft', 'Draft minutes', now - 2 * HOUR, { parentSessionId: 'notes' })
  await add('triage-old', 'Older issue', now - 48 * HOUR, { parentSessionId: 'triage' })
  await writeFile(join(data, 'state/sessions.json'), JSON.stringify({ sessions: rows }))
}

const branchRows = (page, parent) => page.$$eval(`${LIST} [data-session-id]`, (rows, parent) => {
  const ids = rows.map(row => row.dataset.sessionId)
  return ids.filter(id => id.startsWith(parent + '-'))
}, parent)

test('the Sidebar tree orders by activity and ignores a saved manual order', { timeout: 120000 }, async () => {
  const fixture = await createHostFixture('session-list-time-order')
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    apiKey: synthetic-time-order\n    models: [wire]\n')
    await seedOrderedTree(fixture.data)
    await fixture.start()

    // Roots and the pinned parent's initial window follow activity; an omitted mode is Time.
    const sidebar = await fixture.api('GET', '/api/session-list/sidebar?limit=50&childLimit=5&childWindow=recent')
    assert.equal(sidebar.status, 200, JSON.stringify(sidebar.body))
    assert.equal(sidebar.body.mode, 'time')
    assert.deepEqual(sidebar.body.sessions.map(row => row.id), ['lead', 'notes', 'triage'])
    const preview = sidebar.body.children.find(group => group.parentSessionId === 'lead')
    assert.deepEqual(preview.sessions.map(row => row.id), ['lead-active-b', 'lead-active-a'])
    assert.equal(preview.total, 26)
    assert.ok(sidebar.body.sessions.every(row => !('sidebarOrder' in row)))
    const retired = await fixture.api('GET', '/api/session-list/sidebar?mode=default')
    assert.equal(retired.status, 400)
    assert.equal(retired.body.code, 'SESSION_LIST_MODE_INVALID')

    // Changing a parent still works; it writes no order.
    const moved = await fixture.api('POST', '/api/sessions/notes/move', { parentSessionId: 'triage' })
    assert.equal(moved.status, 200, JSON.stringify(moved.body))
    assert.equal(moved.body.parentSessionId, 'triage')
    assert.equal('sidebarOrder' in moved.body, false)
    assert.equal((await fixture.api('POST', '/api/sessions/notes/move', { parentSessionId: null })).status, 200)

    // A new Session, with no saved order, is the newest activity: first among unpinned roots.
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'fresh' })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const withNew = await fixture.api('GET', '/api/session-list/sidebar?limit=50')
    assert.deepEqual(withNew.body.sessions.map(row => row.id), ['lead', created.body.sessionId, 'notes', 'triage'])
    assert.equal((await fixture.api('DELETE', '/api/sessions/' + encodeURIComponent(created.body.sessionId))).status, 200)

    const limited = await fixture.api('GET', '/api/sessions?limit=2')
    assert.equal(limited.body.sessions.length, 2)
    assert.equal((await fixture.api('GET', '/api/sessions')).body.sessions.length, 31)
    assert.equal((await fixture.api('GET', '/api/sessions?limit=101')).status, 400)

    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 900 })
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_view_mode_v1', 'default'))
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector(`${LIST} [data-session-id="lead"] button[aria-expanded="false"]`)
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_view_mode_v1')), 'time')
    assert.deepEqual(await page.$$eval(`${LIST} [data-session-id]`, rows => rows.map(row => row.dataset.sessionId)), ['lead', 'notes', 'triage'])

    // Hold a replay with exactly the same children as its preview. The next row must stay put.
    await page.evaluate(() => {
      const fetch = window.fetch
      const held = new Promise(resolve => { window.releaseNotes = resolve })
      window.restoreFetch = () => { window.fetch = fetch }
      window.fetch = async (...args) => {
        const response = await fetch(...args)
        if (!response.url.endsWith('/session-list/children')) return response
        const body = await response.json()
        const notes = body.children.find(group => group.parentSessionId === 'notes')
        if (notes) {
          notes.sessions[0].displayName = 'Updated minutes'
          window.notesHeld = true
          await held
        }
        return Response.json(body)
      }
    })
    const notesToggle = `${LIST} [data-session-id="notes"] button[aria-expanded]`
    await page.click(notesToggle)
    await page.waitForFunction(() => window.notesHeld && document.querySelector('[data-session-id="notes-draft"]'))
    const triageTop = () => page.$eval(`${LIST} [data-session-id="triage"]`, row => row.getBoundingClientRect().top)
    const top = await triageTop()
    assert.equal(await page.$('[data-session-branch-loading="notes"]'), null)
    await page.evaluate(() => window.releaseNotes())
    await page.waitForFunction(() => document.querySelector('[data-session-id="notes-draft"]')?.textContent.includes('Updated minutes'))
    assert.equal(await triageTop(), top)
    await page.evaluate(() => window.restoreFetch())
    await page.click(notesToggle)

    // Opening the pinned parent by hand shows the active children first, then the newest old one.
    await page.click(`${LIST} [data-session-id="lead"] button[aria-expanded="false"]`)
    await page.waitForSelector(`${LIST} [data-session-id="lead-old-24"]`)
    assert.deepEqual(await branchRows(page, 'lead'), ['lead-active-b', 'lead-active-a', 'lead-old-24'])

    // Every response sees a different presentation revision. A click still needs only the
    // requested branch, including when it grows beyond the usual 20-row batch limit.
    await page.evaluate(() => {
      const fetch = window.fetch
      window.branchRequests = []
      const resume = new Promise(resolve => { window.resumeRefresh = resolve })
      const more = new Promise(resolve => { window.resumeMore = resolve })
      let revision = 0
      window.fetch = async (...args) => {
        const response = await fetch(...args)
        const path = new URL(response.url).pathname
        if (!/\/session-list\/(sidebar|children)$/.test(path)) return response
        const body = await response.json()
        // Hold any background invalidation. Neither click should wait for it.
        if (path.endsWith('/sidebar')) await resume
        else {
          const { parents, limit } = JSON.parse(args[1].body)
          window.branchRequests.push([path, parents, limit])
          await more
        }
        // Like Main, reject a cursor from a previous revision.
        if (JSON.parse(args[1]?.body ?? '{}').parents?.some(parent => parent.cursor)) body.reset = true
        body.revision = `change-${++revision}`
        return Response.json(body)
      }
    })
    const moreButton = `${LIST} [data-session-continuation-owner="lead"]`
    await page.waitForSelector(`${moreButton}:enabled`)
    const height = await page.$eval(moreButton, button => button.offsetHeight)
    await page.click(moreButton)
    await page.waitForSelector(`${moreButton}:disabled`)
    assert.deepEqual(await page.$eval(moreButton, button => [button.textContent.trim(), button.offsetHeight]), ['Loading…', height])
    await page.evaluate(() => window.resumeMore())
    await page.waitForFunction(() => document.querySelectorAll('[data-session-list-scroll-container] [data-session-id^="lead-old-"]').length === 11, { timeout: 3000 })
    assert.deepEqual(await branchRows(page, 'lead'), ['lead-active-b', 'lead-active-a', ...Array.from({ length: 11 }, (_, index) => 'lead-old-' + String(24 - index).padStart(2, '0'))])

    await page.click(`${LIST} [data-session-continuation-owner="lead"]`)
    await page.waitForSelector(`${LIST} [data-session-id="lead-old-04"]`, { timeout: 3000 })
    const expanded = await branchRows(page, 'lead')
    assert.equal(expanded.length, 23)
    assert.equal(new Set(expanded).size, 23)
    // A replay already past /sidebar can still finish the initial recent window (5) and
    // its three-row top-up after the preview appears. Only the clicks grow that window.
    const growth = await page.evaluate(() => window.branchRequests.filter(([, parents, limit]) =>
      !(parents.length === 1 && parents[0].parentSessionId === 'lead' && !parents[0].cursor
        && (limit === 5 && parents[0].window === 'recent' || limit === 3 && !parents[0].window))))
    assert.deepEqual(growth, [
      ['/api/session-list/children', [{ parentSessionId: 'lead' }], 13],
      ['/api/session-list/children', [{ parentSessionId: 'lead' }], 23],
    ])

    await page.evaluate(() => window.resumeRefresh())

    // The display menu offers Tree and Flat only (each label above its one-line detail).
    await page.click('[data-session-list-display-options]')
    const views = await page.$$eval('[role="menuitemradio"]', items => items.map(item => item.querySelector('[data-context-menu-label]').textContent.trim()))
    assert.deepEqual(views.filter(label => ['Default', 'Time', 'Tree', 'Flat'].includes(label)), ['Tree', 'Flat'])
    await page.keyboard.press('Escape')

    // Keep a second branch open while lead owns 23 rows. Each structural refresh
    // must publish even as revisions change between its independent requests.
    const disclosure = `${LIST} [data-session-id="triage"] button[aria-expanded="false"]`
    await page.waitForSelector(disclosure)
    await page.click(disclosure)
    await page.waitForSelector(`${LIST} [data-session-id="triage-old"]`)
    await page.evaluate(() => { window.branchRequests.length = 0 })
    const added = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'added' })
    await page.waitForSelector(`${LIST} [data-session-id="${added.body.sessionId}"]`, { timeout: 5000 })
    assert.equal((await branchRows(page, 'lead')).length, 23)
    const requests = await page.evaluate(() => window.branchRequests)
    // One round takes three requests; the creation's notices can arrive apart and cause a second.
    assert.ok(requests.length > 0 && requests.length <= 6, JSON.stringify(requests))
    assert.ok(requests.every(([, parents]) => parents.length === 1 && !parents[0].cursor))
    await fixture.api('DELETE', '/api/sessions/' + encodeURIComponent(added.body.sessionId))

    // The collapsed rail lists its roots by activity too.
    await page.click('button[aria-label="Collapse sidebar"]')
    await page.waitForSelector('button[aria-label="Expand sidebar"]')
    await page.waitForFunction(() => document.querySelector('button[aria-label^="Weekly triage"]'))
    const rail = await page.$$eval('button[aria-label]', buttons => buttons.map(button => button.getAttribute('aria-label'))
      .filter(label => ['Release coordinator', 'Meeting notes', 'Weekly triage'].some(name => label.startsWith(name))))
    assert.deepEqual(rail.map(label => label.split(/[,—]/)[0].trim()), ['Release coordinator', 'Meeting notes', 'Weekly triage'])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
