// Shared parts of the global search browser tests (D-webui-global-search): a page-level stand-in
// for the routes whose answers the tests script, the seeded Sessions, and checks for a Session
// opened at a message or the Search tab opened at a reference.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { restoreStateSnapshot, stateSnapshot } from './stateSeeds.mjs'

export const PALETTE = '[data-global-search]'
export const INPUT = '[data-global-search-input]'
export const route = id => '/api/sessions/' + encodeURIComponent(id)

// Before the app loads. Message search readiness and results are scripted per test step:
// `__historyResults` answers the compact view (the palette and the mobile page) and
// `__fullResults` ({ sessionId, anchorSeq }) the Search tab's full view, whose message windows
// come from the real window route. `__blocks` answers `B#N` references
// ({ '<sessionId> <N>': { rawStartSeq, rawEndSeq, summary } }), and `__delays` holds back
// responses whose URL contains a key, to press keys before they arrive.
export function standIn() {
  const original = window.fetch.bind(window)
  window.__searchState = 'ready'
  window.__historyResults = []
  window.__fullResults = null
  window.__blocks = {}
  window.__historySearches = []
  window.__historyWindows = []
  window.__sessionSearches = []
  window.__delays = {}
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    for (const [part, ms] of Object.entries(window.__delays)) if (url.includes(part)) await new Promise(done => setTimeout(done, ms))
    if (url.includes('/api/session-list/search')) window.__sessionSearches.push(url)
    if (url.includes('/api/history/window')) {
      window.__historyWindows.push(url)
      const params = new URL(url, location.href).searchParams
      const block = /^B#(\d+)$/i.exec(params.get('target') || '')
      if (block) {
        const known = window.__blocks[`${params.get('sessionId')} ${block[1]}`]
        if (!known) return json({ error: `CTX-BLOCK B#${block[1]} not found.`, code: 'CTX_BLOCK_NOT_FOUND' }, 404)
        const id = Number(block[1])
        const contextBlock = { id, level: 1, sourceKind: 'message', sourceStart: known.rawStartSeq, sourceEnd: known.rawEndSeq, rawStartSeq: known.rawStartSeq, rawEndSeq: known.rawEndSeq, summary: known.summary }
        return json({
          sessionId: params.get('sessionId'), kind: 'block', block: { id, level: 1, rawStartSeq: known.rawStartSeq, rawEndSeq: known.rawEndSeq },
          messages: [{ role: 'model', parts: [{ text: `[CTX-BLOCK L1 B#${id} raw#${known.rawStartSeq}-#${known.rawEndSeq}] ${known.summary}` }], __meta: { timestamp: Date.now() - 60_000, contextBlock, contextArchiveItem: { kind: 'block', id } } }],
          firstSeq: known.rawStartSeq, lastSeq: known.rawEndSeq, hasEarlier: true, hasLater: true, requestedRange: null, shownRange: null, hasMoreInTarget: false,
        })
      }
    }
    if (url.includes('/api/setup/status')) {
      const body = await (await original(input, init)).json()
      body.capabilities = { ...body.capabilities, historySearch: { available: window.__searchState === 'ready', state: window.__searchState } }
      return json(body)
    }
    if (url.includes('/api/history/search')) {
      window.__historySearches.push(url)
      if (url.includes('view=compact')) return json({ results: window.__historyResults, searchKind: 'semantic search' })
      if (!window.__fullResults) return original(input, init)
      const results = []
      const only = new URL(url, location.href).searchParams.get('sessionId')
      for (const hit of window.__fullResults.filter(hit => !only || hit.sessionId === only)) {
        const windowUrl = url.replace(/api\/history\/search.*$/, `api/history/window?${new URLSearchParams({ sessionId: hit.sessionId, target: `msg#${hit.anchorSeq}` })}`)
        const window_ = await (await original(windowUrl)).json()
        // A search hit's window, not a reference's: no selected range.
        const { requestedRange, shownRange, hasMoreInTarget, ...rest } = window_
        results.push({ key: `${hit.sessionId}:${hit.anchorSeq}`, sessionId: hit.sessionId, kind: 'messages', anchorSeq: hit.anchorSeq, ...rest })
      }
      return json({ results, searchKind: 'semantic search' })
    }
    return original(input, init)
  }
}

/** A screenshot of the whole viewport at 2x, when `dir` is set. */
export async function shot(page, dir, name) {
  if (!dir) return
  await mkdir(dir, { recursive: true })
  const { width, height } = page.viewport()
  const cdp = await page.createCDPSession()
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 2 } })
  await writeFile(join(dir, name + '.png'), Buffer.from(data, 'base64'))
  await cdp.detach()
}

export const rowIds = page => page.$$eval('[data-global-search-row="session"]', rows => rows.map(row => row.dataset.sessionId))
export const highlighted = page => page.$eval('[data-global-search-row][aria-selected="true"]', row => ({ kind: row.dataset.globalSearchRow, sessionId: row.dataset.sessionId || null, text: row.textContent }))
export const chatOpen = (page, id) => page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${id}"]`, { visible: true })
export const closed = page => page.waitForFunction(selector => !document.querySelector(selector), {}, PALETTE)
export async function ctrlK(page) { await page.keyboard.down('Control'); await page.keyboard.press('KeyK'); await page.keyboard.up('Control') }
export async function chord(page, modifier, key) { await page.keyboard.down(modifier); await page.keyboard.press(key); await page.keyboard.up(modifier) }
export async function openPalette(page) { await ctrlK(page); await page.waitForSelector(INPUT); await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), {}, INPUT) }
export async function typeQuery(page, text, selector = INPUT) { await page.$eval(selector, input => { input.select() }); await page.keyboard.type(text) }
export const delay = (page, delays) => page.evaluate(delays => { window.__delays = delays }, delays)
export const historySearchCount = page => page.evaluate(() => window.__historySearches.length)

