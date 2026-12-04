import { waitForWebUiReady } from './webuiReadiness.mjs'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

// The built WebUI's Chat at phone width: the session menu keeps "Show usage" under Advanced, it
// writes the shared usage preference, and the timeline follows it in Detailed, Grouped and
// Conversation. Desktop keeps the switch in the Chat section.
// FOXWARM_MOBILE_USAGE_SCREENSHOT_DIR captures the menu and each view in en/zh-CN, light/dark.
const dist = new URL('../dist/', import.meta.url)
const browserPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const screenshotDir = process.env.FOXWARM_MOBILE_USAGE_SCREENSHOT_DIR
const USAGE_KEY = 'foxwarm_show_usage_badge_v1'
const MOBILE_VIEW_KEY = 'foxwarm_mobile_timeline_view_v1'
const browsers = {}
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
  browsers.en = await launch(['--accept-lang=en-US,en'])
  browsers['zh-CN'] = await launch(['--accept-lang=zh-CN,zh'])
  server = createServer(serve)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}/prefix/ui/`
})

after(async () => {
  await Promise.all(Object.values(browsers).map(browser => browser?.close()))
  await new Promise(resolve => server?.close(resolve))
})

const now = Date.now()
const minute = 60_000
const session = {
  id: 'main', agent: 'main', displayName: 'Build helper', aliases: [], archived: false, parentSessionId: null, childTotal: 0, messageCount: 8,
  lastMessageTime: now - minute, busy: false, modelKey: 'sonnet', currentNode: 'master',
  tokenUsage: { cachedTokens: 5200, inputTokens: 4100, outputTokens: 420 },
  runtimeState: { state: 'idle', busy: false, queueLength: 0 },
}
const timing = (seq, ms) => ({ startedAt: now - (20 - seq) * minute - ms, completedAt: now - (20 - seq) * minute, durationMs: ms })
const meta = (seq, extra = {}) => ({ seq, timestamp: now - (20 - seq) * minute, ...extra })
const modelMeta = (seq, cachedTokens, inputTokens, outputTokens) => meta(seq, { usage: { cachedTokens, inputTokens, outputTokens }, modelId: 'anthropic/sonnet', llmRequestTiming: timing(seq, 2400) })
const FINAL_TEXT = 'The build finished without warnings. The release notes now list the two fixes.'
const messages = [
  { role: 'user', parts: [{ text: 'Check the build, please.' }], __meta: meta(1) },
  { role: 'model', parts: [{ functionCall: { name: 'exec', id: 'call-1', args: { command: 'npm run build', summary: 'Build the project' } } }], __meta: modelMeta(2, 1200, 1800, 90) },
  { role: 'tool', parts: [{ functionResponse: { name: 'exec', tool_use_id: 'call-1', response: { output: 'built in 4.2s\n', exitCode: 0 } } }], __meta: meta(3) },
  { role: 'model', parts: [{ functionCall: { name: 'read', id: 'call-2', args: { filePath: '/work/alpha/RELEASE.md' } } }], __meta: modelMeta(4, 2000, 900, 60) },
  { role: 'tool', parts: [{ functionResponse: { name: 'read', tool_use_id: 'call-2', response: { output: '- Fix A\n- Fix B' } } }], __meta: meta(5) },
  { role: 'model', parts: [{ text: FINAL_TEXT }], __meta: modelMeta(6, 2000, 1400, 270) },
  { role: 'user', parts: [{ text: 'Thanks!' }], __meta: meta(7) },
  { role: 'model', parts: [{ text: 'You are welcome.' }], __meta: modelMeta(8, 3400, 120, 12) },
]
const models = [{ key: 'sonnet', provider: 'anthropic', contextLimit: 200000, allowedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }]

async function openChat(browser, { mobile = true, dark = false, usage = false, view = 'detailed' } = {}) {
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1280, height: 900 })
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }])
  await page.evaluateOnNewDocument(({ session, messages, models, usage, view, keys }) => {
    if (!sessionStorage.getItem('fixture-seeded')) {
      sessionStorage.setItem('fixture-seeded', '1')
      localStorage.setItem(keys.usage, usage ? 'true' : 'false')
      localStorage.setItem(keys.mobileView, view)
      localStorage.setItem('foxwarm_timeline_view_v1', view)
    }
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))
    window.fetch = (input) => {
      const pathname = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href).pathname
      if (pathname.endsWith('/api/auth/session')) return json({ role: 'admin' })
      if (pathname.endsWith('/api/setup/status')) return json({ oobe: false, models: { exists: true, hasPlaceholderSecrets: false }, channels: [], capabilities: { historySearch: { available: true } } })
      if (pathname.endsWith('/api/session-list/sidebar')) return json({ version: 1, revision: 'r1', sessions: [session], nextCursor: null, children: [], questionSessions: [], focus: [], pathContext: [], forcedChildren: {} })
      if (pathname.endsWith('/api/session-list/by-id')) return json({ sessions: [session] })
      if (pathname.includes('/api/session-list/')) return json({ sessions: [], results: [] })
      if (pathname.endsWith('/api/sessions/main/history')) return json({ session, messages, persistentMemorySnapshot: '', queuedMessages: [], queueLength: 0, latestSeq: messages.length, historyVersion: 1, prefixLength: 0, historyComplete: true })
      if (pathname.endsWith('/api/sessions/main/history/continuous')) return json({ messages, firstSeq: 1, lastSeq: messages.length, hasMore: false, latestSeq: messages.length })
      if (pathname.endsWith('/api/sessions/main/questions')) return json({ revision: 1, waitingQuestionIds: [], questions: [], approvals: [] })
      if (pathname.endsWith('/api/sessions/main/nodes')) return json({ nodes: [{ id: 'master', label: 'master', selectable: true }] })
      if (pathname.endsWith('/api/sessions/main/execs')) return json({ execs: [] })
      if (pathname.endsWith('/api/nodes/onboarding/pending')) return json({ items: [], total: 0, nextOffset: null })
      if (pathname.endsWith('/api/nodes')) return json({ nodes: [] })
      if (pathname.endsWith('/api/terminals')) return json({ terminals: [], supported: true, owner: 'master' })
      if (pathname.endsWith('/api/agents')) return json({ agents: [] })
      if (pathname.endsWith('/api/tasks')) return json({ tasks: [], total: 0, omitted: 0 })
      if (pathname.endsWith('/api/models')) return json({ models, defaultModel: 'sonnet' })
      if (pathname.endsWith('/api/commands')) return json({ commands: [] })
      return json({})
    }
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
  }, { session, messages, models, usage, view, keys: { usage: USAGE_KEY, mobileView: MOBILE_VIEW_KEY } })
  await page.goto(`${baseUrl}#session/main`, { waitUntil: 'domcontentloaded' })
  await waitForWebUiReady(page).catch(error => { throw new Error(`${error.message}; page errors: ${pageErrors.join(' | ')}`) })
  await page.waitForFunction(() => document.querySelector('.foxwarm-chat-root')?.textContent.includes('You are welcome.'), { timeout: 10_000 })
  page.pageErrors = pageErrors
  return page
}

