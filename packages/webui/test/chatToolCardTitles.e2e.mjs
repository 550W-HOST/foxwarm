import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Real Chat: a collapsed Detailed or Grouped tool card whose call states a summary (an exec or
// run_script purpose, a ctl caption, a Node or MCP tool's summary, a wait reason) shows it as
// its title, with the command as the tooltip and in the expanded card. Calls without one keep
// their command, path or arguments. The view menu's Summary / Command choice switches every
// card; Conversation's headers don't follow it.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl

const COMMAND = 'git grep -n "Briefly explain what you are waiting for" -- dotnet packages | cut -c1-200'
const SCRIPT = 'wf = "scripts/dev-workflow.py"\ncfg = call_tool("read", {"filePath": "workflow.yaml"})\nreturn call_tool("exec", {"command": "python3 " + wf, "summary": "Run the workflow"})'

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the tool card title browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('mode') || 'light' })
    let seq = 0
    const at = () => 1765000000000 + seq * 7000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const call = (id, name, args) => ({ functionCall: { id, name, args } })
    const result = (id, name, response, durationMs) => ({ functionResponse: { tool_use_id: id, name, response, ...(durationMs ? { executionTiming: { startedAt: at(), durationMs } } : {}) } })
    const messages = [
      row('user', [{ text: 'Change only the wording of the wait reason description.' }]),
      row('model', [
        call('c-exec', 'exec', { summary: "Find the wait tool's reason description", command: ${JSON.stringify(COMMAND)} }),
        call('c-plain', 'exec', { command: 'git status --short' }),
        call('c-script', 'run_script', { summary: 'Run the development workflow check', code: ${JSON.stringify(SCRIPT)} }),
        call('c-ctl', 'ctl', { command: 'skill load development-node', summary: 'Load the development Node skill' }),
        call('c-mcp', 'ctl', { command: 'tool call mcp:github/list_issues --args @args', values: { args: { repo: 'foxwarm', summary: 'List the open timeline issues' } } }),
        call('c-wait', 'wait', { reason: 'Waiting for the reviewer report', waitAnySessions: ['dev/review'] }),
        // An MCP tool named like the builtin wait: its reason is an ordinary argument.
        call('c-peer-wait', 'ctl', { command: 'tool call mcp:peer/wait --args @args', values: { args: { reason: 'Peer queue drained', target: 'jobs' } } }),
        call('c-read', 'read', { filePath: 'dotnet/Foxwarm/Tools/WaitToolDefinitions.cs' }),
      ]),
      row('tool', [
        result('c-exec', 'exec', { output: 'dotnet/Foxwarm/Tools/WaitToolDefinitions.cs:51: ["description"] = "Briefly explain what you are waiting for."' }, 1400),
        result('c-plain', 'exec', { output: ' M packages/webui/src/components/ToolTimelineItems.tsx' }),
        result('c-script', 'run_script', { result: 'workflow ok' }, 12000),
        result('c-ctl', 'ctl', { output: 'Skill: development-node' }),
        result('c-mcp', 'ctl', { output: '[]' }),
        result('c-wait', 'wait', { output: 'Waiting.' }),
        result('c-peer-wait', 'ctl', { output: 'drained' }),
        result('c-read', 'read', { output: '51: ["description"] = "Briefly explain what you are waiting for."' }),
      ]),
      row('model', [{ text: 'Found the description; changing it next.' }]),
    ]
    // Static prepared Conversation rows and the activity's technical details.
    const conversationRows = [
      { key: '1:0:user:0', kind: 'user', seq: 1, lastSeq: 1, literalUserText: true, message: messages[0] },
      { key: '2:0:activity:0', kind: 'activity', seq: 2, lastSeq: 3, partIndex: 0, role: 'model', timestamp: messages[1].__meta.timestamp,
        activity: { detailCount: 2, called: 8, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0 } },
      { key: '4:0:text:0', kind: 'text', seq: 4, lastSeq: 4, partIndex: 0,
        message: { role: 'model', __meta: { seq: 4, timestamp: messages[3].__meta.timestamp }, parts: [{ text: messages[3].parts[0].text }] } },
    ]
    const conversationDetails = {
      '2:0:activity:0': { historyVersion: 1, latestSeq: 4, row: '2:0:activity:0', throughSeq: 3, hasEarlier: false, hasLater: false,
        messages: [messages[1], messages[2]] },
    }
    const session = { id: 'fixture/titles', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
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
      if (url.includes('/history/conversation')) return conversationResponse(url, { historyVersion: 1, latestSeq: 4, hasEarlier: false, hasLater: false, rows: conversationRows })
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
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/titles': 'fixture/titles' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(
      <Chat sessionId="fixture/titles" canonicalSessionId="fixture/titles" sessionDisplayName="Tool card titles" timelineView={params.get('view') || 'detailed'} />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-tool-card-titles-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function mount({ view = 'detailed', mode = 'light', lang = 'en', titles } = {}) {
  await page.setViewport({ width: 900, height: 760, deviceScaleFactor: 2 })
  await page.goto(`${fixtureUrl}/?view=${view}&mode=${mode}&lang=${lang}`)
  await page.evaluate(value => { if (value) localStorage.setItem('foxwarm_tool_card_titles_v1', value); else localStorage.removeItem('foxwarm_tool_card_titles_v1') }, titles)
  await page.reload()
  await page.waitForSelector('[data-chat-timeline] .foxwarm-tool-card, [data-chat-timeline] [data-activity-toggle]', { timeout: 15000 })
  await page.evaluate(() => document.fonts.ready)
}

/** Each call card's tag, header text, summary-title marker and tooltip; a group card is left out. */
const headers = () => page.$$eval('[data-chat-timeline] .foxwarm-tool-card', cards => cards.filter(card => !card.querySelector('.foxwarm-tool-card')).map(card => {
  const summary = card.querySelector('.foxwarm-tool-call-summary')
  const marked = summary?.querySelector('[data-tool-summary-title]')
  return {
    tag: card.querySelector('.foxwarm-tool-tag')?.textContent?.trim(),
    text: summary?.textContent?.trim() ?? '',
    summaryTitle: !!marked,
    tooltip: marked?.getAttribute('title') ?? null,
    oneLine: summary ? summary.getBoundingClientRect().height <= 24 : null,
  }
}))

const byText = (list, text) => {
  const found = list.filter(card => card.text.includes(text))
  assert.equal(found.length, 1, `${text}: ${JSON.stringify(list, null, 1)}`)
  return found[0]
}

async function chooseTitles(value) {
  await page.click('[aria-label="Open session options"]')
  await page.waitForSelector('[data-session-ui-tool-titles]')
  await page.click(`[data-session-ui-tool-titles] [data-tool-titles="${value}"]`)
  assert.equal(await page.$eval(`[data-tool-titles="${value}"]`, node => node.getAttribute('aria-pressed')), 'true')
  await page.keyboard.press('Escape')
}

async function screenshot(name) {
  if (!shots) return
  await page.mouse.move(0, 0)
  const box = await page.$eval('[data-chat-timeline]', node => {
    const cards = [...node.querySelectorAll('.foxwarm-tool-card')].map(card => card.getBoundingClientRect())
    const top = Math.min(...cards.map(rect => rect.top)), bottom = Math.max(...cards.map(rect => rect.bottom))
    const rect = node.getBoundingClientRect()
    return { x: rect.left, y: Math.max(0, top - 60), width: rect.width, height: bottom - Math.max(0, top - 60) + 60 }
  })
  await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false, clip: box })
}

