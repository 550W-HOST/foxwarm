import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Real Chat over a scripted history: on desktop a request's usage badge opens its response. It
// ends the header line of the first reasoning card that is shown (after its token count), else the
// first call card of the batch; tool durations stay on their own cards. A plain reply has
// it on its first line, a collapsed group its aggregate header badge, and phones the row under each response.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the usage badge browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.has('dark') ? 'dark' : 'light' })
    let seq = 0
    const at = () => 1765000020000 + seq * 1000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const usage = (durationMs, reasoningTokens) => ({ usage: { cachedTokens: 80000, inputTokens: 1200, outputTokens: 40, ...(reasoningTokens === undefined ? {} : { reasoningTokens }) }, modelId: 'local/wire', llmRequestTiming: { startedAt: at() - durationMs, completedAt: at(), durationMs } })
    const exec = (id, command) => ({ functionCall: { id, name: 'exec', args: { command } } })
    const result = (id, durationMs) => ({ functionResponse: { tool_use_id: id, name: 'exec', response: { output: 'ok' }, executionTiming: { startedAt: at() - durationMs, completedAt: at(), durationMs } } })
    const messages = [
      row('user', [{ text: 'Run the checks.' }]),
      // Reasoning, then two parallel calls: the badge ends the reasoning header.
      row('model', [{ thinking: 'REASONED-BATCH: run lint and tests in parallel.' }, exec('lint', 'npm run lint'), exec('unit', 'npm test')], usage(11000, 512)),
      row('tool', [result('lint', 2500), result('unit', 3500)]),
      // Two parallel calls without reasoning: the first call carries the badge, the second only its duration.
      row('model', [exec('build-a', 'npm run build:a'), exec('build-b', 'npm run build:b')], usage(18000)),
      row('tool', [result('build-a', 4000), result('build-b', 6000)]),
      // Reasoning with nothing to show hands its tokens to the first call, which also gets the badge.
      row('model', [{ thinking: '' }, exec('status-a', 'git status --short'), exec('status-b', 'git diff --stat')], usage(7000, 64)),
      row('tool', [result('status-a', 1500), result('status-b', 1200)]),
      // Reasoning, a reply and a call in one response. In Grouped its reasoning folds into the
      // group before it, while the call starts the next group.
      row('model', [{ thinking: 'MIXED-THINKING: check the target first.' }, { text: 'MIXED-TEXT: checking the deploy target first.' }, exec('deploy', 'npm run deploy -- --target staging')], usage(6000, 32)),
      row('tool', [result('deploy', 2200)]),
      // Reasoning and a reply, no calls: the badge ends the reasoning header, no row under the reply.
      row('model', [{ thinking: 'REASONED-TEXT: deployed, summarise.' }, { text: 'REASONED-REPLY: lint, tests and both builds pass; staging is deployed.' }], usage(9000, 128)),
      row('user', [{ text: 'Thanks.' }]),
      row('model', [{ text: 'PLAIN-REPLY: you are welcome.' }], usage(5000)),
    ]
    // One Responses request persisted as two segments: reasoning and commentary first, then the
    // call with the request's usage.
    if (params.get('segments')) messages.push(
      row('user', [{ text: 'Segmented request.' }]),
      row('model', [{ thinking: 'SEG-THINKING: plan the check.' }, { text: 'SEG-COMMENTARY: checking now.', phase: 'commentary' }], { llmRequestId: 'request-seg', llmSegment: { outputStart: 0, outputEndExclusive: 2, complete: false } }),
      row('model', [exec('seg-run', 'npm run seg')], { ...usage(8000, 16), llmRequestId: 'request-seg', llmSegment: { outputStart: 2, outputEndExclusive: 3, complete: true } }),
      row('tool', [result('seg-run', 1500)]),
      row('model', [{ text: 'SEG-REPLY: done.' }], usage(3000)),
    )
    const session = { id: 'fixture/usage', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    window.fetch = async input => {
      const url = String(input)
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
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/usage': 'fixture/usage' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    setLocalePreference('en').then(() => createRoot(document.getElementById('root')).render(<Chat historyMode="active" sessionId="fixture/usage" canonicalSessionId="fixture/usage" sessionDisplayName="Usage" timelineView={params.get('view') || 'detailed'} showUsageBadge={!params.has('noUsage')} fullWidth />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-usage-first-header-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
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

async function mount(view, width = 1200, height = 1400, extra = '') {
  await page.setViewport({ width, height })
  await page.goto(`${fixtureUrl}/?view=${view}${extra}`, { waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes(location.search.includes('segments') ? 'SEG-REPLY' : 'PLAIN-REPLY'))
  await wait(300)
}
const shot = async name => {
  if (!shots) return
  await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 0 })
  await wait(100)
  await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false })
}

