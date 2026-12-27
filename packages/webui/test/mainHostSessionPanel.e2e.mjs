// The Session panel on a real Main with a scripted Responses provider: opening it from the Chat
// header, the shortcut and the Session menu; the subtree's requests answered from the panel,
// active child Sessions as a tree with finished ones collapsed; docked beside the conversation with
// its width limited by the pane, one panel per split pane, and floating over a narrow one; then a
// Session's Tasks and the files it changed or sent; the first few items per list and finished
// children paged from the server; and the custom window frame. Reading positions are in
// mainHostSessionPanelReading.e2e.mjs.
// Screenshots go to FOXWARM_SCREENSHOT_DIR when it is set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const textOf = item => (item.content || []).map(part => part.text || '').join('')
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })

function mockProvider() {
  const held = [], failures = [], gates = {}
  let sequence = 0
  // A named point a turn waits at, until the test opens it.
  const gate = name => (gates[name] ??= { open: false, waiting: [] })
  const waitAt = (name, resume) => { if (gate(name).open) return resume(); gate(name).waiting.push(resume) }
  const server = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk
      const history = responsesHistory(JSON.parse(raw))
      const users = history.filter(item => item.role === 'user').map(textOf).join('\n')
      const key = [...users.matchAll(/SP-TASK:([a-z-]+)/g)].at(-1)?.[1] || 'none'
      const outputs = new Set(history.filter(item => item.type === 'function_call_output').map(item => item.call_id))
      const complete = output => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'panel-' + (++sequence), output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n'); response.end() }
      if (key === 'fail') { response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'Synthetic invalid request.', type: 'invalid_request_error' } })); return }
      if (key === 'hold' && !held.released) { held.push(() => complete(final('DONE-hold'))); return }
      if (key === 'ask' || key === 'ask-own') {
        const id = key + '-q'
        if (!outputs.has(id)) return complete([functionCall(id, 'ask_user', { context: '**Brand guide:** blue is the house colour.', questions: [{ question: key === 'ask' ? 'Which colour should the report use?' : 'Ship the release today?', options: [{ label: 'Blue', recommended: true }, { label: 'Green' }] }] })])
        if (users.includes('Blue')) return complete(final('DONE-' + key + ' Blue'))
        return complete(final('waiting'))
      }
      if (key === 'files') {
        if (!outputs.has('f-write')) return complete([
          functionCall('f-write', 'write', { filePath: 'drafts/report.md', content: 'draft', createDirs: true }),
          functionCall('f-memory', 'write_memory', { filePath: 'notes/report-plan.md', content: 'plan' }),
          functionCall('f-task', 'task', { action: 'create', title: 'Review the draft' }),
        ])
        // The turn stops between its tool rounds and before its reply until the test opens
        // each point.
        if (!outputs.has('f-edit')) return waitAt('files-edit', () => complete([
          functionCall('f-edit', 'edit', { filePath: 'drafts/report.md', oldText: 'draft', newText: 'final' }),
          functionCall('f-send', 'send_file', { filePath: 'drafts/report.md' }),
        ]))
        return waitAt('files-reply', () => complete(final('DONE-files')))
      }
      if (key === 'many-files') {
        if (!outputs.has('m-0')) return complete(Array.from({ length: 7 }, (_, index) => functionCall('m-' + index, 'write', { filePath: `notes/note-${index}.md`, content: String(index), createDirs: true })))
        return complete(final('DONE-many-files'))
      }
      if (key === 'child-files') {
        if (!outputs.has('c-write')) return complete([functionCall('c-write', 'write', { filePath: 'drafts/sources.md', content: 'sources', createDirs: true })])
        return complete(final('DONE-child-files'))
      }
      if (key === 'approve') {
        if (!outputs.has('approve-exec')) return complete([functionCall('approve-exec', 'exec', { summary: 'Remove old drafts', command: 'echo cleaned' })])
        return complete(final('DONE-approve'))
      }
      complete(final('DONE-' + key))
    } catch (error) { failures.push(String(error.stack || error)); if (!response.headersSent) response.writeHead(500); response.end() }
  })
  return {
    failures,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    release() { held.released = true; while (held.length) held.shift()() },
    open(name) { gate(name).open = true; while (gate(name).waiting.length) gate(name).waiting.shift()() },
    async stop() { this.release(); for (const name of Object.keys(gates)) this.open(name); await new Promise(done => server.close(done)) },
  }
}

async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await page.mouse.move(5, 5)
  await sleep(300)
  await page.screenshot({ path: join(shots, name + '.png') })
}

const PANEL = '[data-session-panel]'
const panelSession = page => page.evaluate(() => document.querySelector('[data-session-panel]')?.dataset.sessionPanel ?? null)
const frameMode = page => page.evaluate(() => document.querySelector('[data-session-panel-frame]')?.dataset.sessionPanelFrame ?? null)
const toggle = id => `[data-chat-session-id="${id}"] [data-session-panel-toggle]`