function assertSummaryTitles(list) {
  const exec = byText(list, "Find the wait tool's reason description")
  assert.ok(exec.summaryTitle && exec.tag === 'exec' && exec.oneLine, JSON.stringify(exec))
  assert.equal(exec.tooltip, COMMAND, 'the command is the tooltip')
  const script = byText(list, 'Run the development workflow check')
  assert.ok(script.summaryTitle && script.tag === 'run_script')
  assert.equal(script.tooltip, SCRIPT, 'the whole script is the tooltip')
  const ctl = byText(list, 'Load the development Node skill')
  assert.ok(ctl.summaryTitle)
  assert.equal(ctl.tooltip, 'ctl skill load development-node')
  const mcp = byText(list, 'List the open timeline issues')
  assert.ok(mcp.summaryTitle, 'an MCP tool summary')
  const wait = byText(list, 'Waiting for the reviewer report')
  assert.ok(wait.summaryTitle && wait.tag === 'wait')
  assert.equal(wait.text, 'Waiting for the reviewer report')
  assert.match(wait.tooltip, /waitAnySessions/)
  // No summary: the command and the path as before.
  const plain = byText(list, 'git status --short')
  assert.ok(!plain.summaryTitle && plain.tag === 'exec')
  const read = byText(list, 'WaitToolDefinitions.cs')
  assert.ok(!read.summaryTitle && read.tag === 'read')
  const peerWait = byText(list, 'Peer queue drained')
  assert.ok(!peerWait.summaryTitle && peerWait.text.includes('target: jobs'), JSON.stringify(peerWait))
}

