import { waitForWebUiReady } from './webuiReadiness.mjs'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

// The built WebUI in Simplified Chinese: every System section with its inspector, Tasks (list,
// board, details) and Search, at desktop and phone width. A zh browser gets no untranslated UI
// words on these screens; the English pages are covered by the existing English tests.
// FOXWARM_I18N_SCREENSHOT_DIR captures the screens.
const dist = new URL('../dist/', import.meta.url)
const browserPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const screenshotDir = process.env.FOXWARM_I18N_SCREENSHOT_DIR
let browser
let server
let baseUrl

async function serve(request, response) {
  const pathname = new URL(request.url, 'http://fixture').pathname
  const relative = pathname.startsWith('/prefix/ui/') ? pathname.slice('/prefix/ui/'.length) : ''
  const file = relative && !relative.endsWith('/') ? new URL(relative, dist) : new URL('index.html', dist)
  try {
    const info = await stat(file)
    if (!info.isFile()) throw new Error('not file')
    const ext = path.extname(file.pathname)
    response.writeHead(200, { 'Content-Type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.html' ? 'text/html' : 'application/octet-stream' })
    response.end(await readFile(file))
  } catch {
    response.writeHead(404)
    response.end()
  }
}

before(async () => {
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true })
  browser = await puppeteer.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--accept-lang=zh-CN,zh'] })
  server = createServer(serve)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}/prefix/ui/`
})

after(async () => {
  await browser?.close()
  await new Promise(resolve => server?.close(resolve))
})

// The fixture installation, built in the page so times are relative to the page clock.
function installFixture() {
  const now = Date.now()
  const minute = 60_000
  const usage = (requests, cost, tokens) => ({ requests, cachedTokens: tokens * 2, inputTokens: tokens, outputTokens: Math.round(tokens / 4), unpricedRequests: 0, ...(cost === undefined ? {} : { cost }) })
  const row = (id, extra = {}) => ({ id, agent: id.split('/')[0], aliases: [], archived: false, parentSessionId: null, childTotal: 0, messageCount: 12, lastMessageTime: now - 5 * minute, busy: false, cwd: '/srv/work', modelKey: 'sonnet', tokenUsage: { cachedTokens: 12000, inputTokens: 3400, outputTokens: 900, cost: 0.42 }, ...extra })
  const sessions = [
    row('main', { displayName: '日常助手', lastMessageTime: now - 20_000 }),
    row('main/research', { displayName: '资料整理', parentSessionId: 'main', busy: true, busyStartedAt: now - 75_000, runtimeState: { state: 'running-tool', queueLength: 1, busy: true, since: now - 75_000, tool: { name: 'exec', startedAt: now - 10_000, argsPreview: 'ls -la' } } }),
    row('ops', { displayName: '部署', currentNode: 'gpu-1', lastMessageTime: now - 3 * 60 * minute }),
  ]
  const agent = (id, extra = {}) => ({ id, inherit: null, inheritanceChain: [id], createdBy: null, creatorChain: [id], rules: [], expandedRules: [], ruleCount: 0, inheritable: true, restricted: false, isolationMigration: null, defaultNode: null, defaultCwd: null, sessionCount: 2, activeSessionCount: 1, queuedSessionCount: 0, lastActivity: now - minute, memoryRoot: `/data/agents/${id}`, memoryFileCount: 1, memoryLastModified: now, ...extra })
  const opsRules = [{ id: 'no-rm', action: 'deny', tool: 'exec', reason: '不允许删除文件' }]
  const agents = [agent('main'), agent('ops', { inherit: 'main', inheritanceChain: ['main', 'ops'], createdBy: 'main', creatorChain: ['main', 'ops'], rules: opsRules, expandedRules: opsRules, ruleCount: 1, defaultNode: 'gpu-1', sessionCount: 1, activeSessionCount: 0 })]
  const nodes = [
    { id: 'gpu-1', type: 'remote', displayName: 'gpu-1', online: true, lastSeenAt: now - minute, services: { 'vscode-fs': 1 } },
    { id: 'laptop', type: 'cli-node', displayName: 'laptop', online: false, credentialManaged: true, lastSeenAt: now - 2 * 1440 * minute, services: {} },
    { id: 'studio-pc', type: 'cli-node', displayName: 'studio-pc', online: false, credentialManaged: true, lastSeenAt: now - 30 * minute, services: {}, launch: { method: 'app', platform: 'win32' } },
  ]
  const timers = [
    { id: 'tmr_daily', sessionId: 'main', action: 'message', message: '整理今天的日报', cron: '0 9 * * 1-5', mode: 'cron', nextRunAt: now + 60 * minute, paused: false, lastTriggeredAt: now - 1440 * minute, recentRuns: [{ at: now - 1440 * minute, outcome: 'delivered' }] },
    { id: 'tmr_disk', sessionId: 'ops', action: 'toolscript', script: { filePath: 'checks/disk.py', timeoutSecs: 60 }, mode: 'once', at: now + 120 * minute, nextRunAt: null, paused: true, recentRuns: [{ at: now - 60 * minute, outcome: 'failed', error: '磁盘检查失败', runId: 'run_1' }] },
  ]
  const webhooks = [{ id: 'github-ci', url: 'https://example.com/hooks/github-ci', session: 'ops', targetSessionId: 'ops', verify: 'github', events: ['push'], action: 'message', wake: true, pending: 0, unauthorized: 1, lastUnauthorizedAt: now - 10 * minute, refused: 2, lastRefusedAt: now - 20 * minute, deliveries: [{ at: now - 5 * minute, outcome: 'delivered', status: 200, event: 'push', deliveryId: 'd-1' }, { at: now - 30 * minute, outcome: 'failed', status: 500, event: 'push', error: '会话忙' }] }]
  const activity = [
    { key: 'a1', sessionId: 'main/research', title: '资料整理', seq: 40, sub: null, agent: 'main', startedAt: now - 2 * minute, durationMs: 850, origin: 'model', tool: 'exec', source: 'builtin', server: null, node: 'gpu-1', action: null, kind: 'exec', outcome: 'ok', errorType: null, approval: 'approved', approver: 'administrator', rules: [{ layer: 'global', id: 'defaultAction', effect: 'ask' }], summary: 'ls -la /srv/work', initiator: { kind: 'user', id: 'webui' }, runId: null, refs: { cwd: '/srv/work', execId: 'exec_1' } },
    { key: 'a2', sessionId: 'ops', title: '部署', seq: 12, sub: null, agent: 'ops', startedAt: now - 20 * minute, durationMs: 12, origin: 'timer-script', tool: 'delete', source: 'builtin', server: null, node: 'gpu-1', action: null, kind: 'files', outcome: 'denied', errorType: 'tool_authorization_denied', approval: null, approver: null, rules: [{ layer: 'agent:ops', id: 'no-rm', effect: 'deny' }], summary: '/srv/old', initiator: { kind: 'timer', id: 'tmr_disk' }, runId: 'run_1', refs: { paths: ['/srv/old'] } },
  ]
  const task = (id, title, status, extra = {}) => ({ id, title, status, parentTaskId: null, ownerSessionId: 'main/research', ownerAgent: 'main', createdByKind: 'user', createdBySessionId: null, createdByAgent: null, updatedAt: now - 30 * minute, ...extra })
  const tasks = {
    open: [task('task_a', '整理发布说明', 'open', { ownerSessionId: null, ownerAgent: null })],
    active: [task('task_b', '修复登录超时', 'active')],
    completed: [task('task_c', '升级依赖', 'completed', { updatedAt: now - 3 * 1440 * minute })],
    cancelled: [],
  }
  const msg = (role, seq, text) => ({ role, parts: [{ text }], __meta: { seq, timestamp: now - (60 - seq) * minute } })
  const json = body => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))
  window.fetch = (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href)
    const pathname = url.pathname
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : {}
    if (pathname.endsWith('/api/auth/session')) return json({ role: 'admin' })
    if (pathname.endsWith('/api/setup/status')) return json({ oobe: false, models: { exists: true, hasPlaceholderSecrets: false }, channels: [], capabilities: { historySearch: { available: true } } })
    if (pathname.endsWith('/api/session-list/sidebar')) return json({ version: 1, revision: 'r1', sessions, nextCursor: null, children: [], questionSessions: [], focus: [], pathContext: [], forcedChildren: {} })
    if (pathname.endsWith('/api/session-list/architecture')) return json({ roots: { sessions: url.searchParams.get('agent') ? sessions.filter(item => item.agent === url.searchParams.get('agent')) : sessions, nextCursor: null }, children: [], summary: { total: 3, busy: 1, queued: 1, managed: 0, cachedTokens: 36000, inputTokens: 10200, outputTokens: 2700, cost: 1.26 }, agentCounts: [{ agent: 'main', count: 2 }, { agent: 'ops', count: 1 }], nodeCounts: [{ node: 'master', count: 2 }, { node: 'gpu-1', count: 1 }], revision: 'r1' })
    if (pathname.endsWith('/api/session-list/by-id')) return json({ revision: 'r1', results: (body.ids || []).map(id => ({ requestedId: id, session: sessions.find(item => item.id === id) || null })), paths: Object.fromEntries((body.ids || []).map(id => [id, [id]])) })
    if (pathname.includes('/api/session-list/')) return json({ sessions: [], results: [], children: [] })
    if (pathname.endsWith('/api/nodes/onboarding/pending')) return json({ items: [{ id: 'req-1', requestedName: 'gpu-2', nodeType: 'cli-node', requestedAt: now - 3 * minute, connected: true }], total: 1, nextOffset: null })
    if (pathname.endsWith('/api/nodes/onboarding/create')) return json({ nodeId: body.nodeId, baseUrl: 'https://foxwarm.example.com', authToken: 'e'.repeat(64), commands: {}, androidPairing: { type: 'foxwarm-node', version: 1, baseUrl: 'https://foxwarm.example.com', nodeId: body.nodeId, authToken: 'e'.repeat(64) } })
    if (pathname.endsWith('/api/nodes/onboarding/commands')) return json({ baseUrl: 'https://foxwarm.example.com', appDownloads: { windows: 'https://foxwarm.net/downloads/foxwarm-node-win-x64-setup-latest-v3.exe', macos: 'https://foxwarm.net/downloads/foxwarm-node-osx-arm64-latest-v3.zip' }, defaultInstallDirs: { bareMetal: '/opt/foxwarm-node', macos: '~/foxwarm-node' }, commands: Object.fromEntries(['bareMetal', 'bareMetalBackground', 'bareMetalInstall', 'macos', 'macosBackground', 'interactive', 'docker', 'manualCompose', 'shell', 'windows', 'windowsShell'].map(key => [key, `curl -fsSL https://foxwarm.example.com/node/${key}.sh | sh`])) })
    if (pathname.endsWith('/api/nodes/onboarding/browser')) return json({ baseUrl: 'https://foxwarm.example.com', pairingToken: 'example-pairing-token' })
    if (pathname.endsWith('/api/nodes/laptop/restart-command')) return json({ baseUrl: 'https://foxwarm.example.com', launchInfo: { method: 'bareMetal', installDir: '/opt/foxwarm-node' }, command: '/opt/foxwarm-node/foxwarm-node --server https://foxwarm.example.com', requiresToken: false })
    const appLaunch = { baseUrl: 'https://foxwarm.example.com', launchInfo: { method: 'app', platform: 'win32', version: '0.9.8' }, requiresToken: false }
    if (pathname.endsWith('/api/nodes/studio-pc/restart-command')) return json(appLaunch)
    if (pathname.endsWith('/api/nodes/studio-pc/reissue-token')) return json({ ...appLaunch, authToken: 'f'.repeat(64), androidPairing: { type: 'foxwarm-node', version: 1, baseUrl: 'https://foxwarm.example.com', nodeId: 'studio-pc', authToken: 'f'.repeat(64) } })
    if (pathname.endsWith('/api/nodes')) return json({ nodes })
    if (pathname.endsWith('/api/terminals')) return json({ terminals: [], supported: true, owner: 'master' })
    if (pathname.endsWith('/api/agents')) return json({ agents, prompt: { installation: { path: '/data/agents/00_SYSTEM.local.md', exists: false } } })
    const memory = pathname.match(/\/api\/agents\/([^/]+)\/memory$/)
    if (memory) return json({ memoryRoot: `/data/agents/${memory[1]}`, files: [{ path: 'MEMORY.md', absolutePath: `/data/agents/${memory[1]}/memory/MEMORY.md`, size: 120, modifiedAt: now }] })
    if (pathname.endsWith('/api/setup/authorization')) return json({ expandedRules: [{ id: 'ask-delete', action: 'ask', tool: 'delete' }], defaultAction: 'allow' })
    if (pathname.endsWith('/api/timers')) return json({ timers: url.searchParams.get('sessionId') ? timers.filter(item => item.sessionId === url.searchParams.get('sessionId')) : timers })
    if (pathname.endsWith('/api/webhooks')) return json({ webhooks })
    if (pathname.endsWith('/api/activity')) return json({ items: activity, hasMore: false, next: null, coverage: { complete: true, earliest: now - 7 * 1440 * minute } })
    if (pathname.endsWith('/api/usage')) {
      const boundaries = url.searchParams.get('boundaries').split(',').map(Number)
      const buckets = boundaries.slice(1).map((_, index) => usage(index % 3, index % 3 ? 0.05 * (index % 3) : 0, 1000 * (index % 3)))
      const redaction = { attempts: 5, replacements: 7, detected: 5, literal: 2, slots: 10, cachedSlots: 4, detectorCalls: 5, omitted: 0, detectionMs: 120, labels: { private_email: 3, private_person: 4 }, failures: { timeout: 1 } }
      const groupBy = url.searchParams.get('groupBy')
      return json({ boundaries, groupBy, agent: url.searchParams.get('agent'), total: { ...usage(42, 1.26, 52000), unpricedRequests: 3, redaction }, buckets, coverage: { complete: true, earliest: boundaries[0] }, groupCount: 2,
        groups: [{ key: 'main', kind: groupBy === 'purpose' ? 'purpose' : 'agent', usage: { ...usage(30, 0.9, 40000), redaction }, buckets }, { key: null, kind: 'none', usage: usage(12, 0.36, 12000) }] })
    }
    const taskDetail = pathname.match(/\/api\/tasks\/([^/]+)$/)
    if (taskDetail) {
      const found = Object.values(tasks).flat().find(item => item.id === decodeURIComponent(taskDetail[1]))
      return json({ task: { ...found, description: '检查登录服务在高负载下的超时，并给出修复方案。', result: null }, children: [{ id: 'task_d', title: '复现问题', status: 'completed', ownerSessionId: null }], childrenOmitted: 0, notes: [{ authorKind: 'user', sessionId: null, text: '先看网关日志。', createdAt: now - 10 * minute }], notesOmitted: 0 })
    }
    if (pathname.endsWith('/api/tasks')) {
      const status = url.searchParams.get('status')
      const list = status ? tasks[status] || [] : [...tasks.open, ...tasks.active]
      return json({ tasks: list, total: list.length, omitted: 0 })
    }
    if (pathname.endsWith('/api/history/search')) return json({ results: [{ key: 'h1', kind: 'messages', sessionId: 'main', firstSeq: 30, lastSeq: 31, hasEarlier: true, hasLater: false, messages: [msg('user', 30, '发布前要检查什么？'), msg('model', 31, '先确认变更说明和回滚方案。')] }] })
    if (pathname.endsWith('/api/models')) return json({ models: [] })
    if (pathname.endsWith('/api/commands')) return json({ commands: [] })
    return json({})
  }
  class FixtureWebSocket {
    static OPEN = 1
    readyState = 1
    onopen = null; onmessage = null; onclose = null; onerror = null
    constructor(url) { this.url = String(url); queueMicrotask(() => this.onopen?.({})) }
    send() {}
    close() { this.readyState = 3; this.onclose?.({}) }
  }
  window.WebSocket = FixtureWebSocket
  localStorage.setItem('foxwarm_sidebar_collapsed_v1', 'false')
}