test('the Session panel sits in its Chat tab and shows its requests and child sessions', async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('session-panel')
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const said = async (id, text) => until(async () => (await fixture.api('GET', route(id) + '/history')).body.messages?.some(row => row.parts?.some(part => typeof part.text === 'string' && part.text.includes(text))), id + ' says ' + text, 20_000)
  const send = async (id, text) => assert.equal((await fixture.api('POST', route(id) + '/message', { text })).status, 202)
  async function session(id, name, parentSessionId) {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name })).status, 200)
    return created.body.sessionId
  }
  const rowState = (page, id, state) => page.waitForFunction((id, state) => document.querySelector(`[data-session-panel-child="${CSS.escape(id)}"]`)?.dataset.progressState === state, { timeout: 20_000 }, id, state)
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-panel-provider\n    models: [wire]\n`)
    await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    reason: Commands need a decision.\n    tool: {source: node, name: exec}\n')
    await fixture.start()
    const coord = await session('coord', 'Release coordinator')
    const other = await session('other', 'Unrelated notes')
    const research = await session('research', 'Research prices', coord)
    const colour = await session('colour', 'Pick a colour', coord)
    const cleanup = await session('cleanup', 'Clean up old drafts', coord)
    const summary = await session('summary', 'Write the summary', coord)
    const translate = await session('translate', 'Translate the notes', coord)
    const sources = await session('sources', 'Collect sources', research)
    await send(research, 'SP-TASK:hold Look up prices')
    await send(colour, 'SP-TASK:ask Pick the report colour')
    await send(cleanup, 'SP-TASK:approve Clean up')
    await send(summary, 'SP-TASK:summary Write it')
    await send(translate, 'SP-TASK:fail Translate')
    await send(sources, 'SP-TASK:sources Collect')
    await send(coord, 'SP-TASK:ask-own Coordinate')
    for (const [id, text] of [[summary, 'DONE-summary'], [sources, 'DONE-sources']]) await said(id, text)

    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${coord}"]`)

    // Closed by default; the Chat header's button opens it.
    assert.equal(await page.$(PANEL), null)
    const state = () => page.$eval(toggle(coord), button => [button.getAttribute('aria-pressed'), button.getAttribute('aria-label'), button.dataset.tooltip, button.dataset.tooltipKeys])
    assert.deepEqual(await state(), ['false', 'Show session panel', 'Show session panel', 'Ctrl+Alt+B'])
    await page.click(toggle(coord))
    await page.waitForSelector(`[data-session-panel="${coord}"]`)
    assert.deepEqual(await state(), ['true', 'Hide session panel', 'Hide session panel', 'Ctrl+Alt+B'])
    assert.equal(await page.$eval(PANEL, element => element.getAttribute('aria-label')), 'Session panel: Release coordinator')
    assert.equal(await frameMode(page), 'docked')

    // Child sessions: attention first, the grandchild under its parent; finished work behind a toggle.
    await rowState(page, research, 'running')
    await rowState(page, colour, 'waiting')
    await rowState(page, cleanup, 'waiting')
    await rowState(page, translate, 'failed')
    const rows = () => page.$$eval('[data-session-panel-child]', elements => elements.map(element => element.dataset.sessionPanelChild))
    assert.equal(await page.$(`[data-session-panel-child="${summary}"]`), null)
    assert.equal(await page.$eval('[data-session-panel-finished]', element => element.textContent), 'Finished (2)')
    await page.click('[data-session-panel-finished]')
    await page.waitForSelector(`[data-session-panel-child="${summary}"]`)
    const order = await rows()
    // Failed work stays with the active children; the finished grandchild is listed with the finished ones.
    assert.deepEqual(order.slice(0, 4).sort(), [research, colour, cleanup, translate].sort(), order.join(','))
    assert.deepEqual(order.slice(4).sort(), [summary, sources].sort(), order.join(','))
    // Each row carries the Sidebar's Detailed status line.
    await page.waitForFunction(id => document.querySelector(`[data-session-panel-child="${CSS.escape(id)}"] [data-session-panel-status]`)?.className.includes('text-fw-danger'), {}, translate)

    // Needs your answer: the children's question and approval, and a pointer to this Session's own.
    await page.waitForFunction(() => document.querySelectorAll('[data-session-panel] [data-question-dock] [data-dock-item]').length === 2, { timeout: 20_000 })
    await page.waitForSelector('[data-session-panel-own-requests]')
    assert.equal(await page.$eval('[data-session-panel-own-requests] span', element => element.textContent), '1 request in this session')
    await shot(page, 'wide-light')

    // "Show" expands this Session's own dock in its Chat.
    const coordDock = `.foxwarm-chat-root[data-chat-session-id="${coord}"] [data-question-dock]`
    await page.waitForSelector(coordDock)
    await page.evaluate(selector => { const dock = document.querySelector(selector); if (dock.dataset.questionDockExpanded === 'true') dock.querySelector('button[aria-expanded]').click() }, coordDock)
    await page.waitForFunction(selector => document.querySelector(selector)?.dataset.questionDockExpanded === 'false', {}, coordDock)
    await page.click('[data-session-panel-own-requests] button')
    await page.waitForFunction(selector => document.querySelector(selector)?.dataset.questionDockExpanded === 'true', {}, coordDock)

    // Answer the child's question and approve the other child's command from the panel.
    await page.click(`[data-session-panel] [data-dock-item="question"][data-dock-item-session="${colour}"]`)
    assert.match(await page.$eval('[data-session-panel] [data-dock-item-owner]', element => element.textContent), /Pick a colour/)
    await page.click('[data-session-panel] [data-question-dock] [data-question-option="Blue"]')
    await page.evaluate(() => [...document.querySelectorAll('[data-session-panel] [data-question-dock] button')].find(button => button.textContent === 'Submit')?.click())
    await said(colour, 'DONE-ask Blue')
    await page.waitForSelector('[data-session-panel] [data-question-dock] [data-approval-form]')
    await page.click('[data-session-panel] [data-question-dock] [data-approval-decision="approve"]')
    await said(cleanup, 'DONE-approve')
    await page.waitForFunction(() => !document.querySelector('[data-session-panel] [data-question-dock]'), { timeout: 20_000 })
    await rowState(page, colour, 'done')

    // A child row opens that Session, whose Chat has its own panel.
    await page.click(`[data-session-panel-child="${research}"]`)
    await page.waitForSelector(`[data-session-panel="${research}"]`)
    await page.waitForSelector(`[data-session-panel-child="${sources}"]`)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), other)
    await page.waitForSelector(`[data-session-panel="${other}"]`)
    assert.equal(await page.$eval('[data-session-panel-section="children"]', element => element.textContent.includes('No child sessions')), true)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
    await page.waitForSelector(`[data-session-panel="${coord}"]`)

    // The shortcut and the Session menu toggle it too.
    const shortcut = async () => { await page.keyboard.down('Control'); await page.keyboard.down('Alt'); await page.keyboard.press('KeyB'); await page.keyboard.up('Alt'); await page.keyboard.up('Control') }
    await shortcut()
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    await shortcut()
    await page.waitForSelector(PANEL)
    await page.click(`.foxwarm-chat-root[data-chat-session-id="${coord}"] button[aria-label="Open session options"]`)
    await page.waitForSelector('[data-session-menu-panel][aria-checked="true"]')
    await page.click('[data-session-menu-panel]')
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    await page.click(toggle(coord))
    await page.waitForSelector(PANEL)

    // It leaves with its Chat: Management has the whole width, its polling stops, and the
    // shortcut does nothing there. Back in the Chat it is open as before.
    const reads = []
    const onRead = request => { if (/\/(subtree|files|tasks)(\?|$)/.test(request.url())) reads.push(request.url()) }
    await page.evaluate(() => { location.hash = '#tab/manage:overview' })
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    await sleep(500)
    page.on('request', onRead)
    await shortcut()
    await sleep(11_000)
    page.off('request', onRead)
    assert.deepEqual(reads.filter(url => url.includes(coord)), [], 'a hidden panel reads nothing')
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('foxwarm_session_panel_v1')).open), true)
    await shot(page, 'manage-light')
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
    await page.waitForSelector(`[data-session-panel="${coord}"]`)

    // Ctrl+B collapses and expands the sidebar, also from the composer.
    const sidebarShortcut = async () => { await page.keyboard.down('Control'); await page.keyboard.press('KeyB'); await page.keyboard.up('Control') }
    const composer = `.foxwarm-chat-root[data-chat-session-id="${coord}"] .foxwarm-chat-composer-textarea`
    await page.focus(composer)
    assert.equal(await page.$eval(composer, element => element === document.activeElement), true)
    await sidebarShortcut()
    await page.waitForSelector('.foxwarm-sidebar-rail')
    await sidebarShortcut()
    await page.waitForSelector('[data-sidebar-brand]')
    // A held key acts once.
    await page.evaluate(() => { window.__repeats = 0; window.addEventListener('keydown', event => { if (event.repeat) window.__repeats++ }, true) })
    await page.keyboard.down('Control')
    for (let i = 0; i < 4; i++) await page.keyboard.down('KeyB')
    await page.keyboard.up('KeyB')
    await page.keyboard.up('Control')
    await page.waitForSelector('.foxwarm-sidebar-rail')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(await page.evaluate(() => window.__repeats), 3)
    assert.ok(await page.$('.foxwarm-sidebar-rail'), 'repeats toggle nothing')
    // The expanded sidebar mounts the creation menu again. With only the main Agent it asks the
    // server whether New session creates directly (no other runtime available) and opens the
    // dialog until the answer arrives. Choose the control that opens the dialog from that answer,
    // so the click doesn't race it.
    const setupStatus = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/setup/status'))
    await sidebarShortcut()
    await page.waitForSelector('[data-sidebar-brand]')
    const { capabilities } = await (await setupStatus).json()
    const direct = ![capabilities?.claudeCode, ...(capabilities?.acpRuntimes ?? [])].some(runtime => runtime?.available === true)
    // While a modal dialog is open the layout shortcuts do nothing, so the form keeps its draft:
    // right after it opens, before it moves focus into itself; with focus on one of its controls;
    // and after a click on its blank space, which moves focus to the body.
    const creation = await page.waitForSelector(`.foxwarm-sidebar-panel button[aria-label="${direct ? 'New session options' : 'New session'}"]`)
    await creation.click()
    await page.waitForSelector('form[role="dialog"]')
    const layoutKeys = async () => {
      await sidebarShortcut()
      await shortcut()
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.deepEqual(await page.evaluate(() => [!!document.querySelector('form[role="dialog"]'), !!document.querySelector('[data-sidebar-brand]'), !!document.querySelector('[data-session-panel]')]), [true, true, true])
    }
    await layoutKeys()
    await page.focus('form[role="dialog"] button[data-creation-agent]')
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('form[role="dialog"]')), true)
    await layoutKeys()
    await page.click('#creation-dialog-title')
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true)
    await layoutKeys()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('form[role="dialog"]'))

    // The separator resizes it from the keyboard; width and open state survive a reload.
    const width = () => page.$eval('[data-session-panel-frame]', element => Math.round(element.getBoundingClientRect().width))
    assert.equal(await width(), 340)
    await page.focus('[data-session-panel-resize]')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    await page.waitForFunction(() => Math.round(document.querySelector('[data-session-panel-frame]').getBoundingClientRect().width) === 372)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
    await page.waitForSelector(`[data-session-panel="${coord}"]`)
    assert.equal(await width(), 372)
    // Below the header, beside the conversation: the header spans both, the composer only the conversation.
    const boxes = () => page.evaluate(id => {
      const root = document.querySelector(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(id)}"]`)
      const box = selector => { const { left, right, top, bottom, width } = (selector ? root.querySelector(selector) : root).getBoundingClientRect(); return { left, right, top, bottom, width: Math.round(width) } }
      return { root: box(), header: box('[data-content-header-title]'), toggle: box('[data-session-panel-toggle]'), conversation: box('[data-chat-conversation]'), composer: box('.foxwarm-chat-composer'), panel: box('[data-session-panel-frame]') }
    }, coord)
    const layout = await boxes()
    assert.ok(layout.toggle.right > layout.panel.left && layout.toggle.bottom <= layout.panel.top, JSON.stringify(layout))
    assert.equal(layout.conversation.right, layout.panel.left)
    assert.equal(layout.composer.right, layout.conversation.right)
    assert.equal(layout.panel.right, layout.root.right)
    assert.equal(layout.panel.bottom, layout.root.bottom)

    // In a pane that can't give both their widths the panel narrows first, down to 280 px at 920;
    // the width the user set stays.
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('foxwarm_session_panel_v1')).width)
    const chrome = 1440 - layout.root.width
    const paneWidth = async size => {
      await page.setViewport({ width: size + chrome, height: 900 })
      await page.waitForFunction((id, size) => Math.round(document.querySelector(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(id)}"]`).getBoundingClientRect().width) === size, { timeout: 5000 }, coord, size)
      await sleep(100)
    }
    await paneWidth(960)
    let narrow = await boxes()
    assert.deepEqual([await frameMode(page), narrow.panel.width, narrow.conversation.width, await stored()], ['docked', 320, 640, 372])
    // A drag can't take the conversation's room, so it never changes the mode.
    async function drag(dx) {
      const handle = await page.$eval('[data-session-panel-resize]', element => { const rect = element.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } })
      await page.mouse.move(handle.x, handle.y)
      await page.mouse.down()
      for (let step = 1; step <= 10; step++) await page.mouse.move(handle.x + dx * step / 10, handle.y)
      await page.mouse.up()
      await sleep(100)
    }
    await drag(0)
    assert.equal(await stored(), 372, 'a press without a move keeps the width')
    await drag(-100)
    assert.deepEqual([await frameMode(page), await width()], ['docked', 320])
    await drag(20)
    assert.deepEqual([await width(), await stored()], [300, 300])
    await paneWidth(920)
    narrow = await boxes()
    assert.deepEqual([await frameMode(page), narrow.panel.width, narrow.conversation.width], ['docked', 280, 640])
    // One pixel less and it closes, leaving the preference; wide again, it is back.
    await paneWidth(919)
    assert.equal(await page.$(PANEL), null)
    await paneWidth(920)
    await page.waitForSelector('[data-session-panel-frame="docked"]')
    await page.setViewport({ width: 1440, height: 900 })

    // Split panes: each Chat has its own panel. Too narrow to dock, both start closed.
    await page.evaluate((left, right) => {
      const key = 'foxwarm_workbench_state_v4'
      const stored = JSON.parse(localStorage.getItem(key))
      const state = stored.state
      const chat = state.tabsById[`chat:${left}`]
      state.tabsById[`chat:${right}`] = { ...chat, id: `chat:${right}`, sessionId: right, title: right }
      state.root = { id: 'panel-split', kind: 'split', direction: 'row', sizes: [1, 1], children: [
        { id: 'panel-left', kind: 'pane', tabIds: [`chat:${left}`], activeTabId: `chat:${left}` },
        { id: 'panel-right', kind: 'pane', tabIds: [`chat:${right}`], activeTabId: `chat:${right}` },
      ] }
      state.focusedPaneId = 'panel-left'
      state.recentPaneIds = ['panel-left', 'panel-right']
      localStorage.setItem(key, JSON.stringify(stored))
    }, coord, research)
    await page.reload({ waitUntil: 'networkidle0' })
    const messagesOf = id => `[data-workbench-content-tab="chat:${id}"] .foxwarm-chat-messages`
    await page.waitForSelector(messagesOf(research))
    await page.waitForSelector(toggle(research))
    assert.equal(await page.$(PANEL), null)
    const panels = () => page.$$eval('[data-session-panel]', elements => elements.map(element => element.dataset.sessionPanel).sort())
    await page.click(toggle(coord))
    await page.waitForSelector(`[data-session-panel="${coord}"]`)
    await page.click(toggle(research))
    await page.waitForSelector(`[data-session-panel="${research}"]`)
    // Working in the other pane leaves this pane's floating panel open.
    assert.deepEqual(await panels(), [coord, research].sort())
    assert.deepEqual(await page.$$eval('[data-session-panel-frame]', frames => frames.map(frame => frame.dataset.sessionPanelFrame)), ['floating', 'floating'])
    await page.waitForSelector(`[data-session-panel="${coord}"] [data-session-panel-child]`)
    await page.waitForSelector(`[data-session-panel="${research}"] [data-session-panel-child="${sources}"]`)
    await shot(page, 'split-light')
    // The shortcut acts on the focused Chat's panel only.
    await shortcut()
    await page.waitForFunction(id => !document.querySelector(`[data-session-panel="${CSS.escape(id)}"]`), {}, research)
    assert.deepEqual(await panels(), [coord])
    // A request in each: answering from one panel answers that child, and "Show" opens this Chat's own dock.
    await send(sources, 'SP-TASK:ask Pick again')
    await page.click(toggle(research))
    // One request shows without tabs, under its Session's name.
    const askIn = id => `[data-session-panel="${id}"] [data-dock-item-owner][title="Collect sources"]`
    await page.waitForSelector(askIn(coord), { timeout: 20_000 })
    await page.waitForSelector(askIn(research), { timeout: 20_000 })
    const answer = `[data-session-panel="${research}"] [data-question-dock]`
    await page.click(`${answer} [data-question-option="Blue"]`)
    await page.evaluate(selector => [...document.querySelectorAll(`${selector} button`)].find(button => button.textContent === 'Submit').click(), answer)
    await said(sources, 'DONE-ask Blue')
    await page.waitForFunction((one, two) => !document.querySelector(one) && !document.querySelector(two), { timeout: 20_000 }, askIn(coord), askIn(research))
    assert.equal(await page.$eval(`[data-session-panel="${coord}"] [data-session-panel-own-requests] span`, element => element.textContent), '1 request in this session', 'this Session still waits for its own answer')
    // Wide enough, both dock.
    await page.setViewport({ width: 2560, height: 900 })
    await page.waitForFunction(() => document.querySelectorAll('[data-session-panel-frame="docked"]').length === 2)
    await shot(page, 'split-wide-light')
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    await page.click(messagesOf(coord))
    // The mouse's back and forward buttons over the other pane step through history without
    // activating that pane first, which would add its route and drop the forward entries.
    const hash = () => page.evaluate(() => decodeURIComponent(location.hash))
    assert.equal(await hash(), `#tab/chat:${coord}`)
    const right = await page.$eval(messagesOf(research), element => { const box = element.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 } })
    const sideButton = async button => { await page.mouse.move(right.x, right.y); await page.mouse.down({ button }); await page.mouse.up({ button }) }
    await sideButton('back')
    await page.waitForFunction(id => decodeURIComponent(location.hash) === `#tab/chat:${id}`, {}, research)
    await sideButton('forward')
    await page.waitForFunction(id => decodeURIComponent(location.hash) === `#tab/chat:${id}`, {}, coord)
    // One pane again.
    await page.evaluate(left => {
      const key = 'foxwarm_workbench_state_v4'
      const stored = JSON.parse(localStorage.getItem(key))
      stored.state.root = { id: 'panel-left', kind: 'pane', tabIds: [`chat:${left}`], activeTabId: `chat:${left}` }
      stored.state.tabsById = { [`chat:${left}`]: stored.state.tabsById[`chat:${left}`] }
      stored.state.focusedPaneId = 'panel-left'
      stored.state.recentPaneIds = ['panel-left']
      localStorage.setItem(key, JSON.stringify(stored))
    }, coord)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector(`[data-session-panel="${coord}"]`)
    if (shots) {
      await page.evaluate(() => localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'dark' })))
      await page.reload({ waitUntil: 'networkidle0' })
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
      await page.waitForSelector(`[data-session-panel="${coord}"]`)
      await page.waitForSelector(`[data-session-panel-child="${summary}"]`)
      await shot(page, 'wide-dark')
      await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
      await page.reload({ waitUntil: 'networkidle0' })
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
      await page.waitForSelector(`[data-session-panel="${coord}"]`)
      await page.waitForSelector(`[data-session-panel-child="${summary}"]`)
      await shot(page, 'wide-dark-zh')
      await page.evaluate(theme => { localStorage.removeItem('foxwarm_locale_v1'); localStorage.setItem('foxwarm_theme_selection_v3', theme) }, theme('light'))
      await page.reload({ waitUntil: 'networkidle0' })
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
      await page.waitForSelector(`[data-session-panel="${coord}"]`)
    }

    // A narrow pane: the panel starts closed, floats over the conversation below the header, and
    // closes on its button, Escape, or a press on the conversation.
    await page.setViewport({ width: 960, height: 760 })
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    await page.click(toggle(coord))
    await page.waitForFunction(() => document.querySelector('[data-session-panel-frame]')?.dataset.sessionPanelFrame === 'floating')
    await page.waitForSelector(`[data-session-panel-child="${summary}"]`)
    await shot(page, 'narrow-floating-light')
    const floating = await boxes()
    assert.equal(floating.conversation.width, floating.root.width, 'the conversation keeps its width')
    assert.ok(floating.toggle.bottom <= floating.panel.top && floating.panel.left - floating.root.left >= 48, JSON.stringify(floating))
    const topmost = await page.$eval('[data-session-panel-frame]', element => {
      const rect = element.getBoundingClientRect()
      return [80, rect.height - 60].every(y => element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + y)))
    })
    assert.equal(topmost, true, 'the floating panel paints above the conversation and its composer')
    await page.click(toggle(coord))
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    await page.click(toggle(coord))
    await page.waitForSelector(PANEL)
    await page.focus('[data-session-panel-resize]')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    assert.equal(await page.$eval(toggle(coord), button => button === document.activeElement), true)
    await page.click(toggle(coord))
    await page.waitForSelector(PANEL)
    await page.click(`.foxwarm-chat-root[data-chat-session-id="${coord}"] .foxwarm-chat-messages`, { offset: { x: 30, y: 200 } })
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    assert.equal(await page.$eval(toggle(coord), button => button.getAttribute('aria-pressed')), 'false')
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('foxwarm_session_panel_v1')).open), true, 'floating leaves the preference alone')

    // "Show" on this Session's own request uncovers its dock; a child row opens that Session.
    const ownDock = `.foxwarm-chat-root[data-chat-session-id="${coord}"] [data-question-dock]`
    await page.evaluate(selector => { const dock = document.querySelector(selector); if (dock.dataset.questionDockExpanded === 'true') dock.querySelector('button[aria-expanded]').click() }, ownDock)
    await page.waitForFunction(selector => document.querySelector(selector)?.dataset.questionDockExpanded === 'false', {}, ownDock)
    await page.click(toggle(coord))
    await page.waitForSelector('[data-session-panel-own-requests] button')
    await page.click('[data-session-panel-own-requests] button')
    await page.waitForFunction(selector => !document.querySelector('[data-session-panel]') && document.querySelector(selector)?.dataset.questionDockExpanded === 'true', {}, ownDock)
    assert.ok(await page.$eval(ownDock, dock => { const rect = dock.getBoundingClientRect(); return dock.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + 12)) }), 'the dock is in view')
    await page.click(toggle(coord))
    await page.waitForSelector(`[data-session-panel-child="${research}"]`)
    await page.click(`[data-session-panel-child="${research}"]`)
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))
    await page.waitForFunction(id => decodeURIComponent(location.hash) === `#tab/chat:${id}`, {}, research)

    provider.release()
    assert.deepEqual(provider.failures, [])
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

