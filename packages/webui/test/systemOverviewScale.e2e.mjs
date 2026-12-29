import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// System › Overview at the scale of a large installation, over a fake realtime socket: about
// 3,000 Sessions in 20 Agents with a few active, 35 model keys, 7 providers with 2 busy, 35 Nodes
// with 10 online and 15 MCP servers. Only targets with work get cards; idle ones share one line
// per group, no wire leaves the Main server for a target in either layout, and a target that
// starts working is promoted to a card after those already shown, pulses unless motion is
// reduced, and leaves again a while after its work ends. Hovering or focusing a Session or Models
// row highlights what it relates to. In a pane (`pane`), the latest list fills the height the
// diagram leaves with whole rows, continues with earlier calls and holds still while pointed at.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light and dark, English and Chinese screenshots.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl

const NOW = Date.now()
const AGENTS = ['atlas', 'beacon', 'cobalt', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'iris', 'juniper', 'kestrel', 'lumen', 'meridian', 'nimbus', 'onyx', 'pylon', 'quartz', 'rivet', 'sable', 'tundra']
const SESSIONS = [939, 167, 218, 1, 2, 29, 1, 1458, 5, 1, 5, 61, 5, 8, 52, 1, 30, 13, 2, 12]
const PROVIDERS = [['relay', 'openai-ws'], ['relay-completions', 'openai-completions'], ['anthropic', 'anthropic'], ['google', 'openai-ws'], ['homelab', 'openai-completions'], ['openai', 'openai-ws'], ['local', 'openai-responses']]
const ONLINE = [['master', 'main'], ['build-01', 'cli'], ['build-02', 'cli'], ['build-03', 'cli'], ['build-04', 'cli'], ['desk-01', 'app'], ['shell-01', 'shell'], ['gpu-01', 'cli'], ['sandbox', 'provider'], ['mac-01', 'cli']]
const MCP = ['docs-search', 'web-search', 'issue-tracker', 'wiki', 'calendar', 'mail', 'files', 'metrics', 'alerts', 'ci', 'registry', 'translate', 'maps', 'weather', 'notes']

function topology() {
  const routes = [
    { key: 'opus', provider: 'anthropic', targets: ['anthropic/claude-large'] },
    { key: 'astra', provider: 'relay', targets: ['relay/reasoner'] },
    { key: 'sol', provider: 'relay', targets: ['relay/careful'] },
    ...Array.from({ length: 32 }, (_, index) => ({ key: `key-${String(index + 1).padStart(2, '0')}`, provider: PROVIDERS[index % PROVIDERS.length][0] })),
  ]
  return {
    sessions: { total: SESSIONS.reduce((sum, value) => sum + value, 0) },
    agents: AGENTS.map((agent, index) => ({ agent, sessions: SESSIONS[index] })),
    models: { default: 'sol', routes, providers: PROVIDERS.map(([key, type]) => ({ key, type })) },
    rules: { available: true, defaultAction: 'allow', rules: 66, agentLayers: 4 },
    nodes: [
      ...ONLINE.map(([id, kind]) => ({ id, name: id, kind, online: true })),
      ...Array.from({ length: 25 }, (_, index) => ({ id: `retired-${String(index + 1).padStart(2, '0')}`, kind: 'provider', online: false })),
    ],
    mcp: MCP.map((name, index) => ({ name, enabled: index % 3 !== 0, transport: index % 4 === 1 ? 'stdio' : 'streamable-http', status: index % 5 === 2 ? 'ok' : undefined })),
    inputs: { channels: [{ id: 'chat-bridge', type: 'qq', running: false, enabled: false }, { id: 'telegram', type: 'telegram', running: true, enabled: true }], webhooks: [], mcpClients: 1, timers: 4 },
  }
}