/**
 * Where each badge of the committed timeline sits, in document order: the header (reasoning or
 * call card, with its own text) whose line it ends, a group header, a reply's first line, or a row
 * under a response.
 */
const badgeHosts = () => page.$$eval('[data-chat-timeline="committed"] [data-usage-badge]', badges => badges.map(badge => {
  const reasoning = badge.closest('[data-model-thread-card="reasoning"]')
  if (reasoning) {
    const header = reasoning.querySelector('.foxwarm-reasoning-header')
    const tokens = header.querySelector('[data-reasoning-tokens]')
    return {
      host: 'reasoning',
      text: reasoning.querySelector('.foxwarm-reasoning-preview')?.textContent || '',
      last: header.lastElementChild.contains(badge),
      afterTokens: !tokens || tokens.getBoundingClientRect().right <= badge.getBoundingClientRect().left,
      // The line inside the header's own padding.
      headerHeight: header.getBoundingClientRect().height - parseFloat(getComputedStyle(header).paddingTop) - parseFloat(getComputedStyle(header).paddingBottom),
    }
  }
  const groupHeader = badge.closest('.foxwarm-tool-group-header')
  if (groupHeader) return { host: 'group', text: badge.textContent }
  const tool = badge.closest('.foxwarm-tool-header-toggle')
  if (tool) return {
    host: 'tool',
    text: tool.querySelector('.foxwarm-tool-call-summary')?.textContent || '',
    last: tool.lastElementChild.contains(badge),
    durationBeforeBadge: [...tool.querySelectorAll('[data-tool-execution-time]')].every(duration => duration.getBoundingClientRect().right <= badge.getBoundingClientRect().left),
    headerHeight: tool.getBoundingClientRect().height,
  }
  if (badge.closest('[data-reply-usage]')) return { host: 'reply', text: badge.closest('.foxwarm-assistant-message-card').textContent.match(/[A-Z-]+-REPLY|MIXED-TEXT/)?.[0] || '' }
  if (badge.closest('[data-usage-badge-anchor]')) return { host: 'row', text: badge.closest('[data-search-row]')?.textContent.match(/[A-Z-]+-REPLY|MIXED-TEXT/)?.[0] || '' }
  return { host: 'other', text: '' }
}))
/** The execution durations each call card shows, by command. */
const durations = () => page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-header-toggle', headers => Object.fromEntries(headers.map(header => [
  header.querySelector('.foxwarm-tool-call-summary')?.textContent || '',
  header.querySelector('[data-tool-execution-time]')?.textContent || null,
])))
const summary = hosts => hosts.map(item => `${item.host}:${item.text.match(/REASONED-BATCH|REASONED-TEXT|MIXED-THINKING|SEG-THINKING|npm run seg|SEG-REPLY|npm run build:a|git status --short|npm run deploy|PLAIN-REPLY|REASONED-REPLY|MIXED-TEXT|×\d+/)?.[0] || item.text}`)
const assertInline = hosts => {
  for (const item of hosts.filter(item => item.host === 'reasoning' || item.host === 'tool')) {
    assert.ok(item.last, `badge ends its header line: ${JSON.stringify(item)}`)
    assert.ok(item.headerHeight <= 18.5, `header keeps its height: ${JSON.stringify(item)}`)
    if (item.host === 'reasoning') assert.ok(item.afterTokens, `badge follows the reasoning tokens: ${JSON.stringify(item)}`)
    else assert.ok(item.durationBeforeBadge, `badge follows the call's duration: ${JSON.stringify(item)}`)
  }
}

