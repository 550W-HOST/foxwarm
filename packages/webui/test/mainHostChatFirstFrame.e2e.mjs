// The first painted frame of a Chat on a real Main: a Chat that mounts before its workbench host
// has a size still lays out for its own width before it paints. Every frame is sampled after the
// page's own ResizeObservers and before paint; the usage badges, the model and Node pickers and
// the overview column must be where they settle from the first frame that shows the conversation.
// Covers a reload, a Session opened in a pane, switching open tabs and a split, in all three
// Timeline views, plus panes and phones that are really narrow.
// The sampled frames go to FOXWARM_SCREENSHOT_DIR when it is set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const evidence = screenshotDir(import.meta.url)
const VIEWS = ['conversation', 'grouped', 'detailed']
const SESSIONS = ['frame-one', 'frame-two', 'frame-three']
const TURNS = 3
const STATE_KEY = 'foxwarm_workbench_state_v4'

function mockProvider() {
  const failures = []
  const server = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk
      const history = responsesHistory(JSON.parse(raw))
      const outputs = history.filter(item => item.type === 'function_call_output').length
      const turns = history.filter(item => item.role === 'user' && JSON.stringify(item.content).includes('CHECK-')).length
      const output = outputs < turns * 2
        ? [
            { type: 'reasoning', id: `rs-${outputs}`, summary: [{ type: 'summary_text', text: `REASON-${turns}: list the files, then read the log.` }] },
            functionCall(`call-${outputs}`, 'read', { filePath: '.' }), functionCall(`call-${outputs + 1}`, 'read', { filePath: '.' }),
          ]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `REPLY-${turns}: both checks passed.` }] }]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: `frame-${turns}-${outputs}`, output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
    } catch (error) { failures.push(String(error.stack || error)); response.writeHead(500); response.end() }
  })
  return {
    failures,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}` },
    stop: () => new Promise(done => server.close(done)),
  }
}

// Runs in the page from its first script. An observer created in an animation frame reports in
// that same frame, after the observers the page already has and before the frame is painted.
function recordFrames() {
  const frames = []
  window.__frames = frames
  window.__clearFrames = () => { frames.length = 0; last = '' }
  let index = 0, last = ''
  const sample = () => {
    const chats = {}
    for (const host of document.querySelectorAll('[data-workbench-content-tab^="chat:"]')) {
      if (host.style.visibility !== 'visible') continue
      const rows = host.querySelectorAll('[data-chat-timeline="committed"] [data-chat-message-anchor-key]').length
      if (!rows) continue
      const control = selector => {
        const element = host.querySelector(selector)
        return element ? `${element.textContent.trim()} ${Math.round(element.getBoundingClientRect().width)}px` : null
      }
      const scroller = host.querySelector('[data-chat-timeline="committed"]').closest('.overflow-y-auto')
      chats[host.dataset.workbenchContentTab.slice(5)] = {
        width: Math.round(host.querySelector('[data-chat-conversation]').getBoundingClientRect().width),
        badges: [...host.querySelectorAll('[data-chat-timeline="committed"] [data-usage-badge]')].map(badge =>
          badge.closest('[data-usage-badge-anchor]') ? 'below' : 'header').join(' '),
        model: control('.foxwarm-model-selector-root > button'),
        node: control('.foxwarm-node-picker-trigger'),
        overview: !!host.querySelector('.foxwarm-context-scrollbar-shell, .foxwarm-turn-rail'),
        fromEnd: scroller ? Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) : null,
      }
    }
    const seen = JSON.stringify(chats)
    if (seen !== last) { last = seen; frames.push({ frame: index, at: Math.round(performance.now()), chats }) }
  }
  const tick = () => {
    index++
    if (document.documentElement) {
      const observer = new ResizeObserver(() => { observer.disconnect(); sample() })
      observer.observe(document.documentElement)
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

test('a Chat is laid out for its own width from its first painted frame', async () => {
  const provider = mockProvider()
  const fixture = await createHostFixture('chat-first-frame', { onPage: page => page.evaluateOnNewDocument(recordFrames) })
  const log = {}
  try {
    await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: await provider.start(), models: ['wire'] } } }))
    await fixture.start()
    for (const sessionId of SESSIONS) {
      assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId })).status, 200)
      for (let turn = 1; turn <= TURNS; turn++) {
        assert.equal((await fixture.api('POST', `/api/sessions/${sessionId}/message`, { text: `CHECK-${turn}` })).status, 202)
        await until(async () => JSON.stringify((await fixture.api('GET', `/api/sessions/${sessionId}/history`)).body).includes(`REPLY-${turn}:`), `${sessionId} turn ${turn}`)
      }
    }
    assert.deepEqual(provider.failures, [])

    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 900 })
    const open = id => page.evaluate(sessionId => window.foxwarmTest.switchToSession(sessionId), id)
    // Frames until nothing changed for a while, and the ones that show `ids`.
    const settle = async (label, ids) => {
      await page.waitForFunction(ids => { const chats = window.__frames.at(-1)?.chats; return chats && ids.every(id => chats[id]) }, {}, ids)
      let count = -1
      await until(async () => { const next = await page.evaluate(() => window.__frames.length); const still = next === count; count = next; if (!still) await sleep(400); return still }, `${label} settles`)
      return log[label] = await page.evaluate(() => window.__frames)
    }
    const jumps = []
    const check = (label, frames, ids, { overview, badges }) => {
      assert.equal(frames.some(frame => ids.some(id => frame.chats[id])), true, label)
      for (const id of ids) {
        const shown = frames.filter(frame => frame.chats[id]).map(frame => frame.chats[id])
        const final = shown.at(-1)
        if (overview !== undefined) assert.equal(final.overview, overview, `${label} ${id} overview`)
        if (badges) assert.match(final.badges, badges, `${label} ${id} badges`)
        // The overview is left out: it waits for the complete history or the turn index.
        for (const key of ['badges', 'model', 'node']) {
          const values = [...new Set(shown.map(chat => chat[key]))]
          if (values.length > 1) jumps.push(`${label} ${id} ${key}: ${values.join(' -> ')}`)
        }
      }
    }
    const reload = async () => { await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page) }

    for (const view of VIEWS) {
      const wide = { overview: true, badges: view === 'conversation' ? undefined : /^header/ }
      await page.evaluate(value => localStorage.setItem('foxwarm_timeline_view_v1', value), view)
      await reload()
      await open(SESSIONS[0])
      await page.waitForFunction(id => window.__frames.at(-1)?.chats[id], {}, SESSIONS[0])
      await reload()
      check(`${view} reload`, await settle(`${view} reload`, [SESSIONS[0]]), [SESSIONS[0]], wide)

      await page.evaluate(() => window.__clearFrames())
      await open(SESSIONS[1])
      check(`${view} open`, await settle(`${view} open`, [SESSIONS[1]]), [SESSIONS[1]], wide)

      await page.evaluate(() => window.__clearFrames())
      await open(SESSIONS[0])
      check(`${view} back`, await settle(`${view} back`, [SESSIONS[0]]), [SESSIONS[0]], wide)
    }

    // Side by side, each Chat follows its own column: two wide ones, then a narrow beside a wide one.
    const [left, middle, right] = SESSIONS
    const pane = (id, ids, active = ids[0]) => ({ id, kind: 'pane', tabIds: ids.map(item => `chat:${item}`), activeTabId: `chat:${active}`, collapsed: false })
    const split = async sizes => {
      await page.evaluate((key, state, route) => {
        localStorage.setItem(key, JSON.stringify({ state, version: 1 }))
        history.replaceState(null, '', '#tab/' + encodeURIComponent(route))
      }, STATE_KEY, {
        version: 4, focusedPaneId: 'left', recentPaneIds: ['left'],
        tabsById: Object.fromEntries(SESSIONS.map(id => [`chat:${id}`, { id: `chat:${id}`, type: 'chat', sessionId: id, title: id }])),
        root: { id: 'root', kind: 'split', direction: 'row', sizes, children: [pane('left', [left, middle]), pane('right', [right])] },
      }, `chat:${left}`)
      await reload()
    }
    await page.setViewport({ width: 2000, height: 900 })
    const wide = { overview: true, badges: /^header/ }
    const narrow = { overview: false, badges: /^below( below)*$/ }
    await split([50, 50])
    check('split reload', await settle('split reload', [left, right]), [left, right], wide)
    // A tab opened for the first time mounts its Chat; one already open only shows again.
    for (const id of [middle, left, middle]) {
      await page.evaluate(() => window.__clearFrames())
      await open(id)
      const label = `split tab ${id}${log[`split tab ${id}`] ? ' again' : ''}`
      check(label, await settle(label, [id, right]), [id, right], wide)
    }
    await split([30, 70])
    check('narrow pane reload', await settle('narrow pane reload', [left, right]), [left], narrow)
    check('narrow pane reload', log['narrow pane reload'], [right], wide)
    await page.evaluate(() => window.__clearFrames())
    await open(middle)
    check('narrow pane open', await settle('narrow pane open', [middle, right]), [middle], narrow)
    check('narrow pane open', log['narrow pane open'], [right], wide)

    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.evaluate(() => localStorage.setItem('foxwarm_mobile_timeline_view_v1', 'detailed'))
    await reload()
    await page.evaluate(() => window.__clearFrames())
    await open(right)
    check('phone open', await settle('phone open', [right]), [right], narrow)

    assert.deepEqual(jumps, [])
  } finally {
    if (evidence) await writeFile(join(evidence, 'frames.json'), JSON.stringify(log, null, 1))
    await fixture.cleanup()
    await provider.stop()
  }
})