const shot = (page, name) => screenshotDir ? page.screenshot({ path: path.join(screenshotDir, name) }) : null
const menuTrigger = '.foxwarm-chat-root button[aria-label="Open session options"], .foxwarm-chat-root button[aria-label="打开会话选项"]'

async function openMenu(page) {
  if (await page.$('[data-session-ui-settings-menu]')) return
  await page.click(menuTrigger)
  await page.waitForSelector('[data-session-ui-settings-menu]', { visible: true })
}

async function closeMenu(page) {
  if (!await page.$('[data-session-ui-settings-menu]')) return
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-session-ui-settings-menu]', { hidden: true })
}

async function chooseView(page, view) {
  await openMenu(page)
  const index = ['detailed', 'grouped', 'conversation'].indexOf(view)
  await page.evaluate(i => document.querySelectorAll('[data-session-ui-settings-menu] [role="radiogroup"] [role="radio"]')[i].click(), index)
  await page.waitForFunction(i => document.querySelectorAll('[data-session-ui-settings-menu] [role="radio"]')[i]?.getAttribute('aria-checked') === 'true', {}, index)
  await closeMenu(page)
}

// Every usage surface must stay inside the phone viewport and the message column.
async function layout(page) {
  return page.evaluate(() => {
    const root = document.documentElement
    const scroller = document.querySelector('.foxwarm-chat-messages')
    const timeline = document.querySelector('.foxwarm-chat-timeline')?.getBoundingClientRect()
    const surfaces = [...document.querySelectorAll('[data-usage-badge], [data-conversation-usage] button:not([data-activity-toggle]), [data-conversation-usage-details]')].map(node => node.getBoundingClientRect())
    return {
      documentOverflow: root.scrollWidth - root.clientWidth,
      scrollerOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
      outside: timeline ? surfaces.filter(rect => rect.left < timeline.left - 1 || rect.right > timeline.right + 1).length : -1,
      anchorPositions: [...new Set([...document.querySelectorAll('[data-usage-badge-anchor]')].map(anchor => getComputedStyle(anchor).position))],
    }
  })
}