const busyRows = [
  { id: 'harbor/timeline-align', agent: 'harbor', active: true, name: '多会话并行时的时间线对齐检查', state: 'llm-failed', since: NOW - 9000 },
  { id: 'harbor/node-fold', agent: 'harbor', active: true, name: '节点列表中已删除节点的折叠显示', state: 'requesting-model', requestModel: 'opus', since: NOW - 4000 },
  { id: 'harbor/build-check', agent: 'harbor', active: true, name: 'Release build check', node: 'build-02', state: 'running-tool', since: NOW - 6000, tool: { source: 'node', name: 'exec', node: 'build-02' } },
  { id: 'kestrel/push-triage', agent: 'kestrel', active: true, name: 'Mobile client push notification triage', state: 'requesting-model', requestModel: 'astra', since: NOW - 3000 },
  { id: 'kestrel/parser-import', agent: 'kestrel', active: true, name: 'Clean-room import of the parser', state: 'requesting-model', requestModel: 'astra', since: NOW - 1000 },
]
const busyFlights = {
  models: [
    { id: 11, sessionId: 'harbor/node-fold', purpose: 'normal-turn', route: 'opus', model: 'anthropic/claude-large', provider: 'anthropic', attempt: 1, startedAt: NOW - 4000, firstAt: NOW - 2500 },
    { id: 12, sessionId: 'kestrel/push-triage', purpose: 'normal-turn', route: 'astra', model: 'relay/reasoner', provider: 'relay', attempt: 1, startedAt: NOW - 3000 },
    { id: 13, sessionId: 'kestrel/parser-import', purpose: 'normal-turn', route: 'astra', model: 'relay/reasoner', provider: 'relay', attempt: 1, startedAt: NOW - 1000 },
  ],
  tools: [{ id: 21, sessionId: 'harbor/build-check', tool: { source: 'node', name: 'exec', node: 'build-02' }, startedAt: NOW - 6000 }],
  asks: [],
}
const recent = [
  { kind: 'tool', id: 5, sessionId: 'kestrel/main', tool: { source: 'builtin', name: 'run_script' }, startedAt: NOW - 3100, endedAt: NOW - 3000, ok: true },
  { kind: 'tool', id: 4, sessionId: 'kestrel/main', tool: { source: 'node', name: 'exec', node: 'master' }, startedAt: NOW - 5100, endedAt: NOW - 5030, ok: true },
  { kind: 'model', id: 3, sessionId: 'harbor/main', route: 'sol', model: 'relay/careful', provider: 'relay', attempt: 1, startedAt: NOW - 9000, endedAt: NOW - 7000, outcome: 'ok' },
]
const counters = { windowMinutes: 15, modelRequests: 144, providerErrors: 0, toolCalls: 322, asked: 0, denied: 0, inputs: 8, messages: 8 }
const snapshots = {
  busy: { type: 'overview-snapshot', at: NOW, topology: topology(), sessions: busyRows, inFlight: busyFlights, recent, cooldowns: [], counters },
  quiet: { type: 'overview-snapshot', at: NOW, topology: topology(), sessions: [], inFlight: { models: [], tools: [], asks: [] }, recent: [], cooldowns: [], counters: { ...counters, modelRequests: 0, toolCalls: 0, inputs: 0, messages: 0 } },
}

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the Overview scale browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import SystemOverview from './src/components/SystemOverview'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('mode') === 'dark' ? 'dark' : 'light' })
    const snapshots = ${JSON.stringify(snapshots)}
    // The realtime socket: answers the overview topic with the chosen snapshot; the test sends
    // later frames with window.overviewEmit.
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; window.overviewSocket = this; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) {
        const payload = JSON.parse(raw)
        if (payload.type !== 'set-subscriptions') return
        queueMicrotask(() => {
          this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: {} })
          this.emit({ type: 'subscriptions-applied', revision: payload.revision })
          const id = payload.overview?.id
          if (id && id !== window.overviewId) { window.overviewId = id; this.emit({ ...snapshots[params.get('data') || 'busy'], overviewId: id }) }
        })
      }
    }
    window.WebSocket = Socket
    // The Activity index: \`past\` earlier calls, one a minute, newest first.
    window.fetch = async () => new Response(JSON.stringify({ hasMore: false, next: null, items: Array.from({ length: Number(params.get('past') || 0) }, (_, index) => ({
      key: 'k' + index, sessionId: 'atlas/past-' + index, tool: 'read', source: 'node', server: null, node: 'build-01', startedAt: ${NOW} - (index + 1) * 60000, durationMs: 20, outcome: index % 9 === 4 ? 'error' : 'ok', rules: null })) }), { headers: { 'Content-Type': 'application/json' } })
    window.overviewEmit = frame => window.overviewSocket.emit({ ...frame, at: Date.now(), overviewId: window.overviewId })
    const noop = () => {}
    const actions = window.overviewActions = []
    // \`pane\`: the section's place in Management, as SystemView lays it out.
    const Frame = ({ children }) => params.get('pane') ? <div data-pane style={{ height: '100vh', overflowY: 'auto', padding: '0 16px' }}><div className="h-full"><div className="flex min-h-full flex-col pb-4">{children}</div></div></div>
      : <div style={{ padding: '16px 24px' }}>{children}</div>
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(
      <Frame>
        <SystemOverview phone={params.has('phone')} onShowTimeline={noop} onOpenSession={noop} onInspectSession={noop} onShowAgent={noop} onShowNodes={noop} onShowSection={noop} onShowActivity={filters => actions.push(filters)} />
      </Frame>))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'system-overview-scale-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, outdir: 'overview-scale-fixture', loader: { '.css': 'css' }, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  // The app's stylesheet, then the component styles this bundle imports.
  const output = type => bundle.outputFiles.filter(file => file.path.endsWith(type)).map(file => file.text).join('\n')
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>${output('.css')}</style><style>html,body,#root{margin:0;height:auto;overflow:visible;background:var(--foxwarm-color-bg)}</style></head><body><div id="root"></div><script>${output('.js')}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function mount({ data = 'busy', lang = 'en', mode = 'light', width = 1480, height: viewport = 940, motion = 'reduce', query = '' } = {}) {
  await page.setViewport({ width, height: viewport, deviceScaleFactor: shots ? 2 : 1 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: motion }])
  await page.goto(`${fixtureUrl}/?data=${data}&lang=${lang}&mode=${mode}${query}`)
  await page.waitForSelector('[data-system-overview][data-overview-ready]', { timeout: 15000 })
  await page.evaluate(() => document.fonts.ready)
  await sleep(300)
  const height = await page.$eval('[data-system-overview]', node => Math.round(node.getBoundingClientRect().height))
  if (shots && width === 1480) await page.screenshot({ path: join(shots, `overview-${data}-${mode}-${lang}.png`), fullPage: true })
  return height
}

