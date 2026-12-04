// Sidebar navigation row and Nodes menu over a real C# Main.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { writeModelFixture } from './mainModelFixture.mjs'

// Pending Node approvals need a pairing client; the browser answers that one read itself.
const options = {
  env: {},
  onPage: page => {
    void page.evaluateOnNewDocument(() => {
      window.__pendingApprovals = 0
      const nativeFetch = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href)
        if (!url.pathname.endsWith('/api/nodes/onboarding/pending')) return nativeFetch(input, init)
        ;(window.__pendingReads ||= []).push(performance.now())
        const total = window.__pendingApprovals
        const items = Array.from({ length: total }, (_, index) => ({ id: 'pending-' + index, requestedName: 'laptop-' + index, nodeType: 'cli-node', requestedAt: Date.now(), connected: true }))
        return new Response(JSON.stringify({ items, total, nextOffset: null }), { headers: { 'Content-Type': 'application/json' } })
      }
    })
  },
}
const fixture = await createHostFixture('sidebar-nodes', options)
options.cwd = process.cwd()
await mkdir(join(fixture.work, 'memory'), { recursive: true })
await writeFile(join(fixture.work, 'memory/ONBOOT.md'), ' \n')
await writeModelFixture(fixture.data, { default: 'r', providers: { r: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9/r', models: ['wire'], contextLimit: 20000 } } })
const shots = process.env.FOXWARM_SIDEBAR_SCREENSHOT_DIR
const shot = async (page, name, clip) => { if (shots) await page.screenshot({ path: join(shots, name), captureBeyondViewport: false, ...(clip ? { clip } : {}) }) }
const themes = async (page, name, clip) => {
  if (!shots) return
  for (const mode of ['light', 'dark']) {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: mode }])
    // Let color transitions finish.
    await new Promise(resolve => setTimeout(resolve, 500))
    await shot(page, `${name}-${mode}.png`, clip)
  }
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
}
const popover = '[data-nodes-popover]'
const nodesButton = '.foxwarm-sidebar-panel [data-sidebar-nav="nodes"]'
const terminals = async () => (await fixture.api('GET', '/api/terminals')).body.terminals
const workbenchTabs = page => page.evaluate(() => Object.values((JSON.parse(localStorage.getItem('foxwarm_workbench_state_v4') || '{}').state || {}).tabsById || {}))

