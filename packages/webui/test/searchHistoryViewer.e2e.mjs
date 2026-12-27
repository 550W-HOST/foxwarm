// Search history result cards with the Conversation timeline preference: the standalone viewer
// uses Grouped, expands a tool group only for a hit inside it, and leaves an ordinary text hit's
// tool group collapsed. Message search results come from a page-level stand-in for
// /api/history/search (the route itself has backend tests); everything else is the real server.
// Screenshots go to FOXWARM_SCREENSHOT_DIR when it is set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHostFixture } from './mainHostFixture.mjs'
import { closed, openPalette, route, shot as capture, typeQuery } from './globalSearchHelpers.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const shot = (page, name) => capture(page, shots, name)
const VIEW = '[data-history-search-view]'

const SESSION_ID = 'search-viewer-fixture'
const MESSAGES = [
  { role: 'user', parts: [{ text: 'Question before the tool run.' }], __meta: { seq: 100, timestamp: 1765000001000 } },
  { role: 'model', parts: [{ functionCall: { id: 'call-viewer', name: 'exec', args: { command: 'echo TOOL-CALL-MARKER' } } }], __meta: { seq: 101, timestamp: 1765000002000 } },
  { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'call-viewer', name: 'exec', response: { output: 'TOOL-RESULT: sorted invoice total is 42.' } } }], __meta: { seq: 102, timestamp: 1765000003000 } },
  { role: 'model', parts: [{ text: 'TEXT-REPLY: the ordinary answer stays visible.' }], __meta: { seq: 103, timestamp: 1765000004000 } },
]

/** Runs before the app loads: Conversation preference plus scripted full message-search results. */
function searchViewerPage(args) {
  localStorage.setItem('foxwarm_timeline_view_v1', 'conversation')
  window.__historySearches = []
  const original = window.fetch.bind(window)
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/api/setup/status') || url.includes('/api/history/status')) {
      const response = await original(input, init)
      const body = await response.json()
      body.capabilities = { ...body.capabilities, historySearch: { available: true, state: 'ready' } }
      return json(body, response.status)
    }
    if (url.includes('/api/history/search')) {
      window.__historySearches.push(url)
      const params = new URL(url, location.href).searchParams
      if (params.get('view') === 'compact') return json({ results: [], searchKind: 'semantic search' })
      const query = params.get('query') || ''
      const hit = query.includes('TOOL-RESULT') ? { key: 'hit-tool', anchorSeq: 102 }
        : query.includes('TEXT-REPLY') ? { key: 'hit-text', anchorSeq: 103 } : null
      if (!hit) return json({ results: [], searchKind: 'semantic search' })
      const first = args.messages[0].__meta.seq, last = args.messages[args.messages.length - 1].__meta.seq
      return json({
        results: [{
          key: hit.key,
          sessionId: args.sessionId,
          kind: 'messages',
          messages: args.messages,
          firstSeq: first,
          lastSeq: last,
          hasEarlier: false,
          hasLater: false,
          requestedRange: null,
          shownRange: { startSeq: first, endSeq: last },
          hasMoreInTarget: false,
          anchorSeq: hit.anchorSeq,
          anchorTime: args.messages.find(message => message.__meta.seq === hit.anchorSeq).__meta.timestamp,
          snippet: { text: '', speaker: 'other' },
        }],
        searchKind: 'semantic search',
      })
    }
    return original(input, init)
  }
}

const inView = (page, selector) => page.waitForFunction((view, selector) => [...document.querySelectorAll(view)].some(element => element.checkVisibility({ visibilityProperty: true }) && element.querySelector(selector)), { timeout: 15_000 }, VIEW, selector)

async function submitSearch(page, query) {
  await openPalette(page)
  await typeQuery(page, query)
  await page.keyboard.down('Alt'); await page.keyboard.press('Enter'); await page.keyboard.up('Alt')
  await closed(page)
  await inView(page, `[data-history-result="${query.includes('TOOL-RESULT') ? 'hit-tool' : 'hit-text'}"]`)
}

test('Search history results map Conversation to Grouped and reveal tool-group hits only', async () => {
  const fixture = await createHostFixture('search-history-viewer', {
    onPage: page => page.evaluateOnNewDocument(searchViewerPage, { sessionId: SESSION_ID, messages: MESSAGES }),
  })
  const errors = []
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    apiKey: synthetic-search-viewer\n    models: [wire]\n')
    await fixture.start()
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: SESSION_ID })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    assert.equal((await fixture.api('POST', route(SESSION_ID) + '/name', { name: 'Search viewer fixture' })).status, 200)

    const page = await fixture.openApp()
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector('[data-global-search-field]')

    // The preference is Conversation, yet the result card is Grouped (no switch control in the viewer).
    await submitSearch(page, 'TOOL-RESULT')
    await inView(page, '[data-history-result="hit-tool"] [data-tool-group]')
    assert.equal(await page.$(`${VIEW} [data-timeline-view-switch]`), null)
    const toolHit = await page.$eval(`${VIEW} [data-history-result="hit-tool"]`, root => ({
      groupExpanded: root.querySelector('[data-tool-group]')?.getAttribute('data-tool-group-expanded'),
      groupCardExpanded: root.querySelector('[data-tool-group-card]')?.getAttribute('data-group-expanded'),
      toolExpanded: !!root.querySelector('.foxwarm-tool-expanded-content'),
      response: root.querySelector('[data-search-surface="response"]')?.textContent || '',
    }))
    assert.equal(toolHit.groupExpanded, 'true')
    assert.equal(toolHit.groupCardExpanded, 'true')
    assert.equal(toolHit.toolExpanded, true)
    assert.match(toolHit.response, /TOOL-RESULT/)
    await shot(page, 'search-viewer-tool-hit-grouped')

    // An ordinary text hit keeps the tool group collapsed.
    await page.$eval(`${VIEW} [data-history-query-input]`, input => { input.focus(); input.select() })
    await page.keyboard.type('TEXT-REPLY')
    await page.keyboard.press('Enter')
    await inView(page, '[data-history-result="hit-text"] [data-tool-group]')
    const textHit = await page.$eval(`${VIEW} [data-history-result="hit-text"]`, root => ({
      groupExpanded: root.querySelector('[data-tool-group]')?.getAttribute('data-tool-group-expanded'),
      groupCardExpanded: root.querySelector('[data-tool-group-card]')?.getAttribute('data-group-expanded'),
      toolExpanded: !!root.querySelector('.foxwarm-tool-expanded-content'),
      response: !!root.querySelector('[data-search-surface="response"]'),
      modelText: root.querySelector('[data-search-surface="model"]')?.textContent || '',
    }))
    assert.equal(textHit.groupExpanded, 'false')
    assert.equal(textHit.groupCardExpanded, 'false')
    assert.equal(textHit.toolExpanded, false)
    assert.equal(textHit.response, false)
    assert.match(textHit.modelText, /TEXT-REPLY/)
    await shot(page, 'search-viewer-text-hit-collapsed')
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
