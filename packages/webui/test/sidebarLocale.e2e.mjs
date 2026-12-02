import { waitForWebUiReady } from './webuiReadiness.mjs'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

// The built WebUI in Simplified Chinese: the language follows a zh browser or the Setup choice,
// the Sidebar, Nodes menu and Session list render the zh catalog, and English pages never load it.
// FOXWARM_I18N_SCREENSHOT_DIR captures the Sidebar in both languages at desktop and phone width.
const dist = new URL('../dist/', import.meta.url)
const browserPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const screenshotDir = process.env.FOXWARM_I18N_SCREENSHOT_DIR
const ZH_SAMPLE = '置顶会话'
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
const row = (id, extra = {}) => ({ id, agent: id.split('/')[0], aliases: [], archived: false, parentSessionId: null, childTotal: 0, messageCount: 4, lastMessageTime: now - 5 * minute, busy: false, ...extra })
const sessions = [
  row('main', { displayName: '日常助手', pinned: true, lastMessageTime: now - 20_000 }),
  row('main/research', { displayName: '资料整理', childTotal: 2, lastMessageTime: now - 2 * minute, busy: true, busyStartedAt: now - 75_000, runtimeState: { state: 'running-tool', queueLength: 0, busy: true, tool: { name: 'exec', startedAt: now - 10_000 } }, tokenUsage: { cachedTokens: 0, inputTokens: 10, outputTokens: 10, cost: 0.42 }, modelKey: 'sonnet' }),
  row('ops', { displayName: '部署', currentNode: 'gpu-1', lastMessageTime: now - 3 * 60 * minute, lastReplyExcerpt: '构建已完成', modelKey: 'sonnet' }),
]
const children = [
  row('main/research/a', { displayName: '子任务一', parentSessionId: 'main/research', lastMessageTime: now - 4 * minute }),
  row('main/research/b', { displayName: '子任务二', parentSessionId: 'main/research', lastMessageTime: now - 2 * 1440 * minute }),
]
const question = row('main/review', { displayName: '方案评审', questions: { open: 1, waiting: true }, runtimeState: { state: 'waiting', queueLength: 0, busy: false, waiting: { waitId: 'w1', waitingFor: 'question' } } })
const nodes = [
  { id: 'gpu-1', type: 'remote', displayName: 'gpu-1', online: true, services: { 'vscode-fs': 1, 'vscode-git': 1, 'vscode-pty': 1 } },
  { id: 'laptop', type: 'remote', displayName: 'laptop', online: false, services: {} },
]
const terminals = [{ id: 'term-a', nodeId: 'master', cwd: '/work/alpha', shell: '/bin/bash', pid: 101, createdAt: now - 5 * minute }]

async function openFixture(browser, { width = 1280, height = 800, mobile = false, locale = null, detailed = true } = {}) {
  const page = await browser.newPage()
  const pageErrors = []
  const scripts = []
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('response', response => { if (response.url().endsWith('.js')) scripts.push(response.text().catch(() => '')) })
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width, height })
  await page.evaluateOnNewDocument(({ sessions, children, question, nodes, terminals, locale, detailed }) => {
    if (!sessionStorage.getItem('locale-fixture')) {
      sessionStorage.setItem('locale-fixture', 'true')
      localStorage.setItem('foxwarm_sidebar_collapsed_v1', 'false')
      localStorage.setItem('foxwarm_session_list_view_mode_v1', 'default')
      if (locale) localStorage.setItem('foxwarm_locale_v1', locale)
      localStorage.setItem('foxwarm_session_list_compact_v1', detailed ? 'false' : 'true')
    }
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))
    window.fetch = (input, options = {}) => {
      const pathname = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href).pathname
      if (pathname.endsWith('/api/auth/session')) return json({ role: 'admin' })
      if (pathname.endsWith('/api/setup/status')) return json({ oobe: false, models: { exists: true, hasPlaceholderSecrets: false }, channels: [], capabilities: { historySearch: { available: true } } })
      if (pathname.endsWith('/api/session-list/sidebar')) return json({ version: 1, revision: 'r1', sessions, nextCursor: null, children: [{ parentSessionId: 'main/research', sessions: children, total: 2 }], questionSessions: [question], focus: [], pathContext: [], forcedChildren: {} })
      if (pathname.includes('/api/session-list/descendants/')) return json({ total: 2, busy: 1 })
      if (pathname.includes('/api/session-list/')) return json({ sessions: [], results: [] })
      if (pathname.endsWith('/api/nodes/onboarding/pending')) return json({ items: [], total: 1, nextOffset: null })
      if (pathname.endsWith('/api/nodes')) return json({ nodes })
      if (pathname.endsWith('/api/terminals')) return json({ terminals, supported: true, owner: 'master' })
      if (pathname.endsWith('/api/agents')) return json({ agents: [] })
      if (pathname.endsWith('/api/tasks')) return json({ tasks: [], total: 0, omitted: 0 })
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
    window.__fixtureLoadId = Math.random()
  }, { sessions, children, question, nodes, terminals, locale, detailed })
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page).catch(error => { throw new Error(`${error.message}; page errors: ${pageErrors.join(' | ')}`) })
  await page.waitForSelector(mobile ? '[data-mobile-session-home] [data-session-id="ops"]' : '.foxwarm-sidebar-panel [data-session-id="ops"]', { visible: true })
  page.loadedScripts = async () => (await Promise.all(scripts)).join('\n')
  page.pageErrors = pageErrors
  return page
}

