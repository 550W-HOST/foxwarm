import { appE2eRuntime } from '../../../test/app-e2e/runtime.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const { baseUrl, tokenFile } = appE2eRuntime()
const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
let browser
let token

async function api(method, route, body) {
  const response = await fetch(`${baseUrl}/api/${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const payload = await response.json().catch(() => ({}))
  assert.ok(response.ok, `${method} ${route}: ${response.status} ${JSON.stringify(payload)}`)
  return payload
}

const dark = JSON.stringify({ version: 3, themeId: 'foxwarm.550a', lightThemeId: 'foxwarm.550a', darkThemeId: 'foxwarm.550a', colorMode: 'dark' })

async function openList(storage = {}) {
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 900 })
  // List preferences persist in the shared browser profile; every page starts from defaults.
  const preferences = {
    foxwarm_session_list_view_mode_v1: 'default',
    foxwarm_session_list_compact_v1: 'true',
    foxwarm_session_list_grouping_v1: 'none',
    ...storage,
  }
  await page.evaluateOnNewDocument(values => {
    if (sessionStorage.getItem('grouping-fixture-ready')) return
    sessionStorage.setItem('grouping-fixture-ready', '1')
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value)
  }, preferences)
  await page.goto(`${baseUrl}/#token=${encodeURIComponent(token)}`, { waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page)
  await page.waitForSelector('[data-session-list-scroll-container]', { timeout: 15_000 })
  return page
}

const rowSelector = id => `[data-session-id="${id}"]`
const groupSelector = key => `[data-session-group="${key}"]`

// Group headers in display order, with the rows rendered inside each group.
const describeGroups = page => page.$$eval('[data-session-group]', sections => sections.map(section => ({
  key: section.getAttribute('data-session-group'),
  label: section.querySelector('[data-session-group-label]').textContent,
  count: Number(section.querySelector('[data-session-group-count]').textContent),
  online: section.querySelector('[data-session-group-online]')?.getAttribute('data-session-group-online') ?? null,
  rows: [...section.querySelectorAll('[data-session-id]')].map(row => row.getAttribute('data-session-id')),
})))

const sectionOf = (page, id) => page.$eval(rowSelector(id), row => row.closest('[data-session-group]')?.getAttribute('data-session-group') ?? row.closest('[data-session-section]')?.getAttribute('data-session-section') ?? null)
const tagOf = (page, id) => page.$eval(rowSelector(id), row => row.querySelector('[data-session-agent-tag]')?.getAttribute('data-session-agent-tag') ?? null)

// The branch line of one parent: its rendered segments must join without vertical gaps and
// share one horizontal position, ending at the middle of the branch's last row.
const branchLine = (page, parentId, lastRowId) => page.evaluate((parent, last) => {
  const segments = [...document.querySelectorAll('[data-session-branch-line]')]
    .filter(node => node.getAttribute('data-session-branch-line') === parent)
    .map(node => node.getBoundingClientRect())
    .sort((a, b) => a.top - b.top)
  const gaps = segments.slice(1).map((rect, index) => rect.top - segments[index].bottom).filter(gap => gap > 0.5)
  const lastRow = document.querySelector(`[data-session-id="${last}"]`).getBoundingClientRect()
  return {
    count: segments.length,
    gaps,
    columns: new Set(segments.map(rect => Math.round(rect.left))).size,
    endsAtLastRowMiddle: Math.abs(segments.at(-1).bottom - (lastRow.top + lastRow.height / 2)) <= 1.5,
  }
}, parentId, lastRowId)

// Connector widths of the given rows; 0 when a row has none.
const connectors = (page, ids) => page.$$eval('[data-session-id]', (rows, wanted) => wanted.map(id => {
  const connector = rows.find(row => row.getAttribute('data-session-id') === id)?.querySelector('[data-session-branch-connector]')
  return connector ? Math.round(connector.getBoundingClientRect().width) : 0
}), ids)

// With FOXWARM_SIDEBAR_SCREENSHOT_DIR set, grouped Sidebars are captured for review.
async function capture(page, name) {
  const directory = process.env.FOXWARM_SIDEBAR_SCREENSHOT_DIR
  if (!directory) return
  await mkdir(directory, { recursive: true })
  const list = await page.$('[data-session-list-scroll-container]')
  const box = await list.boundingBox()
  await page.screenshot({ path: path.join(directory, `${name}.png`), clip: { x: 0, y: 0, width: Math.ceil(box.x + box.width), height: 900 } })
}

const groupRows = (page, key) => page.$$eval(`[data-session-group="${key}"] [data-session-id]`, rows => rows.map(row => row.getAttribute('data-session-id')))
const groupExpanded = (page, key) => page.$eval(`[data-session-group="${key}"] [data-session-group-toggle]`, button => button.getAttribute('aria-expanded'))
const groupMore = (page, key) => page.$eval(`[data-session-group="${key}"]`, section => section.querySelector('[data-session-group-more]')?.textContent ?? null)
const dormant = count => Array.from({ length: count }, (_, index) => `app-e2e-dormant-${String(14 - index).padStart(2, '0')}`)
// A Session write invalidates the list; the refresh must keep explicit group choices.
async function refreshList(page, id) {
  const requests = []
  const listener = request => { if (request.url().includes('/session-list/')) requests.push(request.url()) }
  page.on('request', listener)
  await api('POST', 'sessions', { agentId: 'beta', sessionId: id })
  for (let attempt = 0; attempt < 100 && !requests.some(url => url.includes('/group-pages')); attempt++) await new Promise(resolve => setTimeout(resolve, 50))
  page.off('request', listener)
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 10_000 })
  assert.ok(requests.some(url => url.includes('/group-pages')), 'the list refreshed its groups')
}

