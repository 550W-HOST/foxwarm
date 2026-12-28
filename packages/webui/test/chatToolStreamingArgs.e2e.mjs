import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Real Chat on the dark theme. A model stream delivers tool calls whose argument JSON is still
// arriving: cards show the arguments read so far (purpose titles, highlighted code, YAML), keep
// unreadable text raw and offer no copy action yet. Finalized cards highlight their argument YAML,
// and a call whose arguments failed to parse keeps its raw text.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const code = [
  'import json',
  'from collections import Counter',
  '',
  '# Count calls per Node and tool.',
  'counts = Counter()',
  'for node in args["nodes"]:',
  '    rows = call_tool("exec", {"node": node, "command": "foxwarmctl stats --json"})',
  '    for row in json.loads(rows["output"]):',
  '        counts[(node, row["tool"])] += row["count"]',
  'return {"top": counts.most_common(args["limits"]["count"])}',
].join('\n')
const scriptArgs = {
  summary: 'Collect tool usage per Node',
  code,
  args: { nodes: ['dev', 'lab-b'], limits: { count: 20, since: '2026-12-01' }, filters: [{ kind: 'exec', failed: true }], note: 'first line\nsecond line' },
  mode: 'foreground',
  timeoutSecs: 60,
}
const scriptText = JSON.stringify(scriptArgs)
// Cut inside the script, then inside the nested input.
const midCode = scriptText.slice(0, scriptText.indexOf('counts[(node'))
const midArgs = scriptText.slice(0, scriptText.indexOf('xec","failed'))
const writeText = JSON.stringify({ filePath: 'src/stats.py', content: 'def main():\n    rows = load("stats.json")\n    for row in rows:\n        print(row["tool"], row["count"])\n' }).slice(0, -30)
const execText = JSON.stringify({ summary: 'Check the Python version', command: "cd /work && python3 - <<'EOF'\nimport sys\nprint(sys.version)\nEOF" }).slice(0, -18)
const malformed = `{"title":"Ship it" ${'#'.repeat(320)}`

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the streaming tool argument browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('mode') || 'dark' })
    let seq = 0
    const at = () => 1765000020000 + seq * 1000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const scriptArgs = ${JSON.stringify(scriptArgs)}
    const messages = [
      row('user', [{ text: 'Gather the stats.' }]),
      row('model', [{ functionCall: { id: 'final-script', name: 'run_script', args: scriptArgs } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'final-script', name: 'run_script', response: { output: 'FINAL-SCRIPT-RESULT' } } }]),
      row('model', [{ functionCall: { id: 'final-task', name: 'task', args: { action: 'create', title: 'Rotate keys', description: 'Rotate the deploy keys.\\nThen tell the owner.', labels: ['ops', 'security'], meta: { priority: 2, due: null, review: true } } } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'final-task', name: 'task', response: { output: 'created' } } }]),
      row('model', [{ functionCall: { id: 'final-bad', name: 'exec', args: {}, argsParseError: 'Unexpected end of JSON input', rawArgsText: '{"command": "ls -la /work' } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'final-bad', name: 'exec', response: { error: 'invalid arguments' } } }]),
      row('model', [{ text: 'STREAM-READY' }]),
    ]
    // Static prepared Conversation rows and each committed Activity's technical details.
    const conversationRows = [
      { key: '1:0:user:0', kind: 'user', seq: 1, lastSeq: 1, literalUserText: true, message: messages[0] },
      { key: '2:0:activity:0', kind: 'activity', seq: 2, lastSeq: 3, partIndex: 0, role: 'model', timestamp: messages[1].__meta.timestamp,
        activity: { detailCount: 2, called: 1, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0 } },
      { key: '4:0:activity:0', kind: 'activity', seq: 4, lastSeq: 5, partIndex: 0, role: 'model', timestamp: messages[3].__meta.timestamp,
        activity: { detailCount: 2, called: 1, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0 } },
      { key: '6:0:activity:0', kind: 'activity', seq: 6, lastSeq: 7, partIndex: 0, role: 'model', timestamp: messages[5].__meta.timestamp,
        activity: { detailCount: 2, called: 1, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0 } },
      { key: '8:0:text:0', kind: 'text', seq: 8, lastSeq: 8, partIndex: 0, message: messages[7] },
    ]
    const conversationDetails = {
      '2:0:activity:0': { historyVersion: 1, latestSeq: 8, row: '2:0:activity:0', throughSeq: 3, hasEarlier: false, hasLater: false, messages: [messages[1], messages[2]] },
      '4:0:activity:0': { historyVersion: 1, latestSeq: 8, row: '4:0:activity:0', throughSeq: 5, hasEarlier: false, hasLater: false, messages: [messages[3], messages[4]] },
      '6:0:activity:0': { historyVersion: 1, latestSeq: 8, row: '6:0:activity:0', throughSeq: 7, hasEarlier: false, hasLater: false, messages: [messages[5], messages[6]] },
    }
    const session = { id: 'fixture/stream', busy: true, runtimeState: { state: 'requesting-model', busy: true, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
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
      constructor() { window.__socket = this; this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/stream': 'fixture/stream' } })
        this.view = payload.conversations?.find(view => view.sessionId === 'fixture/stream')
        if (window.__draft) this.sendDraft()
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
      sendDraft() {
        const toolCalls = this.view && !this.view.expanded
          ? window.__draft.toolCalls.map(({ index, id, name }) => ({ index, id, name })) : window.__draft.toolCalls
        this.emit({ type: 'model-stream-snapshot', sessionId: 'fixture/stream', projection: this.view?.projection,
          draft: { ...window.__draft, toolCalls } })
      }
    }
    window.WebSocket = Socket
    window.__stream = (sequence, toolCalls) => {
      window.__draft = { streamId: 'live', iteration: 2, sequence, startedAt: Date.now(), llmRequestId: 'request-live', reasoning: '', text: '', toolCalls }
      window.__socket.sendDraft()
    }
    setLocalePreference('en').then(() => createRoot(document.getElementById('root')).render(<Chat sessionId="fixture/stream" canonicalSessionId="fixture/stream" sessionDisplayName="Streaming" timelineView={params.get('view') || 'detailed'} fullWidth />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-tool-streaming-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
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

async function mount(view = 'detailed') {
  await page.setViewport({ width: 1200, height: 1400 })
  await page.goto(`${fixtureUrl}/?view=${view}`, { waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline]')?.textContent.includes('STREAM-READY') && window.__socket?.readyState === 1)
  await wait(200)
}
const calls = scriptArguments => [
  { index: 0, id: 'live-script', name: 'run_script', arguments: scriptArguments },
  { index: 1, id: 'live-write', name: 'write', arguments: writeText },
  { index: 2, id: 'live-exec', name: 'exec', arguments: execText },
  { index: 3, id: 'live-task', name: 'task', arguments: malformed },
]
const stream = async (sequence, scriptArguments) => {
  await page.evaluate((sequence, toolCalls) => window.__stream(sequence, toolCalls), sequence, calls(scriptArguments))
  await page.waitForFunction(() => document.querySelectorAll('.foxwarm-tool-card').length >= 7)
  await wait(150)
}
/** The tool cards of the live stream (after the committed history), in order. */
const liveCard = index => page.evaluateHandle(index => [...document.querySelectorAll('.foxwarm-tool-card')].slice(-4)[index], index)
const expandLive = async () => {
  for (let index = 0; index < 4; index++) {
    const card = await liveCard(index)
    if (await card.evaluate(element => !element.querySelector('.foxwarm-tool-call-args'))) {
      await card.evaluate(element => element.querySelector('.foxwarm-tool-header-toggle').click())
      await wait(250)
    }
  }
}
const shot = async name => {
  if (!shots) return
  await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false })
}
const scrollTo = selectorText => page.evaluate(text => [...document.querySelectorAll('.foxwarm-tool-card')].find(card => card.textContent.includes(text))?.scrollIntoView({ block: 'start', behavior: 'instant' }), selectorText)

test('streaming calls show the arguments read so far instead of raw JSON', async () => {
  await mount()
  await stream(1, midCode)
  const headers = await page.$$eval('.foxwarm-tool-card', cards => cards.slice(-4).map(card => card.querySelector('.foxwarm-tool-call-summary')?.textContent || ''))
  // Purpose titles as the final cards show them; the write shows its path; unreadable text stays raw.
  assert.deepEqual(headers.slice(0, 3), ['Collect tool usage per Node', 'src/stats.py', 'Check the Python version'])
  assert.ok(headers[3].startsWith('{"title":"Ship it"'), headers[3])
  assert.ok(headers.slice(0, 3).every(header => !header.includes('{"')), JSON.stringify(headers))
  if (shots) { await scrollTo('Collect tool usage per Node'); await shot('stream-collapsed-dark') }

  await expandLive()
  const script = await (await liveCard(0)).evaluate(card => {
    const source = card.querySelector('.foxwarm-tool-execution-code')
    return {
      text: source.querySelector('pre').textContent,
      keywords: [...source.querySelectorAll('.text-fw-syntax-keyword')].map(node => node.textContent),
      comments: source.querySelectorAll('.text-fw-syntax-comment').length,
      buttons: source.querySelectorAll('button').length,
      purpose: card.querySelector('.foxwarm-tool-execution-args').firstElementChild.textContent,
      inputs: card.querySelectorAll('.foxwarm-tool-execution-input').length,
    }
  })
  assert.equal(script.text, JSON.parse(midCode + '"}').code)
  assert.ok(script.keywords.includes('import') && script.keywords.includes('for'), JSON.stringify(script))
  assert.equal(script.comments, 1)
  assert.equal(script.buttons, 0, 'no copy action while the script is still arriving')
  assert.equal(script.purpose, 'Collect tool usage per Node')
  assert.equal(script.inputs, 0)

  const write = await (await liveCard(1)).evaluate(card => {
    const args = card.querySelector('.foxwarm-tool-call-args')
    return { text: args.querySelector('pre').textContent, keywords: [...args.querySelectorAll('.text-fw-syntax-keyword')].map(node => node.textContent), links: args.querySelectorAll('a, button').length, path: args.querySelector('pre').closest('[data-output-text]').previousElementSibling?.textContent }
  })
  assert.equal(write.path, 'src/stats.py')
  assert.ok(write.keywords.includes('def') && write.keywords.includes('for'), JSON.stringify(write))
  assert.equal(write.links, 0, 'the path is not a link while the call is still arriving')
  assert.ok(JSON.parse(`${writeText}"}`).content.startsWith(write.text) && write.text.length > 40, JSON.stringify(write))

  const exec = await (await liveCard(2)).evaluate(card => ({
    text: card.querySelector('.foxwarm-tool-execution-code pre').textContent,
    highlighted: card.querySelectorAll('.foxwarm-tool-execution-code [class*="text-fw-syntax"]').length,
  }))
  assert.equal(exec.text, JSON.parse(`${execText}"}`).command)
  assert.ok(exec.highlighted > 0)
  const raw = await (await liveCard(3)).evaluate(card => card.querySelector('.foxwarm-tool-call-args pre').textContent)
  assert.equal(raw, malformed)
  if (shots) { await scrollTo('Collect tool usage per Node'); await shot('stream-mid-code-dark') }

  // Later in the same call: the script is complete and its nested input arrives as block YAML.
  await stream(2, midArgs)
  const later = await (await liveCard(0)).evaluate(card => {
    const input = card.querySelector('.foxwarm-tool-execution-input')
    return {
      open: !!card.querySelector('.foxwarm-tool-call-args'),
      code: card.querySelector('.foxwarm-tool-execution-code pre').textContent,
      input: input?.textContent,
      keys: [...(input?.querySelectorAll('.text-fw-syntax-property') || [])].map(node => node.textContent),
      options: card.querySelectorAll('.foxwarm-tool-execution-options').length,
    }
  })
  assert.ok(later.open, 'the opened card stays open across stream updates')
  assert.equal(later.code, code)
  assert.equal(later.input, 'args:\n  nodes:\n    - dev\n    - lab-b\n  limits:\n    count: 20\n    since: \'2026-12-01\'\n  filters:\n    - kind: e')
  assert.deepEqual(later.keys, ['args', 'nodes', 'limits', 'count', 'since', 'filters', 'kind'])
  assert.equal(later.options, 0, 'options that have not arrived are not shown')
  if (shots) { await scrollTo('Collect tool usage per Node'); await shot('stream-mid-args-dark') }
})

test('finalized argument YAML is highlighted; a parse error keeps its raw text', async () => {
  await mount()
  for (const text of ['Collect tool usage per Node', 'Rotate keys', 'ls -la /work']) {
    await page.evaluate(text => [...document.querySelectorAll('.foxwarm-tool-card')].find(card => card.textContent.includes(text)).querySelector('.foxwarm-tool-header-toggle').click(), text)
    await wait(250)
  }
  const final = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.foxwarm-tool-card')].find(item => item.textContent.includes('FINAL-SCRIPT-RESULT'))
    const input = card.querySelector('.foxwarm-tool-execution-input')
    return {
      copy: card.querySelectorAll('.foxwarm-tool-execution-code button').length,
      input: input.textContent,
      keys: [...input.querySelectorAll('.text-fw-syntax-property')].map(node => node.textContent),
      strings: [...input.querySelectorAll('.text-fw-syntax-string')].map(node => node.textContent),
      literals: [...input.querySelectorAll('.text-fw-syntax-literal')].map(node => node.textContent),
      options: [...card.querySelectorAll('.foxwarm-tool-execution-options > div')].map(node => ({ text: node.textContent, key: node.querySelector('.text-fw-syntax-property')?.textContent })),
    }
  })
  assert.equal(final.copy, 1)
  assert.equal(final.input, "args:\n  nodes:\n    - dev\n    - lab-b\n  limits:\n    count: 20\n    since: '2026-12-01'\n  filters:\n    - kind: exec\n      failed: true\n  note: |-\n    first line\n    second line")
  assert.deepEqual(final.keys, ['args', 'nodes', 'limits', 'count', 'since', 'filters', 'kind', 'failed', 'note'])
  assert.ok(final.strings.includes('dev') && final.strings.includes("'2026-12-01'") && final.strings.some(text => text.includes('first line\n    second line')), JSON.stringify(final.strings))
  assert.deepEqual(final.literals, ['true'])
  assert.deepEqual(final.options, [{ text: 'mode: foreground', key: 'mode' }, { text: 'timeoutSecs: 60', key: 'timeoutSecs' }])

  const task = await page.evaluate(() => {
    const args = [...document.querySelectorAll('.foxwarm-tool-card')].find(item => item.textContent.includes('Rotate keys')).querySelector('.foxwarm-tool-args-text')
    return { text: args.textContent, keys: [...args.querySelectorAll('.text-fw-syntax-property')].map(node => node.textContent) }
  })
  assert.equal(task.text, 'action: create\ntitle: Rotate keys\ndescription: |-\n  Rotate the deploy keys.\n  Then tell the owner.\nlabels: [ops, security]\nmeta: {priority: 2, due: null, review: true}')
  assert.deepEqual(task.keys, ['action', 'title', 'description', 'labels', 'meta', 'priority', 'due', 'review'])

  const bad = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.foxwarm-tool-card')].find(item => item.textContent.includes('ls -la /work'))
    const args = card.querySelector('.foxwarm-tool-call-args')
    return { text: args.textContent, highlighted: args.querySelectorAll('[class*="text-fw-syntax"]').length }
  })
  assert.deepEqual(bad, { text: '{"command": "ls -la /work', highlighted: 0 })
  if (shots) { await scrollTo('Collect tool usage per Node'); await shot('final-dark') }
})