const cards = selector => page.$$eval(selector, nodes => nodes.map(node => node.getAttribute('data-ov-target')))
const wires = () => page.$$eval('[data-wire]', nodes => nodes.map(node => [node.getAttribute('data-wire'), node.getAttribute('data-state')]))

test('only targets with work get cards; idle ones share a line and have no wires', async () => {
  const height = await mount()
  console.log(JSON.stringify({ overviewHeight: height }))
  assert.deepEqual(await cards('.ov-api[data-ov-target]'), ['api:anthropic', 'api:relay'])
  assert.match(await page.$eval('[data-ov-idle="api"]', node => node.textContent), /^Idle: relay-completions · google · homelab · openai · \+1$/)
  assert.deepEqual(await cards('.ov-trow[data-ov-target^="node:"]'), ['node:build-02'])
  assert.equal(await page.$eval('[data-ov-target="node:build-02"] .ov-right', node => node.textContent), '1 running · 1 active')
  assert.match(await page.$eval('[data-ov-idle="node"]', node => node.textContent), /^Idle: master · build-01 · build-03 · build-04 · \+5 · 25 offline$/)
  assert.deepEqual(await cards('.ov-trow[data-ov-target^="mcp:"]'), [])
  assert.equal(await page.$eval('[data-ov-idle="mcp"]', node => node.textContent), '15 servers, none in use')
  // No standby wires and none to a target: only the three requests to their keys and the exec to the rules.
  const drawn = await wires()
  assert.ok(drawn.every(([, state]) => state === 'lit' || state === 'flow' || state === 'linger'), JSON.stringify(drawn))
  assert.deepEqual(drawn.map(([id]) => id).sort(), [
    'sm|harbor/node-fold|opus', 'sm|kestrel/parser-import|astra', 'sm|kestrel/push-triage|astra', 'sr|harbor/build-check',
  ])
  // A Session's name takes the free width: these fit without truncating.
  for (const id of ['harbor/timeline-align', 'harbor/node-fold']) {
    const fits = await page.$eval(`[data-overview-session="${id}"] .ov-sid`, node => node.scrollWidth <= node.clientWidth)
    assert.ok(fits, id + ' is truncated')
  }
  assert.ok(height < 1000, `the Overview is ${height} px tall`)
})