// Opens a branch and waits until its replay settles. A branch with preview rows shows them at once,
// with a loading row below until the replay lands; that row's removal moves every later row, so a
// following click could land on the row or group header below its target.
async function expand(page, id) {
  const toggle = await page.waitForSelector(`${rowSelector(id)} button[aria-expanded="false"]`, { timeout: 10_000 })
  await toggle.click()
  await page.waitForFunction(id => document.querySelector(`[data-session-id="${CSS.escape(id)}"] button[aria-expanded="true"]`)
    && !document.querySelector(`[data-session-branch-loading="${CSS.escape(id)}"]`), { timeout: 10_000 }, id)
}

before(async () => {
  token = (await readFile(tokenFile, 'utf8')).trim()
  await api('POST', 'agents', { agentId: 'grp' })
  await api('POST', 'sessions', { agentId: 'grp', sessionId: 'real', parentSessionId: 'grp/main' })
  await api('POST', 'sessions', { agentId: 'grp', sessionId: 'second', parentSessionId: 'grp/main' })
  await api('POST', 'sessions', { agentId: 'grp', sessionId: 'loose' })
  await api('POST', `sessions/${encodeURIComponent('grp/loose')}/name`, { name: 'Release notes for the quarterly planning review' })
  // A main-Agent child of a grp row stays under its real parent in the grp group.
  await api('POST', 'sessions', { agentId: 'main', sessionId: 'visitor', parentSessionId: 'grp/loose' })
  await api('POST', 'agents', { agentId: 'beta' })
  await api('POST', 'sessions', { agentId: 'beta', sessionId: 'b' })
  await api('POST', 'sessions', { agentId: 'main', sessionId: 'starred' })
  await api('POST', 'sessions/starred/pin', { pinned: true })
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})

after(async () => {
  await browser?.close()
})