// Visible text plus the tooltips, labels and placeholders of a subtree, one string per node.
const uiStrings = (page, selector) => page.$$eval(selector, roots => roots.flatMap(root => {
  const strings = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) if (walker.currentNode.textContent.trim() && walker.currentNode.parentElement.closest('[aria-hidden="true"]') === null) strings.push(walker.currentNode.textContent.trim())
  for (const element of [root, ...root.querySelectorAll('*')]) for (const name of ['title', 'aria-label', 'placeholder']) if (element.getAttribute(name)) strings.push(element.getAttribute(name))
  return strings
}))

// Data and product names that stay as they are; any other Latin word is untranslated UI text.
const LATIN_ALLOWED = new Set(['Foxwarm', 'Agent', 'Code', 'WebUI', 'ID', 'POSIX', 'USD', 'main', 'research', 'review', 'ops', 'a', 'b', 'gpu', 'laptop', 'master', 'sonnet', 'work', 'alpha', 'bash', 'pid', 'exec'])
function untranslated(strings) {
  return strings.filter(text => (text.match(/[A-Za-z]+/g) || []).some(word => !LATIN_ALLOWED.has(word)))
}

const shot = (page, name, clip) => screenshotDir ? page.screenshot({ path: path.join(screenshotDir, name), ...(clip ? { clip, captureBeyondViewport: false } : {}) }) : null
const sidebarClip = { x: 0, y: 0, width: 256, height: 800 }