const assertContained = async (page, label) => {
  const result = await layout(page)
  assert.ok(result.documentOverflow <= 1, `${label}: document overflow ${JSON.stringify(result)}`)
  assert.ok(result.scrollerOverflow <= 1, `${label}: scroller overflow ${JSON.stringify(result)}`)
  assert.equal(result.outside, 0, `${label}: usage outside the timeline ${JSON.stringify(result)}`)
  return result
}

// The token total beside an Activity toggle in Conversation's process statistics.
const TOKEN_TRIGGER = '[data-conversation-usage] button[aria-expanded]:not([data-activity-toggle])'
const count = (page, selector) => page.$$eval(selector, nodes => nodes.length)
const scrollToText = (page, text) => page.evaluate(expected => {
  const node = [...document.querySelectorAll('.foxwarm-chat-timeline *')].find(element => element.childElementCount === 0 && element.textContent?.includes(expected))
  node?.scrollIntoView({ block: 'center' })
}, text)

for (const locale of ['en', 'zh-CN']) {
  for (const scheme of ['light', 'dark']) {
    test(`phone width (${locale}, ${scheme}): Show usage sits under Advanced and drives Detailed, Grouped and Conversation`, async () => {
      const page = await openChat(browsers[locale], { dark: scheme === 'dark' })
      const tag = `${locale}-${scheme}`
      try {
        assert.equal(await page.evaluate(() => document.documentElement.lang), locale)
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), scheme === 'dark')
        assert.equal(await count(page, '[data-usage-badge]'), 0, 'usage off: no Detailed badges')

        await openMenu(page)
        // One switch, inside Advanced only.
        assert.equal(await count(page, '[data-session-ui-show-usage]'), 1)
        assert.equal(await count(page, '[data-session-ui-advanced] [data-session-ui-show-usage]'), 1)
        await page.click('[data-session-ui-advanced] summary')
        await page.waitForSelector('[data-session-ui-show-usage]', { visible: true })
        assert.equal(await page.$eval('[data-session-ui-show-usage]', node => node.textContent.trim()), locale === 'en' ? 'Show usage badges' : '显示用量标记')
        assert.equal(await page.$eval('[data-session-ui-show-usage]', node => node.getAttribute('aria-checked')), 'false')
        await page.click('[data-session-ui-show-usage]')
        await page.waitForFunction(() => document.querySelector('[data-session-ui-show-usage]')?.getAttribute('aria-checked') === 'true')
        assert.equal(await page.evaluate(key => localStorage.getItem(key), USAGE_KEY), 'true')
        const menuBounds = await page.$eval('[data-session-ui-settings-menu]', node => { const rect = node.getBoundingClientRect(); return { left: rect.left, right: rect.right, width: innerWidth } })
        assert.ok(menuBounds.left >= 0 && menuBounds.right <= menuBounds.width, `menu fits the phone: ${JSON.stringify(menuBounds)}`)
        await shot(page, `menu-advanced-${tag}.png`)
        await closeMenu(page)

        // Detailed: one flow badge per usage-bearing model message, below its content.
        await page.waitForFunction(() => document.querySelectorAll('[data-usage-badge]').length === 4)
        assert.deepEqual((await assertContained(page, 'detailed')).anchorPositions, ['static'])
        await scrollToText(page, FINAL_TEXT)
        await shot(page, `detailed-${tag}.png`)
        const finalBadge = await page.evaluateHandle(text => [...document.querySelectorAll('[data-usage-badge]')].find(badge => badge.closest('[data-chat-message-anchor-key], .foxwarm-chat-timeline > *')?.textContent.includes(text)), FINAL_TEXT)
        await finalBadge.asElement().click()
        await page.waitForFunction(() => document.querySelector('[data-usage-badge-toggle][aria-expanded="true"]'))
        assert.equal(await count(page, '[data-usage-seq-row]'), 1)
        await assertContained(page, 'detailed expanded')
        await shot(page, `detailed-expanded-${tag}.png`)

        // Grouped: the collapsed tool group carries one aggregate badge with its call count.
        await chooseView(page, 'grouped')
        await page.waitForFunction(() => document.querySelectorAll('[data-usage-badge]').length >= 2)
        assert.ok(await page.$$eval('[data-usage-badge]', badges => badges.some(badge => badge.textContent.includes('×2'))), 'grouped aggregate badge shows ×2')
        assert.deepEqual((await assertContained(page, 'grouped')).anchorPositions, ['static'])
        await scrollToText(page, FINAL_TEXT)
        await shot(page, `grouped-${tag}.png`)

        // Conversation: no floating badges; each reply's Activity row carries its request total.
        await chooseView(page, 'conversation')
        await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, {}, TOKEN_TRIGGER)
        assert.equal(await count(page, '[data-usage-badge]'), 0)
        await page.evaluate(selector => document.querySelector(selector).click(), TOKEN_TRIGGER)
        await page.waitForSelector('[data-conversation-usage-details]', { visible: true })
        await assertContained(page, 'conversation details')
        await scrollToText(page, FINAL_TEXT)
        await shot(page, `conversation-${tag}.png`)

        // Off again: Conversation totals and Detailed badges disappear.
        await openMenu(page)
        await page.click('[data-session-ui-advanced] summary')
        await page.click('[data-session-ui-show-usage]')
        assert.equal(await page.evaluate(key => localStorage.getItem(key), USAGE_KEY), 'false')
        await closeMenu(page)
        await page.waitForFunction(selector => !document.querySelector(selector), {}, TOKEN_TRIGGER)
        await chooseView(page, 'detailed')
        assert.equal(await count(page, '[data-usage-badge]'), 0)
        assert.equal(await page.evaluate(key => localStorage.getItem(key), MOBILE_VIEW_KEY), 'detailed')
        assert.deepEqual(page.pageErrors, [])
      } finally {
        await page.close()
      }
    })
  }
}