test('Without grouping, top-level Sessions stay top-level and real children join the branch line', async () => {
  const page = await openList()
  try {
    await page.waitForSelector(rowSelector('grp/loose'), { timeout: 10_000 })
    assert.equal(await page.$('[data-session-group]'), null)
    assert.equal(await sectionOf(page, 'grp/loose'), 'sessions')
    assert.equal(await sectionOf(page, 'starred'), 'pinned')
    // Agent tags name non-default Agents unless the title already does.
    assert.equal(await tagOf(page, 'grp/loose'), 'grp')
    assert.equal(await tagOf(page, 'beta/b'), null)
    assert.equal(await tagOf(page, 'grp/main'), null)
    assert.equal(await tagOf(page, 'app-e2e-list-01'), null, 'the default Agent has no tag')

    await expand(page, 'grp/main')
    await page.waitForSelector(rowSelector('grp/real'))
    await page.waitForFunction(() => !document.querySelector('[data-session-branch-loading]'), { timeout: 10_000 })
    assert.deepEqual(await connectors(page, ['grp/real', 'grp/second']), [6, 6], 'every child joins with the same connector')
    const lastRowId = await page.$$eval('[data-session-id]', (rows, ids) => rows.map(row => row.getAttribute('data-session-id')).filter(id => ids.includes(id)).at(-1), ['grp/real', 'grp/second'])
    const line = await branchLine(page, 'grp/main', lastRowId)
    assert.ok(line.count >= 2, JSON.stringify(line))
    assert.deepEqual(line.gaps, [], 'the branch line is continuous across rows')
    assert.equal(line.columns, 1)
    assert.equal(line.endsAtLastRowMiddle, true, JSON.stringify(line))
  } finally {
    await page.close()
  }
})

test('Agent groups order by activity, open on their recent members and keep real subtrees', async () => {
  for (const [density, compact] of [['normal', 'true'], ['detailed', 'false']]) {
    // The retired per-grouping collapse key is no longer read and is removed.
    const page = await openList({ foxwarm_session_list_grouping_v1: 'agent', foxwarm_session_list_collapsed_groups_v1: JSON.stringify({ agent: ['grp', 'beta'] }), foxwarm_session_list_compact_v1: compact, foxwarm_theme_selection_v3: dark })
    try {
      await page.waitForSelector(`${groupSelector('grp')} ${rowSelector('grp/main')}`, { timeout: 10_000 })
      assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_collapsed_groups_v1')), null)
      const groups = await describeGroups(page)
      // No main-first rule: beta/b is newer than visitor (grp/loose's child), and every
      // main-Agent root is older than both.
      assert.deepEqual(groups.map(group => group.key), ['beta', 'grp', 'main'])
      const grp = groups.find(group => group.key === 'grp')
      // Members follow descendant-aware activity; the Agent main is an ordinary row.
      assert.deepEqual(grp.rows, ['grp/loose', 'grp/main'])
      assert.equal(grp.count, 2)
      // The application is shared with earlier scenario files, which add their own main-Agent
      // Sessions, so the expected count comes from the full Session list, not the seed size.
      const mainRoots = (await api('GET', 'sessions')).sessions.filter(row => row.agent === 'main' && !row.parentSessionId && !row.pinned)
      assert.ok(mainRoots.length >= 56, 'the seeded main-Agent Sessions are listed')
      assert.equal(groups[2].count, mainRoots.length, 'a group header keeps its member count')
      assert.ok(groups[2].rows.length <= 5, 'an initial window holds at most five members')
      // Pinned rows keep their own section, outside the groups.
      assert.equal(await sectionOf(page, 'starred'), 'pinned')
      assert.equal(await page.$('[data-session-agent-tag]'), null, 'Agent groups show no Agent tags')
      // Groups are sections, not a tree level: members are level-0 rows, the header label starts
      // at the row title column and its chevron sits on the rows' disclosure column.
      const geometry = await page.evaluate(() => {
        const left = element => element ? Math.round(element.getBoundingClientRect().left) : null
        const titleOf = id => document.querySelector(`[data-session-id="${id}"] [data-session-title]`)
        const header = document.querySelector('[data-session-group="grp"] [data-session-section-header]')
        const chevron = header.querySelector('svg')?.getBoundingClientRect() ?? { left: NaN, right: NaN }
        const disclosure = document.querySelector('[data-session-id="grp/main"] .session-compact-disclosure')?.getBoundingClientRect()
        const pinned = document.querySelector('[data-session-section="pinned"] [data-session-section-label]')
        return {
          label: left(header.querySelector('[data-session-section-label]')),
          pinned: left(pinned),
          titles: ['grp/main', 'grp/loose', 'starred'].map(id => left(titleOf(id))),
          chevronInColumn: disclosure ? Math.abs((chevron.left + chevron.right) / 2 - (disclosure.left + disclosure.right) / 2) <= 1 : chevron.right <= left(titleOf('grp/main')),
          height: Math.round(header.getBoundingClientRect().height),
        }
      })
      assert.deepEqual(geometry.titles, [geometry.label, geometry.label, geometry.label], `${density}: ${JSON.stringify(geometry)}`)
      assert.equal(geometry.pinned, geometry.label, 'Pinned uses the same section header')
      assert.equal(geometry.chevronInColumn, true, JSON.stringify(geometry))
      assert.ok(geometry.height >= 28 && geometry.height <= 32, JSON.stringify(geometry))
      await capture(page, `grouping-agent-${density}`)

      await expand(page, 'grp/loose')
      await page.waitForSelector(`${groupSelector('grp')} ${rowSelector('visitor')}`, { timeout: 10_000 })
      await expand(page, 'grp/main')
      await page.waitForSelector(`${groupSelector('grp')} ${rowSelector('grp/real')}`, { timeout: 10_000 })
    } finally {
      await page.close()
    }
  }
})