test('a target that starts working is promoted after the shown cards and leaves after its linger', async () => {
  await mount()
  await page.evaluate(() => window.overviewEmit({ type: 'overview-delta', events: [
    { kind: 'model', phase: 'start', id: 31, sessionId: 'kestrel/main', purpose: 'normal-turn', route: 'key-04', model: 'google/flash', provider: 'google', attempt: 1, at: Date.now() },
    { kind: 'tool', phase: 'start', id: 32, sessionId: 'kestrel/main', tool: { source: 'mcp', name: 'search', server: 'wiki' }, at: Date.now() },
    { kind: 'tool', phase: 'start', id: 33, sessionId: 'harbor/main', tool: { source: 'node', name: 'exec', node: 'build-01' }, at: Date.now() },
  ], sessions: [{ id: 'kestrel/main', agent: 'kestrel', active: true, state: 'requesting-model', since: Date.now() }, { id: 'harbor/main', agent: 'harbor', active: true, state: 'running-tool', since: Date.now() }] }))
  await page.waitForSelector('[data-ov-target="api:google"]')
  // New cards come after the ones already shown, whatever their configured order.
  assert.deepEqual(await cards('.ov-api[data-ov-target]'), ['api:anthropic', 'api:relay', 'api:google'])
  assert.deepEqual(await cards('.ov-trow[data-ov-target^="node:"]'), ['node:build-02', 'node:build-01'])
  assert.deepEqual(await cards('.ov-trow[data-ov-target^="mcp:"]'), ['mcp:wiki'])
  assert.match(await page.$eval('[data-ov-idle="mcp"]', node => node.textContent), /^Idle: docs-search · web-search · issue-tracker · calendar · \+10$/)
  assert.ok((await wires()).some(([id, state]) => id === 'sr|kestrel/main' && state === 'lit'))
  assert.deepEqual((await wires()).map(([id]) => id.split('|')[0]).filter(kind => kind !== 'sm' && kind !== 'sr'), [], 'nothing reaches the new cards')
  assert.equal(await page.$('[data-ov-target][data-pulse]'), null, 'no pulse with reduced motion')
  await page.evaluate(() => window.overviewEmit({ type: 'overview-delta', events: [
    { kind: 'model', phase: 'end', id: 31, outcome: 'ok', at: Date.now() },
    { kind: 'tool', phase: 'end', id: 32, ok: true, at: Date.now() },
    { kind: 'tool', phase: 'end', id: 33, ok: true, at: Date.now() },
  ], sessions: [{ id: 'kestrel/main', agent: 'kestrel', active: false }, { id: 'harbor/main', agent: 'harbor', active: false }] }))
  // The cards stay for a while, without an in-flight count, then fold back into the idle line.
  await sleep(500)
  assert.deepEqual(await cards('.ov-api[data-ov-target]'), ['api:anthropic', 'api:relay', 'api:google'])
  assert.equal(await page.$eval('[data-ov-target="api:google"]', node => node.querySelector('.ov-pill')?.textContent || ''), '')
  await page.waitForFunction(() => !document.querySelector('[data-ov-target="api:google"], [data-ov-target="mcp:wiki"], [data-ov-target="node:build-01"]'), { timeout: 16000 })
  assert.deepEqual(await cards('.ov-api[data-ov-target]'), ['api:anthropic', 'api:relay'])
  assert.equal(await page.$eval('[data-ov-idle="mcp"]', node => node.textContent), '15 servers, none in use')
  // Their finished wires have faded too.
  assert.ok(!(await wires()).some(([id]) => id.includes('kestrel/main') || id.includes('harbor/main')))
})