/** Types without pressing anything first: the text lands in this Session's composer, and is removed again. */
export async function typesInComposer(page, id, text = 'typed right away') {
  const composer = `.foxwarm-chat-root[data-chat-session-id="${id}"] .foxwarm-chat-composer .cm-content`
  await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), { timeout: 10_000 }, composer).catch(async error => {
    throw new Error(`composer of ${id} not focused: ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200))}`, { cause: error })
  })
  await page.keyboard.type(text)
  await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent === text, { timeout: 5000 }, composer, text)
  await chord(page, 'Control', 'KeyA')
  await page.keyboard.press('Backspace')
  await page.waitForFunction(selector => document.querySelector(selector)?.dataset.empty === 'true', { timeout: 5000 }, composer)
}

/** The visible Search tab: its box holds `reference` and a result shows `marker`. */
export async function searchShows(page, reference, marker) {
  await page.waitForFunction((reference, marker) => [...document.querySelectorAll('[data-history-search-view]')].some(view => view.checkVisibility({ visibilityProperty: true })
    && view.querySelector('[data-history-query-input]')?.value === reference
    && [...view.querySelectorAll('[data-history-result]')].some(result => result.textContent.includes(marker))), { timeout: 20_000 }, reference, marker).catch(async error => {
    const views = await page.$$eval('[data-history-search-view]', views => views.map(view => ({
      visible: view.checkVisibility({ visibilityProperty: true }), query: view.querySelector('[data-history-query-input]')?.value, text: view.textContent.slice(0, 300),
    })))
    const chats = await page.$$eval('.foxwarm-chat-root', roots => roots.map(root => root.dataset.chatSessionId))
    const state = await page.evaluate(() => ({ hash: location.hash, windows: window.__historyWindows.slice(-4) }))
    throw new Error(`${reference} not shown in Search: ${JSON.stringify({ views, chats, ...state })}`, { cause: error })
  })
}

/** The message reached by a jump: mounted inside the timeline's viewport, its row highlighted. */
export async function revealed(page, sessionId, marker) {
  await page.waitForFunction((sessionId, marker) => {
    const root = [...document.querySelectorAll(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(sessionId)}"]`)].find(element => element.checkVisibility({ visibilityProperty: true }))
    const scroller = root?.querySelector('.foxwarm-chat-messages')
    const target = [...(root?.querySelectorAll('[data-chat-message-anchor-key]') || [])].find(element => element.textContent.includes(marker))
    if (!scroller || !target || !root.querySelector('.fw-exec-link-flash')) return false
    const view = scroller.getBoundingClientRect(), rect = target.getBoundingClientRect()
    return rect.bottom > view.top && rect.top < view.bottom
  }, { timeout: 20_000 }, sessionId, marker).catch(async error => {
    const state = await page.evaluate((sessionId, marker) => {
      const root = document.querySelector(`.foxwarm-chat-root[data-chat-session-id="${CSS.escape(sessionId)}"]`)
      const scroller = root?.querySelector('.foxwarm-chat-messages')
      const anchors = [...(root?.querySelectorAll('[data-chat-message-anchor-key]') || [])]
      const target = anchors.find(element => element.textContent.includes(marker))
      return { roots: [...document.querySelectorAll('.foxwarm-chat-root')].map(element => element.dataset.chatSessionId), search: [...document.querySelectorAll('[data-history-query-input]')].map(input => input.value), root: !!root, anchors: anchors.length, first: anchors[0]?.getAttribute('data-chat-message-anchor-key'), last: anchors.at(-1)?.getAttribute('data-chat-message-anchor-key'),
        target: target && { key: target.getAttribute('data-chat-message-anchor-key'), top: target.getBoundingClientRect().top }, view: scroller && { top: scroller.getBoundingClientRect().top, bottom: scroller.getBoundingClientRect().bottom, scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight } }
    }, sessionId, marker)
    throw new Error(`${marker} not revealed: ${JSON.stringify(state)}`, { cause: error })
  })
}

/**
 * The continuous-history seed (`long`, 241 messages `ORIGINAL-NNN:`, and its fork `fork`) plus
 * named Sessions: `release` › `pdf`, `fix`, and the archived `digest`.
 */
export async function seedSessions(fixture) {
  const seed = await restoreStateSnapshot(stateSnapshot('continuous-history-unreferenced'), fixture.data)
  await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    apiKey: synthetic-global-search\n    models: [wire]\n')
  await fixture.start()
  async function session(id, name, parentSessionId) {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    assert.equal((await fixture.api('POST', route(created.body.sessionId) + '/name', { name })).status, 200)
    return created.body.sessionId
  }
  const long = seed.parent, fork = seed.child
  assert.equal((await fixture.api('POST', route(long) + '/name', { name: 'Long conversation' })).status, 200)
  const release = await session('release', 'Prepare v0.5.0')
  const pdf = await session('invoice-pdf', 'Invoice PDF export', release)
  const fix = await session('fix-ci', 'Fix failing invoice tests')
  const digest = await session('digest', 'Weekly invoice digest')
  assert.equal((await fixture.api('POST', route(digest) + '/archive', { archived: true, includeDescendants: false })).status, 200)
  return { long, fork, release, pdf, fix, digest }
}

/** Chinese and the dark theme from the next load. */
export const zhDark = page => page.evaluate(() => {
  localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
  localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'dark' }))
})