test('the Session panel lists the Session\'s Tasks and the files it changed or sent', async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('session-panel-files')
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const said = async (id, text) => until(async () => (await fixture.api('GET', route(id) + '/history')).body.messages?.some(row => row.parts?.some(part => typeof part.text === 'string' && part.text.includes(text))), id + ' says ' + text, 20_000)
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-panel-provider\n    models: [wire]\n`)
    await fixture.start()
    const create = async (id, name, parentSessionId) => {
      const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
      assert.equal(created.status, 200, JSON.stringify(created.body))
      assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name })).status, 200)
      return created.body.sessionId
    }
    const work = await create('report', 'Write the report')
    const helper = await create('report-sources', 'Collect report sources', work)
    assert.equal((await fixture.api('POST', route(helper) + '/message', { text: 'SP-TASK:child-files Collect' })).status, 202)
    await said(helper, 'DONE-child-files')
    // A Task the user created and handed to this Session, and an unrelated one.
    const publish = await fixture.api('POST', '/api/tasks', { title: 'Publish the report' })
    assert.equal(publish.status, 201, JSON.stringify(publish.body))
    const assigned = await fixture.api('POST', `/api/tasks/${publish.body.task.id}/assign`, { ownerSessionId: work })
    assert.ok(assigned.status < 300, JSON.stringify(assigned.body))
    assert.equal((await fixture.api('POST', '/api/tasks', { title: 'Someone else\'s task' })).status, 201)

    // The panel is open, and has read the Session's empty Files, before the turn starts.
    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), work)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${work}"]`)
    await page.click(toggle(work))
    await page.waitForSelector(`[data-session-panel="${work}"]`)
    await page.waitForFunction(() => document.querySelector('[data-session-panel-section="files"]')?.textContent.includes('No files changed or sent'), { timeout: 20_000 })
    await page.waitForFunction(() => document.querySelectorAll('[data-session-panel-task]').length === 1, { timeout: 20_000 })

    // The turn writes, then edits and sends, and creates a Task. Files follows each round while
    // the turn is still running; Tasks reads again when it ends, without a reload or the
    // minute-long refresh.
    assert.equal((await fixture.api('POST', route(work) + '/message', { text: 'SP-TASK:files Write' })).status, 202)
    await page.waitForFunction(() => document.querySelector('[data-session-panel-files="changed"]')?.textContent.includes('1 edit'), { timeout: 20_000 })
    await sleep(4_000)
    provider.open('files-edit')
    await page.waitForSelector('[data-session-panel-files="sent"]', { timeout: 8_000 })
    await page.waitForFunction(() => document.querySelector('[data-session-panel-files="changed"]')?.textContent.includes('2 edits'), { timeout: 8_000 })
    assert.equal(await page.$$eval('[data-session-panel-task]', rows => rows.length), 1)
    provider.open('files-reply')
    await said(work, 'DONE-files')

    // Tasks: the one this Session created and the one it owns, each with its owner line.
    await page.waitForFunction(() => document.querySelectorAll('[data-session-panel-task]').length === 2, { timeout: 8_000 })
    const tasks = await page.$$eval('[data-session-panel-task]', rows => rows.map(row => row.textContent))
    assert.ok(tasks.some(text => text.includes('Review the draft') && text.includes('Unassigned')), tasks.join(' | '))
    assert.ok(tasks.some(text => text.includes('Publish the report') && text.includes('Owned by this session')), tasks.join(' | '))
    assert.match(await page.$eval('[data-session-panel-section="tasks"] button', button => button.textContent), /2$/)

    // Files: the changed file with both edits, the memory file in its own group, the sent file.
    const fileRows = group => page.$$eval(`[data-session-panel-files="${group}"] [data-session-panel-file]`, rows => rows.map(row => row.textContent))
    await page.waitForSelector('[data-session-panel-files="sent"]', { timeout: 20_000 })
    const changed = await fileRows('changed')
    assert.equal(changed.length, 1, changed.join(' | '))
    assert.match(changed[0], /^drafts\/report\.md.*2 edits$/)
    assert.match((await fileRows('memory'))[0], /^notes\/report-plan\.md.*1 edit$/)
    assert.match((await fileRows('sent'))[0], /^report\.md.*Sent once$/)
    await shot(page, 'files-light')

    // Including child Sessions adds the child's file, named by the Session that changed it.
    await page.click('[data-session-panel-files-tree]')
    await page.waitForFunction(() => document.querySelectorAll('[data-session-panel-files="changed"] [data-session-panel-file]').length === 2, { timeout: 20_000 })
    assert.ok((await fileRows('changed')).some(text => text.startsWith('drafts/sources.md') && text.includes('Collect report sources')), (await fileRows('changed')).join(' | '))
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('foxwarm_session_panel_v1')).filesTree), true)

    // A file row opens the file-link menu, as file links in the timeline do.
    await page.click('[data-session-panel-files="changed"] [data-session-panel-file] a')
    await page.waitForSelector('[role="menu"]')
    const items = await page.$$eval('[role="menu"] [role="menuitem"]', elements => elements.map(element => element.textContent))
    assert.ok(items.some(text => text.includes('Open in Code')) && items.some(text => text.includes('Copy path')), items.join(' | '))
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

    // A Task row opens it in Tasks.
    await page.click(`[data-session-panel-task="${publish.body.task.id}"]`)
    await page.waitForFunction(() => document.querySelector('[data-task-details]')?.textContent.includes('Publish the report'), { timeout: 20_000 })

    if (shots) {
      await page.evaluate(theme => { localStorage.setItem('foxwarm_theme_selection_v3', theme); localStorage.setItem('foxwarm_locale_v1', 'zh-CN') }, theme('dark'))
      await page.reload({ waitUntil: 'networkidle0' })
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), work)
      await page.waitForSelector('[data-session-panel-files="sent"]', { timeout: 20_000 })
      await shot(page, 'files-dark-zh')
    }
    assert.deepEqual(provider.failures, [])
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