test('a target card pulses once when a request or call reaches it', async () => {
  await mount({ motion: 'no-preference' })
  await page.evaluate(() => window.overviewEmit({ type: 'overview-delta', events: [
    { kind: 'model', phase: 'first', id: 12, at: Date.now() },
    { kind: 'tool', phase: 'start', id: 34, sessionId: 'harbor/main', tool: { source: 'node', name: 'exec', node: 'build-02' }, at: Date.now() },
  ] }))
  await page.waitForSelector('[data-ov-target="api:relay"][data-pulse]')
  const pulse = selector => page.$eval(selector, node => [node.dataset.pulse, getComputedStyle(node, '::after').animationName])
  assert.deepEqual(await pulse('[data-ov-target="api:relay"]'), ['a', 'ov-pulse-a'], 'the first output from relay')
  assert.deepEqual(await pulse('[data-ov-target="node:build-02"]'), ['a', 'ov-pulse-a'])
  assert.equal(await page.$('[data-ov-target="api:anthropic"][data-pulse]'), null)
  // The next start there restarts it with the twin animation.
  await page.evaluate(() => window.overviewEmit({ type: 'overview-delta', events: [
    { kind: 'tool', phase: 'start', id: 35, sessionId: 'harbor/main', tool: { source: 'node', name: 'exec', node: 'build-02' }, at: Date.now() },
  ] }))
  await page.waitForSelector('[data-ov-target="node:build-02"][data-pulse="b"]')
  assert.deepEqual(await pulse('[data-ov-target="node:build-02"]'), ['b', 'ov-pulse-b'])
})