function assertCommandTitles(list) {
  assert.deepEqual(list.filter(card => card.summaryTitle), [], 'no summary titles')
  for (const text of ['Briefly explain what you are waiting for', 'git status --short', 'scripts/dev-workflow.py', 'WaitToolDefinitions.cs', 'dev/review'])
    byText(list, text)
  for (const summary of ["Find the wait tool's reason description", 'Run the development workflow check', 'Load the development Node skill'])
    assert.ok(!list.some(card => card.text.includes(summary)), `${summary} stays out of the header`)
}

test('Detailed headers show stated summaries by default, with the command as tooltip and when expanded', async () => {
  await mount()
  await page.waitForSelector('[data-tool-summary-title]')
  assertSummaryTitles(await headers())
  await screenshot('detailed-summary-light')
  // Expanded: the command itself, in full.
  await page.$$eval('.foxwarm-tool-card', cards => cards.find(card => card.textContent.includes("Find the wait tool's reason description")).click())
  await page.waitForFunction(command => [...document.querySelectorAll('.foxwarm-tool-call-args')].some(node => node.textContent.includes(command)), { timeout: 5000 }, COMMAND)
  await sleep(450)
  await screenshot('detailed-summary-expanded-light')
})

test('the view menu switches Detailed headers to commands and back, and the choice persists', async () => {
  await mount()
  await page.waitForSelector('[data-tool-summary-title]')
  await chooseTitles('command')
  await page.waitForFunction(() => !document.querySelector('[data-tool-summary-title]'), { timeout: 5000 })
  assertCommandTitles(await headers())
  await screenshot('detailed-command-light')
  assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_tool_card_titles_v1')), 'command')
  await page.reload()
  await page.waitForSelector('[data-chat-timeline] .foxwarm-tool-card')
  assertCommandTitles(await headers())
  await chooseTitles('summary')
  await page.waitForSelector('[data-tool-summary-title]')
  assertSummaryTitles(await headers())
})

test('dark mode and zh-CN', async () => {
  await mount({ mode: 'dark' })
  await page.waitForSelector('[data-tool-summary-title]')
  assertSummaryTitles(await headers())
  await screenshot('detailed-summary-dark')
  await mount({ mode: 'dark', titles: 'command' })
  assertCommandTitles(await headers())
  await screenshot('detailed-command-dark')
  await mount({ lang: 'zh-CN' })
  await page.waitForSelector('[data-tool-summary-title]')
  await page.click('[aria-label="打开会话选项"]')
  await page.waitForSelector('[data-session-ui-tool-titles]')
  assert.deepEqual(await page.$eval('[data-session-ui-tool-titles]', node => [node.querySelector('legend').textContent, ...[...node.querySelectorAll('[data-tool-titles]')].map(option => option.textContent)]), ['工具卡片标题', '摘要', '命令'])
  if (shots) {
    const box = await page.$eval('[data-session-ui-settings-menu]', node => { const rect = node.getBoundingClientRect(); return { x: rect.left, y: rect.top, width: rect.width, height: rect.height } })
    await page.screenshot({ path: join(shots, 'menu-zh-CN.png'), captureBeyondViewport: false, clip: box })
  }
  await page.keyboard.press('Escape')
  await screenshot('detailed-summary-zh-CN')
})

test('Grouped member cards follow the choice', async () => {
  await mount({ view: 'grouped' })
  // A historical run is one counted group; open it to see its cards.
  if (!await page.$('[data-tool-summary-title]')) {
    await page.click('[data-chat-timeline] .foxwarm-tool-card .foxwarm-tool-header')
    await page.waitForSelector('[data-tool-summary-title]', { timeout: 5000 })
  }
  assertSummaryTitles(await headers())
  await sleep(450)
  await screenshot('grouped-summary-light')
  await chooseTitles('command')
  await page.waitForFunction(() => !document.querySelector('[data-tool-summary-title]'), { timeout: 5000 })
  assertCommandTitles(await headers())
  await chooseTitles('summary')
})

test('Conversation headers do not follow the choice and offer no switch', async () => {
  const conversation = async titles => {
    await mount({ view: 'conversation', titles })
    await page.click('[data-chat-timeline] [data-activity-toggle]')
    await page.waitForSelector('[data-chat-timeline] .foxwarm-tool-card', { timeout: 5000 })
    await sleep(450)
    return headers()
  }
  const summary = await conversation('summary')
  const command = await conversation('command')
  assert.deepEqual(command, summary)
  assert.equal(byText(summary, "Find the wait tool's reason description").tooltip, null, 'Conversation keeps its own header')
  byText(summary, 'git status --short')
  byText(summary, 'waitAnySessions')
  await page.click('[aria-label="Open session options"]')
  await page.waitForSelector('[data-session-ui-settings-menu]')
  assert.equal(await page.$('[data-session-ui-tool-titles]'), null)
})