test('the Session panel shows a few items per list and pages finished child sessions from the server', async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('session-panel-caps')
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const said = async (id, text) => until(async () => (await fixture.api('GET', route(id) + '/history')).body.messages?.some(row => row.parts?.some(part => typeof part.text === 'string' && part.text.includes(text))), id + ' says ' + text, 20_000)
  async function session(id, name, parentSessionId) {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name })).status, 200)
    return created.body.sessionId
  }
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-panel-provider\n    models: [wire]\n`)
    await fixture.start()
    const coord = await session('caps', 'Busy coordinator')
    // More children than the subtree read's first window (50): 50 finished ones, then 7 that
    // ask a question, so the active ones are the newest.
    for (let index = 0; index < 50; index++) await session(`finished-${index}`, `Finished ${String(index).padStart(2, '0')}`, coord)
    const askers = []
    for (let index = 0; index < 7; index++) askers.push(await session(`asker-${index}`, `Asker ${index}`, coord))
    for (const id of askers) assert.equal((await fixture.api('POST', route(id) + '/message', { text: 'SP-TASK:ask Pick the report colour' })).status, 202)
    for (let index = 0; index < 8; index++) {
      const created = await fixture.api('POST', '/api/tasks', { title: `Task ${index}` })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      assert.ok((await fixture.api('POST', `/api/tasks/${created.body.task.id}/assign`, { ownerSessionId: coord })).status < 300)
    }
    assert.equal((await fixture.api('POST', route(coord) + '/message', { text: 'SP-TASK:many-files Take notes' })).status, 202)
    await said(coord, 'DONE-many-files')
    for (const id of askers) await until(async () => ((await fixture.api('GET', route(id) + '/questions')).body.questions || []).some(question => question.status === 'open'), id + ' asks', 20_000)

    const page = await fixture.openApp()
    // Tall enough for every section in the screenshots.
    await page.setViewport({ width: 1440, height: 1600 })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${coord}"]`)
    await page.click(toggle(coord))
    await page.waitForSelector(`[data-session-panel="${coord}"]`)
    const count = (selector, expected) => page.waitForFunction((selector, expected) => document.querySelectorAll(selector).length === expected, { timeout: 20_000 }, selector, expected)
    const text = selector => page.$eval(selector, element => element.textContent.trim())
    const header = id => page.$eval(`[data-session-panel-section="${id}"] [aria-expanded]`, element => element.textContent.trim())
    const ACTIVE = '[data-session-panel-section="children"] ul:not([data-session-panel-finished-list]) [data-session-panel-child]'
    const FINISHED = '[data-session-panel-finished-list] [data-session-panel-child]'

    // Every list starts with at most five items and one control below them.
    await count(ACTIVE, 5)
    await page.waitForFunction(() => document.querySelector('[data-session-panel-finished]')?.textContent.includes('50'), { timeout: 20_000 })
    assert.equal(await header('children'), 'Child sessions57')
    assert.equal(await text('[data-session-panel-more="children-active"]'), 'Show all (7)')
    assert.equal(await text('[data-session-panel-finished]'), 'Finished (50)')
    assert.equal(await page.$(FINISHED), null)
    await count('[data-session-panel-task]', 5)
    assert.equal(await header('tasks'), 'Tasks8')
    assert.equal(await text('[data-session-panel-more="tasks"]'), 'Show more')
    await count('[data-session-panel-files="changed"] [data-session-panel-file]', 5)
    assert.equal(await header('files'), 'Files7')
    assert.equal(await text('[data-session-panel-more="files-changed"]'), 'Show all (7)')
    const dock = '[data-session-panel-section="requests"] [data-question-dock]'
    await page.waitForSelector(dock)
    if (await page.$eval(dock, element => element.dataset.questionDockExpanded) !== 'true') await page.click(`${dock} > button`)
    await count(`${dock} [role="tab"]`, 5)
    assert.equal(await text(`${dock} [data-dock-show-all]`), 'Show all (7)')
    // The whole question card, Submit included, is in the panel's own scroll content: the dock
    // body keeps its natural height instead of becoming a nested scroll box.
    const card = await page.evaluate(selector => {
      const body = document.querySelector('[data-session-panel-body]')
      const dockBody = document.querySelector(`${selector} [data-question-dock-body]`)
      const submit = [...dockBody.querySelectorAll('button')].find(button => button.textContent.trim() === 'Submit')
      const scrollers = []
      for (let element = submit.parentElement; element && element !== body; element = element.parentElement) {
        const overflow = getComputedStyle(element).overflowY
        if ((overflow === 'auto' || overflow === 'scroll') && element.scrollHeight > element.clientHeight + 1) scrollers.push(element.className)
      }
      submit.scrollIntoView({ block: 'nearest' })
      const rect = submit.getBoundingClientRect(), dockRect = dockBody.getBoundingClientRect(), bodyRect = body.getBoundingClientRect()
      const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)
      return {
        scrollers,
        dockOverflow: getComputedStyle(dockBody).overflowY,
        dockFits: dockBody.scrollHeight <= dockBody.clientHeight + 1,
        submitVisible: !!hit && submit.contains(hit),
        cardInBody: dockRect.bottom <= bodyRect.top + body.scrollHeight - body.scrollTop + 1,
        padding: getComputedStyle(dockBody).paddingBottom,
      }
    }, dock)
    assert.deepEqual(card, { scrollers: [], dockOverflow: 'visible', dockFits: true, submitVisible: true, cardInBody: true, padding: '12px' })
    if (shots) {
      await page.setViewport({ width: 1440, height: 900 })
      await page.$eval(`${dock} [data-question-dock-body]`, element => element.scrollIntoView({ block: 'end' }))
      await shot(page, 'dock-card-in-panel')
      await page.setViewport({ width: 1440, height: 1600 })
    }
    await page.$eval('[data-session-panel-body]', body => { body.scrollTop = 0 })
    await shot(page, 'caps-default')

    // Each control expands its own list only.
    await page.click('[data-session-panel-more="children-active"]')
    await count(ACTIVE, 7)
    assert.equal(await page.$('[data-session-panel-more="children-active"]'), null)
    await count('[data-session-panel-task]', 5)
    await page.click(`${dock} [data-dock-show-all]`)
    await count(`${dock} [role="tab"]`, 7)
    await page.click('[data-session-panel-more="files-changed"]')
    await count('[data-session-panel-files="changed"] [data-session-panel-file]', 7)
    await page.click('[data-session-panel-more="tasks"]')
    await count('[data-session-panel-task]', 8)
    assert.equal(await page.$('[data-session-panel-more="tasks"]'), null)

    // Finished children: the newest five, then steps that read the server's later windows
    // until all 50 are listed.
    await page.click('[data-session-panel-finished]')
    await count(FINISHED, 5)
    assert.equal(await page.$$eval(FINISHED, rows => rows[0].textContent.includes('Finished 49')), true)
    assert.equal(await text('[data-session-panel-more="children-finished"]'), 'Show more')
    await page.click('[data-session-panel-more="children-finished"]')
    await count(FINISHED, 25)
    // The next step needs the second window. A failed read of it changes nothing and keeps the
    // control to try again.
    await page.setRequestInterception(true)
    let failed = 0
    const failWindows = request => {
      if (request.url().includes('/subtree?offset=')) { failed += 1; void request.abort() } else void request.continue()
    }
    page.on('request', failWindows)
    await page.click('[data-session-panel-more="children-finished"]')
    await until(async () => failed > 0 && !(await page.$('[data-session-panel-more="children-finished"][aria-busy]')), 'failed window read')
    await count(FINISHED, 25)
    assert.equal(await text('[data-session-panel-more="children-finished"]'), 'Show more')
    page.off('request', failWindows)
    await page.setRequestInterception(false)
    await page.click('[data-session-panel-more="children-finished"]')
    await count(FINISHED, 45)
    // Both windows are read: the rest shows at once, and "Show all" keeps showing all.
    assert.equal(await text('[data-session-panel-more="children-finished"]'), 'Show all (50)')
    await page.click('[data-session-panel-more="children-finished"]')
    await count(FINISHED, 50)
    assert.equal(await page.$('[data-session-panel-more="children-finished"]'), null)
    const names = await page.$$eval(FINISHED, rows => rows.map(row => row.querySelector('.truncate').textContent))
    assert.equal(new Set(names).size, 50)
    assert.ok(names.includes('Finished 00'), 'the oldest child, outside the first window, is reachable')
    // A new child shifts the first window by one: the later window is read again, so the row
    // that crossed the boundary stays listed.
    await session('finished-new', 'Finished new', coord)
    await page.waitForFunction(() => document.querySelector('[data-session-panel-finished]')?.textContent === 'Finished (51)', { timeout: 30_000 })
    await count(FINISHED, 51)
    // The child can be listed before its name arrives: creating and naming it are two requests,
    // and on a slow runner the panel may read the subtree between them. The name follows with the
    // child's own list delta once the panel watches it.
    await page.waitForFunction(selector => [...document.querySelectorAll(selector)].some(row => row.querySelector('.truncate')?.textContent === 'Finished new'), { timeout: 20_000 }, FINISHED)
    const after = await page.$$eval(FINISHED, rows => rows.map(row => row.querySelector('.truncate').textContent))
    assert.equal(new Set(after).size, 51)
    assert.ok(after.includes('Finished 00') && after.includes('Finished 07') && after.includes('Finished new'), after.join(','))
    assert.equal(await page.$('[data-session-panel-more="children-finished"]'), null)
    await shot(page, 'caps-expanded')
    await page.click('[data-session-panel-finished]')
    await page.waitForFunction(() => !document.querySelector('[data-session-panel-finished-list]'))
    if (shots) {
      await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
      await page.reload({ waitUntil: 'networkidle0' })
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), coord)
      await page.waitForSelector('[data-session-panel-more="children-active"]')
      await page.waitForSelector('[data-session-panel-more="files-changed"]')
      await shot(page, 'caps-default-zh')
      await page.click('[data-session-panel-finished]')
      await count(FINISHED, 5)
      await shot(page, 'caps-finished-zh')
    }
    provider.release()
    assert.deepEqual(provider.failures, [])
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

