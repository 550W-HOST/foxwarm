import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { build } from 'esbuild'
import puppeteer from 'puppeteer-core'
import { webuiReactAliases } from './reactRendererAliases.mjs'

let server, browser, url
// Optional evidence captures for reviews.
const shotDir = process.env.FOXWARM_SESSION_LIST_SCREENSHOT_DIR
const shot = (page, name) => shotDir ? page.screenshot({ path: path.join(shotDir, name), captureBeyondViewport: false, clip: { x: 0, y: 0, width: 360, height: 520 } }) : null
// List mode, grouping and row density live in one display-options menu.
const toggle = 'button[aria-label="Session display options"]'
const MODES = ['default', 'time', 'flat-time']
async function chooseDisplayOption(page, label) {
  await page.click(toggle)
  await page.waitForSelector('[role="menu"]')
  await page.evaluate(text => [...document.querySelectorAll('[role="menu"] button')].find(button => button.textContent.trim() === text).click(), label)
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
}
const toggleDetailed = page => chooseDisplayOption(page, 'Detailed rows')
const detailedPressed = page => page.$eval('[data-session-list-density]', e => e.dataset.sessionListDensity === 'detailed' ? 'true' : 'false')
// The former mode button cycled Default → Time → Flat.
async function cycleMode(page) {
  const current = await page.$eval('[data-session-list-mode]', e => e.dataset.sessionListMode)
  const next = MODES[(MODES.indexOf(current) + 1) % MODES.length]
  await chooseDisplayOption(page, { default: 'Default', time: 'Time', 'flat-time': 'Flat' }[next])
}
const modeSelector = label => `[data-session-list-mode="${{ Default: 'default', Time: 'time', Flat: 'flat-time' }[label]}"]`
const row = id => `[data-session-id="demo/${id}"]`
before(async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const { outputFiles } = await build({
    absWorkingDir: root,
    stdin: { loader: 'tsx', resolveDir: root, sourcefile: 'density-fixture.tsx', contents: `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { DndContext, PointerSensor, useSensors, useSensor, pointerWithin } from '@dnd-kit/core'
      import Core from './src/components/SessionListCore'
      import ProcessingStatus, { QueuedMessageStatus } from './src/components/ProcessingStatus'
      import CollapsedSidebar from './src/components/CollapsedSidebar'
      import { initializeThemeRuntime, setThemeSelection } from './src/theme'
      initializeThemeRuntime()
      window.fixtureTheme = setThemeSelection
      window.fixtureDrops = []
      window.fixturePinRequests = []
      window.fixtureClipboardWrites = []
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.fixtureClipboardWrites.push(text) } } })
      window.fetch = async (url, options) => {
        if (String(url).endsWith('/pin')) {
          const id = decodeURIComponent(String(url).split('/').at(-2))
          const { pinned } = JSON.parse(options.body)
          window.fixturePinRequests.push({ id, pinned, method: options.method })
          window.fixtureSetPinned(id, pinned)
        }
        return new Response(JSON.stringify({ total: 1, busy: 0 }), { headers: { 'Content-Type': 'application/json' } })
      }
      const sessions = [
        { id: 'demo/main', displayName: 'Research workspace', childSessions: ['demo/child'], runtimeState: { state: 'requesting-model', active: { phase: 'compaction' } } },
        { id: 'demo/child', displayName: 'Evaluate the compact navigation', parentSessionId: 'demo/main', runtimeState: { state: 'running-tool', tool: { name: 'exec' } } },
        { id: 'demo/wait', displayName: 'Waiting for review', runtimeState: { state: 'waiting', waiting: { waitingFor: 'input' } } },
        { id: 'demo/idle', displayName: 'Completed experiment with a deliberately long descriptive title', runtimeState: { state: 'idle' }, busy: true },
        { id: 'demo/legacy', displayName: 'Legacy running session', busy: true, archived: true },
        { id: 'demo/archive', displayName: 'Archived notes', archived: true },
      ].map((s, i) => ({ parentSessionId: null, messageCount: 12, lastMessageTime: 100-i, ...s }))
      function Fixture() {
        const [current, setCurrent] = useState(location.search === '?descendants' ? 'demo/wait' : 'demo/child')
        // ?window: loaded child windows the test sets per parent, standing in for the bounded controller.
        const [windowPages, setWindowPages] = useState(new Map())
        window.fixtureSetChildPage = (id, page) => setWindowPages(previous => new Map(previous).set(id, page))
        window.fixtureSetCurrent = setCurrent
        window.fixtureExpandCalls = window.fixtureExpandCalls || []
        const [fixtureSessions, setFixtureSessions] = useState(sessions)
        const [filter, setFilter] = useState('')
        const [mode, setMode] = useState('default')
        const query = filter.trim().toLowerCase()
        const rows = fixtureSessions.filter(s => s.displayName.toLowerCase().includes(query))
        if (mode === 'flat-time') rows.sort((a, b) => b.lastMessageTime - a.lastMessageTime)
        const [descendantBusy, setDescendantBusy] = useState(new Map())
        window.fixtureSetDescendantBusy = entries => setDescendantBusy(new Map(entries))
        window.fixtureSetSessions = setFixtureSessions
        const noop = () => {}
        const bounded = {
          hasMoreRoots: false,
          childPages: new Map(fixtureSessions.map(s => [s.id, windowPages.get(s.id) || { ids: fixtureSessions.filter(c => c.parentSessionId === s.id).map(c => c.id), total: fixtureSessions.filter(c => c.parentSessionId === s.id).length, nextCursor: null }])),
          branchLoadStates: new Map(), descendantBusy, invalidationVersion: 0,
          onModeChange: setMode, onFilterChange: setFilter, onLoadMoreRoots: noop, onLoadMoreChildren: noop,
          onExpandBranch: id => window.fixtureExpandCalls.push(['hand', id]), onExpandBranches: ids => window.fixtureExpandCalls.push(['auto', ...ids]), onRetryBranch: noop, onCollapseBranch: id => window.fixtureExpandCalls.push(['collapse', id]),
        }
        window.fixtureSetPinned = (id, pinned) => setFixtureSessions(previous => previous.map(s => s.id === id ? { ...s, pinned } : s))
        const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))
        return <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={event => window.fixtureDrops.push(event.over?.data.current)}>
          <div style={{ width: location.search === '?phone' ? '100vw' : 'min(340px, 100vw)', height: '100vh' }} className="bg-fw-surface border-r border-fw-border">
            <div className="p-4 text-fw-text-strong font-bold border-b border-fw-border">Foxwarm · Demo sessions</div>
            <div style={{ height: 'calc(100% - 57px)' }}><Core bounded={bounded} sessions={rows} currentSession={current} unreadSessionIds={new Set(['demo/idle', 'demo/wait', ...(location.search === '?activity' ? ['demo/main'] : [])])} onSelectSession={id => { window.fixtureSelected = id; setCurrent(id) }} /></div>
          </div>
          {location.search === '?activity' && <div data-activity-fixture style={{ position: 'absolute', left: 360, top: 0, display: 'flex', height: '100vh', gap: 24, padding: 16 }} className="bg-fw-canvas text-fw-text">
            <div data-activity-rail><CollapsedSidebar sessions={fixtureSessions.map(session => session.id === 'demo/child' ? { ...session, pinned: true } : session)} currentSession={current} unreadSessionIds={new Set(['demo/main', 'demo/wait'])} onSelectSession={noop} onCreateSession={noop} onSelectSearch={noop} onSelectSetup={noop} onSelectLogs={noop} onToggleCollapsed={noop} /></div>
            <div data-activity-timeline style={{ width: 520 }}>
              {fixtureSessions.map(session => <div key={session.id} data-activity-case={session.id}>
                <ProcessingStatus sessionBusy={!!session.busy} runtimeState={session.id === 'demo/child' ? {...session.runtimeState, tool: {name: 'read'}} : session.runtimeState} sessionQueueLength={session.id === 'demo/idle' ? 2 : 0} turnIncomplete={false} loading={false} isMobile={false} onStop={noop} />
                <QueuedMessageStatus count={session.id === 'demo/idle' ? 2 : 0} alignment="left" isMobile={false} />
              </div>)}
            </div>
          </div>}
        </DndContext>
      }
      createRoot(document.getElementById('root')).render(<Fixture />)
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    alias: webuiReactAliases,
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  })
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  const css = await readFile(new URL(cssName, assets), 'utf8')
  server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
})
after(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)) })
async function open(mobile = false) {
  const page = await browser.newPage()
  await page.setViewport({ width: mobile ? 390 : 1000, height: 700, isMobile: mobile, hasTouch: mobile })
  await page.goto(url)
  await page.waitForSelector(toggle)
  await page.evaluate(() => { localStorage.removeItem('foxwarm_session_list_compact_v1'); localStorage.removeItem('foxwarm_session_list_detailed_fields_v1'); localStorage.removeItem('foxwarm_session_list_view_mode_v1'); localStorage.removeItem('foxwarm_session_list_mobile_view_mode_v1') })
  await page.reload()
  await page.waitForSelector(row('child'))
  return page
}

test('default normal rows, detailed toggle, persistence, canonical status, themes, tree and context menu', async () => {
  const page = await open()
  try {
    assert.equal(await detailedPressed(page), 'false')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_compact_v1')), null)
    assert.ok(await page.$('[data-session-list-density="normal"]'))
    assert.equal(await page.$eval(row('main'), e => e.getBoundingClientRect().height), 40)
    assert.equal(await page.$eval(row('main'), e => e.textContent.includes('12 msgs')), false)
    assert.deepEqual(await page.$$eval('[data-session-status]', els => els.map(e => [e.dataset.sessionStatus, e.getAttribute('aria-label')])), [
      ['requesting-model', 'Status: Compacting context…'], ['running-tool', 'Status: Executing exec'], ['waiting', 'Status: Waiting for input'], ['requesting-model', 'Status: Running…'],
    ])
    assert.ok(await page.$(`${row('idle')} [aria-label="Unread idle completion"]`))
    assert.equal(await page.$(`${row('wait')} .runtime-busy-spinner`), null)
    assert.equal(await page.$eval(`${row('wait')} [data-session-status] > span`, e => getComputedStyle(e).animationName), 'none')
    assert.equal(await page.$('[data-session-status="idle"]'), null)
    for (const id of ['idle', 'archive']) assert.equal(await page.$(`${row(id)} [data-session-status]`), null)
    assert.equal(await page.$$eval('[data-session-status]', els => els.every(e => {
      const previous = e.previousElementSibling
      return e === e.parentElement.lastElementChild
        && previous.getBoundingClientRect().right <= e.getBoundingClientRect().left
    })), true)
    assert.equal(await page.$eval(`${row('wait')} [data-session-status]`, e => e.previousElementSibling.getAttribute('aria-label')), 'Unread idle completion')
    assert.equal(await page.$eval(`${row('legacy')} [data-session-status]`, e => e.previousElementSibling.getAttribute('aria-label')), 'Archived session')
    const disclosure = `${row('main')} button[aria-expanded]`
    await page.mouse.move(800, 650)
    // An expanded row keeps its disclosure visible, so its branch line starts below it.
    assert.equal(await page.$eval(disclosure, e => e.getAttribute('aria-expanded')), 'true')
    assert.equal(await page.$eval(disclosure, e => getComputedStyle(e).opacity), '1')
    await page.hover(row('main'))
    await page.click(disclosure)
    assert.equal(await page.$(row('child')), null)
    await page.focus(toggle)
    await page.mouse.move(800, 650)
    // A collapsed row shows it only on hover or focus.
    assert.equal(await page.$eval(disclosure, e => getComputedStyle(e).opacity), '0')
    const titleLeft = await page.$eval(`${row('main')} span[title]`, e => e.getBoundingClientRect().left)
    await page.hover(row('main'))
    assert.equal(await page.$eval(disclosure, e => getComputedStyle(e).opacity), '1')
    assert.equal(await page.$eval(`${row('main')} span[title]`, e => e.getBoundingClientRect().left), titleLeft)
    await page.mouse.move(800, 650)
    await page.focus(disclosure)
    assert.equal(await page.$eval(disclosure, e => getComputedStyle(e).opacity), '1')
    assert.equal(await page.$eval(`${row('main')} span[title]`, e => e.getBoundingClientRect().left), titleLeft)
    await page.focus(toggle)
    assert.equal(await page.$eval(disclosure, e => getComputedStyle(e).opacity), '0')
    await page.focus(`${row('main')} button[aria-expanded]`)
    await page.keyboard.press('Enter')
    await page.waitForSelector(row('child'))
    await page.click(row('wait'))
    assert.equal(await page.evaluate(() => window.fixtureSelected), 'demo/wait')
    await page.click(row('wait'), { button: 'right' })
    await page.waitForSelector('[role="menu"]')
    assert.deepEqual(await page.$$eval('[role="menu"] button', buttons => buttons.slice(0, 4).map(button => button.textContent.trim())), ['Pin to top', 'Copy ID', 'Rename', 'Archive'])
    await page.focus('[role="menu"] button:nth-of-type(2)')
    await page.keyboard.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.fixtureClipboardWrites), ['demo/wait'])
    await page.reload()
    await page.waitForSelector('[data-session-list-density="normal"]')
    for (const themeId of ['foxwarm.default', 'foxwarm.550a-mono', 'foxwarm.seaglass']) {
      for (const colorMode of ['light', 'dark']) {
        await page.evaluate(({ themeId, colorMode }) => window.fixtureTheme({ themeId, colorMode }), { themeId, colorMode })
        const result = await page.$eval('[data-session-status="requesting-model"] svg', e => ({ color: getComputedStyle(e).color, stroke: getComputedStyle(e).stroke, background: getComputedStyle(e).backgroundColor, animation: getComputedStyle(e).animationName, duration: getComputedStyle(e).animationDuration, timing: getComputedStyle(e).animationTimingFunction }))
        assert.equal(result.color, result.stroke)
        assert.equal(result.background, 'rgba(0, 0, 0, 0)')
        assert.equal(result.animation, 'runtime-busy-spin')
        assert.equal(result.duration, '1s')
        assert.equal(result.timing, 'steps(20)')
        assert.equal(await page.$eval(row('idle'), e => e.scrollWidth <= e.clientWidth), true)
      }
    }
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    assert.equal(await page.$eval('[data-session-status] svg', e => getComputedStyle(e).animationName), 'none')
    await page.evaluate(() => window.fixtureTheme({ themeId: 'foxwarm.default', colorMode: 'light' }))
    const output = process.env.FOXWARM_E2E_SCREENSHOT_DIR
    if (output) {
      await mkdir(output, { recursive: true })
      await page.mouse.move(800, 650)
      await page.screenshot({ path: path.join(output, 'sidebar-normal-mock.png'), clip: { x: 0, y: 0, width: 340, height: 500 } })
      await page.evaluate(() => window.fixtureTheme({ themeId: 'foxwarm.550a-mono', colorMode: 'light' }))
      await page.screenshot({ path: path.join(output, 'sidebar-normal-mono-mock.png'), clip: { x: 0, y: 0, width: 340, height: 500 } })
      await page.evaluate(() => window.fixtureTheme({ themeId: 'foxwarm.default', colorMode: 'light' }))
    }
    await toggleDetailed(page)
    await page.waitForSelector('[data-session-list-density="detailed"]')
    assert.equal(await detailedPressed(page), 'true')
    assert.ok(await page.$eval(row('main'), e => e.getBoundingClientRect().height) > 40)
    assert.equal(await page.$eval(row('main'), e => e.textContent.includes('12 msgs')), false)
    assert.ok(await page.$(`${row('main')} [data-session-fields]`))
    assert.ok(await page.$(`${row('main')} [data-session-activity-time]`))
    for (const id of ['main', 'child', 'legacy']) assert.ok(await page.$(`${row(id)} .runtime-busy-spinner`))
    for (const id of ['wait', 'idle', 'archive']) assert.equal(await page.$(`${row(id)} .runtime-busy-spinner`), null)
    assert.equal(await page.$('.session-row .animate-bounce'), null)
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_compact_v1')), 'false')
    await page.mouse.move(800, 650)
    await page.focus(toggle)
    assert.equal(await page.$eval(`${row('main')} button[aria-expanded]`, e => getComputedStyle(e).opacity), '1')
    await page.reload()
    await page.waitForSelector('[data-session-list-density="detailed"]')
    assert.equal(await detailedPressed(page), 'true')
    await toggleDetailed(page)
    await page.waitForSelector('[data-session-list-density="normal"]')
    assert.equal(await detailedPressed(page), 'false')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_compact_v1')), 'true')
    await page.reload()
    await page.waitForSelector('[data-session-list-density="normal"]')
    assert.equal(await detailedPressed(page), 'false')
  } finally { await page.close() }
})

test('default normal drag keeps sibling, child, and root drop targets; touch remains scrollable', async () => {
  const page = await open()
  try {
    for (const target of ['before', 'child', 'root']) {
      const source = await (await page.$(row('legacy'))).boundingBox()
      await page.mouse.move(source.x + 170, source.y + source.height / 2)
      await page.mouse.down()
      await page.mouse.move(source.x + 180, source.y + source.height / 2, { steps: 4 })
      await page.waitForFunction(() => [...document.querySelectorAll('span')].some(e => e.textContent === 'Drop here to detach to root'))
      const box = target === 'root'
        ? await page.evaluate(() => { const e = [...document.querySelectorAll('div')].find(e => e.textContent === 'Drop here to detach to root')?.parentElement?.parentElement; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })
        : await (await page.$(row('wait'))).boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + (target === 'before' ? 2 : box.height / 2), { steps: 8 })
      await page.mouse.up()
      await page.waitForFunction(() => window.fixtureDrops.length > 0)
      const drop = await page.evaluate(() => window.fixtureDrops.pop())
      assert.equal(drop?.type, target === 'root' ? 'sidebar-root-drop' : `sidebar-session-${target}`)
    }
  } finally { await page.close() }
  const mobile = await open(true)
  try {
    assert.equal(await mobile.evaluate(() => matchMedia('(pointer: coarse)').matches), true)
    assert.equal(await mobile.$('.session-pin'), null)
    await mobile.tap(`${row('wait')} .session-menu-trigger`)
    await mobile.waitForSelector('[role="menu"]')
    await mobile.click('[role="menu"] button')
    await mobile.waitForFunction(() => window.fixturePinRequests.length === 1)
    await cycleMode(mobile)
    await mobile.waitForSelector(modeSelector('Default'))
    assert.deepEqual(await mobile.evaluate(() => window.fixturePinRequests), [{ id: 'demo/wait', pinned: true, method: 'POST' }])
    assert.equal(await mobile.evaluate(() => window.fixtureSelected), undefined)
    assert.equal(await mobile.$eval(`${row('main')} button[aria-expanded]`, e => getComputedStyle(e).opacity), '1')
    await mobile.tap(`${row('main')} button[aria-expanded]`)
    assert.equal(await mobile.$(row('child')), null)
    await mobile.tap(`${row('main')} button[aria-expanded]`)
    await mobile.waitForSelector(row('child'))
    assert.equal(await mobile.$eval(row('wait'), e => e.getAttribute('role')), null)
    assert.ok(await mobile.$eval(row('wait'), e => e.getBoundingClientRect().height) >= 44)
    assert.equal(await mobile.$eval('[data-session-list-scroll-container]', e => getComputedStyle(e).touchAction), 'pan-y')
    await mobile.click(`${row('wait')} button[title="More options"]`)
    await mobile.waitForSelector('[role="menu"]')
  } finally { await mobile.close() }
})


test('density synchronizes browser tabs and stays independent of search and ordering', async () => {
  const page = await open()
  const other = await browser.newPage()
  try {
    await other.goto(url)
    await other.waitForSelector(toggle)
    assert.ok(await other.$('[data-session-list-density="normal"]'))
    await page.bringToFront()
    await toggleDetailed(page)
    await other.bringToFront()
    await other.waitForSelector('[data-session-list-density="detailed"]')
    assert.equal(await detailedPressed(other), 'true')
    await page.bringToFront()
    await cycleMode(page)
    await page.waitForSelector(modeSelector('Time'))
    await cycleMode(page)
    await page.waitForSelector(modeSelector('Flat'))
    assert.ok(await page.$('[data-session-list-density="detailed"]'))
    assert.equal(await page.$(`${row('main')} button[aria-expanded]`), null)
    await page.type('input[aria-label="Search sessions"]', 'Waiting for review')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-id]').length === 1)
    await page.click('button[aria-label="Clear session search"]')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-id]').length === 6)
    await other.bringToFront()
    await toggleDetailed(other)
    await page.bringToFront()
    await page.waitForSelector('[data-session-list-density="normal"]')
    await page.waitForSelector(modeSelector('Flat'))
    assert.equal(await detailedPressed(page), 'false')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_compact_v1')), 'true')
  } finally { await page.close(); await other.close() }
})

test('the legacy explicit false value keeps detailed rows across refresh', async () => {
  const page = await open()
  try {
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_compact_v1', 'false'))
    await page.reload()
    await page.waitForSelector('[data-session-list-density="detailed"]')
    assert.equal(await detailedPressed(page), 'true')
    assert.equal(await page.$eval(row('main'), e => e.textContent.includes('12 msgs')), false)
    assert.ok(await page.$(`${row('main')} [data-session-fields]`))
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_compact_v1')), 'false')
  } finally { await page.close() }
})

test('invalid or unreadable saved density defaults to normal in a real browser', async () => {
  const page = await open()
  try {
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_compact_v1', 'invalid'))
    await page.reload()
    await page.waitForSelector('[data-session-list-density="normal"]')
    assert.equal(await detailedPressed(page), 'false')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_compact_v1')), 'invalid')

    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_compact_v1', 'false'))
    await page.evaluateOnNewDocument(() => {
      const originalGetItem = Storage.prototype.getItem
      Storage.prototype.getItem = function (key) {
        if (key === 'foxwarm_session_list_compact_v1') throw new Error('Storage is blocked for density')
        return originalGetItem.call(this, key)
      }
    })
    await page.reload()
    await page.waitForSelector('[data-session-list-density="normal"]')
    assert.equal(await detailedPressed(page), 'false')
  } finally { await page.close() }
})


test('fine-pointer rows have no menu button; right-click and the keyboard open the row menu without changing title space, navigation or dragging', async () => {
  const page = await open()
  const menu = `${row('wait')} .session-menu-trigger`
  try {
    assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), false)
    assert.equal(await page.$('.session-pin'), null)
    // The button is not rendered, so the title reaches the row's end.
    assert.equal(await page.$eval(menu, e => getComputedStyle(e).display), 'none')
    const rowRight = await page.$eval(row('wait'), e => e.getBoundingClientRect().right)
    const contentRight = await page.$eval(row('wait'), e => Math.max(...[...e.children].filter(c => getComputedStyle(c).display !== 'none' && getComputedStyle(c).position !== 'absolute').map(c => c.getBoundingClientRect().right)))
    assert.ok(rowRight - contentRight <= 1, `row content uses the full width (${rowRight - contentRight}px left)`)
    const bounds = () => page.$eval(`${row('wait')} span[title]`, e => ({x: e.getBoundingClientRect().x, width: e.getBoundingClientRect().width}))
    const initial = await bounds()
    await page.hover(row('wait'))
    assert.deepEqual(await bounds(), initial)
    const openWith = async how => {
      if (how === 'right-click') await page.click(row('wait'), { button: 'right' })
      else { await page.focus(row('wait')); await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift') }
      await page.waitForSelector('[role="menu"]')
    }
    for (const [how, label] of [['right-click', 'Pin to top'], ['Shift+F10', 'Unpin from top']]) {
      await openWith(how)
      assert.equal(await page.$$eval('[role="menu"]', menus => menus.length), 1)
      assert.equal(await page.$eval('[role="menu"] button', e => e.textContent.trim()), label)
      await page.click('[role="menu"] button')
      await page.waitForFunction(count => window.fixturePinRequests.length === count, {}, label === 'Pin to top' ? 1 : 2)
      assert.deepEqual(await bounds(), initial)
      assert.equal(await page.evaluate(() => window.fixtureSelected), undefined)
    }
    assert.deepEqual(await page.evaluate(() => window.fixturePinRequests), [{id:'demo/wait',pinned:true,method:'POST'},{id:'demo/wait',pinned:false,method:'POST'}])
    // Keyboard menus open below the focused row with focus on the first item; arrows move, Escape returns focus to the row.
    for (const key of ['ContextMenu', 'Shift+F10']) {
      await page.focus(row('wait'))
      if (key === 'ContextMenu') await page.keyboard.press('ContextMenu')
      else { await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift') }
      await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]'))
      assert.equal(await page.$$eval('[role="menu"]', menus => menus.length), 1)
      const placement = await page.evaluate(selector => { const r = document.querySelector(selector).getBoundingClientRect(); const m = document.querySelector('[role="menu"]').getBoundingClientRect(); return { left: Math.round(m.left - r.left), below: m.top >= r.bottom - 1 } }, row('wait'))
      assert.deepEqual(placement, { left: 0, below: true }, `${key} anchors the menu to the row`)
      if (key === 'Shift+F10') await shot(page, 'keyboard-row-menu.png')
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Pin to top')
      await page.keyboard.press('ArrowDown')
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Copy ID')
      await page.keyboard.press('ArrowUp')
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Pin to top')
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.sessionId), 'demo/wait')
    }
    assert.equal(await page.evaluate(() => window.fixtureSelected), undefined)
  } finally { await page.close() }
})

test('touch devices and the mobile list keep the row menu button', async () => {
  for (const [label, viewport] of [['desktop width with touch', { width: 1000, height: 700, isMobile: false, hasTouch: true }], ['phone width with a fine pointer', { width: 390, height: 700, isMobile: false, hasTouch: false }]]) {
    const page = await browser.newPage()
    try {
      await page.setViewport(viewport)
      await page.goto(url)
      await page.waitForSelector(row('wait'))
      const menu = `${row('wait')} .session-menu-trigger`
      assert.notEqual(await page.$eval(menu, e => getComputedStyle(e).display), 'none', label)
      assert.ok(await page.$eval(menu, e => e.getBoundingClientRect().width) > 0, label)
      if (viewport.hasTouch) { assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true); await page.tap(menu) } else { assert.ok(await page.$('[data-session-list-mobile]')); await page.click(menu) }
      await page.waitForSelector('[role="menu"]')
      assert.equal(await page.$eval('[role="menu"] button', e => e.textContent.trim()), 'Pin to top', label)
    } finally { await page.close() }
  }
})

test('an empty initial child window renders collapsed, hand expansion asks for children and the current path stays revealed', async () => {
  const page = await open()
  const disclosure = id => `${row(id)} button[aria-expanded]`
  const expanded = id => page.$eval(disclosure(id), e => e.getAttribute('aria-expanded'))
  const continuation = id => page.$(`[data-session-continuation-owner="demo/${id}"]`)
  const calls = () => page.evaluate(() => window.fixtureExpandCalls)
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  try {
    await page.goto(url + '?window')
    await page.waitForSelector(row('wait'))
    // No child of these branches was active in the last 24 hours, so their windows are empty.
    // The current Session is an old child of `main`, present only through its focus path.
    await page.evaluate(() => {
      window.fixtureSetChildPage('demo/main', { ids: [], total: 4, nextCursor: null })
      window.fixtureSetChildPage('demo/child', { ids: [], total: 3, nextCursor: null })
      window.fixtureSetChildPage('demo/old', { ids: [], total: 4, nextCursor: null })
      window.fixtureSetSessions([
        { id: 'demo/main', displayName: 'Ancestor' },
        { id: 'demo/child', displayName: 'Current', parentSessionId: 'demo/main' },
        { id: 'demo/old', displayName: 'Old branch' },
      ].map((session, index) => ({ parentSessionId: null, messageCount: 1, lastMessageTime: 100 - index, ...session })))
    })
    await page.waitForSelector(row('old'))
    await settle()
    assert.deepEqual((await calls()).at(-1), ['auto', 'demo/main', 'demo/child'])
    // The ancestor opens to reveal the current Session, with the rest behind Show more.
    assert.equal(await expanded('main'), 'true')
    assert.ok(await page.$(row('child')))
    assert.equal(await page.$eval(`[data-session-continuation-owner="demo/main"]`, e => e.textContent.trim()), 'Show 3 more')
    // The current Session's own empty window and an old root render collapsed with their counts and add no rows.
    for (const [id, count] of [['child', 3], ['old', 4]]) {
      assert.equal(await expanded(id), 'false', `${id} renders collapsed`)
      assert.match(await page.$eval(disclosure(id), e => e.title), new RegExp(`· ${count} children`))
      assert.equal(await continuation(id), null, `${id} adds no Show more row`)
    }
    assert.equal(await page.$$eval('[data-session-id]', rows => rows.length), 3)
    await shot(page, 'empty-windows-collapsed.png')
    // Expanding by hand asks the controller for an opened window; it renders once rows arrive.
    for (const [id, children] of [['child', 3], ['old', 4]]) {
      await page.click(disclosure(id))
      await page.waitForFunction(id => window.fixtureExpandCalls.some(call => call[0] === 'hand' && call[1] === id), {}, 'demo/' + id)
      assert.equal(await expanded(id), 'false', 'still collapsed until the window loads')
      await page.evaluate((id, children) => {
        const ids = Array.from({ length: Math.min(children, 3) }, (_, index) => `${id}/c${index}`)
        window.fixtureSetChildPage(id, { ids, total: children, nextCursor: children > 3 ? 'next' : null })
        window.fixtureSetSessions(sessions => [...sessions, ...ids.map((child, index) => ({ id: child, displayName: child, parentSessionId: id, messageCount: 1, lastMessageTime: 50 - index }))])
      }, 'demo/' + id, children)
      await page.waitForSelector(row(`${id}/c2`))
      assert.equal(await expanded(id), 'true')
      if (children > 3) assert.equal(await page.$eval(`[data-session-continuation-owner="demo/${id}"]`, e => e.textContent.trim()), 'Show 1 more')
      else assert.equal(await continuation(id), null)
    }
    // Collapsing by hand still collapses.
    await page.click(disclosure('old'))
    await page.waitForSelector(row('old/c0'), { hidden: true })
    assert.deepEqual((await calls()).at(-1), ['collapse', 'demo/old'])
    assert.equal(await expanded('main'), 'true')
  } finally { await page.close() }
})


test('sections in both density modes partition visible roots without duplicating pinned descendants or flattening trees', async () => {
  const page = await open()
  const sectionRows = section => page.$$eval(`[data-session-section="${section}"] [data-session-id]`, els => els.map(e => e.dataset.sessionId))
  try {
    assert.equal((await sectionRows('sessions')).length, 6)
    assert.equal(await page.$('[data-session-section="pinned"]'), null)
    assert.equal((await sectionRows('sessions')).length, 6)
    await page.evaluate(() => window.fixtureSetPinned('demo/main', true))
    await page.waitForSelector('[data-session-section="pinned"]')
    assert.deepEqual(await sectionRows('pinned'), ['demo/main', 'demo/child'])
    assert.equal((await sectionRows('sessions')).length, 4)
    await page.click(`${row('main')} button[aria-expanded]`)
    assert.equal(await page.$(row('child')), null)
    await page.focus(`${row('main')} button[aria-expanded]`)
    await page.keyboard.press('Enter')
    await page.waitForSelector(row('child'))
    await page.evaluate(() => window.fixtureSetPinned('demo/main', false))
    await page.evaluate(() => window.fixtureSetPinned('demo/child', true))
    await page.waitForFunction(() => document.querySelector('[data-session-section="pinned"] [data-session-id]')?.dataset.sessionId === 'demo/child')
    assert.deepEqual(await sectionRows('pinned'), ['demo/child'])
    assert.equal(await page.$$eval(row('child'), els => els.length), 1)
    assert.equal((await sectionRows('sessions')).includes('demo/main'), true)
    assert.equal((await sectionRows('sessions')).includes('demo/child'), false)
    for (const mode of ['Default', 'Time']) {
      await cycleMode(page)
      assert.deepEqual(await sectionRows('pinned'), ['demo/child'])
      assert.equal(await page.$$eval('[data-session-id]', els => new Set(els.map(e => e.dataset.sessionId)).size), 6)
    }
    assert.equal(await page.$(`${row('main')} button[aria-expanded]`), null)
    await page.type('input[aria-label="Search sessions"]', 'Evaluate the compact navigation')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-id]').length === 1)
    assert.equal(await page.$('[data-session-section="sessions"]'), null)
    await page.click('button[aria-label="Clear session search"]')
    await page.type('input[aria-label="Search sessions"]', 'Waiting for review')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-id]').length === 1)
    assert.equal(await page.$('[data-session-section="pinned"]'), null)
    await page.click('button[aria-label="Clear session search"]')
    await page.type('input[aria-label="Search sessions"]', 'no matching session')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-id]').length === 0)
    assert.equal(await page.$('[data-session-section]'), null)
    await page.click('button[aria-label="Clear session search"]')
    await toggleDetailed(page)
    assert.deepEqual(await sectionRows('pinned'), ['demo/child'])
    assert.equal((await sectionRows('sessions')).length, 5)
  } finally { await page.close() }
})

test('desktop and touch detailed rows use the same pin/unpin menu without inline pin buttons', async () => {
  for (const mobile of [false, true]) {
    const page = await open(mobile)
    try {
      await toggleDetailed(page)
      assert.ok(await page.$('[data-session-list-density="detailed"]'))
      assert.equal(await page.$('.session-pin'), null)
      const menu = `${row('wait')} .session-menu-trigger`
      const title = `${row('wait')} [data-session-title]`
      const bounds = () => page.$eval(title, e => ({x:e.getBoundingClientRect().x,width:e.getBoundingClientRect().width}))
      const initial = await bounds()
      if (mobile) assert.ok(await page.$eval(menu, e => e.getBoundingClientRect().height) >= 40)
      else assert.equal(await page.$eval(menu, e => getComputedStyle(e).display), 'none')
      for (const [index, label] of ['Pin to top','Unpin from top'].entries()) {
        if (mobile) await page.tap(menu); else await page.click(row('wait'), { button: 'right' })
        await page.waitForSelector('[role="menu"]')
        assert.equal(await page.$eval('[role="menu"] button', e => e.textContent.trim()), label)
        await page.click('[role="menu"] button')
        await page.waitForFunction(count => window.fixturePinRequests.length === count, {}, index + 1)
        assert.deepEqual(await bounds(), initial)
        assert.equal(await page.evaluate(() => window.fixtureSelected), undefined)
      }
      assert.deepEqual(await page.evaluate(() => window.fixturePinRequests), [{id:'demo/wait',pinned:true,method:'POST'},{id:'demo/wait',pinned:false,method:'POST'}])
    } finally { await page.close() }
  }
})


test('normal descendant activity is separate from own status and persists on collapsed unselected ancestors', async () => {
  const page = await open()
  try {
    await page.goto(url + '?descendants')
    await page.waitForSelector(toggle)
    await page.evaluate(() => {
      window.fixtureSetSessions([
        { id: 'demo/main', displayName: 'A deliberately very long parent title that must remain readable with ellipsis', parentSessionId: null, runtimeState: { state: 'idle' }, childTotal: 1, messageCount: 1 },
        { id: 'demo/child', displayName: 'Middle ancestor', parentSessionId: 'demo/main', runtimeState: { state: 'idle' }, childTotal: 1, messageCount: 1 },
        { id: 'demo/grandchild', displayName: 'Deep active worker', parentSessionId: 'demo/child', runtimeState: { state: 'running-tool' }, messageCount: 1 },
        { id: 'demo/wait', displayName: 'Selected session', parentSessionId: null, runtimeState: { state: 'idle' }, messageCount: 1 },
        { id: 'demo/legacy', displayName: 'Own activity only', parentSessionId: null, busy: true, messageCount: 1 },
      ])
      window.fixtureSetDescendantBusy([['demo/main', 1], ['demo/child', 1]])
    })
    await page.waitForSelector(`${row('main')} [data-descendant-activity]`)
    await page.mouse.move(800, 650)
    await page.focus(toggle)
    assert.equal(await page.$(row('child')), null)
    assert.equal(await page.$(`${row('main')} [data-session-status]`), null)
    assert.equal(await page.$eval(`${row('main')} [data-descendant-activity]`, e => getComputedStyle(e).opacity), '1')
    assert.equal(await page.$eval(`${row('main')} [data-descendant-activity]`, e => e.title), '1 active descendant session')
    assert.equal(await page.$eval(`${row('main')} [data-descendant-activity]`, e => e.textContent), '')
    const title = `${row('main')} span[title]`
    const titleBounds = () => page.$eval(title, e => ({ x: e.getBoundingClientRect().x, width: e.getBoundingClientRect().width }))
    const initialBounds = await titleBounds()
    assert.equal(await page.$eval(title, e => e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis'), true)
    assert.equal(await page.$eval(row('main'), e => e.scrollWidth <= e.clientWidth), true)
    assert.equal(await page.$(`${row('legacy')} [data-descendant-activity]`), null)
    assert.ok(await page.$(`${row('legacy')} [data-session-status]`))
    assert.equal(await page.$(`${row('wait')} [data-descendant-activity]`), null)
    await page.click(`${row('main')} button[aria-expanded]`)
    await page.waitForSelector(`${row('child')} [data-descendant-activity]`)
    assert.equal(await page.$(row('grandchild')), null)
    await page.evaluate(() => window.fixtureSetDescendantBusy([['demo/main', 0], ['demo/child', 0]]))
    await page.waitForFunction(() => !document.querySelector('[data-descendant-activity]'))
    assert.ok((await titleBounds()).width > initialBounds.width)
    await page.evaluate(() => {
      window.fixtureSetSessions(previous => previous.map(s => s.id === 'demo/main' ? { ...s, runtimeState: { state: 'requesting-model' } } : s))
      window.fixtureSetDescendantBusy([['demo/main', 2], ['demo/child', 1]])
    })
    await page.waitForSelector(`${row('main')} [data-session-status]`)
    assert.ok((await titleBounds()).width < initialBounds.width)
    assert.equal(await page.$eval(`${row('main')} [data-descendant-activity]`, e => e.title), '2 active descendant sessions')
    assert.equal(await page.$eval(`${row('main')} [data-descendant-activity]`, e => e.previousElementSibling.tagName === 'SPAN' && e.nextElementSibling.matches('[data-session-status]')), true)
    await toggleDetailed(page)
    assert.equal(await page.$('[data-descendant-activity]'), null)
    assert.ok(await page.$eval(row('main'), e => e.textContent.includes('2 active')))
  } finally { await page.close() }
})


test('normal trailing indicators pack to the right without absent-status slots', async () => {
  const page = await open()
  try {
    await page.goto(url + '?descendants')
    await page.waitForSelector(toggle)
    const widths = []
    for (const [descendants, own] of [[false, false], [true, false], [false, true], [true, true]]) {
      await page.evaluate(({ descendants, own }) => {
        window.fixtureSetSessions([{ id: 'demo/main', displayName: 'Very long session title testing all combinations of right packed activity indicators', pinned: true, parentSessionId: null, runtimeState: { state: own ? 'requesting-model' : 'idle' }, messageCount: 1 }])
        window.fixtureSetDescendantBusy([['demo/main', descendants ? 1 : 0]])
      }, { descendants, own })
      await page.waitForFunction(({ descendants, own }) => !!document.querySelector('[data-descendant-activity]') === descendants && !!document.querySelector('[data-session-status]') === own, {}, { descendants, own })
      const geometry = await page.$eval(row('main'), row => {
        const title = row.querySelector('span[title]')
        const content = title.parentElement
        const items = [...content.children].slice([...content.children].indexOf(title) + 1)
        const expectedRight = content.getBoundingClientRect().right - parseFloat(getComputedStyle(content).paddingRight)
        return {
          items: items.map(e => e.matches('.session-pin') ? 'pin' : e.hasAttribute('data-descendant-activity') ? 'branch' : e.hasAttribute('data-session-status') ? 'own' : 'unexpected-slot'),
          right: items.at(-1)?.getBoundingClientRect().right ?? expectedRight, expectedRight,
          gaps: items.slice(1).map((e, i) => e.getBoundingClientRect().left - items[i].getBoundingClientRect().right),
          width: title.getBoundingClientRect().width,
          overflow: row.scrollWidth > row.clientWidth,
          ellipsis: getComputedStyle(title).textOverflow,
        }
      })
      assert.deepEqual(geometry.items, [...(descendants ? ['branch'] : []), ...(own ? ['own'] : [])])
      assert.ok(Math.abs(geometry.right - geometry.expectedRight) < 0.5)
      assert.ok(geometry.gaps.every(gap => gap === 6))
      assert.equal(geometry.overflow, false)
      assert.equal(geometry.ellipsis, 'ellipsis')
      widths.push(geometry.width)
    }
    assert.ok(widths[0] > widths[1] && widths[0] > widths[2])
    assert.ok(widths[3] < widths[1] && widths[3] < widths[2])
  } finally { await page.close() }
})

test('remote node indicator shows only for non-master sessions in both densities', async () => {
  const page = await open()
  const inject = () => page.evaluate(() => {
    window.fixtureSetSessions([
      { id: 'demo/main', displayName: 'Master session', parentSessionId: null, runtimeState: { state: 'requesting-model' }, messageCount: 1 },
      { id: 'demo/remote', displayName: 'Remote default node session', parentSessionId: null, currentNode: 'visualdust-a6000-ws1', runtimeState: { state: 'idle' }, messageCount: 1 },
      { id: 'demo/tool', displayName: 'Tool running on another node', parentSessionId: null, currentNode: 'master', runtimeState: { state: 'running-tool', tool: { name: 'exec', executionNode: 'gpu-box-2' } }, messageCount: 1 },
      { id: 'demo/long', displayName: 'A deliberately very long descriptive session title that has to keep truncating with the node icon present', parentSessionId: null, currentNode: 'visualdust-a6000-ws1', pinned: true, runtimeState: { state: 'requesting-model' }, messageCount: 1 },
    ])
    window.fixtureSetDescendantBusy([['demo/long', 2]])
  })
  const indicators = rowId => page.$$eval(`${row(rowId)} [data-session-node], ${row(rowId)} .session-pin, ${row(rowId)} [data-descendant-activity], ${row(rowId)} [data-session-status]`,
    els => els.map(e => e.matches('.session-pin') ? 'pin' : e.hasAttribute('data-session-node') ? `node:${e.dataset.sessionNode}` : e.hasAttribute('data-descendant-activity') ? 'branch' : 'own'))
  try {
    assert.equal(await page.$('[data-session-node]'), null)
    await page.goto(url + '?descendants')
    await page.waitForSelector('[data-session-list-density="normal"]')
    await inject()
    await page.waitForSelector('[data-session-node]')
    assert.equal(await page.$(row('main') + ' [data-session-node]'), null)
    assert.ok(await page.$(row('main') + ' [data-session-status]'))
    assert.equal(await page.$eval(`${row('remote')} [data-session-node]`, e => e.dataset.sessionNode), 'visualdust-a6000-ws1')
    assert.equal(await page.$eval(`${row('remote')} [data-session-node]`, e => e.getAttribute('aria-label')), 'Node: visualdust-a6000-ws1')
    assert.equal(await page.$eval(`${row('remote')} [data-session-node]`, e => e.title), 'Node: visualdust-a6000-ws1')
    assert.equal(await page.$eval(`${row('remote')} [data-session-node] svg`, e => e.getAttribute('stroke-width')), '2')
    assert.equal(await page.$eval(`${row('remote')} [data-session-node] svg`, e => e.getAttribute('class')?.includes('h-3.5')), true)
    assert.equal(await page.$eval(`${row('remote')} [data-session-node]`, e => getComputedStyle(e).animationName), 'none')
    assert.equal(await page.$(row('remote') + ' [data-session-status]'), null)
    assert.equal(await page.$eval(`${row('tool')} [data-session-node]`, e => e.dataset.sessionNode), 'gpu-box-2')
    assert.equal(await page.$eval(`${row('tool')} [data-session-status]`, e => e.getAttribute('aria-label')), 'Status: Executing exec · gpu-box-2')
    assert.deepEqual(await indicators('long'), ['node:visualdust-a6000-ws1', 'branch', 'own'])
    const geometry = await page.$eval(row('long'), row => {
      const node = row.querySelector('[data-session-node]')
      const content = node.parentElement
      const items = [...content.children].slice([...content.children].indexOf(node))
      const expectedRight = content.getBoundingClientRect().right - parseFloat(getComputedStyle(content).paddingRight)
      return { right: items.at(-1).getBoundingClientRect().right, expectedRight, overflow: row.scrollWidth > row.clientWidth,
        gaps: items.slice(1).map((e, i) => e.getBoundingClientRect().left - items[i].getBoundingClientRect().right) }
    })
    assert.ok(Math.abs(geometry.right - geometry.expectedRight) < 0.5)
    assert.ok(geometry.gaps.every(gap => gap === 6))
    assert.equal(geometry.overflow, false)
    await toggleDetailed(page)
    await page.waitForSelector('[data-session-list-density="detailed"]')
    assert.equal(await page.$('.session-compact-pin'), null)
    // Detailed rows show the Node name for every Node, including master, in the Field line.
    assert.deepEqual(await page.$eval(`${row('main')} [data-session-node]`, e => [e.dataset.sessionNode, e.textContent.trim()]), ['master', 'master'])
    const metadata = await page.$eval(`${row('tool')} [data-session-node]`, node => {
      const row = node.closest('[data-session-id]')
      const title = row.querySelector('[data-session-title]')
      const fields = row.querySelector('[data-session-fields]')
      const status = row.querySelector('[data-session-status-line]')
      return {
        inTitleRow: title.contains(node) || title.parentElement.contains(node),
        inFieldsLine: !!fields?.contains(node),
        nodeText: node.textContent.trim(),
        stateText: status?.textContent?.trim(),
        nodes: row.querySelectorAll('[data-session-node]').length,
        overflow: row.scrollWidth > row.clientWidth,
        ellipsis: getComputedStyle(title).textOverflow,
      }
    })
    assert.equal(metadata.inTitleRow, false)
    assert.equal(metadata.inFieldsLine, true)
    assert.equal(metadata.nodeText, 'gpu-box-2')
    assert.equal(metadata.stateText, 'Executing exec · gpu-box-2')
    assert.equal(metadata.nodes, 1)
    assert.equal(metadata.overflow, false)
    assert.equal(metadata.ellipsis, 'ellipsis')
  } finally { await page.close() }
})


test('busy rings retain stepped motion while thinking uses Fox loaders and sidebar waiting/unread stay dots', async () => {
  const page = await browser.newPage()
  try {
    await page.setViewport({ width: 1080, height: 700 })
    await page.evaluateOnNewDocument(() => localStorage.setItem('foxwarm_session_list_compact_v1', 'true'))
    await page.goto(`${url}?activity`)
    await page.waitForSelector('[data-activity-timeline] [data-runtime-fox]')
    await page.waitForSelector(row('child'))
    assert.ok(await page.$(`${row('main')} [aria-label="Unread idle completion"]`))
    assert.ok(await page.$(`${row('main')} .runtime-busy-spinner`))
    assert.equal(await page.$(`${row('main')} [aria-label="Unread idle completion"] svg`), null)
    const rail = '[data-activity-rail]'
    const timeline = '[data-activity-timeline]'
    const railMain = `${rail} button[aria-label="Research workspace, Unread idle completion"]`
    const railTool = `${rail} button[aria-label="Evaluate the compact navigation"]`
    assert.ok(await page.$(`${railTool} [data-runtime-perimeter]`))
    const railWaiting = `${rail} button[aria-label="Waiting for review, Unread idle completion"]`
    assert.equal(await page.$$eval(`${railMain} [data-runtime-perimeter]`, nodes => nodes.length), 1)
    assert.equal(await page.$$eval(`${railMain} span.rounded-full`, nodes => nodes.length), 1, 'unread remains a separate filled dot')
    assert.equal(await page.$$eval(`${railWaiting} span.rounded-full`, nodes => nodes.length), 2, 'waiting and unread retain their separate dots')
    assert.equal(await page.$(`${railWaiting} [data-runtime-perimeter]`), null)
    for (const id of ['main', 'child', 'legacy']) {
      const selector = `${timeline} [data-activity-case="demo/${id}"]`
      assert.equal(await page.$$eval(`${selector} [data-runtime-fox=${id === 'legacy' ? 'unknown' : id === 'main' ? 'compact' : 'tool'}]`, nodes => nodes.length), 1)
      assert.equal(await page.$(`${selector} button::-p-text(Stop)`), null)
      assert.equal(await page.$(`${selector} .animate-bounce`), null)
    }
    assert.match(await page.$eval(`${timeline} [data-activity-case="demo/main"]`, e => e.textContent), /Compacting/)
    assert.equal(await page.$(`${timeline} [data-activity-case="demo/wait"] button::-p-text(Stop)`), null)
    for (const id of ['wait', 'idle', 'archive']) assert.equal(await page.$(`${timeline} [data-activity-case="demo/${id}"] .runtime-busy-spinner`), null)
    assert.match(await page.$eval(`${timeline} [data-activity-case="demo/idle"] [data-processing-queue-status]`, e => e.textContent), /2 queued/)

    for (const themeId of ['foxwarm.default', 'foxwarm.550a-mono']) {
      for (const colorMode of ['light', 'dark']) {
        await page.evaluate(({ themeId, colorMode }) => window.fixtureTheme({ themeId, colorMode }), { themeId, colorMode })
        const styles = await page.$$eval('.runtime-busy-spinner', nodes => nodes.map(e => {
          const css = getComputedStyle(e)
          return { animation: css.animationName, duration: css.animationDuration, timing: css.animationTimingFunction, fill: css.fill, stroke: css.stroke, shadow: css.boxShadow }
        }))
        assert.ok(styles.every(css => css.animation === 'runtime-busy-spin' && css.duration === '1s' && css.timing === 'steps(20)' && css.fill === 'none' && css.shadow === 'none'))
        assert.equal(await page.$eval(`${row('wait')} [data-session-status] > span`, e => getComputedStyle(e).backgroundColor), await page.$eval(`${railWaiting} span.bg-fw-warning`, e => getComputedStyle(e).backgroundColor))
        assert.equal(await page.$eval(`${row('main')} [aria-label="Unread idle completion"]`, e => getComputedStyle(e).backgroundColor), await page.$eval(`${row('main')} .runtime-busy-spinner`, e => getComputedStyle(e).stroke))
        assert.equal(await page.$eval(`${railTool} [data-runtime-perimeter] rect`, e => getComputedStyle(e).stroke), await page.$eval(`${row('child')} .runtime-busy-spinner`, e => getComputedStyle(e).stroke))
        if (process.env.FOXWARM_E2E_SCREENSHOT_DIR) {
          await mkdir(process.env.FOXWARM_E2E_SCREENSHOT_DIR, { recursive: true })
          await page.screenshot({ path: path.join(process.env.FOXWARM_E2E_SCREENSHOT_DIR, `busy-surfaces-${themeId}-${colorMode}.png`) })
        }
      }
    }
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    assert.equal(await page.$$eval('.runtime-busy-spinner', nodes => nodes.every(e => getComputedStyle(e).animationName === 'none' && getComputedStyle(e).fill === 'none')), true)
    await toggleDetailed(page)
    await page.waitForSelector('[data-session-list-density="detailed"]')
    assert.equal(await page.$$eval('.session-row .runtime-busy-spinner', nodes => nodes.length), 3)
    assert.equal(await page.$('.session-row .animate-bounce'), null)
    assert.equal(await page.$$eval('.runtime-busy-spinner', nodes => nodes.every(e => getComputedStyle(e).animationName === 'none')), true)
    if (process.env.FOXWARM_E2E_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.FOXWARM_E2E_SCREENSHOT_DIR, 'busy-surfaces-detailed-reduced.png') })
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }])
    assert.equal(await page.$$eval('.runtime-busy-spinner', nodes => nodes.every(e => getComputedStyle(e).animationName === 'runtime-busy-spin' && getComputedStyle(e).animationTimingFunction === 'steps(20)')), true)
    await page.evaluate(() => window.fixtureSetSessions(previous => previous.map(session => session.id === 'demo/main' ? { ...session, busy: true, runtimeState: { state: 'idle' } } : session)))
    await page.waitForFunction(() => !document.querySelector('[data-activity-case="demo/main"] .runtime-busy-spinner'))
    assert.equal(await page.$(`${row('main')} .runtime-busy-spinner`), null)
    assert.equal(await page.$(`${railMain} .runtime-busy-spinner`), null)
    assert.equal(await page.$$eval(`${railMain} span.rounded-full`, nodes => nodes.length), 1, 'unread survives the busy-to-idle presentation change')
  } finally { await page.close() }
})

test('bounded navigation preserves other expanded trees and nested disclosures while respecting manual collapse', async () => {
  const page = await open()
  const disclosure = id => `${row(id)} button[aria-expanded]`
  try {
    await page.goto(url + '?descendants')
    await page.waitForSelector(row('wait'))
    await page.evaluate(() => window.fixtureSetSessions([
      { id: 'demo/main', displayName: 'First tree', childSessions: ['demo/child'], parentSessionId: null },
      { id: 'demo/child', displayName: 'Nested branch', parentSessionId: 'demo/main', childSessions: ['demo/grandchild'] },
      { id: 'demo/grandchild', displayName: 'Nested leaf', parentSessionId: 'demo/child' },
      { id: 'demo/wait', displayName: 'Second tree', childSessions: ['demo/other-child'], parentSessionId: null },
      { id: 'demo/other-child', displayName: 'Second leaf', parentSessionId: 'demo/wait' },
    ].map((session, index) => ({messageCount: 1, lastMessageTime: 100 - index, ...session}))))
    await page.waitForSelector(row('other-child'))
    await page.click(disclosure('main'))
    await page.waitForSelector(row('child'))
    await page.click(disclosure('child'))
    await page.waitForSelector(row('grandchild'))
    for (const id of ['main', 'child', 'other-child', 'grandchild']) {
      await page.click(`${row(id)} span[title$="· demo/${id}"]`)
      await page.waitForFunction(id => window.fixtureSelected === 'demo/' + id, {}, id)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      for (const branch of ['main', 'child', 'wait']) assert.equal(await page.$eval(disclosure(branch), element => element.getAttribute('aria-expanded')), 'true', `${branch} stays expanded after selecting ${id}`)
      assert.ok(await page.$(row('grandchild')))
      assert.ok(await page.$(row('other-child')))
    }
    await page.click(disclosure('wait'))
    await page.waitForSelector(row('other-child'), {hidden: true})
    await page.click(`${row('child')} span[title$="· demo/child"]`)
    await page.waitForFunction(() => window.fixtureSelected === 'demo/child')
    await page.evaluate(() => window.fixtureSetSessions(sessions => sessions.map(session => ({...session, messageCount: session.messageCount + 1}))))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.$eval(disclosure('wait'), element => element.getAttribute('aria-expanded')), 'false', 'unrelated manual collapse survives navigation and metadata refresh')
    await page.click(disclosure('main'))
    await page.waitForSelector(row('child'), {hidden: true})
    await page.evaluate(() => window.fixtureSetSessions(sessions => sessions.map(session => ({...session}))))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.$eval(disclosure('main'), element => element.getAttribute('aria-expanded')), 'false', 'same-active refresh respects an explicitly collapsed active ancestor')
    await page.click(disclosure('main'))
    await page.waitForSelector(row('child'))
    assert.equal(await page.$eval(disclosure('child'), element => element.getAttribute('aria-expanded')), 'false', 'reopening one ancestor does not resurrect its pruned nested disclosure')
  } finally { await page.close() }
})


test('mobile defaults to flat recent activity with no tree gutter and keeps its preference separate from desktop', async () => {
  const page = await open(true)
  try {
    await page.waitForSelector(modeSelector('Flat'))
    assert.equal(await page.$('.session-compact-disclosure'), null)
    assert.equal(await page.$('.session-pin'), null)
    await page.evaluate(() => window.fixtureSetSessions(sessions => sessions.map(session => ({...session, lastMessageTime: session.id === 'demo/child' ? 200 : session.lastMessageTime}))))
    await page.waitForFunction(() => document.querySelector('[data-session-id]')?.dataset.sessionId === 'demo/child')
    const inset = await page.$eval(row('main'), node => node.querySelector('span[title]').getBoundingClientRect().left - node.getBoundingClientRect().left)
    assert.ok(inset >= 10 && inset <= 14)
    await cycleMode(page)
    await page.waitForSelector(modeSelector('Default'))
    await page.setViewport({width:1000,height:700,isMobile:false,hasTouch:false})
    await page.waitForSelector('[data-session-list-mobile="true"]', {hidden:true})
    await page.waitForSelector(modeSelector('Default'))
    await cycleMode(page)
    await page.waitForSelector(modeSelector('Time'))
    await page.setViewport({width:390,height:700,isMobile:true,hasTouch:true})
    await page.waitForSelector(modeSelector('Default'))
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_session_list_view_mode_v1')), 'time')
    await page.reload()
    await page.waitForSelector(modeSelector('Default'))
  } finally { await page.close() }
})

test('failed sessions use static danger indicators in both list densities and the collapsed rail', async () => {
  const page = await open()
  try {
    await page.goto(`${url}?activity`)
    await page.waitForSelector('[data-activity-rail]')
    await page.evaluate(() => window.fixtureSetSessions([{ id: 'demo/failure', displayName: 'Failed request', parentSessionId: null, busy: false, messageCount: 1, runtimeState: {state:'llm-failed',busy:false,queueLength:0} }]))
    const status = `${row('failure')} [data-session-status="llm-failed"]`
    const rail = '[data-activity-rail] button[aria-label="Failed request — Request failed"]'
    await page.waitForSelector(status)
    await page.waitForSelector(rail)
    for (const detailed of [false, true]) {
      if (detailed) { await toggleDetailed(page); await page.waitForSelector('[data-session-list-density="detailed"]') }
      if (!detailed) assert.equal(await page.$eval(status, el => el.getAttribute('aria-label')), 'Status: Request failed')
      else assert.match(await page.$eval(row('failure'), el => el.textContent), /Request failed/)
      assert.ok(await page.$(`${row('failure')} .bg-fw-danger`))
      assert.ok(await page.$(`${rail} .bg-fw-danger`))
      assert.equal(await page.$(`${row('failure')} .runtime-busy-spinner`), null)
      assert.equal(await page.$(`${rail} [data-runtime-perimeter]`), null)
      assert.equal(await page.$eval(`${row('failure')} .bg-fw-danger`, el => el.getAnimations({subtree:true}).length), 0)
    }
  } finally { await page.close() }
})

test('live activity replaces the runtime label in detailed rows and joins the normal status tooltip', async () => {
  const page = await open()
  try {
    const long = 'Rebuild the delivery bundle and compare the generated assets against the baseline '.repeat(3).trim()
    const node = 'provider/build-worker'
    const live = (id, runtimeState) => ({ id: 'demo/' + id, displayName: id, parentSessionId: null, busy: true, messageCount: 4, sequenceMessageCount: 80, runtimeState: { busy: true, queueLength: 0, ...runtimeState } })
    const cases = activity => [
      live('tool', { state: 'running-tool', tool: { name: 'exec', source: 'node', executionNode: node, startedAt: 1 }, activity }),
      live('think', { state: 'requesting-model', active: { phase: 'normal-turn' }, activity: { reasoning: 'Planning the change', latest: 'reasoning' } }),
      live('request', { state: 'requesting-model', active: { phase: 'normal-turn' } }),
      live('retry', { state: 'requesting-model', active: { phase: 'normal-turn' }, retry: { attempt: 1, maxAttempts: 3 }, activity }),
      live('compact', { state: 'requesting-model', active: { phase: 'compaction' }, activity }),
      live('approval', { state: 'running-tool', tool: { name: 'exec', source: 'node', approval: { id: 'a', status: 'pending' }, startedAt: 1 }, activity }),
      { ...live('wait', { state: 'waiting', busy: false, waiting: { waitId: 'w', waitingFor: 'input' } }), busy: false },
    ]
    await page.evaluate(sessions => window.fixtureSetSessions(sessions), cases({ reasoning: 'Planning', tool: 'Doing A', latest: 'tool' }))
    await page.waitForSelector(row('tool'))
    // Normal density: the status tooltip and label name the operation, its Node and the activity.
    const status = id => page.$eval(`${row(id)} [data-session-status]`, e => [e.getAttribute('aria-label'), e.title])
    assert.deepEqual(await status('tool'), [`Status: Executing exec · ${node} · Doing A`, `Executing exec · ${node} · Doing A`])
    assert.deepEqual(await status('think'), ['Status: Requesting model… · Planning the change', 'Requesting model… · Planning the change'])
    assert.deepEqual(await status('request'), ['Status: Requesting model…', 'Requesting model…'])
    assert.deepEqual(await status('retry'), ['Status: Retrying · 1/3', 'Retrying · 1/3'])
    assert.deepEqual(await status('compact'), ['Status: Compacting context…', 'Compacting context…'])
    assert.deepEqual(await status('approval'), ['Status: Waiting for approval · exec', 'Waiting for approval · exec'])
    // Detailed rows show the activity with the state indicator and tone; identity and Node move to the hover title.
    await toggleDetailed(page)
    await page.waitForSelector('[data-session-list-density="detailed"]')
    const summary = id => page.$eval(`${row(id)} [data-session-runtime-summary]`, e => ({
      text: e.textContent, title: e.title, tone: [...e.classList].find(name => name.startsWith('text-fw-')),
      activity: !!e.querySelector('[data-session-activity]'), spinner: !!e.querySelector('.runtime-busy-spinner'),
    }))
    assert.deepEqual(await summary('tool'), { text: 'Doing A', title: `Executing exec · ${node} · Doing A`, tone: 'text-fw-special', activity: true, spinner: true })
    assert.deepEqual(await summary('think'), { text: 'Planning the change', title: 'Requesting model… · Planning the change', tone: 'text-fw-accent', activity: true, spinner: true })
    assert.deepEqual(await summary('request'), { text: 'Requesting model…', title: '', tone: 'text-fw-accent', activity: false, spinner: true })
    assert.equal((await summary('retry')).text, 'Retrying · 1/3')
    assert.equal((await summary('compact')).text, 'Compacting context…')
    assert.equal((await summary('approval')).text, 'Waiting for approval · exec')
    assert.equal((await summary('wait')).text, 'Waiting for input')
    assert.equal(await page.$('[data-fox-thinking-copy]'), null, 'the list never shows decorative thinking text')
    assert.equal(await page.$eval(row('tool'), e => e.textContent.includes('80 msgs')), false)
    // The reasoning heading is always eligible in the list, and a later value replaces the text immediately.
    await page.evaluate(sessions => window.fixtureSetSessions(sessions), cases({ reasoning: 'Reviewing the diff', tool: 'Doing A', latest: 'reasoning' }))
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Reviewing the diff', {}, `${row('tool')} [data-session-activity]`)
    await page.evaluate(sessions => window.fixtureSetSessions(sessions), cases({ tool: long, latest: 'tool' }))
    await page.waitForFunction((selector, long) => document.querySelector(selector)?.textContent === long, {}, `${row('tool')} [data-session-activity]`, long)
    assert.equal(await page.$eval(row('tool'), e => e.scrollWidth <= e.clientWidth), true, 'long activity truncates inside the row')
    assert.equal(await page.$eval(`${row('tool')} [data-session-activity]`, e => e.scrollWidth > e.clientWidth), true)
    const output = process.env.FOXWARM_E2E_SCREENSHOT_DIR
    if (output) {
      await mkdir(output, { recursive: true })
      await page.evaluate(sessions => window.fixtureSetSessions(sessions), cases({ reasoning: 'Planning', tool: 'Doing A', latest: 'tool' }))
      await page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Doing A', {}, `${row('tool')} [data-session-activity]`)
      await page.mouse.move(800, 650)
      await page.screenshot({ path: path.join(output, 'sidebar-detailed-activity.png'), clip: { x: 0, y: 0, width: 340, height: 700 } })
    }
  } finally { await page.close() }
})

// Detailed-row fixture: every Status line case, a parent with an active child, and plain idle rows.
function richDetailedSessions(now = Date.now()) {
return [
    {
      id: 'demo/question',
      displayName: 'Deploy release candidate',
      agent: 'ops',
      parentSessionId: null,
      lastMessageTime: now - 2 * 60_000,
      messageCount: 14,
      modelKey: 'opus',
      currentNode: 'master',
      cwd: '/srv/deploy',
      tokenUsage: { cachedTokens: 12000, inputTokens: 4000, outputTokens: 900, cost: 0.42 },
      questions: { open: 1, waiting: true, revision: 1 },
      lastReplyExcerpt: 'Should be hidden while waiting for your answer.',
    },
    {
      id: 'demo/running',
      displayName: 'Build worker bundle',
      agent: 'worker',
      parentSessionId: null,
      lastMessageTime: now - 30_000,
      messageCount: 9,
      busy: true,
      busyStartedAt: now - 83_000,
      queueLength: 2,
      modelKey: 'neon',
      currentNode: 'dev-build-01',
      cwd: '/work/foxwarm',
      runningExecs: 2,
      tokenUsage: { cachedTokens: 8000, inputTokens: 2500, outputTokens: 600, cost: 0.18 },
      runtimeState: {
        state: 'running-tool',
        busy: true,
        queueLength: 2,
        tool: { name: 'exec', executionNode: 'dev-build-01', startedAt: now - 83_000 },
        activity: { tool: 'Running integration test suite', latest: 'tool' },
      },
    },
    {
      id: 'demo/failed',
      displayName: 'Nightly sync job',
      agent: 'ops',
      parentSessionId: null,
      lastMessageTime: now - 12 * 60_000,
      messageCount: 6,
      modelKey: 'sol',
      currentNode: 'master',
      cwd: '/var/sync',
      tokenUsage: { cachedTokens: 2000, inputTokens: 800, outputTokens: 120, cost: 0.03 },
      runtimeState: { state: 'llm-failed', busy: false, queueLength: 0, note: 'Provider returned 502' },
      lastReplyExcerpt: 'Earlier reply hidden by failure.',
    },
    {
      id: 'demo/parent',
      displayName: 'Coordinator thread',
      agent: 'main',
      parentSessionId: null,
      childSessions: ['demo/child-a', 'demo/child-b'],
      childTotal: 2,
      lastMessageTime: now - 5 * 60_000,
      messageCount: 30,
      modelKey: 'opus',
      currentNode: 'master',
      cwd: '/home/dev/foxwarm',
      tokenUsage: { cachedTokens: 45000, inputTokens: 12000, outputTokens: 3200, cost: 1.25 },
      lastReplyExcerpt: 'Assigned the catalog migration and WebUI redesign to two workers.',
    },
    {
      id: 'demo/child-a',
      displayName: 'Catalog migration',
      agent: 'worker',
      parentSessionId: 'demo/parent',
      lastMessageTime: now - 45_000,
      messageCount: 4,
      busy: true,
      busyStartedAt: now - 25_000,
      modelKey: 'neon',
      currentNode: 'dev-build-01',
      runtimeState: { state: 'requesting-model', busy: true, queueLength: 0, active: { phase: 'normal-turn' } },
    },
    {
      id: 'demo/child-b',
      displayName: 'Docs cleanup',
      agent: 'worker',
      parentSessionId: 'demo/parent',
      lastMessageTime: now - 40 * 60_000,
      messageCount: 3,
      modelKey: 'worker',
      currentNode: 'master',
      tokenUsage: { cachedTokens: 1000, inputTokens: 400, outputTokens: 200, cost: 0.01 },
      lastReplyExcerpt: 'Updated the schema unit and ran the index check.',
    },
    {
      id: 'demo/idle',
      displayName: 'Release notes draft',
      agent: 'main',
      parentSessionId: null,
      lastMessageTime: now - 3 * 3600_000,
      messageCount: 18,
      modelKey: 'opus',
      currentNode: 'master',
      cwd: '/home/dev/docs',
      tokenUsage: { cachedTokens: 9000, inputTokens: 3100, outputTokens: 1400, cost: 0.27 },
      lastReplyExcerpt: 'Summarized the v4 catalog changes and highlighted the new sidebar options.',
    },
  ]
}

test('detailed rows render title/status/field lines, obey the fields submenu, sync across tabs, and fit phone width', async () => {
  const page = await open()
  const other = await open()
  await page.bringToFront()
  page.setDefaultTimeout(5000)
  other.setDefaultTimeout(5000)
  try {
    const richSessions = richDetailedSessions()

    await page.goto(url + '?descendants')
    await page.waitForSelector('[data-session-list-density="normal"]')
    await page.evaluate(sessions => {
      window.fixtureSetSessions(sessions)
      window.fixtureSetDescendantBusy([['demo/parent', 1]])
    }, richSessions)
    await other.evaluate(sessions => window.fixtureSetSessions(sessions), richSessions)
    await page.waitForSelector(row('idle'))

    // In Normal density, Fields submenu trigger is disabled and does not open.
    await page.click(toggle)
    await page.waitForSelector('[role="menu"]')
    assert.equal(await page.$eval('[data-context-menu-submenu="detailed-fields"]', el => el.textContent.trim()), 'Fields')
    assert.equal(await page.$eval('[data-context-menu-submenu="detailed-fields"]', el => el.disabled), true)
    await page.click('[data-context-menu-submenu="detailed-fields"]')
    assert.equal(await page.$('[data-context-menu-submenu-panel="detailed-fields"]'), null)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

    // Switch to Detailed density.
    await toggleDetailed(page)
    await page.waitForSelector('[data-session-list-density="detailed"]')
    await other.waitForSelector('[data-session-list-density="detailed"]')

    // Verify title line has relative last-activity time, and N msgs / separate Session ID line are removed.
    assert.ok(await page.$eval(`${row('idle')} [data-session-activity-time]`, el => el.textContent.trim().length > 0))
    assert.equal(await page.$eval(row('idle'), el => el.textContent.includes('18 msgs')), false)
    assert.equal(await page.$(`${row('idle')} [data-session-field="sessionId"]`), null)

    // Verify status line for all cases.
    assert.equal(await page.$eval(`${row('question')} [data-session-status-line]`, el => [el.dataset.sessionStatusLine, el.textContent.trim()].join('|')), 'question-waiting|Waiting for your answer')
    assert.equal(await page.$eval(`${row('failed')} [data-session-status-line]`, el => [el.dataset.sessionStatusLine, el.textContent.trim()].join('|')), 'llm-failed|Request failed')
    assert.equal(await page.$eval(`${row('running')} [data-session-status-line]`, el => el.dataset.sessionStatusLine), 'runtime')
    assert.equal(await page.$eval(`${row('running')} [data-session-activity]`, el => el.textContent.trim()), 'Running integration test suite')
    assert.match(await page.$eval(`${row('running')} [data-session-elapsed]`, el => el.textContent.trim()), /^1m \d+s$/)
    assert.equal(await page.$eval(`${row('running')} [data-session-queued]`, el => el.textContent.trim()), '2 queued')
    assert.equal(await page.$eval(`${row('idle')} [data-session-reply-excerpt]`, el => el.textContent.trim()), 'Summarized the v4 catalog changes and highlighted the new sidebar options.')

    // Default field line: the children control first, then model, node (including master), cost (cwd/runningExecs/sessionId off).
    const fieldKeys = id => page.$$eval(`${row(id)} [data-session-field]`, els => els.map(e => e.dataset.sessionField))
    assert.deepEqual(await fieldKeys('parent'), ['children', 'model', 'node', 'cost'])
    assert.deepEqual(await fieldKeys('idle'), ['model', 'node', 'cost'])
    assert.equal(await page.$eval(`${row('parent')} [data-session-field="children"]`, el => el.textContent.trim()), '2 children·1 active')
    assert.equal(await page.$eval(`${row('idle')} [data-session-field="node"]`, el => el.textContent.trim()), 'master')
    assert.equal(await page.$eval(`${row('idle')} [data-session-field="cost"]`, el => el.textContent.trim()), '$0.27')

    // Capture desktop light and dark screenshots before toggling fields.
    const shotDir = process.env.FOXWARM_DETAILED_SCREENSHOT_DIR
    if (shotDir) {
      await mkdir(shotDir, { recursive: true })
      await page.mouse.move(800, 650)
      await page.evaluate(() => new Promise(resolve => { window.fixtureTheme({ themeId: 'foxwarm.default', colorMode: 'light' }); setTimeout(resolve, 250) }))
      await page.screenshot({ path: path.join(shotDir, 'detailed-light.png'), clip: { x: 0, y: 0, width: 340, height: 690 }, captureBeyondViewport: false })
      await page.evaluate(() => new Promise(resolve => { window.fixtureTheme({ themeId: 'foxwarm.default', colorMode: 'dark' }); setTimeout(resolve, 250) }))
      await page.screenshot({ path: path.join(shotDir, 'detailed-dark.png'), clip: { x: 0, y: 0, width: 340, height: 690 }, captureBeyondViewport: false })
      await page.evaluate(() => new Promise(resolve => { window.fixtureTheme({ themeId: 'foxwarm.default', colorMode: 'light' }); setTimeout(resolve, 250) }))
    }

    // Open display-options menu and the Fields submenu.
    await page.click(toggle)
    await page.waitForSelector('[role="menu"]')
    assert.equal(await page.$eval('[data-context-menu-submenu="detailed-fields"]', el => el.disabled), false)
    await page.click('[data-context-menu-submenu="detailed-fields"]')
    await page.waitForSelector('[data-context-menu-submenu-panel="detailed-fields"]')

    const submenuState = () => page.$$eval('[data-context-menu-submenu-panel="detailed-fields"] button', buttons =>
      buttons.map(button => [button.textContent.trim(), button.getAttribute('aria-checked')]))
    assert.deepEqual(await submenuState(), [
      ['Status', 'true'],
      ['Model', 'true'],
      ['Node', 'true'],
      ['Working directory', 'false'],
      ['Cost', 'true'],
      ['Running commands', 'false'],
      ['Children', 'true'],
      ['Session ID', 'false'],
    ])

    if (shotDir) {
      await page.screenshot({ path: path.join(shotDir, 'detailed-submenu-light.png'), clip: { x: 0, y: 0, width: 620, height: 660 }, captureBeyondViewport: false })
    }

    // Toggle Working directory, Running commands, and Session ID on while menu stays open.
    for (const label of ['Working directory', 'Running commands', 'Session ID']) {
      await page.evaluate(text => {
        [...document.querySelectorAll('[data-context-menu-submenu-panel="detailed-fields"] button')]
          .find(button => button.textContent.trim() === text).click()
      }, label)
    }
    assert.ok(await page.$('[data-context-menu-submenu-panel="detailed-fields"]'), 'submenu stays open for multi-toggle')
    // A divider separates the Status toggle from the field list.
    assert.deepEqual(await page.$$eval('[data-context-menu-submenu-panel="detailed-fields"] > *', items => items.slice(0, 3).map(item => item.getAttribute('role') === 'separator' ? '—' : item.textContent.trim())), ['Status', '—', 'Model'])
    assert.deepEqual(await fieldKeys('running'), ['model', 'node', 'cwd', 'cost', 'runningExecs', 'sessionId'])
    assert.equal(await page.$eval(`${row('running')} [data-session-field="runningExecs"]`, el => el.textContent.trim()), '2 running commands')
    assert.equal(await page.$eval(`${row('running')} [data-session-field="cwd"]`, el => el.textContent.trim()), '/work/foxwarm')
    assert.equal(await page.$eval(`${row('running')} [data-session-field="sessionId"]`, el => el.textContent.trim()), 'demo/running')
    assert.equal(await page.$eval(row('running'), el => el.scrollWidth <= el.clientWidth), true, 'long field line truncates cleanly without overflow')

    // Hide Model and Cost; verify no gap and cross-tab sync + reload persistence.
    for (const label of ['Model', 'Cost']) {
      await page.evaluate(text => {
        [...document.querySelectorAll('[data-context-menu-submenu-panel="detailed-fields"] button')]
          .find(button => button.textContent.trim() === text).click()
      }, label)
    }
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
    assert.deepEqual(await fieldKeys('running'), ['node', 'cwd', 'runningExecs', 'sessionId'])
    // Other tab receives storage synchronization.
    await other.waitForFunction(() => !!document.querySelector('[data-session-id="demo/running"] [data-session-field="sessionId"]'))
    assert.deepEqual(await other.$$eval(`${row('running')} [data-session-field]`, els => els.map(e => e.dataset.sessionField)), ['node', 'cwd', 'runningExecs', 'sessionId'])

    // Reload preserves saved field selection.
    await page.reload()
    await page.waitForSelector('[data-session-list-density="detailed"]')
    await page.evaluate(sessions => window.fixtureSetSessions(sessions), richSessions)
    await page.waitForSelector(`${row('running')} [data-session-field="sessionId"]`)
    assert.deepEqual(await fieldKeys('running'), ['node', 'cwd', 'runningExecs', 'sessionId'])

    // Phone width rendering and submenu fit within viewport.
    const phone = await browser.newPage()
    try {
      await phone.setViewport({ width: 390, height: 740, isMobile: true, hasTouch: true })
      await phone.goto(url + '?phone')
      await phone.waitForSelector(toggle)
      await phone.evaluate(() => {
        localStorage.setItem('foxwarm_session_list_compact_v1', 'false')
        localStorage.removeItem('foxwarm_session_list_detailed_fields_v1')
      })
      await phone.reload()
      await phone.waitForSelector('[data-session-list-density="detailed"]')
      await phone.evaluate(sessions => {
        window.fixtureSetSessions(sessions)
        window.fixtureSetDescendantBusy([['demo/parent', 1]])
      }, richSessions)
      await phone.waitForSelector(row('idle'))
      assert.equal(await phone.$eval(row('running'), el => el.scrollWidth <= el.clientWidth), true)
      if (shotDir) {
        await phone.screenshot({ path: path.join(shotDir, 'detailed-phone-light.png'), clip: { x: 0, y: 0, width: 390, height: 700 }, captureBeyondViewport: false })
      }
      await phone.click(toggle)
      await phone.waitForSelector('[data-context-menu-submenu="detailed-fields"]')
      await phone.click('[data-context-menu-submenu="detailed-fields"]')
      await phone.waitForSelector('[data-context-menu-submenu-panel="detailed-fields"]')
      const subBox = await phone.$eval('[data-context-menu-submenu-panel="detailed-fields"]', el => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      })
      assert.ok(subBox.left >= 0 && subBox.right <= 390 && subBox.top >= 0 && subBox.bottom <= 740, `submenu fits phone viewport: ${JSON.stringify(subBox)}`)
      // Switching mobile from default Flat mode to Default tree mode renders the children disclosure field on phone too.
      await phone.keyboard.press('Escape')
      await phone.waitForFunction(() => !document.querySelector('[role="menu"]'))
      await chooseDisplayOption(phone, 'Default')
      await phone.waitForSelector(`${row('parent')} [data-session-field="children"]`)
      assert.equal(await phone.$eval(`${row('parent')} [data-session-field="children"]`, el => el.textContent.trim()), '2 children·1 active')
    } finally { await phone.close() }
  } finally { await page.close(); await other.close() }
})

test('detailed children control leads the field line, falls back to the status and title lines, and rings only on keyboard focus', async () => {
  const page = await open()
  page.setDefaultTimeout(5000)
  const FIELDS_KEY = 'foxwarm_session_list_detailed_fields_v1'
  const noFields = { model: false, node: false, cwd: false, cost: false, runningExecs: false, children: false, sessionId: false }
  const control = `${row('parent')} [data-session-children]`
  const setFields = fields => page.evaluate((key, fields) => {
    localStorage.setItem(key, JSON.stringify(fields))
    window.dispatchEvent(new StorageEvent('storage', { key }))
  }, FIELDS_KEY, fields)
  const chevron = () => page.$eval(`${control} svg path`, path => path.getAttribute('d') === 'M9 5l7 7-7 7' ? 'right' : path.getAttribute('d') === 'M19 9l-7 7-7-7' ? 'down' : 'other')
  try {
    await page.goto(url + '?descendants')
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_compact_v1', 'false'))
    await page.reload()
    await page.waitForSelector('[data-session-list-density="detailed"]')
    await page.evaluate(sessions => {
      window.fixtureSetSessions(sessions)
      window.fixtureSetDescendantBusy([['demo/parent', 1]])
    }, richDetailedSessions())
    await page.waitForSelector(control)

    // Compact three-line rows: about 6px padding, tight lines and the Normal rows' 2px gap.
    await page.evaluate(() => new Promise(resolve => { window.fixtureTheme({ themeId: 'foxwarm.default', colorMode: 'dark' }); requestAnimationFrame(() => resolve()) }))
    assert.equal(await page.$eval(row('parent'), e => e.getBoundingClientRect().height), 60)
    assert.equal(await page.$eval(row('idle'), e => getComputedStyle(e).marginTop), '2px')
    assert.equal(await page.$eval(`${row('idle')} .session-row-detailed`, e => getComputedStyle(e).paddingTop), '6px')

    // Default fields: the labelled control comes first, collapsed with a right chevron.
    assert.equal(await page.$eval(control, e => e.dataset.sessionChildren), 'fields')
    assert.equal(await page.$eval(`${row('parent')} [data-session-fields]`, e => e.firstElementChild.dataset.sessionField), 'children')
    assert.equal(await page.$eval(control, e => [e.getAttribute('aria-expanded'), e.title, e.getAttribute('aria-label'), e.textContent].join('|')), 'false|Show 2 children · 1 active||2 children·1 active')
    assert.equal(await page.$eval(`${control} .text-fw-accent`, e => e.textContent), '1 active')
    assert.equal(await chevron(), 'right')
    assert.equal(await page.$(row('child-a')), null)
    // Rows without children show no control.
    assert.equal(await page.$(`${row('idle')} [data-session-children]`), null)

    // A mouse click expands and turns the chevron down, without a persistent ring.
    await page.click(control)
    await page.waitForSelector(row('child-a'))
    assert.equal(await chevron(), 'down')
    assert.equal(await page.$eval(control, e => [e.getAttribute('aria-expanded'), e.title].join('|')), 'true|Hide children · 1 active')
    await page.mouse.move(800, 650)
    assert.equal(await page.$eval(control, e => [document.activeElement === e, e.matches(':focus-visible'), getComputedStyle(e).boxShadow].join('|')), 'true|false|none')
    await page.click(control)
    await page.waitForFunction(selector => !document.querySelector(selector), {}, row('child-a'))
    assert.equal(await chevron(), 'right')

    // The keyboard reaches it and draws an inset ring inside the line, which does not scroll.
    await page.focus(`${row('failed')}`)
    for (let index = 0; index < 20 && !await page.$eval(control, e => document.activeElement === e); index++) await page.keyboard.press('Tab')
    const focus = await page.$eval(control, e => {
      const line = e.closest('[data-session-fields]')
      const box = e.getBoundingClientRect()
      const clip = line.getBoundingClientRect()
      return { visible: e.matches(':focus-visible'), shadow: getComputedStyle(e).boxShadow, scroll: line.scrollLeft, inside: box.left >= clip.left && box.top >= clip.top && box.bottom <= clip.bottom }
    })
    assert.equal(focus.visible, true)
    assert.match(focus.shadow, /inset/)
    assert.equal(focus.scroll, 0)
    assert.equal(focus.inside, true, 'the focus ring is inside the truncating line')
    await page.keyboard.press('Enter')
    await page.waitForSelector(row('child-a'))
    assert.equal(await chevron(), 'down')

    // Children off: the bare chevron still leads the field line, with an accessible label.
    await setFields({ ...noFields, model: true, node: true, cost: true })
    await page.waitForFunction(selector => !document.querySelector(selector), {}, `${row('parent')} [data-session-field="children"]`)
    assert.equal(await page.$eval(`${row('parent')} [data-session-fields]`, e => e.firstElementChild.matches('[data-session-children="fields"]')), true)
    assert.equal(await page.$eval(control, e => [e.getAttribute('aria-label'), e.title, e.textContent].join('|')), 'Hide children|Hide children · 1 active|')
    await page.click(control)
    await page.waitForFunction(selector => !document.querySelector(selector), {}, row('child-a'))
    assert.equal(await page.$eval(control, e => e.getAttribute('aria-label')), 'Show 2 children')
    assert.deepEqual(await page.$$eval(`${row('parent')} [data-session-field]`, els => els.map(e => e.dataset.sessionField)), ['model', 'node', 'cost'])
    assert.equal(await page.$(`${row('idle')} [data-session-children]`), null)

    // Every field off: no field line; the chevron leads the Status line.
    await setFields(noFields)
    await page.waitForFunction(() => !document.querySelector('[data-session-fields]'))
    assert.equal(await page.$eval(control, e => e.dataset.sessionChildren), 'status')
    assert.equal(await page.$eval(`${row('parent')} [data-session-status-line]`, e => e.firstElementChild.matches('[data-session-children]')), true)
    assert.equal(await page.$eval(`${row('idle')} [data-session-status-line]`, e => e.firstElementChild.matches('[data-session-children]')), false)

    // Status off as well: the chevron moves to the title line and rows without children keep its slot.
    await setFields({ ...noFields, status: false })
    await page.waitForFunction(() => !document.querySelector('[data-session-status-line]'))
    assert.equal(await page.$eval(control, e => e.dataset.sessionChildren), 'title')
    const titleLeft = id => page.$eval(`${row(id)} [data-session-title]`, e => e.getBoundingClientRect().left)
    assert.equal(await titleLeft('idle'), await titleLeft('parent'))
    await page.click(control)
    await page.waitForSelector(row('child-a'))
    assert.equal(await titleLeft('child-a') - await titleLeft('child-b'), 0)
    // Question and failure keep a title-line signal without the Status line.
    assert.ok(await page.$(`${row('question')} [data-session-question="waiting"]`))
    assert.equal(await page.$eval(`${row('failed')} [data-session-status]`, e => e.dataset.sessionStatus), 'llm-failed')
    assert.equal(await page.$eval(`${row('running')} [data-session-status]`, e => e.dataset.sessionStatus), 'running-tool')
    assert.equal(await page.$(`${row('idle')} [data-session-status]`), null)

    // Status off with fields on: the field line keeps the control; the title keeps the indicator.
    await setFields({ ...noFields, status: false, model: true, children: true })
    await page.waitForSelector(`${row('parent')} [data-session-field="children"]`)
    assert.equal(await page.$eval(control, e => e.dataset.sessionChildren), 'fields')
    assert.equal(await page.$('[data-session-status-line]'), null)
    assert.ok(await page.$(`${row('failed')} [data-session-status="llm-failed"]`))

    // Themes that size buttons separately still render the control in the field line's type.
    await page.evaluate(() => new Promise(resolve => { window.fixtureTheme({ themeId: 'foxwarm.550a-mono', colorMode: 'dark' }); requestAnimationFrame(() => resolve()) }))
    // The console treatment transitions button type, so wait for it to settle.
    await page.waitForFunction(selector => {
      const control = document.querySelector(selector)
      const line = getComputedStyle(control.closest('[data-session-fields]'))
      const own = getComputedStyle(control)
      return line.fontSize === '11.5px' && own.fontSize === line.fontSize && own.lineHeight === line.lineHeight
    }, {}, control)
    await page.evaluate(() => window.fixtureTheme({ themeId: 'foxwarm.default', colorMode: 'light' }))

    // A selection saved before the Status toggle keeps the Status line on.
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ model: true, node: true, cwd: false, cost: true, runningExecs: false, children: false, sessionId: false })), FIELDS_KEY)
    await page.reload()
    await page.waitForSelector('[data-session-list-density="detailed"]')
    await page.evaluate(sessions => window.fixtureSetSessions(sessions), richDetailedSessions())
    await page.waitForSelector(`${row('failed')} [data-session-status-line="llm-failed"]`)
    assert.equal(await page.$(`${row('failed')} [data-session-status]`), null)
    assert.equal(await page.$eval(control, e => e.dataset.sessionChildren), 'fields')
  } finally { await page.close() }
})

test('coarse pointers get a 32px children hit area that toggles the branch without changing the row', async () => {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const FIELDS_KEY = 'foxwarm_session_list_detailed_fields_v1'
  const noFields = { model: false, node: false, cwd: false, cost: false, runningExecs: false, children: false, sessionId: false }
  const control = `${row('parent')} [data-session-children]`
  const setFields = fields => page.evaluate((key, fields) => {
    localStorage.setItem(key, JSON.stringify(fields))
    window.dispatchEvent(new StorageEvent('storage', { key }))
  }, FIELDS_KEY, fields)
  // Points 14px from the chevron's centre resolve to the control; the menu button keeps its own area.
  const hitArea = () => page.$eval(control, e => {
    const chevron = e.querySelector('svg').getBoundingClientRect()
    const x = chevron.left + chevron.width / 2
    const y = chevron.top + chevron.height / 2
    const at = (dx, dy) => document.elementFromPoint(x + dx, y + dy)?.closest('[data-session-children]') === e
    const menu = e.closest('[data-session-id]').querySelector('.session-menu-trigger')
    const menuBox = menu.getBoundingClientRect()
    return {
      inside: [[-14, 0], [14, 0], [0, -14], [0, 14], [-14, -14], [14, 14]].every(([dx, dy]) => at(dx, dy)),
      outside: !at(-20, 0) && !at(0, 20),
      menu: document.elementFromPoint(menuBox.left + menuBox.width / 2, menuBox.top + menuBox.height / 2)?.closest('.session-menu-trigger') === menu,
      x, y,
    }
  })
  try {
    await page.setViewport({ width: 390, height: 740, isMobile: true, hasTouch: true })
    await page.goto(url + '?phone')
    await page.waitForSelector(toggle)
    await page.evaluate(() => {
      localStorage.clear()
      localStorage.setItem('foxwarm_session_list_compact_v1', 'false')
    })
    await page.reload()
    await page.waitForSelector('[data-session-list-density="detailed"]')
    await page.evaluate(sessions => {
      window.fixtureSetSessions(sessions)
      window.fixtureSetDescendantBusy([['demo/parent', 1]])
      window.fixtureSelected = null
    }, richDetailedSessions())
    await chooseDisplayOption(page, 'Default')
    await page.waitForSelector(control)
    assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true)
    const height = await page.$eval(row('parent'), e => e.getBoundingClientRect().height)

    for (const [fields, placement, labelled] of [
      [{}, 'fields', true],
      [{ ...noFields, model: true, node: true }, 'fields', false],
      [{ ...noFields, status: false }, 'title', false],
    ]) {
      await setFields(fields)
      await page.waitForFunction((selector, placement, labelled) => {
        const element = document.querySelector(selector)
        return element?.dataset.sessionChildren === placement && !!element.closest('[data-session-field="children"]') === labelled
      }, {}, control, placement, labelled)
      const area = await hitArea()
      assert.equal(area.inside, true, `${placement}: points within 16px of the chevron reach the control`)
      assert.equal(area.outside, true, `${placement}: the area stays about 32px`)
      assert.equal(area.menu, true, `${placement}: the row menu button keeps its area`)
      // A tap near the edge of the area toggles the branch and does not select the row.
      const expanded = await page.$eval(control, e => e.getAttribute('aria-expanded'))
      await page.touchscreen.tap(area.x - 13, area.y + 13)
      await page.waitForFunction((selector, expanded) => document.querySelector(selector).getAttribute('aria-expanded') !== expanded, {}, control, expanded)
      assert.equal(await page.evaluate(() => window.fixtureSelected), null)
    }
    // Layout is unchanged.
    await setFields({})
    await page.waitForFunction(selector => document.querySelector(selector)?.dataset.sessionChildren === 'fields', {}, control)
    assert.equal(await page.$eval(row('parent'), e => e.getBoundingClientRect().height), height)
  } finally { await page.close() }
})
