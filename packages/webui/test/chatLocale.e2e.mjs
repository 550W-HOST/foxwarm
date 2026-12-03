import { waitForWebUiReady } from './webuiReadiness.mjs'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

// The built WebUI's Chat in Simplified Chinese: header, timeline cards, tool cards, the question
// and approval dock, the composer with its menus, the status row and the workbench status bar.
// Model, tool and Session data stay as they are; every other Latin word is untranslated UI text.
// FOXWARM_I18N_SCREENSHOT_DIR captures Chat in Chinese at desktop and phone width.
const dist = new URL('../dist/', import.meta.url)
const browserPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const screenshotDir = process.env.FOXWARM_I18N_SCREENSHOT_DIR
let englishBrowser
let chineseBrowser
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

const launch = args => puppeteer.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', ...args] })

before(async () => {
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true })
  englishBrowser = await launch([])
  chineseBrowser = await launch(['--accept-lang=zh-CN,zh'])
  server = createServer(serve)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}/prefix/ui/`
})

after(async () => {
  await englishBrowser?.close()
  await chineseBrowser?.close()
  await new Promise(resolve => server?.close(resolve))
})

const now = Date.now()
const minute = 60_000
const session = {
  id: 'main', agent: 'main', displayName: '日常助手', aliases: [], archived: false, parentSessionId: null, childTotal: 0, messageCount: 9,
  lastMessageTime: now - minute, busy: false, modelKey: 'sonnet', currentNode: 'master',
  tokenUsage: { cachedTokens: 1200, inputTokens: 3400, outputTokens: 560, cost: 0.12 },
  runtimeState: { state: 'idle', busy: false, queueLength: 0 },
  questions: { open: 2, approvals: 1, revision: 1 },
}
const meta = (seq, extra = {}) => ({ seq, timestamp: now - (20 - seq) * minute, ...extra })
const messages = [
  { role: 'user', parts: [{ text: '帮我检查一下构建' }], __meta: meta(1) },
  { role: 'model', parts: [
    { thinking: '**检查构建**\n先看目录里有什么。' },
    { functionCall: { name: 'exec', id: 'call-1', args: { command: 'ls', summary: '列出文件' } } },
  ], __meta: meta(2, { usage: { inputTokens: 1200, outputTokens: 80, cachedTokens: 600, reasoningTokens: 40 } }) },
  { role: 'tool', parts: [{ functionResponse: { name: 'exec', tool_use_id: 'call-1', response: { output: 'readme.md\n', exitCode: 0 } } }], __meta: meta(3) },
  { role: 'model', parts: [{ functionCall: { name: 'read', id: 'call-2', args: { filePath: '/work/alpha/readme.md' } } }], __meta: meta(4) },
  { role: 'tool', parts: [{ functionResponse: { name: 'read', tool_use_id: 'call-2', response: { output: '构建说明' } } }], __meta: meta(5) },
  { role: 'model', parts: [{ functionCall: { name: 'ask_user', id: 'call-3', args: { questions: [{ question: '用哪个分支？', options: [{ label: '主分支', recommended: true }, { label: '测试分支' }] }] } } }], __meta: meta(6) },
  { role: 'tool', parts: [{ functionResponse: { name: 'ask_user', tool_use_id: 'call-3', response: { questionId: 'q-1', status: 'open' } } }], __meta: meta(7) },
  { role: 'model', parts: [{ text: '构建已完成。' }], __meta: meta(8, { usage: { inputTokens: 1400, outputTokens: 30, cachedTokens: 800 } }) },
]
const questions = {
  revision: 1,
  waitingQuestionIds: [],
  questions: [{ id: 'q-1', status: 'open', toolCallId: 'call-3', createdAt: now - 2 * minute, questions: [{ question: '用哪个分支？', options: [{ label: '主分支', recommended: true }, { label: '测试分支' }] }] }],
  approvals: [{ id: 'ap-1', status: 'pending', canDecide: true, createdAt: now - minute, expiresAt: now + 5 * minute, origin: 'turn', tool: { source: 'node', name: 'exec', executionNode: 'master' }, summary: 'ls', workingDirectory: '/work/alpha', rules: [{ layer: 'global', id: 'confirm-exec' }], approvers: [], args: { command: 'ls' } }],
}
const nodes = [{ id: 'gpu-1', type: 'remote', displayName: 'gpu-1', online: true, services: { 'vscode-fs': 1, 'vscode-git': 1, 'vscode-pty': 1 } }]
const models = [{ key: 'sonnet', provider: 'anthropic', contextLimit: 200000, allowedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }]

async function openChat(browser, { mobile = false, height = 900 } = {}) {
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1280, height })
  await page.evaluateOnNewDocument(({ session, messages, questions, nodes, models }) => {
    localStorage.setItem('foxwarm_sidebar_collapsed_v1', 'false')
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))
    window.fixtureRequests = []
    window.fetch = (input) => {
      const pathname = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href).pathname
      window.fixtureRequests.push(pathname)
      if (pathname.endsWith('/api/auth/session')) return json({ role: 'admin' })
      if (pathname.endsWith('/api/setup/status')) return json({ oobe: false, models: { exists: true, hasPlaceholderSecrets: false }, channels: [], capabilities: { historySearch: { available: true } } })
      if (pathname.endsWith('/api/session-list/sidebar')) return json({ version: 1, revision: 'r1', sessions: [session], nextCursor: null, children: [], questionSessions: [], focus: [], pathContext: [], forcedChildren: {} })
      if (pathname.endsWith('/api/session-list/by-id')) return json({ sessions: [session] })
      if (pathname.includes('/api/session-list/')) return json({ sessions: [], results: [] })
      if (pathname.endsWith('/api/sessions/main/history')) return json({ session, messages, persistentMemorySnapshot: '', queuedMessages: [], queueLength: 0, latestSeq: messages.length, historyVersion: 1, prefixLength: 0, historyComplete: true })
      if (pathname.endsWith('/api/sessions/main/history/continuous')) return json({ messages, firstSeq: 1, lastSeq: messages.length, hasMore: false, latestSeq: messages.length })
      if (pathname.endsWith('/api/sessions/main/questions')) return json(questions)
      if (pathname.endsWith('/api/sessions/main/nodes')) return json({ nodes: [{ id: 'master', label: 'master', selectable: true }, { id: 'gpu-1', label: 'gpu-1', selectable: true }] })
      if (pathname.endsWith('/api/sessions/main/execs')) return json({ execs: [] })
      if (pathname.endsWith('/api/nodes/onboarding/pending')) return json({ items: [], total: 0, nextOffset: null })
      if (pathname.endsWith('/api/nodes')) return json({ nodes })
      if (pathname.endsWith('/api/terminals')) return json({ terminals: [], supported: true, owner: 'master' })
      if (pathname.endsWith('/api/agents')) return json({ agents: [] })
      if (pathname.endsWith('/api/tasks')) return json({ tasks: [{ id: 't-1', title: '整理发布说明', status: 'active' }], total: 1, omitted: 0 })
      if (pathname.endsWith('/api/models')) return json({ models, defaultModel: 'sonnet' })
      if (pathname.endsWith('/api/commands')) return json({ commands: [{ name: '/status', description: '查看状态', usage: '/status', requiresSession: true }] })
      return json({})
    }
    // Accepts every subscription, so Chat connects and loads its history.
    class FixtureWebSocket {
      static OPEN = 1
      readyState = 1
      onopen = null; onmessage = null; onclose = null; onerror = null
      constructor(url) {
        this.url = String(url)
        queueMicrotask(() => { this.onopen?.({}); this.emit({ type: 'connected' }) })
      }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) {
        const payload = JSON.parse(raw)
        if (payload.type !== 'set-subscriptions') return
        queueMicrotask(() => {
          this.emit({ type: 'subscriptions-accepted', revision: payload.revision,
            sessionListResolutions: Object.fromEntries((payload.sessionListIds || []).map(id => [id, id])),
            sessionResolutions: Object.fromEntries((payload.sessionIds || []).map(id => [id, id])) })
          this.emit({ type: 'subscriptions-applied', revision: payload.revision })
        })
      }
      close() { this.readyState = 3; this.onclose?.({}) }
    }
    window.WebSocket = FixtureWebSocket
  }, { session, messages, questions, nodes, models })
  await page.goto(`${baseUrl}#session/main`, { waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page).catch(error => { throw new Error(`${error.message}; page errors: ${pageErrors.join(' | ')}`) })
  await page.waitForFunction(() => document.querySelector('.foxwarm-chat-root')?.textContent.includes('构建已完成'), { timeout: 10_000 }).catch(async error => {
    const state = await page.evaluate(() => ({ hash: location.hash, requests: window.fixtureRequests, chat: document.querySelector('.foxwarm-chat-root')?.textContent.slice(0, 400) ?? null, body: document.body.textContent.slice(0, 400) }))
    throw new Error(`${error.message}; ${JSON.stringify(state)}; page errors: ${pageErrors.join(' | ')}`)
  })
  page.pageErrors = pageErrors
  return page
}