// Window-frame providers, simulated as the frame unit does: a Desktop host's window.foxwarmFrame with
// a recording host channel, and the PWA overlay through a stubbed display-mode query and inset
// variables (headless Chromium emulates neither). Caption zones as measured at 100 %.
const FRAME_PROVIDERS = {
  none: null,
  windows: { host: { platform: 'windows', left: 0, right: 144, top: 48 } },
  macos: { host: { platform: 'macos', left: 78, right: 0, top: 38 } },
  overlay: { overlay: { left: 0, right: 186, top: 33 } },
}
const FRAME_PROVIDER_KEY = 'foxwarm_e2e_window_frame'

function simulateFrameProvider(key) {
  const raw = localStorage.getItem(key)
  const provider = raw ? JSON.parse(raw) : null
  window.__frameMessages = []
  if (provider?.host) {
    window.chrome = { webview: { postMessage: message => window.__frameMessages.push(JSON.parse(JSON.stringify(message))) } }
    window.foxwarmFrame = provider.host
  }
  if (provider?.overlay) {
    const query = { matches: true, media: '(display-mode: window-controls-overlay)', addEventListener() {}, removeEventListener() {} }
    const native = window.matchMedia.bind(window)
    window.matchMedia = media => media.includes('window-controls-overlay') ? query : native(media)
    const { left, right, top } = provider.overlay
    const css = `html[data-foxwarm-frame="overlay"]{--foxwarm-frame-left:${left}px;--foxwarm-frame-right:${right}px;--foxwarm-frame-top:${top}px}`
    document.addEventListener('DOMContentLoaded', () => { const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style) })
  }
}