async function assertReasoningHeader(text, { expanded = false, usage = true, count = '512 tokens' } = {}) {
  const metrics = await page.$$eval('[data-model-thread-card="reasoning"]', (cards, text) => {
    const header = cards.find(card => card.textContent.includes(text)).querySelector('.foxwarm-reasoning-header')
    const badge = header.querySelector('[data-usage-badge]')
    const tokens = header.querySelector('[data-reasoning-tokens]')
    // The type tag on the left has its own Brain icon even without a count.
    const icon = header.querySelector('.lucide-brain:not(.foxwarm-reasoning-tag *)')
    return {
      expanded: !header.querySelector('.foxwarm-reasoning-preview'),
      usage: !!badge,
      count: tokens?.textContent ?? null,
      icon: !!icon && icon.getBoundingClientRect().width > 0,
      gap: badge && tokens && badge.getBoundingClientRect().left - tokens.getBoundingClientRect().right,
      right: header.getBoundingClientRect().right - (badge || tokens).getBoundingClientRect().right,
    }
  }, text)
  assert.equal(metrics.expanded, expanded)
  assert.equal(metrics.usage, usage)
  assert.equal(metrics.count, count)
  assert.ok(metrics.right >= 0 && metrics.right < 12, JSON.stringify(metrics))
  if (usage && count) assert.ok(metrics.gap > 0 && metrics.gap < 12, JSON.stringify(metrics))
  assert.equal(metrics.icon, !!count)
}

const DETAILED = [
  'reasoning:REASONED-BATCH',
  'tool:npm run build:a',
  'tool:git status --short',
  'reasoning:MIXED-THINKING',
  'reasoning:REASONED-TEXT',
  'reply:PLAIN-REPLY',
]