test('hovering or focusing a row highlights its model keys, APIs and Nodes; at about 1,000 px wires stay inside the Main server', async () => {
  await mount({ width: 1040 })
  assert.equal(await page.$eval('[data-system-overview]', node => node.dataset.mode), 'stacked')
  const related = () => page.$$eval('[data-related="true"]:is([data-ov-target], [data-ov-anchor])', nodes => nodes.map(node => node.dataset.ovTarget || node.dataset.ovAnchor).sort())
  const faded = () => page.$$eval('[data-related="false"]:is([data-ov-target], [data-ov-anchor])', nodes => nodes.map(node => node.dataset.ovTarget || node.dataset.ovAnchor).sort())
  // Every wire sits inside the Main server's box, away from the target cards under it.
  const outside = await page.evaluate(() => {
    const main = document.querySelector('.ov-main').getBoundingClientRect()
    return [...document.querySelectorAll('[data-wire]')].filter(path => { const box = path.getBoundingClientRect(); return box.bottom > main.bottom + 1 || box.right > main.right + 1 }).map(path => path.dataset.wire)
  })
  assert.deepEqual(outside, [])
  assert.equal((await wires()).length, 4)
  assert.equal(await page.$('[data-linked]'), null, 'nothing recedes until a row is pointed at')

  await page.hover('[data-overview-session="harbor/build-check"]')
  await page.waitForSelector('[data-linked]')
  assert.deepEqual(await related(), ['node:build-02', 's:harbor/build-check'])
  assert.ok((await faded()).includes('api:anthropic'))
  assert.deepEqual(await page.$$eval('[data-wire][data-related="true"]', nodes => nodes.map(node => node.dataset.wire)), ['sr|harbor/build-check'])
  await page.hover('[data-overview-session="harbor/node-fold"]')
  await page.waitForSelector('[data-ov-target="api:anthropic"][data-related="true"]')
  assert.deepEqual(await related(), ['api:anthropic', 'mk:opus', 's:harbor/node-fold'])
  await page.mouse.move(2, 2)
  await page.waitForFunction(() => !document.querySelector('[data-linked]'))

  // A Models row with the keyboard: its API and the Sessions requesting it.
  await page.focus('[data-ov-anchor="mk:astra"]')
  await page.waitForSelector('[data-linked]')
  assert.deepEqual(await related(), ['api:relay', 'mk:astra', 's:kestrel/parser-import', 's:kestrel/push-triage'])
  await page.evaluate(() => document.activeElement.blur())
  await page.waitForFunction(() => !document.querySelector('[data-linked]'))

  // A followed Session keeps its highlight.
  await page.click('[data-overview-session="kestrel/push-triage"]')
  await page.mouse.move(2, 2)
  await page.evaluate(() => document.activeElement.blur())
  await page.waitForSelector('[data-overview-trace="kestrel/push-triage"]')
  assert.deepEqual(await related(), ['api:relay', 'mk:astra', 's:kestrel/push-triage'])

  // Hover comes before keyboard focus, and focus before the followed Session.
  await page.focus('[data-ov-anchor="mk:opus"]')
  await page.waitForSelector('[data-ov-target="api:anthropic"][data-related="true"]')
  assert.deepEqual(await related(), ['api:anthropic', 'mk:opus', 's:harbor/node-fold'])
  await page.hover('[data-overview-session="harbor/build-check"]')
  await page.waitForSelector('[data-ov-target="node:build-02"][data-related="true"]')
  await page.mouse.move(2, 2)
  await page.waitForSelector('[data-ov-target="api:anthropic"][data-related="true"]')
  assert.deepEqual(await related(), ['api:anthropic', 'mk:opus', 's:harbor/node-fold'], 'the focused row again, not the followed Session')
  await page.evaluate(() => document.activeElement.blur())
  await page.waitForSelector('[data-ov-target="api:relay"][data-related="true"]')

  // A resynchronizing snapshot without some rows: the busy one, minus their Sessions.
  const without = (...ids) => ({ ...snapshots.busy, sessions: busyRows.filter(row => !ids.includes(row.id)), inFlight: { ...busyFlights, models: busyFlights.models.filter(flight => !ids.includes(flight.sessionId)) } })
  const emit = frame => page.evaluate(value => window.overviewEmit(value), frame)
  // The followed Session's row leaves: its trace stays, and nothing recedes.
  await emit(without('kestrel/push-triage'))
  await page.waitForFunction(() => !document.querySelector('[data-overview-session="kestrel/push-triage"]'))
  assert.ok(await page.$('[data-overview-trace="kestrel/push-triage"]'))
  assert.equal(await page.$('[data-linked]'), null, 'no highlight without the followed row')
  await page.click('[data-overview-trace-action="close"]')

  // The hovered row leaves: no leave event comes, and nothing stays dimmed, also once it is back.
  await page.hover('[data-overview-session="kestrel/parser-import"]')
  await page.waitForSelector('[data-linked]')
  await emit(without('kestrel/push-triage', 'kestrel/parser-import'))
  await page.waitForFunction(() => !document.querySelector('[data-overview-session="kestrel/parser-import"]'))
  await page.mouse.move(2, 2)
  await page.waitForFunction(() => !document.querySelector('[data-linked]'))
  await emit(snapshots.busy)
  await page.waitForSelector('[data-overview-session="kestrel/parser-import"]')
  await sleep(100)
  assert.equal(await page.$('[data-linked]'), null, 'the row coming back does not link on its own')
})

const latest = () => page.evaluate(() => {
  const list = document.querySelector('.ov-latest ul'), pane = document.querySelector('[data-pane]')
  const rows = [...list.children], box = list.getBoundingClientRect()
  return { count: rows.length, row: rows[0]?.offsetHeight, room: Math.floor((list.clientHeight + 0.5) / (rows[0]?.offsetHeight || 26)), clipped: rows.some(row => row.getBoundingClientRect().bottom > box.bottom + 1),
    scrolls: pane ? pane.scrollHeight > pane.clientHeight : null, top: box.top, texts: rows.map(row => row.querySelector('.ov-entry').textContent) }
})
const settledLatest = async count => { await page.waitForFunction(n => document.querySelectorAll('[data-overview-latest]').length === n, {}, count); return latest() }
const finish = (id, name) => page.evaluate((id, name) => window.overviewEmit({ type: 'overview-delta', events: [
  { kind: 'tool', phase: 'start', id, sessionId: 'harbor/main', tool: { source: 'builtin', name }, at: Date.now() }, { kind: 'tool', phase: 'end', id, ok: true, at: Date.now() },
] }), id, name)

