import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Real Chat in Simplified Chinese at narrow pane widths: the short fixed parts of a timeline card
// header (the To/From label, the Task event, separators, tool-call prefixes) stay on one line, and
// the Session name and the Task title truncate instead. CJK text can break between any two
// characters, so a label that shrinks beside a truncating sibling wraps one character per line.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl

const TARGET = 'dev-worker/session-panel-and-task-list-layout-fix'
const TASK_TITLE = 'WebUI：卡片标题中的短标签在中文下逐字换行'

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the card label wrap browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { SessionMessageNamesContext, TaskLinkContext } from './src/components/SessionMessageCard'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    let seq = 0
    const at = () => 1765000000000 + seq * 7000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const target = ${JSON.stringify(TARGET)}
    const title = ${JSON.stringify(TASK_TITLE)}
    const assignment = 'You have been assigned a task: task_0001 — ' + title + '\\nStatus: active\\n用户报告：窄面板里标签逐字换行。'
    const messages = [
      row('user', [{ text: '请把这个样式问题分给一个会话。' }]),
      row('model', [{ functionCall: { id: 'call-task', name: 'task', args: { action: 'create', title, ownerSessionId: target } } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'call-task', name: 'task', response: { taskId: 'task_0001' }, __meta: { sessionMessages: [{ id: 'delivery-task', targetSessionId: target, message: assignment, task: { taskId: 'task_0001', event: 'assigned', recipient: 'owner', title } }] } } }]),
      row('model', [{ functionCall: { id: 'call-send', name: 'send_to_session', args: { sessionId: target, message: '补充一点：会话面板的行也检查一下。' } } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'call-send', name: 'send_to_session', response: { ok: true } } }]),
      row('user', [{ system: '<foxwarm-message type="inter-agent" sourceSessionId="' + target + '">\\n已经开始处理，稍后汇报。\\n</foxwarm-message>' }]),
      row('user', [{ system: '<foxwarm-message type="task" taskId="task_0001" event="completed" recipient="creator" sourceSessionId="' + target + '">\\nTask completed: task_0001 — ' + title + '\\nStatus: completed\\n已修复并附上截图。\\n</foxwarm-message>' }]),
      row('model', [{ text: '已完成。' }]),
    ]
    // Static prepared Conversation rows, as Main projects them from the history above.
    const conversationRows = [
      { key: '1:0:user:0', kind: 'user', seq: 1, lastSeq: 1, literalUserText: true, message: messages[0] },
      { key: '2:0:activity:0', kind: 'activity', seq: 2, lastSeq: 3, partIndex: 0, role: 'model', timestamp: messages[1].__meta.timestamp,
        activity: { detailCount: 2, called: 1, created: 0, sent: 1, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0 } },
      { key: '3:0:communication:0', kind: 'communication', seq: 3, lastSeq: 3, role: 'tool', timestamp: messages[2].__meta.timestamp,
        communication: { key: 'delivery-task', direction: 'sent', peerSessionId: target, message: assignment, task: { taskId: 'task_0001', event: 'assigned', recipient: 'owner', title } } },
      { key: '4:0:activity:0', kind: 'activity', seq: 4, lastSeq: 5, partIndex: 0, role: 'model', timestamp: messages[3].__meta.timestamp,
        activity: { detailCount: 2, called: 1, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0 } },
      { key: '5:0:communication:0', kind: 'communication', seq: 5, lastSeq: 5, role: 'tool', timestamp: messages[4].__meta.timestamp,
        communication: { key: 'call-send', direction: 'sent', peerSessionId: target, message: '补充一点：会话面板的行也检查一下。' } },
      { key: '6:0:communication:0', kind: 'communication', seq: 6, lastSeq: 6, role: 'user', timestamp: messages[5].__meta.timestamp,
        communication: { key: 'received', direction: 'received', peerSessionId: target, message: '已经开始处理，稍后汇报。' } },
      { key: '7:0:communication:0', kind: 'communication', seq: 7, lastSeq: 7, role: 'user', timestamp: messages[6].__meta.timestamp,
        communication: { key: 'received', direction: 'received', peerSessionId: target, message: 'Task completed: task_0001 — ' + title + '\\nStatus: completed\\n已修复并附上截图。', task: { taskId: 'task_0001', event: 'completed', recipient: 'creator' } } },
      { key: '8:0:text:0', kind: 'text', seq: 8, lastSeq: 8, partIndex: 0, message: messages[7] },
    ]
    const conversationDetails = {
      '2:0:activity:0': { historyVersion: 1, latestSeq: 8, row: '2:0:activity:0', throughSeq: 3, hasEarlier: false, hasLater: false,
        messages: [{ ...messages[1], parts: [messages[1].parts[0]] }, messages[2]] },
      '4:0:activity:0': { historyVersion: 1, latestSeq: 8, row: '4:0:activity:0', throughSeq: 5, hasEarlier: false, hasLater: false,
        messages: [{ ...messages[3], parts: [messages[3].parts[0]] }, messages[4]] },
    }
    const session = { id: 'fixture/labels', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    const conversationTail = { session, queueLength: 0, queuedMessages: [],
      controls: { isEmpty: false, turnIncomplete: false, latestUserInputAt: [...messages].reverse().find(message => message.role === 'user')?.__meta?.timestamp ?? null },
      confirmedIds: [] }
    const conversationResponse = (url, page) => Response.json(new URL(url, location.href).searchParams.get('tail') === '1' ? { ...page, tail: conversationTail } : page)
    window.fetch = async input => {
      const url = String(input)
      if (url.includes('/history/conversation/details')) {
        const row = new URL(url, location.href).searchParams.get('row')
        return conversationDetails[row] ? Response.json(conversationDetails[row]) : Response.json({ error: 'Missing activity' }, { status: 404 })
      }
      if (url.includes('/history/conversation')) return conversationResponse(url, { historyVersion: 1, latestSeq: 8, hasEarlier: false, hasLater: false, rows: conversationRows })
      return Response.json(url.includes('/history') ? { session, messages, queuedMessages: [], queueLength: 0, historyVersion: 1 }
        : url.includes('/models') ? { models: [] }
        : url.includes('/asr/status') ? { configured: false, available: false } : {})
    }
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/labels': 'fixture/labels' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    // A display name as long as the one in the report, so the name has to truncate.
    const names = { [target]: '会话面板与任务列表的布局修复和窄面板样式检查' }
    setLocalePreference('zh-CN').then(() => createRoot(document.getElementById('root')).render(
      <SessionMessageNamesContext.Provider value={names}><TaskLinkContext.Provider value={() => {}}>
        <Chat sessionId="fixture/labels" canonicalSessionId="fixture/labels" sessionDisplayName="标签换行" timelineView={params.get('view') || 'conversation'} />
      </TaskLinkContext.Provider></SessionMessageNamesContext.Provider>))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-card-label-wrap-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function mount(view, width) {
  await page.setViewport({ width, height: 900, deviceScaleFactor: 2 })
  await page.goto(`${fixtureUrl}/?view=${view}`)
  await page.waitForSelector(view === 'conversation' ? '[data-session-communication]' : '.foxwarm-tool-session-prefix', { timeout: 15000 })
  await page.evaluate(() => document.fonts.ready)
}

/** Text nodes of at most `max` characters whose glyphs sit on more than one line. */
const wrappedShortText = (rootSelector, max = 12) => page.evaluate((selector, limit) => {
  const found = []
  for (const root of document.querySelectorAll(selector)) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent.trim()
      if (!text || text.length > limit) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const tops = new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top)))
      if (tops.size > 1) found.push(text)
    }
  }
  return found
}, rootSelector, max)