// Visible text plus the tooltips, labels and placeholders of a subtree, one string per node.
// Task status badges belong to the Tasks catalog area (`tasks.status.*`), translated separately.
const uiStrings = (page, selector) => page.$$eval(selector, roots => roots.flatMap(root => {
  const strings = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) if (walker.currentNode.textContent.trim() && walker.currentNode.parentElement.closest('[aria-hidden="true"], .task-status') === null) strings.push(walker.currentNode.textContent.trim())
  for (const element of [root, ...root.querySelectorAll('*')]) for (const name of ['title', 'aria-label', 'placeholder']) if (element.getAttribute(name)) strings.push(element.getAttribute(name))
  return strings
}))

// Product names, keys, compact duration units, time zones and the fixture's data (Session, model, tool and file names).
const LATIN_ALLOWED = new Set([
  'Foxwarm', 'Agent', 'Code', 'ID', 'API', 'Token', 'token', 'Markdown', 'JSON', 'Enter', 'Ctrl', 'Cmd', 'Shift', 'Tab', 'Esc', 'KB', 'B', 'K', 'ms', 's', 'm', 'h', 'd', 'GMT', 'UTC', 'CLI', 'USD',
  'main', 'master', 'gpu', 'sonnet', 'anthropic', 'exec', 'read', 'ask_user', 'ask', 'user', 'ls', 'work', 'alpha', 'readme', 'md', 'status', 'confirm', 'questionId', 'q', 'open',
])
function untranslated(strings) {
  return strings.filter(text => (text.match(/[A-Za-z_]+/g) || []).some(word => !LATIN_ALLOWED.has(word)))
}
const assertTranslated = async (page, selector) => {
  const strings = await uiStrings(page, selector)
  assert.ok(strings.length > 0, `${selector} rendered`)
  assert.deepEqual(untranslated(strings), [], `${selector}: ${JSON.stringify(strings)}`)
  // Sentences joined for Chinese carry no space after full-width punctuation.
  assert.deepEqual(strings.filter(text => /[。？！：；，] /.test(text)), [], `${selector}: space after full-width punctuation`)
  return strings
}