test('desktop keeps Show usage in the Chat section, and turning it off removes Conversation totals in place', async () => {
  const page = await openChat(browsers.en, { mobile: false, usage: true })
  try {
    await page.waitForFunction(() => document.querySelectorAll('[data-usage-badge]').length === 4)
    await openMenu(page)
    assert.equal(await count(page, '[data-session-ui-show-usage]'), 1)
    assert.equal(await count(page, '[data-session-ui-advanced] [data-session-ui-show-usage]'), 0)
    await page.click('[data-session-ui-show-usage]')
    await page.waitForFunction(() => document.querySelectorAll('[data-usage-badge]').length === 0)
    assert.equal(await page.evaluate(key => localStorage.getItem(key), USAGE_KEY), 'false')
    await closeMenu(page)
    await chooseView(page, 'conversation')
    assert.equal(await count(page, TOKEN_TRIGGER), 0)
    await openMenu(page)
    await page.click('[data-session-ui-show-usage]')
    await closeMenu(page)
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, {}, TOKEN_TRIGGER)
    await openMenu(page)
    await page.click('[data-session-ui-show-usage]')
    await closeMenu(page)
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 0, { timeout: 3000 }, TOKEN_TRIGGER)
      .catch(async error => { throw new Error(`${error.message}; desktop Conversation triggers after off: ${await count(page, TOKEN_TRIGGER)}`) })
    assert.deepEqual(page.pageErrors, [])
  } finally {
    await page.close()
  }
})