test('Detailed: the badge ends the first shown reasoning header, else the first call header', async () => {
  await mount('detailed', 1200, 1400, '&dark=1')
  const hosts = await badgeHosts()
  assert.deepEqual(summary(hosts), DETAILED)
  assertInline(hosts)
  // Each call keeps its own duration; the second of two parallel calls carries no badge.
  assert.deepEqual(await durations(), {
    'npm run lint': '2s', 'npm test': '3s', 'npm run build:a': '4s', 'npm run build:b': '6s',
    'git status --short': '1s', 'git diff --stat': '1s', 'npm run deploy -- --target staging': '2s',
  })
  // The hidden reasoning's tokens moved to the first call, next to the usage badge.
  assert.equal(await page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-header-toggle', headers => headers.find(header => header.textContent.includes('git status --short'))?.querySelector('[data-reasoning-handoff]')?.textContent), '64 tokens')
  await assertReasoningHeader('REASONED-BATCH')
  await shot('detailed-1200')

  // The badge on a reasoning header opens its panel without opening the reasoning card.
  const reasoningBadge = await page.evaluateHandle(() => [...document.querySelectorAll('[data-model-thread-card="reasoning"]')].find(card => card.textContent.includes('REASONED-BATCH')).querySelector('[data-usage-badge]'))
  // Its tooltip explains the abbreviations; the browser's own doesn't show beside it.
  assert.deepEqual(await reasoningBadge.evaluate(badge => [badge.dataset.tooltipDetail, badge.querySelector('[title]') || badge.title]),
    ['C: input read from cache\nI: uncached input\nO: output\nCloud: API time', ''])
  await reasoningBadge.click()
  await page.waitForSelector('[data-usage-badge-details]')
  assert.equal(await reasoningBadge.evaluate(badge => badge.getAttribute('aria-expanded')), 'true')
  assert.equal(await page.$$eval('[data-model-thread-card="reasoning"]', cards => cards.find(card => card.textContent.includes('REASONED-BATCH')).querySelector('.foxwarm-reasoning-preview') !== null), true)
  assert.match(await page.$eval('[data-usage-badge-details]', panel => panel.textContent), /11s/)
  if (shots) await page.screenshot({ path: join(shots, 'detailed-reasoning-badge-panel-1200.png'), captureBeyondViewport: false })
  await reasoningBadge.click()
  await page.waitForFunction(() => !document.querySelector('[data-usage-badge-details]'))

  // Expanding a reasoning card keeps the badge at the end of its header line.
  await page.evaluate(() => [...document.querySelectorAll('[data-model-thread-card="reasoning"]')].find(card => card.textContent.includes('REASONED-BATCH')).click())
  await wait(400)
  assertInline(await badgeHosts())
  await assertReasoningHeader('REASONED-BATCH', { expanded: true })
  await shot('detailed-reasoning-expanded-1200')
})

test('narrow desktop: reasoning tokens stay at the right with or without request usage', async () => {
  for (const usage of [true, false]) {
    await mount('detailed', 768, 1400, usage ? '' : '&noUsage=1')
    await assertReasoningHeader('REASONED-BATCH', { usage })
    await page.click('.foxwarm-reasoning-header')
    await assertReasoningHeader('REASONED-BATCH', { usage, expanded: true })
  }
})

const toggleGroup = async index => {
  await page.evaluate(index => document.querySelectorAll('[data-chat-timeline="committed"] [data-tool-group-card] .foxwarm-tool-group-header')[index].click(), index)
  await wait(400)
}

test('Grouped: a collapsed group keeps its aggregate; opened groups follow the first shown reasoning or call', async () => {
  await mount('grouped')
  // Both groups collapsed: each reasoning that folds into a group is not shown, so the reply's badge is on its own first line.
  assert.deepEqual(summary(await badgeHosts()), ['group:×3', 'group:×1', 'reply:REASONED-REPLY', 'reply:PLAIN-REPLY'])
  await shot('grouped-collapsed-1200')

  // Second group open: the mixed response's reasoning still folds into the closed first group, so
  // its badge goes to its first call; the reply's reasoning folds into the open group and takes its badge.
  await toggleGroup(1)
  let hosts = await badgeHosts()
  assert.deepEqual(summary(hosts), ['group:×3', 'tool:npm run deploy', 'reasoning:REASONED-TEXT', 'reply:PLAIN-REPLY'])
  assertInline(hosts)
  await shot('grouped-second-open-1200')

  // Both open: the same placement as Detailed, including the mixed response's reasoning shown above its group.
  await toggleGroup(0)
  hosts = await badgeHosts()
  assert.deepEqual(summary(hosts), DETAILED)
  assertInline(hosts)
  await shot('grouped-expanded-1200')

  // First group open only: the mixed response's reasoning shows, but its collapsed group keeps the aggregate.
  await toggleGroup(1)
  assert.deepEqual(summary(await badgeHosts()), [
    'reasoning:REASONED-BATCH',
    'tool:npm run build:a',
    'tool:git status --short',
    'group:×1',
    'reply:REASONED-REPLY',
    'reply:PLAIN-REPLY',
  ])
  assert.equal(await page.$$eval('[data-model-thread-card="reasoning"]', cards => cards.filter(card => card.textContent.includes('MIXED-THINKING')).map(card => card.querySelectorAll('[data-usage-badge]').length).join()), '0')
  await shot('grouped-first-open-1200')
})

test('phones keep the row under each response', async () => {
  await mount('detailed', 420, 1800)
  const hosts = await badgeHosts()
  assert.deepEqual(hosts.map(item => item.host), Array(6).fill('row'))
  await shot('detailed-mobile-420')
  await mount('grouped', 420, 1800)
  await toggleGroup(0)
  await toggleGroup(1)
  assert.deepEqual((await badgeHosts()).map(item => item.host), Array(6).fill('row'))
  await shot('grouped-expanded-mobile-420')
})

test('a segmented Responses request opens on its first segment\'s reasoning and keeps the suffix\'s Seq', async () => {
  await mount('detailed', 1200, 1800, '&segments=1')
  const hosts = await badgeHosts()
  assert.deepEqual(summary(hosts).slice(-3), ['reply:PLAIN-REPLY', 'reasoning:SEG-THINKING', 'reply:SEG-REPLY'])
  assertInline(hosts)
  await assertReasoningHeader('SEG-THINKING', { count: null })
  // The badge is the suffix's: its usage, API duration and Seq.
  const badge = await page.evaluateHandle(() => [...document.querySelectorAll('[data-model-thread-card="reasoning"]')].find(card => card.textContent.includes('SEG-THINKING')).querySelector('[data-usage-badge]'))
  assert.match(await badge.evaluate(element => element.textContent), /8s/)
  await badge.click()
  await page.waitForSelector('[data-usage-badge-details]')
  assert.equal(await page.$eval('[data-usage-seq-value]', element => element.textContent), '15')
  if (shots) { await page.evaluate(() => [...document.querySelectorAll('[data-model-thread-card="reasoning"]')].find(card => card.textContent.includes('SEG-THINKING')).scrollIntoView({ block: 'center' })); await wait(200); await page.screenshot({ path: join(shots, 'segmented-detailed-1200.png'), captureBeyondViewport: false }) }
  await badge.click()

  // Grouped: the collapsed call group keeps its aggregate; opened, the badge moves to the reasoning.
  await mount('grouped', 1200, 1800, '&segments=1')
  assert.deepEqual(summary(await badgeHosts()).slice(-2), ['group:×1', 'reply:SEG-REPLY'])
  await toggleGroup(2)
  assert.deepEqual(summary(await badgeHosts()).slice(-2), ['reasoning:SEG-THINKING', 'reply:SEG-REPLY'])

  // Phones keep the row under the suffix.
  await mount('detailed', 420, 2400, '&segments=1')
  const mobile = await badgeHosts()
  assert.deepEqual(mobile.map(item => item.host), Array(8).fill('row'))
})