test('Node groups order by activity, and a group without recent members opens by hand', async () => {
  for (const [density, compact] of [['normal', 'true'], ['detailed', 'false']]) {
    const page = await openList({ foxwarm_session_list_grouping_v1: 'node', foxwarm_session_list_compact_v1: compact, foxwarm_theme_selection_v3: dark })
    try {
      await page.waitForSelector(`${groupSelector('master')} ${rowSelector('grp/loose')}`, { timeout: 10_000 })
      const [master, ...others] = await describeGroups(page)
      assert.deepEqual([master.key, master.label, master.online], ['master', 'master', 'true'])
      assert.equal(master.rows.includes('grp/real'), false, 'children stay under their parent')
      assert.ok(master.rows.length <= 5, 'an initial window holds at most five members')
      // The seeded Sessions of a Node missing from the directory are older than a day: the
      // group renders collapsed with its member count.
      assert.deepEqual(others.map(group => [group.key, group.label, group.online, group.count, group.rows]), [['retired-node', 'retired-node', 'false', 14, []]])
      assert.equal(await groupExpanded(page, 'retired-node'), 'false')
      assert.equal(await tagOf(page, 'grp/loose'), 'grp', 'Node groups keep Agent tags')
      await capture(page, `grouping-node-${density}`)
      await expand(page, 'grp/main')
      await page.waitForSelector(`${groupSelector('master')} ${rowSelector('grp/real')}`, { timeout: 10_000 })
    } finally {
      await page.close()
    }
  }

  const page = await openList({ foxwarm_session_list_grouping_v1: 'node' })
  try {
    await page.waitForSelector(`${groupSelector('retired-node')} [data-session-group-toggle]`, { timeout: 10_000 })
    // Opening by hand shows the three most recent members; continuation adds ten.
    await page.click(`${groupSelector('retired-node')} [data-session-group-toggle]`)
    await page.waitForFunction(() => document.querySelectorAll('[data-session-group="retired-node"] [data-session-id]').length === 3, { timeout: 10_000 })
    assert.deepEqual(await groupRows(page, 'retired-node'), dormant(3))
    assert.equal(await groupExpanded(page, 'retired-node'), 'true')
    assert.equal(await groupMore(page, 'retired-node'), 'Show 10 more')
    await page.click(`${groupSelector('retired-node')} [data-session-group-more]`)
    await page.waitForFunction(() => document.querySelectorAll('[data-session-group="retired-node"] [data-session-id]').length === 13, { timeout: 10_000 })
    assert.deepEqual(await groupRows(page, 'retired-node'), dormant(13))
    // An explicitly grown count survives a realtime refresh.
    await refreshList(page, 'refresh-b')
    assert.deepEqual(await groupRows(page, 'retired-node'), dormant(13))
    assert.equal(await groupMore(page, 'retired-node'), 'Show 1 more')
    // Collapsing discards the count; opening again starts from the opened window.
    await page.click(`${groupSelector('retired-node')} [data-session-group-toggle]`)
    await page.waitForFunction(() => !document.querySelector('[data-session-group="retired-node"] [data-session-id]'), { timeout: 10_000 })
    await page.click(`${groupSelector('retired-node')} [data-session-group-toggle]`)
    await page.waitForFunction(() => document.querySelectorAll('[data-session-group="retired-node"] [data-session-id]').length === 3, { timeout: 10_000 })
  } finally {
    await page.close()
  }
})