async function openFixture({ mobile = false } = {}) {
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1440, height: 900 })
  await page.evaluateOnNewDocument(installFixture)
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page).catch(error => { throw new Error(`${error.message}; page errors: ${pageErrors.join(' | ')}`) })
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN')
  page.pageErrors = pageErrors
  return page
}

// Visible text plus the tooltips, labels and placeholders of the matched subtrees, one string per
// node. EXCLUDED leaves out conversation content and the shared widgets the Chat batch extracts:
// workbench tab controls, the Session selector, token usage details and timeline time markers.
const EXCLUDED = [
  '[data-workbench-pane-controls]', '[data-workbench-tab-close]', '[data-workbench-tab-handle]', '[data-session-selector]',
  '[data-usage-summary="tokens"]', '[data-node-command]', '[data-node-start-command]', '[data-history-result] > header time', '[data-history-result] [data-chat-timeline]', '[data-history-result] .foxwarm-chat-timeline',
].join(', ')
const uiStrings = (page, selector) => page.$$eval(selector, (roots, excluded) => roots.flatMap(root => {
  const skip = element => !!element.closest(excluded) || element.closest('[aria-hidden="true"]') !== null
  const strings = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) if (walker.currentNode.textContent.trim() && !skip(walker.currentNode.parentElement)) strings.push(walker.currentNode.textContent.trim())
  for (const element of [root, ...root.querySelectorAll('*')]) {
    if (skip(element)) continue
    for (const name of ['title', 'aria-label', 'placeholder']) if (element.getAttribute(name)) strings.push(element.getAttribute(name))
  }
  return strings
}), EXCLUDED)