// Drafts that must not act before they are final: questions, nesting deeper than Main parses, and
// a ctl command whose text stopped reading as JSON.
const unsafeDrafts = [
  { index: 0, id: 'live-close', name: 'ask_user', arguments: '{"close":"q-1' },
  { index: 1, id: 'live-ask', name: 'ask_user', arguments: '{"context":"See [the plan](https://example.com/plan) and","questions":[{"question":"Oops","options":"wrong' },
  { index: 2, id: 'live-deep', name: 'task', arguments: `{"action":"inspect","args":${'['.repeat(4500)}` },
  { index: 3, id: 'live-ctl', name: 'ctl', arguments: `{"command":"session list","summary":"review" ${'z'.repeat(350)}` },
]
for (const view of ['detailed', 'conversation']) test(`unfinished questions, deep and malformed drafts stay inert (${view})`, async () => {
  await mount(view)
  const collapsed = view === 'conversation' ? await page.$$eval('[data-activity-expanded="false"] [data-activity-toggle="top"]', toggles => toggles.length) : 0
  await page.evaluate(toolCalls => window.__stream(1, toolCalls), unsafeDrafts)
  if (view === 'conversation') {
    // The draft is part of the live activity; open it to see its cards.
    await page.waitForFunction(count => [...document.querySelectorAll('[data-activity-expanded="false"] [data-activity-toggle="top"]')].length > count, {}, collapsed)
    await page.evaluate(() => [...document.querySelectorAll('[data-activity-expanded="false"] [data-activity-toggle="top"]')].at(-1).click())
  }
  await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-tool-card')].some(card => card.textContent.includes('Oops')))
  await wait(200)
  const state = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.foxwarm-tool-card')]
    const live = name => cards.filter(card => card.textContent.includes(name))
    return {
      timeline: document.querySelectorAll('[data-chat-timeline]').length,
      questionCards: document.querySelectorAll('[data-ask-user-card], [data-ask-user-close]').length,
      askLinks: live('Oops').flatMap(card => [...card.querySelectorAll('a')]).length,
      close: live('q-1').length,
      deep: live('inspect').map(card => card.querySelector('.foxwarm-tool-call-summary').textContent.slice(0, 30)),
      ctl: live('session list').map(card => card.querySelector('.foxwarm-tool-call-summary').textContent.slice(0, 26)),
    }
  })
  assert.ok(state.timeline > 0, 'the timeline stays mounted')
  assert.equal(state.questionCards, 0, 'no question or closed-question card for a draft')
  assert.equal(state.askLinks, 0)
  assert.equal(state.close, 1)
  assert.deepEqual(state.deep, ['{"action":"inspect","args":[[['])
  assert.deepEqual(state.ctl, ['{"command":"session list",'])
  if (shots && view === 'detailed') { await scrollTo('q-1'); await shot('stream-unsafe-drafts-dark') }
})