test('The current Session is revealed inside a group without recent members', async () => {
  const page = await openList({ foxwarm_session_list_grouping_v1: 'node' })
  try {
    await page.waitForSelector(`${groupSelector('retired-node')} [data-session-group-toggle]`, { timeout: 10_000 })
    await page.waitForFunction(() => !!window.foxwarmTest?.switchToSession)
    await page.evaluate(() => window.foxwarmTest.switchToSession('app-e2e-dormant-05'))
    // The focus path shows the current Session alone in its otherwise collapsed group.
    await page.waitForSelector(`${groupSelector('retired-node')} ${rowSelector('app-e2e-dormant-05')}`, { timeout: 10_000 })
    assert.deepEqual(await groupRows(page, 'retired-node'), ['app-e2e-dormant-05'])
    assert.equal(await groupExpanded(page, 'retired-node'), 'true')
    // A collapse by hand holds for the same current Session through refreshes.
    await page.click(`${groupSelector('retired-node')} [data-session-group-toggle]`)
    await page.waitForFunction(() => !document.querySelector('[data-session-group="retired-node"] [data-session-id]'), { timeout: 10_000 })
    await refreshList(page, 'refresh-c')
    assert.deepEqual(await groupRows(page, 'retired-node'), [])
    // Selecting a Session in that group reveals it again, as a new active path does for a branch.
    await page.evaluate(() => window.foxwarmTest.switchToSession('app-e2e-dormant-07'))
    await page.waitForSelector(`${groupSelector('retired-node')} ${rowSelector('app-e2e-dormant-07')}`, { timeout: 10_000 })
  } finally {
    await page.close()
  }
})

test('Flat groups list every Session of their group by its own time', async () => {
  const flat = await openList({ foxwarm_session_list_grouping_v1: 'agent', foxwarm_session_list_view_mode_v1: 'flat-time', foxwarm_theme_selection_v3: dark })
  try {
    await flat.waitForSelector(`${groupSelector('grp')} ${rowSelector('grp/real')}`, { timeout: 10_000 })
    const grp = (await describeGroups(flat)).find(group => group.key === 'grp')
    assert.deepEqual(grp.rows, ['grp/loose', 'grp/second', 'grp/real', 'grp/main'])
    assert.equal(await flat.$(`${groupSelector('grp')} ${rowSelector('visitor')}`), null, 'a Flat row is grouped by its own Agent')
    // The main Agent's newest member is visitor; its window holds at most five rows.
    const main = (await describeGroups(flat)).find(group => group.key === 'main')
    assert.equal(main.rows[0], 'visitor')
    // The restored current Session from the previous scenario is shown beside the window.
    assert.ok(main.rows.filter(id => !id.startsWith('app-e2e-dormant-')).length <= 5, JSON.stringify(main.rows))
    assert.equal(await flat.$(`${groupSelector('main')} ${rowSelector('starred')}`), null, 'pinned rows stay outside the groups')
    await flat.click(`${groupSelector('main')} [data-session-group-toggle]`)
    await flat.waitForFunction(() => !document.querySelector('[data-session-group="main"] [data-session-id]'), { timeout: 10_000 })
    assert.equal(await flat.$('[data-session-agent-tag]'), null)
  } finally {
    await flat.close()
  }
})