// Data, identifiers, units and product, model, protocol and tool names stay as they are, as do the
// raw runtime state and phase identifiers of the Session inspector; any other Latin word is
// untranslated UI text.
const LATIN_ALLOWED = new Set([
  'Foxwarm', 'Agent', 'Code', 'WebUI', 'ID', 'USD', 'Token', 'token', 'K', 'M', 'ToolScript', 'MCP', 'Provider', 'Webhook', 'GitHub', 'Cloudflare', 'URL', 'YAML', 'JSON', 'Bearer', 'cron', 'Cron',
  'main', 'research', 'ops', 'gpu', 'laptop', 'studio', 'pc', 'master', 'sonnet', 'srv', 'work', 'old', 'ls', 'la', 'exec', 'delete', 'tool', 'no', 'rm', 'ask', 'deny', 'allow', 'defaultAction', 'push', 'd', 'example', 'com', 'https', 'hooks', 'github', 'ci',
  'tmr', 'daily', 'disk', 'checks', 'py', 'run', 'task', 'a', 'b', 'c', 'data', 'agents', 'SYSTEM', 'local', 'md', 'MEMORY', 'memory', 'remote', 'cli', 'node', 'vscode', 'fs', 'v', 'webhook', 'url',
  'msg', 'sessionId', 'code', 'filePath', 'args', 'mode', 'timeoutSecs', 'email', 'person', 'running', 'idle',
  'Linux', 'macOS', 'CLI', 'Shell', 'Windows', 'Docker', 'Android', 'req', 'systemd',
  // New nodes: platform requirements, client tools, browsers and the Browser Node extension's own buttons.
  'Mac', 'Intel', 'Arm', 'Apple', 'windows', 'x', 'POSIX', 'sh', 'curl', 'PowerShell', 'Chrome', 'Chromium', 'Firefox', 'Edge', 'ZIP', 'Connect', 'Ask', 'Auto',
  // Reconnect: the keyboard shortcut that stops a foreground launcher.
  'Ctrl', 'C',
])
// Product names containing a word that is otherwise untranslated, and links.
const LATIN_PHRASES = /Foxwarm Node|Browser Node|Node\.js|https?:\/\/\S+/g
function untranslated(strings) {
  return strings.filter(text => (text.replace(LATIN_PHRASES, '').match(/[A-Za-z]+/g) || []).some(word => !LATIN_ALLOWED.has(word)))
}
async function assertTranslated(page, selector, label) {
  const strings = await uiStrings(page, selector)
  assert.ok(strings.length > 0, `${label}: nothing rendered`)
  assert.deepEqual(untranslated(strings), [], `${label}: ${JSON.stringify(untranslated(strings))}`)
  // Sentences joined for Chinese carry no space after full-width punctuation.
  assert.deepEqual(strings.filter(text => /[。？！：；，] /.test(text)), [], `${label}: space after full-width punctuation`)
  return strings
}