/** The panel, the pane cards, the tab strips, the control zones, the visible controls and the last reported drag rectangles. */
function framedPanel(page) {
  return page.evaluate(() => {
    const box = element => { if (!element) return null; const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
    const root = document.documentElement, style = getComputedStyle(root)
    const inset = name => parseFloat(style.getPropertyValue(name)) || 0
    const frame = document.querySelector('[data-session-panel-frame]')
    const panel = document.querySelector('[data-session-panel]')
    const interactive = []
    for (const element of document.querySelectorAll('button, a[href], input, select, textarea, [role="tab"], [role="button"], [role="separator"], [data-tab-id], [tabindex]:not([tabindex="-1"])')) {
      const r = element.getBoundingClientRect()
      if (r.width < 1 || r.height < 1) continue
      const x = Math.min(Math.max((r.left + r.right) / 2, 0), innerWidth - 1), y = Math.min(Math.max((r.top + r.bottom) / 2, 0), innerHeight - 1)
      const hit = document.elementFromPoint(x, y)
      if (hit && (hit === element || element.contains(hit))) interactive.push({ name: (element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent || element.tagName).trim().slice(0, 40), inPanel: frame.contains(element), ...box(element) })
    }
    const messages = window.__frameMessages.filter(message => message.type === 'frame-regions')
    return {
      frame: root.dataset.foxwarmFrame ?? null,
      width: root.clientWidth,
      zones: { left: inset('--foxwarm-frame-left'), right: inset('--foxwarm-frame-right'), top: inset('--foxwarm-frame-top') },
      mode: frame.dataset.sessionPanelFrame,
      panel: box(panel),
      cards: [...document.querySelectorAll('.foxwarm-workbench-pane-body')].map(box),
      strips: [...document.querySelectorAll('[data-frame-row="inline"]')].map(row => ({ box: box(row), inBand: row.hasAttribute('data-frame-in-band'), padRight: parseFloat(row.style.getPropertyValue('--foxwarm-frame-pad-right')) || 0 })),
      status: box(document.querySelector('[data-workbench-status-bar]')),
      interactive,
      regions: messages.at(-1)?.regions ?? null,
    }
  })
}

/**
 * The window-drag region Chromium builds from app-region under the PWA overlay, composed from the
 * page's computed values (headless Chromium reports none): every visible box in document order, drag
 * added and no-drag subtracted, the last box containing a point deciding; app-region inherits.
 */
function chromiumDragRegion(page) {
  return page.evaluate(() => {
    const subtract = (base, hole) => {
      const x1 = Math.max(base.x, hole.x), y1 = Math.max(base.y, hole.y)
      const x2 = Math.min(base.x + base.w, hole.x + hole.w), y2 = Math.min(base.y + base.h, hole.y + hole.h)
      if (x1 >= x2 || y1 >= y2) return [base]
      const out = []
      if (y1 > base.y) out.push({ x: base.x, y: base.y, w: base.w, h: y1 - base.y })
      if (y2 < base.y + base.h) out.push({ x: base.x, y: y2, w: base.w, h: base.y + base.h - y2 })
      if (x1 > base.x) out.push({ x: base.x, y: y1, w: x1 - base.x, h: y2 - y1 })
      if (x2 < base.x + base.w) out.push({ x: x2, y: y1, w: base.x + base.w - x2, h: y2 - y1 })
      return out
    }
    const replaced = 'img, svg, video, canvas, iframe, embed, object, input, select, textarea, button'
    const mode = new Map([[document.documentElement.parentNode, 'none']])
    const boxes = []
    for (const element of document.querySelectorAll('*')) {
      const style = getComputedStyle(element)
      const own = style.appRegion || style.webkitAppRegion || 'none'
      const value = own !== 'none' ? own : mode.get(element.parentNode) ?? 'none'
      mode.set(element, value)
      if (value === 'none' || style.visibility !== 'visible' || element.parentElement?.closest('svg')) continue
      if (style.display === 'contents' || (style.display === 'inline' && !element.matches(replaced))) continue
      const r = element.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      boxes.push({ drag: value === 'drag', x: r.left, y: r.top, w: r.width, h: r.height })
    }
    let region = []
    for (const box of boxes) {
      region = region.flatMap(part => subtract(part, box))
      if (box.drag) region.push({ x: box.x, y: box.y, w: box.w, h: box.h })
    }
    return region.filter(part => part.w > 0 && part.h > 0).map(part => [part.x, part.y, part.w, part.h])
  })
}

/**
 * A screenshot with the simulated window controls drawn in (headless Chromium paints none) and
 * the drag rectangles outlined, then removed again.
 */
async function frameShot(page, name, info, drag) {
  if (!shots) return
  await page.mouse.move(5, 5)
  await page.evaluate((info, drag) => {
    const layer = document.createElement('div')
    layer.id = 'frame-shot-annotations'
    layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none'
    const add = (x, y, w, h, css, text = '') => { const element = document.createElement('div'); element.textContent = text; element.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;box-sizing:border-box;${css}`; layer.append(element) }
    for (const [x, y, w, h] of drag || []) add(x, y, w, h, 'background:rgba(34,197,94,.18);outline:1px dashed rgba(22,163,74,.9);outline-offset:-1px')
    const { left, right, top } = info.zones
    const control = 'display:flex;align-items:center;justify-content:center;font:14px sans-serif;color:#fff;background:rgba(30,41,59,.82)'
    if (right) ['—', '☐', '✕'].forEach((glyph, index) => add(info.width - right + index * right / 3, 0, right / 3, top, control, glyph))
    if (left) [['#ff5f57', 20], ['#febc2e', 40], ['#28c840', 60]].forEach(([color, x]) => add(x - 6, top / 2 - 6, 12, 12, `border-radius:50%;background:${color}`))
    document.body.append(layer)
  }, info, drag)
  await sleep(200)
  await mkdir(shots, { recursive: true })
  await page.screenshot({ path: join(shots, name + '.png') })
  await page.evaluate(() => document.getElementById('frame-shot-annotations')?.remove())
}

const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)))))
const covers = ([x, y, w, h], r) => Math.min(x + w, r.right) - Math.max(x, r.left) >= 1 && Math.min(y + h, r.bottom) - Math.max(y, r.top) >= 1
const inRegion = (regions, x, y) => regions.some(([rx, ry, w, h]) => x >= rx && x < rx + w && y >= ry && y < ry + h)
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= 1, `${label}: ${actual} against ${expected}`)

test('the Session panel stays inside its pane under the custom window frame on Windows, macOS and the PWA overlay', async () => {
  const fixture = await createHostFixture('session-panel-frame')
  try {
    // No turn runs; a configured model keeps the app out of first-run setup.
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-panel-provider\n    models: [wire]\n')
    await fixture.start()
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'framed' })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const work = created.body.sessionId
    assert.equal((await fixture.api('POST', `/api/sessions/${encodeURIComponent(work)}/name`, { name: 'Release coordinator' })).status, 200)
    const child = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'framed-child', parentSessionId: work })).body.sessionId
    assert.ok(child)

    const page = await fixture.openApp()
    await page.evaluateOnNewDocument(simulateFrameProvider, FRAME_PROVIDER_KEY)
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))
    await page.evaluate(() => localStorage.setItem('foxwarm_session_panel_v1', JSON.stringify({ open: true, width: 340 })))
    const results = []
    for (const [name, provider] of Object.entries(FRAME_PROVIDERS)) {
      await page.evaluate((key, value) => value ? localStorage.setItem(key, JSON.stringify(value)) : localStorage.removeItem(key), FRAME_PROVIDER_KEY, provider)
      for (const [size, viewport, expected] of [['wide', { width: 1440, height: 900 }, 'docked'], ['narrow', { width: 1000, height: 760 }, 'floating']]) {
        await page.setViewport(viewport)
        await page.reload({ waitUntil: 'networkidle0' })
        await page.evaluate(id => window.foxwarmTest.switchToSession(id), work)
        await page.waitForSelector(toggle(work))
        if (expected === 'floating') await page.click(toggle(work))
        await page.waitForSelector(`[data-session-panel="${work}"]`)
        await page.waitForFunction(() => !/Loading/.test(document.querySelector('[data-session-panel-body]')?.textContent ?? 'Loading'))
        if (provider?.host) await page.waitForFunction(() => window.__frameMessages.some(message => message.type === 'frame-regions'))
        await settle(page)
        const info = await framedPanel(page), region = provider?.overlay ? await chromiumDragRegion(page) : null
        await frameShot(page, `frame-${name}-${size}`, info, provider?.host ? info.regions : region)
        results.push({ label: `${name} ${size}`, provider, expected, info, region })
      }
    }

    for (const { label, provider, expected, info, region } of results) {
      assert.equal(info.mode, expected, `${label}: panel mode`)
      const card = info.cards.reduce((right, box) => box.right > right.right ? box : right)
      near(info.panel.right, card.right, `${label}: the panel ends at its pane's right edge`)
      near(info.panel.bottom, card.bottom, `${label}: the panel ends at its pane's bottom`)
      if (!provider) { assert.equal(info.frame, null); continue }
      assert.equal(info.frame, provider.host?.platform ?? 'overlay', label)
      const strip = info.strips.reduce((right, row) => row.box.right > right.box.right ? row : right)
      // Never under the window controls.
      const zones = [
        { left: 0, top: 0, right: info.zones.left, bottom: info.zones.top },
        { left: info.width - info.zones.right, top: 0, right: info.width, bottom: info.zones.top },
      ].filter(zone => zone.right > zone.left && zone.bottom > zone.top)
      assert.ok(zones.length > 0, label)
      for (const zone of zones) {
        // The cards' top border is the title row's last pixel row, which may be the controls' last.
        assert.ok(!covers([info.panel.left, info.panel.top, info.panel.right - info.panel.left, info.panel.bottom - info.panel.top], { ...zone, bottom: zone.bottom - 1 }), `${label}: the panel is under the window controls`)
        for (const control of info.interactive) assert.ok(!covers([control.left, control.top, control.right - control.left, control.bottom - control.top], zone), `${label}: "${control.name}" is under the window controls`)
      }
      // Drag rectangles: the host's report, or the overlay's app-region boxes. Neither reaches
      // into a control or the panel.
      const drag = provider.host ? info.regions : region
      assert.ok(drag?.length > 0, `${label}: drag rectangles`)
      for (const part of drag) {
        assert.ok(!covers(part, info.panel), `${label}: drag rectangle ${part} covers the panel`)
        for (const control of info.interactive) assert.ok(!covers(part, control), `${label}: drag rectangle ${part} covers "${control.name}"`)
      }
      assert.ok(info.interactive.some(control => control.inPanel), `${label}: the panel's controls are visible`)
      if (info.zones.right) {
        // Docked or floating, the panel leaves the title row alone: the strip clears the controls.
        assert.ok(strip.inBand && strip.padRight > info.zones.right, `${label}: the strip reserves the controls (${strip.padRight})`)
        assert.ok(inRegion(drag, info.width - info.zones.right - 20, 4), `${label}: the gap beside the controls drags`)
      }
    }
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