test('English stays the default and never downloads the Chinese catalog', async () => {
  const page = await openFixture(englishBrowser)
  try {
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en')
    assert.deepEqual(await page.$$eval('[data-sidebar-nav]', buttons => buttons.map(button => button.getAttribute('title'))), ['Open System', 'Tasks', 'Search history', 'Nodes'])
    assert.equal(await page.$eval('[data-session-list-toolbar] input[type="search"]', input => input.placeholder), 'Search sessions')
    assert.deepEqual(await page.$$eval('[data-session-section-label]', labels => labels.map(label => label.textContent)), ['Needs your answer', 'Pinned', 'Sessions'])
    await shot(page, 'sidebar-en-256.png', sidebarClip)
    await page.click('[data-sidebar-nav="nodes"]')
    await page.waitForSelector('[data-nodes-popover] [data-nodes-row="gpu-1"]', { visible: true })
    assert.equal(await page.$eval('[data-nodes-filter]', input => input.placeholder), 'Filter nodes')
    await shot(page, 'nodes-popover-en.png', { x: 0, y: 0, width: 620, height: 640 })
    assert.equal((await page.loadedScripts()).includes(ZH_SAMPLE), false, 'the zh-CN catalog is not loaded for English')
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

test('a zh browser gets the Sidebar, Nodes menu and Session list in Simplified Chinese', async () => {
  const page = await openFixture(chineseBrowser)
  try {
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN')
    assert.ok((await page.loadedScripts()).includes(ZH_SAMPLE), 'the zh-CN catalog loaded on demand')
    assert.deepEqual(await page.$$eval('[data-sidebar-nav]', buttons => buttons.map(button => button.getAttribute('title'))), ['打开系统页', '任务', '搜索历史', '节点'])
    assert.equal(await page.$eval('[data-session-list-toolbar] input[type="search"]', input => input.placeholder), '搜索会话')
    assert.deepEqual(await page.$$eval('[data-session-section-label]', labels => labels.map(label => label.textContent)), ['需要你回答', '置顶', '会话'])
    assert.equal(await page.$eval('[data-session-id="main"] [data-session-activity-time]', element => element.textContent), '刚刚')
    assert.equal(await page.$eval('[data-session-id="ops"] [data-session-activity-time]', element => element.textContent), '3 小时前')
    assert.equal(await page.$eval('[data-session-id="main/research"] [data-session-runtime-summary]', element => element.textContent), '正在执行 exec')
    assert.match(await page.$eval('[data-session-id="main/research"] [data-session-elapsed]', element => element.textContent), /^\d+ 分 \d+ 秒$/)
    assert.deepEqual(untranslated(await uiStrings(page, '.foxwarm-sidebar-panel')), [])
    await shot(page, 'sidebar-zh-256.png', sidebarClip)

    // Display options with the Fields submenu.
    await page.click('[data-session-list-display-options]')
    await page.waitForSelector('[role="menu"]', { visible: true })
    assert.deepEqual(untranslated(await uiStrings(page, '[role="menu"]')), [])
    assert.ok((await uiStrings(page, '[role="menu"]')).includes('按时间'))
    await shot(page, 'session-display-menu-zh.png', { x: 0, y: 0, width: 520, height: 520 })
    // Normal rows carry their status and markers in tooltips and labels.
    await page.evaluate(() => [...document.querySelectorAll('[role="menu"] button')].find(button => button.textContent.trim() === '显示详细信息').click())
    await page.waitForSelector('[data-session-list-density="normal"]')
    assert.deepEqual(untranslated(await uiStrings(page, '.foxwarm-sidebar-panel')), [])
    await shot(page, 'sidebar-zh-256-normal.png', sidebarClip)

    // The row context menu.
    await page.click('[data-session-id="main/research"]', { button: 'right' })
    await page.waitForSelector('[role="menu"]', { visible: true })
    const menu = await uiStrings(page, '[role="menu"]')
    assert.deepEqual(untranslated(menu), [])
    for (const label of ['置顶', '复制 ID', '重命名', '归档', '分叉', '空闲时通知', '删除']) assert.ok(menu.includes(label), label)
    await shot(page, 'session-context-menu-zh.png', { x: 0, y: 0, width: 520, height: 640 })
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

    // The Nodes popover, its terminals and the settings menu.
    await page.click('[data-sidebar-nav="nodes"]')
    await page.waitForSelector('[data-nodes-popover] [data-terminal-row]', { visible: true })
    const popover = await uiStrings(page, '[data-nodes-popover]')
    assert.deepEqual(untranslated(popover), [], JSON.stringify(popover))
    for (const label of ['1 个节点待批准', '当前会话', '在线', '离线', '运行中的终端', '全部节点', '在 / 打开 Code', '在 / 新建终端 — 离线']) assert.ok(popover.includes(label), label)
    await shot(page, 'nodes-popover-zh.png', { x: 0, y: 0, width: 620, height: 640 })
    await page.keyboard.press('Escape')
    await page.click('[data-global-ui-settings-split] button[aria-haspopup="dialog"]')
    await page.waitForSelector('[data-global-ui-settings-menu]', { visible: true })
    assert.deepEqual(untranslated(await uiStrings(page, '[data-global-ui-settings-menu]')), [])
    await page.keyboard.press('Escape')

    // The collapsed rail.
    await page.click('[data-sidebar-toggle]')
    await page.waitForSelector('.foxwarm-sidebar-rail', { visible: true })
    assert.deepEqual(untranslated(await uiStrings(page, '.foxwarm-sidebar-rail')), [])
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

test('the Setup language choice switches live, persists and returns to the browser language', async () => {
  const page = await openFixture(englishBrowser)
  try {
    const loadId = await page.evaluate(() => window.__fixtureLoadId)
    await page.click('[data-global-ui-settings-split] button[aria-label="Open setup"]')
    await page.waitForSelector('[data-language-settings]', { visible: true })
    assert.deepEqual(await page.$$eval('[data-language-option]', buttons => buttons.map(button => [button.textContent, button.getAttribute('aria-pressed')])),
      [['Follow browser', 'true'], ['English', 'false'], ['简体中文', 'false']])
    await page.click('[data-language-option="zh-CN"]')
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN')
    await page.waitForFunction(() => document.querySelector('[data-session-list-toolbar] input[type="search"]')?.placeholder === '搜索会话')
    assert.equal(await page.evaluate(() => window.__fixtureLoadId), loadId, 'no reload')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_locale_v1')), 'zh-CN')
    assert.deepEqual(await page.$$eval('[data-language-option]', buttons => buttons.map(button => [button.textContent, button.getAttribute('aria-pressed')])),
      [['跟随浏览器', 'false'], ['English', 'false'], ['简体中文', 'true']])
    await shot(page, 'setup-language-zh.png')

    await page.click('[data-language-option="auto"]')
    await page.waitForFunction(() => document.querySelector('[data-session-list-toolbar] input[type="search"]')?.placeholder === 'Search sessions')
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en')
    assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_locale_v1')), null)
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})

test('phone width: the Session home in both languages', async () => {
  for (const [browser, name, expected] of [[englishBrowser, 'en', 'Sessions'], [chineseBrowser, 'zh', '会话']]) {
    const page = await openFixture(browser, { mobile: true })
    try {
      assert.equal(await page.$eval('#mobile-panel-sessions h1', element => element.textContent.trim()), expected)
      assert.equal(await page.$eval('#mobile-tab-setup', element => element.textContent.trim()), name === 'zh' ? '设置' : 'Settings')
      if (name === 'zh') assert.deepEqual(untranslated(await uiStrings(page, '[data-mobile-session-home] #mobile-panel-sessions, [data-sidebar-footer]')), [])
      await shot(page, `session-list-${name}-phone.png`)
      assert.deepEqual(page.pageErrors, [])
    } finally {
      await page.close()
    }
  }
})