test('the latest list fills the height the diagram leaves with whole rows, at least 3', async () => {
  const seen = []
  for (const height of [560, 1000, 1200]) {
    await mount({ height, query: '&pane=1&past=40' })
    const list = await latest()
    assert.equal(list.count, Math.max(3, list.room), `rows at ${height} px`)
    assert.equal(list.clipped, false)
    seen.push(list)
  }
  assert.equal(seen[0].count, 3)
  assert.equal(seen[0].scrolls, true, 'a short pane scrolls as a whole')
  assert.ok(seen[1].count > 3 && seen[2].count > seen[1].count, JSON.stringify(seen.map(list => list.count)))
  assert.equal(seen[2].scrolls, false)
  // The feed's own three come first, then what finished before it.
  assert.match(seen[2].texts[0], /kestrel\/main.*run_script/)
  assert.match(seen[2].texts[3], /atlas\/past-0.*read on build-01/)
  // Resizing the pane changes the count; the wires still meet their rows.
  await page.setViewport({ width: 1480, height: 1000 })
  await settledLatest(seen[1].count)
  await page.setViewport({ width: 1480, height: 1440 })
  await page.waitForFunction(() => document.querySelectorAll('[data-overview-latest]').length > 20)
  const tall = await latest()
  assert.equal(tall.count, tall.room, `40 kept rows fill 1,440 px (${tall.room} fit)`)
  const gap = await page.evaluate(() => {
    const path = document.querySelector('[data-wire="sr|harbor/build-check"]'), start = path.getPointAtLength(0), stage = document.querySelector('.ov-stage').getBoundingClientRect()
    const row = document.querySelector('[data-overview-session="harbor/build-check"]').getBoundingClientRect()
    return Math.abs(stage.top + start.y - (row.top + row.height / 2))
  })
  assert.ok(gap < 6, `the wire starts ${gap} px from its row`)
  await page.click('[data-overview-latest-all]')
  assert.deepEqual(await page.evaluate(() => window.overviewActions), [{ kind: 'all' }])
  // With few entries the list doesn't grow into a large empty box.
  await mount({ height: 1440, query: '&pane=1&past=0' })
  assert.deepEqual([(await latest()).count, (await latest()).room], [3, 8])
  // A phone shows a fixed number.
  await mount({ width: 390, height: 844, query: '&phone=1&past=40' })
  assert.equal((await latest()).count, 5)
})

test('the latest list holds still under the mouse or keyboard focus', async () => {
  await mount({ height: 1000, query: '&pane=1&past=40' })
  const before = await latest()
  await page.hover('[data-overview-latest]')
  await page.waitForSelector('[data-overview-held]')
  await finish(51, 'held_call')
  // The diagram gains a row and a card meanwhile; the list stays where it is.
  await page.evaluate(() => window.overviewEmit({ type: 'overview-delta', events: [], sessions: Array.from({ length: 9 }, (_, index) => ({ id: `${['rivet', 'sable', 'iris'][index % 3]}/new-${index}`, agent: ['rivet', 'sable', 'iris'][index % 3], active: true, state: 'requesting-model', since: Date.now() })) }))
  await page.waitForSelector('[data-overview-session="iris/new-2"]')
  await sleep(100)
  const held = await latest()
  assert.deepEqual([held.texts, held.top], [before.texts, before.top])
  await page.mouse.move(2, 2)
  await page.waitForFunction(() => !document.querySelector('[data-overview-held]') && document.querySelector('[data-overview-latest]').textContent.includes('held_call'))
  assert.ok((await latest()).top > before.top, 'the diagram takes its height again')
  // The list drops the rows that no longer fit a frame later; focus holds what it shows then.
  await page.waitForFunction(() => {
    const fits = () => { const list = document.querySelector('.ov-latest ul'); return list.children.length === Math.max(3, Math.floor((list.clientHeight + 0.5) / list.children[0].offsetHeight)) }
    return fits() && new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(fits()))))
  })

  await page.focus('[data-overview-latest-all]')
  await page.keyboard.press('Tab')
  await page.waitForSelector('[data-overview-held]')
  const read = (await latest()).texts
  await finish(52, 'focus_call')
  await sleep(100)
  // Moving between rows keeps the hold: the next row is the one that was next.
  await page.keyboard.press('Tab')
  await sleep(100)
  assert.deepEqual((await latest()).texts, read)
  assert.equal(await page.evaluate(() => document.activeElement.querySelector('.ov-entry').textContent), read[1])
  await page.evaluate(() => document.activeElement.blur())
  await page.waitForFunction(() => document.querySelector('[data-overview-latest]').textContent.includes('focus_call'))
})