const shot = (page, name) => screenshotDir ? page.screenshot({ path: path.join(screenshotDir, name) }) : null

test('English Chat keeps its English copy', async () => {
  const page = await openChat(englishBrowser)
  try {
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en')
    const strings = await uiStrings(page, '.foxwarm-chat-root')
    for (const label of ['Open session options', 'Attach files', '2 open requests', 'Approve', 'Reject']) assert.ok(strings.includes(label), label)
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

test('a zh browser gets Chat, its menus and the status bar in Simplified Chinese', async () => {
  const page = await openChat(chineseBrowser)
  try {
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN')
    const chat = await assertTranslated(page, '.foxwarm-chat-root')
    for (const label of ['打开会话选项', '添加文件', '2 个待处理请求', '批准', '驳回', '向你提问']) assert.ok(chat.includes(label), label)
    await assertTranslated(page, '[data-workbench-status-bar]')
    const dragInstructions = await page.$$eval('[id^="DndDescribedBy"]', elements => elements.map(element => element.textContent.trim()))
    assert.ok(dragInstructions.length > 0 && dragInstructions.every(text => text.startsWith('要拿起可拖动的项目')), JSON.stringify(dragInstructions))
    await shot(page, 'chat-zh-desktop.png')

    // The expanded activity: reasoning, tool cards and their results.
    await page.$$eval('button[aria-label="展开活动"]', buttons => buttons.forEach(button => button.click()))
    await page.waitForFunction(() => !document.querySelector('button[aria-label="展开活动"]'))
    await page.$$eval('.foxwarm-chat-messages button[aria-expanded="false"]', buttons => buttons.forEach(button => button.click()))
    await assertTranslated(page, '.foxwarm-chat-root')

    // The question tab of the dock.
    const questionTab = await page.$('[role="tablist"] [role="tab"]:last-child')
    if (questionTab) {
      await questionTab.click()
      await assertTranslated(page, '.foxwarm-chat-root')
      await shot(page, 'chat-zh-question.png')
    }

    // Session options.
    await page.click('button[aria-label="打开会话选项"]')
    await page.waitForSelector('[data-session-ui-settings-menu]', { visible: true })
    await page.click('[data-session-ui-advanced] summary')
    await assertTranslated(page, '[data-session-ui-settings-menu]')
    await shot(page, 'chat-zh-session-options.png')
    await page.keyboard.press('Escape')
    await page.click('button[aria-label="打开会话选项"]')

    // The model and effort selector.
    await page.click('.foxwarm-model-selector-trigger')
    await page.waitForSelector('[data-model-selector-popup]', { visible: true })
    await page.click('[data-model-child-mode="specific"]')
    await assertTranslated(page, '[data-model-selector-popup]')
    await shot(page, 'chat-zh-model-selector.png')
    await page.keyboard.press('Escape')

    // The execution Node picker.
    await page.click('.foxwarm-node-picker-trigger')
    await page.waitForSelector('[data-node-picker-popup] [data-node-option="gpu-1"]', { visible: true })
    await assertTranslated(page, '[data-node-picker-popup]')
    await page.keyboard.press('Escape')

    // Slash commands.
    await page.click('.foxwarm-chat-composer [role="textbox"]')
    await page.keyboard.type('/')
    await page.waitForSelector('[data-slash-command-overlay]', { visible: true })
    await assertTranslated(page, '[data-slash-command-overlay]')
    await shot(page, 'chat-zh-slash-commands.png')
    await page.keyboard.press('Backspace')

    // Every workbench status bar popup.
    const sections = await page.$$eval('[data-workbench-status-bar] button[aria-haspopup="dialog"]', buttons => buttons.length)
    for (let index = 0; index < sections; index++) {
      await page.evaluate(i => document.querySelectorAll('[data-workbench-status-bar] button[aria-haspopup="dialog"]')[i].click(), index)
      await page.waitForSelector('[data-workbench-status-popup]', { visible: true })
      await page.waitForFunction(() => !document.querySelector('[data-workbench-status-popup]')?.textContent.includes('…'))
      await assertTranslated(page, '[data-workbench-status-popup]')
      if (index === 0) await shot(page, 'chat-zh-status-popup.png')
      await page.evaluate(i => document.querySelectorAll('[data-workbench-status-bar] button[aria-haspopup="dialog"]')[i].click(), index)
    }

    // The tab context menu.
    await page.click('[data-workbench-tab-handle]', { button: 'right' }).catch(() => page.click('[data-workbench-tab-handle]'))
    if (await page.waitForSelector('[role="menu"]', { visible: true, timeout: 2000 }).catch(() => null)) {
      await assertTranslated(page, '[role="menu"]')
      await page.keyboard.press('Escape')
    }
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

test('the expanded activity in Simplified Chinese', { skip: !screenshotDir }, async () => {
  const page = await openChat(chineseBrowser, { height: 1900 })
  try {
    await page.$$eval('button[aria-label="展开活动"]', buttons => buttons.forEach(button => button.click()))
    await page.waitForFunction(() => !document.querySelector('button[aria-label="展开活动"]'))
    await page.$$eval('.foxwarm-chat-messages button[aria-expanded="false"]', buttons => buttons.forEach(button => button.click()))
    await new Promise(resolve => setTimeout(resolve, 500))
    await shot(page, 'chat-zh-activity.png')
  } finally {
    await page.close()
  }
})

test('phone width: Chat in Simplified Chinese', async () => {
  const page = await openChat(chineseBrowser, { mobile: true })
  try {
    await assertTranslated(page, '.foxwarm-chat-root')
    await shot(page, 'chat-zh-phone.png')
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})