const singleLine = (selector) => page.$$eval(selector, nodes => nodes.map(node => {
  const lineHeight = parseFloat(getComputedStyle(node).lineHeight)
  return { text: node.textContent, height: node.getBoundingClientRect().height, lineHeight }
}))

for (const width of [300, 360]) {
    test(`communication card headers keep short labels on one line (${width}px)`, async () => {
      await mount('conversation', width)
      if (shots) await page.screenshot({ path: join(shots, `conversation-${width}.png`) })
      const headers = await page.$$eval('[data-session-communication] header', nodes => nodes.map(node => node.textContent))
      assert.ok(headers.length >= 3, `expected the To/From cards, got ${JSON.stringify(headers)}`)
      assert.ok(headers.some(text => text.startsWith('发给')) && headers.some(text => text.startsWith('来自')), JSON.stringify(headers))
      assert.deepEqual(await wrappedShortText('[data-chat-timeline]'), [])
      for (const label of await singleLine('[data-session-communication] header span:not([aria-hidden]):not(:has(span, button))'))
        assert.ok(label.height <= label.lineHeight * 1.5, `header part wraps: ${JSON.stringify(label)}`)
      // The Task's title and ID take a second line, so the name stays readable beside the event.
      const cards = await page.$$eval('[data-session-communication][data-task-event] header', nodes => nodes.map(node => {
        const name = node.querySelector('.foxwarm-session-hash-link').parentElement.getBoundingClientRect()
        const title = node.querySelector('[data-task-title]').getBoundingClientRect(), id = node.querySelector('[data-task-link]').getBoundingClientRect()
        return { name: name.width, below: title.top >= name.bottom && id.top >= name.top + name.height / 2, inside: id.right <= node.getBoundingClientRect().right + 1 }
      }))
      assert.ok(cards.length >= 1 && cards.every(card => card.name > 60 && card.below && card.inside), JSON.stringify(cards))
    })
}

test('the send_to_session tool card keeps its prefix on one line (detailed, 300px)', async () => {
  await mount('detailed', 300)
  await page.waitForSelector('.foxwarm-tool-session-prefix')
  for (const label of await singleLine('.foxwarm-tool-call-summary .foxwarm-tool-session-prefix'))
    assert.ok(label.height <= label.lineHeight * 1.5, `collapsed prefix wraps: ${JSON.stringify(label)}`)
  // Expand the call so the full-argument prefix renders instead of the summary.
  await page.$$eval('.foxwarm-tool-call-summary .foxwarm-tool-session-prefix', nodes => nodes.forEach(node => node.click()))
  await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-tool-session-prefix')].some(node => !node.closest('.foxwarm-tool-call-summary')), { timeout: 5000 })
  // Let the expand transition settle before the screenshot.
  if (shots) { await new Promise(resolve => setTimeout(resolve, 500)); await page.screenshot({ path: join(shots, 'detailed-300-tool-expanded.png') }) }
  assert.deepEqual(await wrappedShortText('[data-chat-timeline]'), [])
  for (const label of await singleLine('.foxwarm-tool-session-prefix'))
    assert.ok(label.height <= label.lineHeight * 1.5, `prefix wraps: ${JSON.stringify(label)}`)
})