test('Agent group headers create Sessions, open Agent settings and keep a collapse through refreshes', async () => {
  const page = await openList({ foxwarm_session_list_grouping_v1: 'agent' })
  try {
    const header = await page.waitForSelector(`${groupSelector('beta')} [data-session-group-toggle]`, { timeout: 10_000 })
    await page.hover(`${groupSelector('beta')} [data-session-group-toggle]`)
    await page.click('[data-session-group-create="beta"]')
    await page.waitForSelector('#creation-dialog-title', { timeout: 5_000 })
    assert.equal(await page.$eval('#creation-dialog-title', element => element.textContent), 'New session')
    assert.equal(await page.$('[data-creation-parent]'), null)
    assert.equal(await page.$eval('[aria-label="Choose an agent"] button[aria-pressed="true"]', element => element.textContent), 'beta')
    await page.click('[data-creation-more-options] summary')
    await page.type('form[role="dialog"] input', 'made')
    await page.click('form[role="dialog"] button[type="submit"]')
    await page.waitForSelector('#creation-dialog-title', { hidden: true, timeout: 10_000 })
    await page.waitForSelector(`${groupSelector('beta')} ${rowSelector('beta/made')}`, { timeout: 10_000 })
    assert.equal((await api('POST', 'session-list/by-id', { ids: ['beta/made'] })).results[0].session.parentSessionId, null)

    await header.click({ button: 'right' })
    const settings = await page.waitForSelector('xpath/.//*[@role="menuitem"][contains(., "Agent settings")]', { timeout: 5_000 })
    await settings.click()
    await page.waitForSelector('[data-architecture-agent-inspector-id="beta"] [data-agent-tab-panel="settings"] [data-agent-settings-save]', { timeout: 10_000 })

    // A collapse by hand holds through realtime refreshes, like a branch's, and keeps the count.
    await page.click(`${groupSelector('beta')} [data-session-group-toggle]`)
    await page.waitForFunction(() => !document.querySelector('[data-session-group="beta"] [data-session-id]'), { timeout: 10_000 })
    assert.equal(await groupExpanded(page, 'beta'), 'false')
    await refreshList(page, 'refresh-a')
    assert.deepEqual(await groupRows(page, 'beta'), [], 'a collapsed group stays collapsed')
    const betaRoots = (await api('GET', 'sessions')).sessions.filter(row => row.agent === 'beta' && !row.parentSessionId).length
    assert.equal(await page.$eval(`${groupSelector('beta')} [data-session-group-count]`, element => element.textContent), String(betaRoots))
    // Opening it by hand shows its recent members again, at most five.
    await page.click(`${groupSelector('beta')} [data-session-group-toggle]`)
    await page.waitForSelector(`${groupSelector('beta')} ${rowSelector('beta/refresh-a')}`, { timeout: 10_000 })
    assert.equal((await groupRows(page, 'beta')).length, Math.min(5, betaRoots))
  } finally {
    await page.close()
  }
})

test('Search results stay ungrouped', async () => {
  const page = await openList({ foxwarm_session_list_grouping_v1: 'agent' })
  try {
    await page.waitForSelector('[data-session-group]', { timeout: 10_000 })
    await page.type('input[aria-label="Search sessions"]', 'quarterly')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-id]').length === 1 && !!document.querySelector('[data-session-id="grp/loose"]'), { timeout: 10_000 })
    assert.equal(await page.$('[data-session-group]'), null)
    assert.equal(await page.$('[data-session-agent-tag]'), null)
  } finally {
    await page.close()
  }
})

test('Create child session opens the New session dialog for the row and creates a fresh child', async () => {
  const page = await openList()
  try {
    await expand(page, 'grp/main')
    const row = await page.waitForSelector(rowSelector('grp/real'))
    await row.click({ button: 'right' })
    const item = await page.waitForSelector('xpath/.//*[@role="menuitem"][contains(., "Create child session")]', { timeout: 5_000 })
    await item.click()
    await page.waitForSelector('[data-creation-parent="grp/real"]', { timeout: 5_000 })
    assert.equal(await page.$eval('#creation-dialog-title', element => element.textContent), 'New child session')
    assert.equal(await page.$eval('[aria-label="Choose an agent"] button[aria-pressed="true"]', element => element.textContent), 'grp')
    await page.click('[data-creation-more-options] summary')
    await page.type('form[role="dialog"] input', 'made')
    await page.click('form[role="dialog"] button[type="submit"]')
    await page.waitForSelector('[data-creation-parent]', { hidden: true, timeout: 10_000 })

    const exact = await api('POST', 'session-list/by-id', { ids: ['grp/made'] })
    assert.equal(exact.results[0].session.parentSessionId, 'grp/real')
    const history = JSON.stringify(await api('GET', `sessions/${encodeURIComponent('grp/made')}/history`))
    assert.match(history, /event=\\"user-child-created\\" parentSessionId=\\"grp\/real\\"/)
    await page.waitForSelector(rowSelector('grp/made'), { timeout: 10_000 })
    assert.ok(await page.$(`${rowSelector('grp/made')} [data-session-branch-connector]`))
  } finally {
    await page.close()
  }
})