try {
  await fixture.start()
  // A remote Node that has never connected stays listed and disabled.
  assert.equal((await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'far-away' })).status, 200)
  assert.ok([200, 201].includes((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'lead' })).status))
  const cwd = fixture.work
  assert.equal((await fixture.api('POST', '/api/sessions/lead/cwd', { cwd })).status, 200)
  const page = globalThis.sidebarPage = await fixture.openApp()
  await page.setViewport({ width: 1400, height: 900 })
  const browserErrors = []
  page.on('pageerror', error => browserErrors.push(error.message))
  page.on('dialog', dialog => { void dialog.accept() })
  await page.evaluate(() => window.foxwarmTest.switchToSession('lead'))
  await page.waitForSelector('.foxwarm-chat-root[data-chat-session-id="lead"]')
  await until(async () => (await fixture.api('POST', '/api/session-list/by-id', { ids: ['lead'] })).body.results[0].session?.cwd === cwd, 'the Session cwd is listed')

  // The approvals poll is slow while only the dot needs it, loads at once when the Nodes menu opens
  // and is fast while the menu is open.
  const pendingReads = () => page.evaluate(() => (window.__pendingReads || []).length)
  await until(async () => await pendingReads() >= 1, 'first approvals read')
  const idleReads = await pendingReads()
  await new Promise(resolve => setTimeout(resolve, 7000))
  assert.equal(await pendingReads(), idleReads, 'no read within 7 s while only the dot needs the count')
  await page.click('.foxwarm-sidebar-panel [data-sidebar-nav="nodes"]')
  await until(async () => await pendingReads() === idleReads + 1, 'immediate read when the menu opens', 1500)
  await until(async () => await pendingReads() >= idleReads + 2, 'next read within the 5 s watched interval', 7000)
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-nodes-popover]', { hidden: true })

  // One row of icon buttons at the default width: System, Tasks, Search, Nodes, without labels.
  await page.waitForSelector('[data-sidebar-nav-list]')
  const navState = () => page.$$eval('.foxwarm-sidebar-panel [data-sidebar-nav-list] > [data-sidebar-nav]', buttons => buttons.map(button => {
    const label = button.querySelector(':scope > span:not(.relative):not([data-running-terminal-count])')
    return { key: button.dataset.sidebarNav, text: label?.textContent || '', aria: button.getAttribute('aria-label'), title: button.title, clipped: label ? label.scrollWidth > label.clientWidth : false, top: Math.round(button.getBoundingClientRect().top) }
  }))
  let nav = await navState()
  assert.deepEqual(nav.map(item => item.key), ['system', 'tasks', 'search', 'nodes'])
  assert.deepEqual(nav.map(item => [item.text, item.aria, item.title]), [['', 'System', 'Open System'], ['', 'Tasks', 'Tasks'], ['', 'Search', 'Search history'], ['', 'Nodes', 'Nodes']])
  assert.equal(new Set(nav.map(item => item.top)).size, 1, 'one row')
  await themes(page, 'sidebar-256', { x: 0, y: 0, width: 300, height: 360 })

  // The popover: the filter takes focus, the current Session's Node comes first, offline Nodes are disabled.
  const nodesRequest = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/api/nodes'))
  const terminalsRequest = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/api/terminals'))
  await page.click(nodesButton)
  await page.waitForSelector(popover, { visible: true })
  await Promise.all([nodesRequest, terminalsRequest])
  assert.equal(await page.$eval(nodesButton, button => button.getAttribute('aria-expanded')), 'true')
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-nodes-filter'))
  assert.equal(await page.$eval('[data-nodes-filter]', input => input.placeholder), 'Filter nodes')
  await until(async () => (await page.$$eval('[data-nodes-row]', rows => rows.length)) >= 2, 'Node rows')
  const rows = await page.$$eval('[data-nodes-row]', items => items.map(row => ({
    id: row.dataset.nodesRow,
    current: row.hasAttribute('data-current'),
    tag: row.querySelector('[data-nodes-current]')?.textContent || '',
    actions: [...row.querySelectorAll('[data-node-launch]')].map(button => [button.dataset.nodeLaunch, button.getAttribute('aria-disabled') === 'true', button.title]),
  })))
  assert.equal(rows[0].id, 'master')
  assert.equal(rows[0].current, true)
  assert.equal(rows[0].tag, 'Current Session')
  assert.deepEqual(rows[0].actions, [['code', false, `Open Code in ${cwd}`], ['terminal', false, `New terminal in ${cwd}`]])
  const far = rows.find(row => row.id === 'far-away')
  assert.deepEqual(far.actions, [['code', true, 'Open Code in / — offline'], ['terminal', true, 'New terminal in / — offline']])
  assert.match(await page.$eval('[data-nodes-row="far-away"]', row => row.textContent), /Offline/)
  assert.ok(await page.$(`${popover} [data-terminal-list]`), 'running terminals are listed')
  assert.equal(await page.$eval(`${popover} [data-nodes-new-window]`, input => input.closest('label').textContent.trim()), 'Open in new browser tab')
  assert.deepEqual(await page.$$eval('[data-nodes-footer-action]', buttons => buttons.map(button => button.textContent.trim())), ['New nodes', 'All nodes'])
  // Clamped to the viewport, anchored below the button.
  const geometry = await page.evaluate((popover, button) => { const p = document.querySelector(popover).getBoundingClientRect(); const b = document.querySelector(button).getBoundingClientRect(); return { width: Math.round(p.width), top: p.top - b.bottom, left: p.left, right: innerWidth - p.right } }, popover, nodesButton)
  assert.equal(geometry.width, 340)
  assert.ok(geometry.top >= 0 && geometry.top <= 8 && geometry.left >= 8 && geometry.right >= 8, JSON.stringify(geometry))
  await themes(page, 'nodes-popover', { x: 0, y: 0, width: 600, height: 720 })

  // Filtering and the keyboard: arrows move between the filter and Node names; Escape closes and returns focus.
  await page.type('[data-nodes-filter]', 'far')
  await until(async () => JSON.stringify(await page.$$eval('[data-nodes-row]', items => items.map(row => row.dataset.nodesRow))) === '["far-away"]', 'filtered rows')
  await page.click('[data-nodes-filter]', { clickCount: 3 })
  await page.keyboard.press('Backspace')
  await until(async () => (await page.$$eval('[data-nodes-row]', items => items.length)) >= 2, 'filter cleared')
  await page.keyboard.press('ArrowDown')
  assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-nodes-row]')?.dataset.nodesRow), 'master')
  await page.keyboard.press('ArrowDown')
  assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-nodes-row]')?.dataset.nodesRow), 'far-away')
  await page.keyboard.press('Escape')
  await page.waitForSelector(popover, { hidden: true })
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.sidebarNav), 'nodes')
  // An outside click closes it too.
  await page.click(nodesButton)
  await page.waitForSelector(popover, { visible: true })
  await page.mouse.click(900, 500)
  await page.waitForSelector(popover, { hidden: true })

  // A terminal on the current Node opens at the Session's cwd and closes the popover.
  const before = (await terminals()).map(terminal => terminal.id)
  await page.click(nodesButton)
  await page.click('[data-nodes-row="master"] [data-node-launch="terminal"]')
  await page.waitForSelector(popover, { hidden: true })
  const first = await until(async () => (await terminals()).find(terminal => !before.includes(terminal.id)), 'terminal from the row action', 30000)
  assert.deepEqual([first.nodeId, first.cwd], ['master', cwd])
  await until(async () => (await workbenchTabs(page)).some(tab => tab.type === 'terminal'), 'terminal tab')
  await page.waitForSelector(`${nodesButton}[data-active]`)
  await until(async () => (await page.$eval(nodesButton, button => button.querySelector('[data-running-terminal-count]')?.dataset.runningTerminalCount)) === '1', 'running count on the Nodes button')

  // The row's path editor: another path for a terminal; Code keeps the absolute-path check.
  await page.click(nodesButton)
  await page.click('[data-nodes-row="master"] [data-nodes-row-name]')
  assert.equal(await page.$eval('[data-nodes-path]', input => input.value), cwd)
  await page.click('[data-nodes-path]', { clickCount: 3 })
  await page.type('[data-nodes-path]', '/tmp')
  const known = (await terminals()).map(terminal => terminal.id)
  await page.click('[data-nodes-path-open="terminal"]')
  await page.waitForSelector(popover, { hidden: true })
  const custom = await until(async () => (await terminals()).find(terminal => !known.includes(terminal.id)), 'terminal from the path editor', 30000)
  assert.deepEqual([custom.nodeId, custom.cwd], ['master', '/tmp'])
  await page.click(nodesButton)
  await page.click('[data-nodes-row="master"] [data-nodes-row-name]')
  await page.click('[data-nodes-path]', { clickCount: 3 })
  await page.type('[data-nodes-path]', 'relative')
  await page.click('[data-nodes-path-open="code"]')
  await page.waitForFunction(() => document.querySelector('[data-nodes-row-editor]')?.textContent.includes('Enter an absolute POSIX path.'))
  await page.click('[data-nodes-path]', { clickCount: 3 })
  await page.type('[data-nodes-path]', '/tmp')
  await page.click('[data-nodes-path-open="code"]')
  await page.waitForSelector(popover, { hidden: true })
  await until(async () => (await workbenchTabs(page)).some(tab => tab.type === 'vscode' && tab.nodeId === 'master'), 'Code tab on master')
  // An offline Node's actions do nothing.
  await page.click(nodesButton)
  await page.click('[data-nodes-row="far-away"] [data-node-launch="terminal"]')
  assert.ok(await page.$(popover), 'a disabled action keeps the popover open')
  await page.keyboard.press('Escape')

  // Pending approvals: a dot on the button, a row at the top of the popover, and the onboarding modal.
  // Opening the menu reads them at once rather than on the next background poll.
  await page.evaluate(() => { window.__pendingApprovals = 2 })
  await page.click(nodesButton)
  await page.waitForSelector('[data-nodes-pending]', { timeout: 3000 })
  await page.waitForSelector(`${nodesButton} [data-nodes-pending-dot="2"]`)
  assert.equal(await page.$eval('[data-nodes-pending]', button => button.textContent.trim()), '2 pending approvals')
  await shot(page, 'nodes-popover-pending.png', { x: 0, y: 0, width: 600, height: 720 })
  await page.click('[data-nodes-pending]')
  await page.waitForSelector('[aria-labelledby="node-onboarding-title"]')
  await page.click('button[aria-label="Close New nodes"]')
  await page.waitForSelector('[aria-labelledby="node-onboarding-title"]', { hidden: true })
  await page.click(nodesButton)
  await page.click('[data-nodes-footer-action="new"]')
  await page.waitForSelector('[aria-labelledby="node-onboarding-title"]')
  await page.click('button[aria-label="Close New nodes"]')

  // All nodes opens System › Nodes, whose rows carry the same actions.
  await page.click(nodesButton)
  await page.click('[data-nodes-footer-action="all"]')
  await page.waitForSelector('[data-system-section="nodes"]')
  await page.waitForSelector(popover, { hidden: true })
  // Visible System › Nodes keeps the shared poll at the watched interval.
  const systemReads = await pendingReads()
  await until(async () => await pendingReads() >= systemReads + 1, 'a watched read while System › Nodes is visible', 7000)
  for (const [viewport, layout] of [[{ width: 1400, height: 900 }, 'table'], [{ width: 820, height: 900 }, 'list']]) {
    await page.setViewport(viewport)
    await page.waitForSelector(`[data-system-node-table="${layout}"] [data-node-launch-actions="master"]`)
    assert.deepEqual(await page.$$eval(`[data-system-node-table="${layout}"] [data-node-launch-actions="far-away"] [data-node-launch]`, buttons => buttons.map(button => button.getAttribute('aria-disabled'))), ['true', 'true'])
    assert.equal(await page.$eval(`[data-system-node-table="${layout}"] [data-node-launch-actions="master"] [data-node-launch="terminal"]`, button => button.title), `New terminal in ${cwd}`)
    await shot(page, `system-nodes-${layout}.png`)
  }
  const fromSystem = (await terminals()).map(terminal => terminal.id)
  await page.click('[data-system-node-table="list"] [data-node-launch-actions="master"] [data-node-launch="terminal"]')
  const systemTerminal = await until(async () => (await terminals()).find(terminal => !fromSystem.includes(terminal.id)), 'terminal from System › Nodes', 30000)
  assert.deepEqual([systemTerminal.nodeId, systemTerminal.cwd], ['master', cwd])
  await page.setViewport({ width: 1400, height: 900 })

  // The collapsed rail opens the same popover beside it, with the approvals dot.
  await page.click('button[title="Collapse sidebar"]')
  const railButton = '.w-12 [data-sidebar-nav="nodes"]'
  await page.waitForSelector(`${railButton} [data-nodes-pending-dot]`)
  await page.click(railButton)
  await page.waitForSelector(popover, { visible: true })
  const beside = await page.evaluate((popover, button) => document.querySelector(popover).getBoundingClientRect().left - document.querySelector(button).getBoundingClientRect().right, popover, railButton)
  assert.ok(beside >= 4 && beside <= 12, 'beside the rail: ' + beside)
  await themes(page, 'rail-nodes-popover', { x: 0, y: 0, width: 440, height: 720 })
  await page.keyboard.press('Escape')
  await page.waitForSelector(popover, { hidden: true })
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.w-12') ? document.activeElement.dataset.sidebarNav : null), 'nodes')
  await themes(page, 'rail', { x: 0, y: 0, width: 120, height: 420 })

  await page.click('button[title="Expand sidebar"]')
  await page.waitForSelector(nodesButton)
  // A wide Sidebar shows every label, none cut; a width in between shows none.
  for (const [width, labels] of [[300, false], [420, true]]) {
    await page.evaluate(value => localStorage.setItem('foxwarm_sidebar_width_v1', String(value)), width)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-sidebar-nav-list]')
    await until(async () => (await page.$eval('.foxwarm-sidebar-frame', frame => Math.round(frame.getBoundingClientRect().width))) === width, 'Sidebar width ' + width)
    await until(async () => !!(await page.$('[data-sidebar-nav-labels]')) === labels, `labels ${labels ? 'shown' : 'hidden'} at ${width}px`)
    nav = await navState()
    assert.deepEqual(nav.map(item => item.text), labels ? ['System', 'Tasks', 'Search', 'Nodes'] : ['', '', '', ''], `all labels or none at ${width}px`)
    assert.ok(nav.every(item => !item.clipped), 'no label is cut')
    if (labels) await themes(page, 'sidebar-wide', { x: 0, y: 0, width: 520, height: 360 })
  }
  assert.deepEqual(browserErrors, [])
  console.log('sidebar nodes e2e passed')
} catch (error) {
  if (process.env.FOXWARM_SIDEBAR_FAILURE_SCREENSHOT) await globalThis.sidebarPage?.screenshot({ path: process.env.FOXWARM_SIDEBAR_FAILURE_SCREENSHOT }).catch(() => {})
  throw error
} finally {
  await fixture.cleanup()
}