const shot = (page, name) => screenshotDir ? page.screenshot({ path: path.join(screenshotDir, name) }) : null
const ROOT = '[data-system-section]'

async function openSystemSection(page, section, ready) {
  if (!await page.$(ROOT)) {
    await page.click('[data-sidebar-nav="system"]')
    await page.waitForSelector(ROOT, { visible: true })
  }
  await page.click(`[data-system-tab="${section}"]`)
  await page.waitForSelector(`[data-system-section="${section}"]`)
  await page.waitForSelector(ready, { visible: true })
}

test('System sections and their inspectors in Simplified Chinese at desktop width', async () => {
  const page = await openFixture()
  try {
    await openSystemSection(page, 'sessions', '[data-architecture-session-id="main/research"]')
    await page.click('[data-architecture-session-id="main/research"]')
    await page.waitForSelector('[data-architecture-inspector-session-id="main/research"]')
    await page.waitForSelector('[data-session-timers]')
    const sessions = await assertTranslated(page, ROOT, 'Sessions')
    for (const label of ['系统', '会话', '运行状态', '位置', '关系', '父会话', '查看活动']) assert.ok(sessions.includes(label), label)
    await shot(page, 'system-sessions-zh.png')

    await openSystemSection(page, 'agents', '[data-architecture-agent-inspector-id]')
    await page.click('[data-architecture-agent-id="ops"]')
    await page.waitForSelector('[data-architecture-agent-inspector-id="ops"] [data-agent-sessions]')
    const overview = await assertTranslated(page, ROOT, 'Agents › Overview')
    assert.ok(overview.includes('记忆来自 main · 在 gpu-1 启动'))
    assert.ok(overview.includes('上层允许的操作，再由它的 1 条规则收窄。main 的规则同样适用。'), JSON.stringify(overview))
    await shot(page, 'system-agents-zh.png')
    for (const [tab, ready] of [['prompt', '[data-prompt-file]'], ['rules', '[data-rule-layer="own"] [data-rule-list]'], ['settings', '[data-agent-settings="ops"]']]) {
      await page.click(`[data-agent-tab="${tab}"]`)
      await page.waitForSelector(`[data-agent-tab-panel="${tab}"] ${ready}`, { visible: true })
      await assertTranslated(page, ROOT, `Agents › ${tab}`)
      await shot(page, `system-agents-${tab}-zh.png`)
    }
    await page.click('[data-agent-delete]')
    await assertTranslated(page, ROOT, 'Agents › delete confirmation')
    await page.click('[data-agent-tab="rules"]')
    await page.click('[data-rule-installation-setup]').catch(() => {})

    await openSystemSection(page, 'nodes', '[data-system-node-table="table"] [data-system-node-id="laptop"]')
    await page.click('[data-system-node-id="laptop"] button[aria-expanded]')
    await page.waitForSelector('[data-node-details="laptop"]')
    await assertTranslated(page, ROOT, 'Nodes')
    assert.match(await page.$eval('[data-system-summary="nodes"]', element => element.textContent), /^在线 \d+ · 共 \d+$/)
    await shot(page, 'system-nodes-zh.png')
    // New nodes, with a pending approval.
    await page.click('[data-node-onboarding-open]')
    await page.waitForSelector('section[aria-labelledby="node-onboarding-title"] [data-node-command]', { visible: true })
    const onboarding = await assertTranslated(page, 'section[aria-labelledby="node-onboarding-title"]', 'New nodes')
    for (const label of ['添加节点', '待批准（1）', '批准']) assert.ok(onboarding.includes(label), label)
    await shot(page, 'node-onboarding-zh.png')
    await page.click('button[aria-label="关闭添加节点"]')
    // Reconnect… for a CLI Node: its platform and method preselected, and its saved-credential command.
    const reconnectDialog = 'section[aria-labelledby="node-onboarding-title"]'
    await page.click('[data-node-menu="laptop"]')
    await page.waitForSelector('[role="menu"]', { visible: true })
    await page.evaluate(() => [...document.querySelectorAll('[role="menu"] button')].find(button => button.textContent.trim() === '重新连接…').click())
    await page.waitForSelector(`${reconnectDialog} [data-node-saved-credentials] [data-node-start-command]`, { visible: true })
    const reconnectCli = await assertTranslated(page, reconnectDialog, 'Reconnect CLI')
    for (const label of ['重新连接 laptop', '当前', '使用已保存的凭据启动', '替换连接…']) assert.ok(reconnectCli.includes(label), label)
    await shot(page, 'node-reconnect-cli-zh.png')
    await page.click('button[aria-label="关闭重新连接"]')
    await page.waitForSelector(reconnectDialog, { hidden: true })
    // A Foxwarm Node app Node's type.
    assert.ok((await page.$eval('[data-system-node-id="studio-pc"]', row => row.textContent)).includes('Foxwarm Node 应用 · Windows'))

    await openSystemSection(page, 'timers', '[data-system-timer-inspector]')
    await page.click('[data-system-timer-id="tmr_disk"]')
    await page.waitForSelector('[data-system-timer-inspector="tmr_disk"] [data-system-timer-runs]')
    await assertTranslated(page, ROOT, 'Timers')
    await shot(page, 'system-timers-zh.png')
    await page.click('[data-system-timer-id="tmr_daily"]')
    await page.waitForSelector('[data-system-timer-inspector="tmr_daily"]')
    await page.evaluate(() => [...document.querySelectorAll('[data-system-timer-inspector] button')].find(button => button.textContent.trim() === '编辑').click())
    await page.waitForSelector('[data-system-timer-editor]')
    await assertTranslated(page, ROOT, 'Timers › edit')

    await openSystemSection(page, 'usage', '[data-usage-redaction]')
    const usage = await assertTranslated(page, ROOT, 'Usage')
    assert.ok(usage.includes('文本脱敏'))
    await shot(page, 'system-usage-zh.png')

    await openSystemSection(page, 'activity', '[data-activity-row="a2"]')
    await page.click('[data-activity-row="a2"] button[aria-expanded]')
    await page.waitForSelector('[data-activity-detail]')
    const activity = await assertTranslated(page, ROOT, 'Activity')
    assert.ok(activity.includes('WebUI 用户'))
    assert.ok(activity.includes('定时器 tmr_disk'))
    await shot(page, 'system-activity-zh.png')

    await openSystemSection(page, 'webhooks', '[data-system-webhook-inspector="github-ci"] [data-system-webhook-deliveries]')
    await assertTranslated(page, ROOT, 'Webhooks')
    await shot(page, 'system-webhooks-zh.png')
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

// Every platform of New nodes with its other methods expanded, at desktop and phone width.
test('New nodes platforms and methods in Simplified Chinese at desktop and phone width', async () => {
  const dialog = 'section[aria-labelledby="node-onboarding-title"]'
  const expected = {
    windows: ['Foxwarm Node 应用', '推荐', '其他方式', 'Windows CLI', 'Windows Shell', '1. 安装应用', '下载 Windows 版', '2. 连接这台电脑', '连接'],
    macos: ['Foxwarm Node 应用', 'macOS CLI', '在 Mac 上安装完整的 CLI 节点。Intel 芯片的 Mac 需要 Node.js。', '交互式 CLI', '下载 macOS 版'],
    linux: ['Linux CLI', '通过 systemd 开机自启', 'Docker', 'Linux Shell'],
    android: ['Foxwarm Node 应用', '1. 安装应用'],
    browser: ['浏览器扩展', '配对令牌'],
  }
  for (const mobile of [false, true]) {
    const page = await openFixture({ mobile })
    try {
      if (mobile) {
        await page.click('#mobile-tab-system').catch(() => {})
        if (!await page.$(ROOT)) await page.evaluate(() => { window.location.hash = 'system' })
        await page.waitForSelector('[data-system-section] [data-mobile-page-header]', { visible: true })
        await page.click('[data-system-tab="nodes"]')
        await page.waitForSelector('[data-node-onboarding-open]', { visible: true })
      } else await openSystemSection(page, 'nodes', '[data-node-onboarding-open]')
      await page.click('[data-node-onboarding-open]')
      await page.waitForSelector(`${dialog} [data-node-platform="linux"][aria-pressed="true"]`, { visible: true })
      for (const platform of ['windows', 'macos', 'linux', 'android', 'browser']) {
        await page.click(`${dialog} [data-node-platform="${platform}"]:not(:disabled)`)
        await page.waitForSelector(`${dialog} [data-node-platform="${platform}"][aria-pressed="true"]`)
        if (await page.$(`${dialog} [data-node-other-methods][aria-expanded="false"]`)) await page.click(`${dialog} [data-node-other-methods]`)
        if (platform === 'browser') await page.waitForFunction(() => document.querySelector('#browser-pairing-token')?.value === 'example-pairing-token')
        if (platform === 'android') await page.waitForSelector(`${dialog} [data-android-download] img`)
        const strings = await assertTranslated(page, dialog, `New nodes › ${platform}`)
        for (const label of expected[platform]) assert.ok(strings.includes(label), `${platform}: ${label} in ${JSON.stringify(strings)}`)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
        await shot(page, `node-onboarding-${platform}-zh${mobile ? '-phone' : ''}.png`)
      }
      // The app method's Connect, waiting status, not-opened hint and the unused-Node offer on close.
      await page.click(`${dialog} [data-node-platform="windows"]`)
      await page.waitForSelector(`${dialog} [data-node-app-connect]:not(:disabled)`)
      await page.evaluate(() => { HTMLAnchorElement.prototype.click = function () { window.openedLink = this.href } })
      await page.click(`${dialog} [data-node-app-connect]`)
      await page.waitForSelector(`${dialog} [data-node-app-status="waiting"]`)
      assert.match(await page.evaluate(() => window.openedLink), /^foxwarm-node:\/\/pair\?p=/)
      await page.waitForSelector(`${dialog} [data-node-app-hint]`, { timeout: 20_000 })
      const connect = await assertTranslated(page, dialog, 'New nodes › app')
      for (const label of ['正在等待 Foxwarm Node…', '打开 Foxwarm Node', '复制配对码', '配对码']) assert.ok(connect.includes(label), label)
      await shot(page, `node-onboarding-app-zh${mobile ? '-phone' : ''}.png`)
      await page.click('button[aria-label="关闭添加节点"]')
      await page.waitForSelector(`${dialog} [data-node-app-unused]`)
      const unused = await assertTranslated(page, dialog, 'New nodes › unused')
      for (const label of ['移除未使用的节点？', '保留', '移除']) assert.ok(unused.includes(label), label)
      await shot(page, `node-onboarding-unused-zh${mobile ? '-phone' : ''}.png`)
      await page.evaluate(() => [...document.querySelectorAll('[data-node-app-unused] button')].find(button => button.textContent.trim() === '保留').click())
      await page.waitForSelector(dialog, { hidden: true })
      // An existing ID, its replace offer, and reconnect mode through to the replacement.
      await page.click('[data-node-onboarding-open]')
      await page.click(`${dialog} [data-node-platform="windows"]`)
      await page.waitForSelector(`${dialog} [data-node-app-connect]`)
      await page.$eval(`${dialog} input[aria-label="节点名称"]`, input => { input.focus(); input.select() })
      await page.keyboard.type('studio-pc')
      await page.waitForSelector(`${dialog} [data-node-exists] [data-node-replace-link]`)
      const exists = await assertTranslated(page, dialog, 'New nodes › existing ID')
      for (const label of ['studio-pc 已存在。', '替换它的连接…']) assert.ok(exists.includes(label), label)
      await shot(page, `node-onboarding-exists-zh${mobile ? '-phone' : ''}.png`)
      await page.click(`${dialog} [data-node-replace-link]`)
      await page.waitForSelector(`${dialog} [data-node-replace-offer]`)
      const offer = await assertTranslated(page, dialog, 'New nodes › replace offer')
      for (const label of ['替换 studio-pc 的连接？', '继续']) assert.ok(offer.includes(label), label)
      await shot(page, `node-replace-offer-zh${mobile ? '-phone' : ''}.png`)
      await page.click(`${dialog} [data-node-replace-continue]`)
      await page.waitForSelector(`${dialog} [data-node-reconnect="app"]`)
      await page.evaluate(selector => [...document.querySelectorAll(`${selector} button`)].find(button => button.textContent.trim() === '替换连接…').click(), dialog)
      await page.waitForSelector(`${dialog} [data-node-replace-confirm]`)
      const confirm = await assertTranslated(page, dialog, 'Reconnect › confirm')
      for (const label of ['重新连接 studio-pc', '替换并显示配对码', '取消']) assert.ok(confirm.includes(label), label)
      await shot(page, `node-reconnect-confirm-zh${mobile ? '-phone' : ''}.png`)
      await page.click(`${dialog} [data-node-replace-confirm]`)
      await page.waitForSelector(`${dialog} [data-node-replaced] [data-node-app-pairing]`, { visible: true })
      const replaced = await assertTranslated(page, dialog, 'Reconnect › replaced')
      for (const label of ['打开 Foxwarm Node', '正在等待 studio-pc 连接…', '之前的设置：Foxwarm Node 应用 · Windows', '在“设置 › 应用”中卸载 Foxwarm Node。']) assert.ok(replaced.includes(label), `${label} in ${JSON.stringify(replaced)}`)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await shot(page, `node-reconnect-replaced-zh${mobile ? '-phone' : ''}.png`)
      await page.click('button[aria-label="关闭重新连接"]')
      await page.waitForSelector(dialog, { hidden: true })
      assert.deepEqual(page.pageErrors, [])
    } finally {
      await page.close()
    }
  }
})

test('Tasks list, board, details and the New task dialog in Simplified Chinese', async () => {
  const page = await openFixture()
  try {
    await page.click('[data-sidebar-nav="tasks"]')
    await page.waitForSelector('[data-tasks-view] [data-task-row="task_b"]', { visible: true })
    const list = await assertTranslated(page, '[data-tasks-view]', 'Tasks list')
    for (const label of ['任务', '待办', '待处理', '进行中', '负责人', '更新时间', '未分配']) assert.ok(list.includes(label), label)
    await page.click('[data-task-row="task_b"] .tasks-title-button')
    await page.waitForSelector('[data-task-details] [data-task-owner-save]', { visible: true })
    await assertTranslated(page, '[data-task-details]', 'Task details')
    await shot(page, 'tasks-zh.png')
    await page.click('[data-task-scope="all"]')
    await page.click('[data-tasks-view] [aria-pressed][aria-label="看板"]')
    await page.waitForSelector('[data-task-board] [data-task-column="completed"]', { visible: true })
    await assertTranslated(page, '[data-tasks-view]', 'Tasks board')
    await shot(page, 'tasks-board-zh.png')
    await page.click('[data-task-new]')
    await page.waitForSelector('#new-task-title', { visible: true })
    await assertTranslated(page, 'form[aria-labelledby="new-task-title"]', 'New task')
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

test('Search form and result frame in Simplified Chinese', async () => {
  const page = await openFixture()
  try {
    await page.click('[data-sidebar-nav="search"]')
    await page.waitForSelector('[data-history-search-view] [data-history-query-input]', { visible: true })
    await page.type('[data-history-query-input]', '发布')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-history-result="h1"] [data-history-page="earlier"]', { visible: true })
    const strings = await assertTranslated(page, '[data-history-search-view] form, [data-history-search-view] h2, [data-history-result] > header, [data-history-page]', 'Search')
    assert.ok(strings.includes('加载更早的消息'))
    await shot(page, 'search-zh.png')
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

test('phone width: System, Tasks and Search in Simplified Chinese', async () => {
  const page = await openFixture({ mobile: true })
  try {
    await page.click('#mobile-tab-system').catch(() => {})
    if (!await page.$(ROOT)) await page.evaluate(() => { window.location.hash = 'system' })
    await page.waitForSelector('[data-system-section] [data-mobile-page-header]', { visible: true })
    await page.click('[data-system-tab="sessions"]')
    await page.waitForSelector('[data-architecture-session-id="main"]', { visible: true })
    await assertTranslated(page, ROOT, 'phone System')
    await shot(page, 'system-sessions-zh-phone.png')
    await page.click('[data-system-tab="usage"]')
    await page.waitForSelector('[data-usage-total-requests]', { visible: true })
    await assertTranslated(page, ROOT, 'phone Usage')
    await shot(page, 'system-usage-zh-phone.png')
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
  for (const [tab, ready, root, name] of [['tasks', '[data-task-row], [data-task-card]', '[data-tasks-view]', 'tasks-zh-phone.png'], ['search', '[data-history-query-input]', '[data-history-search-view], .mobile-history-page [data-mobile-page-header]', 'search-zh-phone.png']]) {
    const phone = await openFixture({ mobile: true })
    try {
      await phone.click(`#mobile-tab-${tab}`)
      await phone.waitForSelector(ready, { visible: true })
      await assertTranslated(phone, root, `phone ${tab}`)
      await shot(phone, name)
      assert.deepEqual(phone.pageErrors, [])
    } finally {
      await phone.close()
    }
  }
})