test('keyboard focus in the diagram gives it its height back while the mouse holds the list', async () => {
  await mount({ height: 1000, query: '&pane=1&past=40' })
  await page.hover('[data-overview-latest]')
  await page.waitForSelector('[data-overview-held]')
  await page.evaluate(() => window.overviewEmit({ type: 'overview-delta', events: [], sessions: Array.from({ length: 9 }, (_, index) => {
    const agent = ['rivet', 'sable', 'iris'][index % 3]
    return { id: `${agent}/new-${index}`, agent, active: true, state: 'requesting-model', since: Date.now() }
  }) }))
  await page.waitForSelector('[data-overview-session="iris/new-2"]')
  const clipped = () => page.evaluate(() => {
    const stage = document.querySelector('.ov-stage')
    return [...stage.querySelectorAll('button')].filter(button => button.getBoundingClientRect().bottom > stage.getBoundingClientRect().bottom + 1).length
  })
  assert.ok(await clipped() > 0, 'the held diagram hides its new rows')
  await page.focus('[data-overview-latest-all]')
  await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift')
  await sleep(100)
  assert.ok(await page.evaluate(() => document.querySelector('.ov-stage').contains(document.activeElement)), 'focus moved into the diagram')
  assert.equal(await clipped(), 0)
})

test('the trace goes to the shorter column', async () => {
  await mount({ height: 1000, query: '&pane=1' })
  const heights = () => page.$eval('.ov-main', node => node.offsetHeight)
  const before = await heights()
  await page.click('[data-overview-session="kestrel/push-triage"]')
  await page.waitForSelector('.ov-sessions [data-overview-trace]')
  const after = await heights(), trace = await page.$eval('[data-overview-trace]', node => node.offsetHeight)
  assert.ok(after - before < trace, `the Main server grew from ${before} to ${after} px`)
  await page.click('[data-overview-trace-action="close"]')
  await page.waitForFunction(() => !document.querySelector('[data-overview-trace]'))
})

test('nothing active, and Chinese copy, light and dark', async () => {
  const quiet = await mount({ data: 'quiet' })
  assert.equal(await page.$eval('[data-overview-latest-none]', node => node.textContent), 'Finished model requests and tool calls appear here.')
  console.log(JSON.stringify({ quietHeight: quiet }))
  assert.deepEqual(await cards('.ov-api[data-ov-target], .ov-trow[data-ov-target]'), [])
  assert.deepEqual(await wires(), [])
  assert.match(await page.$eval('[data-ov-idle="api"]', node => node.textContent), /^Idle: relay · relay-completions · anthropic · google · \+3$/)
  if (shots) {
    await mount({ mode: 'dark' })
    await mount({ data: 'quiet', mode: 'dark', lang: 'zh-CN' })
  }
  await mount({ lang: 'zh-CN' })
  assert.match(await page.$eval('[data-ov-idle="api"]', node => node.textContent), /^空闲：relay-completions · google · homelab · openai · \+1$/)
  assert.equal(await page.$eval('[data-ov-idle="mcp"]', node => node.textContent), '15 个服务器，暂无调用')
  assert.match(await page.$eval('[data-ov-idle="node"]', node => node.textContent), /25 个离线$/)
  if (shots) await mount({ lang: 'zh-CN', mode: 'dark' })
})
