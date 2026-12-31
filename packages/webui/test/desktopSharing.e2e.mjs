// Sharing windows for desktop control: the section in a Node's details, the window picker, and an
// agent's request answered in the Chat's question dock, against a mock of Main's API. The built
// stylesheet is used, so sizes and wrapping are the real ones.
// FOXWARM_WEBKIT=<Playwright WebKit module> runs the same checks in WebKit instead of Chromium.
import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { screenshotDir } from './screenshots.mjs'

const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
const webkit = process.env.FOXWARM_WEBKIT
const API = '/api/nodes/studio/desktop-sharing'
const REASON = 'I need to compare the two project PDFs in Preview.'
const LONG = '2026 年度团队规划与产品说明会：年度目标、各阶段交付进度、实施时间表、长期资源分配建议与下年度展望 — 12 月修订版 — 附录 C.pdf'
const WRITER = { id: 'org.example.Writer', name: 'Writer' }, PREVIEW = { id: 'org.example.Preview', name: 'Preview' }
const TIMELINE = { id: 'w34-134', application: 'Preview', title: 'Project timeline.pdf' }
const LIST = [
  { ...TIMELINE, minimized: false, canShareApp: true, appId: PREVIEW.id },
  { id: 'w34-136', application: 'Preview', title: 'Design review — final presentation.pdf', minimized: true, canShareApp: true, appId: PREVIEW.id },
  { id: 'w34-152', application: 'Preview', title: LONG, canShareApp: true, appId: PREVIEW.id },
  { id: 'w83-521', application: 'Writer', title: 'Notes', canShareApp: true, appId: WRITER.id },
  { id: 'w83-524', application: 'Writer', title: 'New document', canShareApp: true, appId: WRITER.id },
  { id: 'w17-782', application: 'File chooser', title: 'Open', canShareApp: false },
]
const record = (number, status, extra = {}) => ({ id: `q-000000000${number}`, status, createdAt: 1798444800000 + number, afterAsk: 'wait', callSeq: number * 3 - 1, toolCallId: `call_${number}`, canDecide: true,
  questions: [{ question: ['Open the meeting notes in Writer.', 'Check the next appointment in Calendar.', REASON][number - 1], desktopAccess: { node: 'studio' } }], ...extra })

let browser, server, origin, page
let state, calls, holds
/** Keeps the reply to the next such request, made from the state when it came, until `release()`. */
function hold(route) {
  const item = { route, reached: false }
  item.released = new Promise(resolve => { item.release = resolve })
  holds.push(item)
  return item
}
beforeEach(() => {
  calls = []
  holds = []
  state = { mode: 'selected', windows: [], apps: [], list: LIST, fail: null, failPost: null,
    questions: [record(1, 'answered', { answer: { status: 'answered', answers: [{ shared: true }] } }), record(2, 'skipped', { answer: { status: 'skipped' } }), record(3, 'open')] }
})
const status = () => ({ mode: state.mode, windows: state.windows, apps: state.apps })
const ERRORS = {
  unsupported: [501, { code: 'UnsupportedService', error: 'Desktop sharing is not supported on this Node.' }],
  offline: [503, { code: 'NodeUnavailable', error: 'Node is offline.' }],
  window: [409, { code: 'window_unavailable', error: 'This window is no longer available.' }],
  changed: [409, { code: 'desktop_access_changed', error: 'Desktop sharing changed.' }],
  forbidden: [403, { code: 'DESKTOP_SHARING_FORBIDDEN', error: 'Only an administrator can manage desktop sharing.' }],
}

function api(method, path, body) {
  if (path === '/api/nodes/onboarding/pending') return [200, { items: [], total: 0, offset: 0 }]
  if (path.startsWith(API) || path.endsWith('/answer')) calls.push([method, path.replace(API, ''), ...(body ? [body] : [])])
  if (path === API && method === 'GET') return state.fail ? ERRORS[state.fail] : [200, status()]
  if (path === `${API}/windows`) return state.fail ? ERRORS[state.fail] : state.mode === 'selected' ? [200, { windows: state.list }] : ERRORS.changed
  if (path === API) {
    if (state.failPost) { const cause = state.failPost; state.failPost = null; return ERRORS[cause] }
    if (body.action === 'stop') { const kind = body.scope === 'app' ? 'apps' : 'windows'; state[kind] = state[kind].filter(item => item.id !== body.id) }
    else {
      const window = state.list.find(item => item.id === body.window)
      if (body.scope === 'app') state.apps = [...state.apps, { id: window.appId, name: window.application }]
      else state.windows = [...state.windows, { id: window.id, application: window.application, title: window.title }]
    }
    return [200, status()]
  }
  if (path.endsWith('/questions')) return [200, { revision: 1, waitingQuestionIds: state.questions.filter(item => item.status === 'open').map(item => item.id), approvals: [], questions: state.questions }]
  if (path.endsWith('/answer')) {
    const answered = state.questions.find(item => path.includes(item.id))
    if (answered.status !== 'open') return [409, { code: 'QUESTION_NOT_OPEN', error: 'closed' }]
    Object.assign(answered, body.skip ? { status: 'skipped', answer: { status: 'skipped' } } : { status: 'answered', answer: { status: 'answered', ...body } })
    return [200, {}]
  }
  return null
}

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the desktop sharing browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const entry = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import SystemNodes from './src/components/SystemNodes'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    import { parseWebUiNodeTargets } from './src/nodeTargets'
    import { useNodeDirectoryState } from './src/useNodeDirectory'
    import { installTooltips } from './src/tooltip'
    const params = new URLSearchParams(location.search), id = 'editor/main', phone = params.has('phone')
    initializeThemeRuntime(); installTooltips()
    setThemeSelection({ themeId: 'foxwarm.foxwarm', colorMode: params.get('mode') || 'light' })
    const node = (id, displayName, services, extra = {}) => ({ id, type: 'cli-node', displayName, online: true, services, protocolStatus: 'compatible', launch: { method: 'app', platform: 'darwin' }, ...extra })
    const nodes = parseWebUiNodeTargets({ nodes: [
      node('studio', 'Studio Mac', { 'desktop-sharing': 1 }), node('older', 'Front desk', {}), node('away', 'Laptop', { 'desktop-sharing': 1 }, { online: false }), node('server', 'Build server', { 'vscode-fs': 1 }, { launch: { method: 'service', platform: 'linux' } }),
    ] })
    useNodeDirectoryState.setState({ nodes, loaded: true })
    const Nodes = () => {
      const [online, setOnline] = React.useState(true)
      window.setOnline = setOnline
      return <SystemNodes nodes={nodes.map(item => item.id === 'studio' ? { ...item, online } : item)} sessions={[]} sessionCounts={new Map()} phone={phone} onNodesChanged={async () => {}} onShowSessions={() => {}} />
    }
    let seq = 0
    const row = (role, parts, meta = {}) => { seq += 1; return { role, parts, __meta: { seq, timestamp: 1798444800000 + seq * 1000, ...meta } } }
    const ask = (number, args, response) => [row('model', [{ functionCall: { id: 'call_' + number, name: 'desktop_request_access', args: { node: 'studio', reason: args } } }]), row('tool', [{ functionResponse: { tool_use_id: 'call_' + number, name: 'desktop_request_access', response } }])]
    const answer = (number, status, question, answers) => row('user', [{ text: 'answer' }], { questionAnswer: { questionId: 'q-000000000' + number, status, questions: [question], answers, desktopAccess: { node: 'studio' } } })
    const messages = [row('user', [{ text: 'Compare the project documents.' }]),
      ...ask(1, 'Open the meeting notes in Writer.', { questionId: 'q-0000000001' }), answer(1, 'answered', 'Open the meeting notes in Writer.', [{ shared: true }]),
      ...ask(2, 'Check the next appointment in Calendar.', { questionId: 'q-0000000002' }), answer(2, 'skipped', 'Check the next appointment in Calendar.'),
      ...ask(8, 'Read the figures in the report.', { mode: 'all', message: 'Already available.' }),
      ...ask(3, ${JSON.stringify(REASON)}, { questionId: 'q-0000000003' })]
    if (params.has('idle')) messages.push(row('model', [{ text: 'Both files cover the same dates.' }]))
    const session = { id, busy: false, ...(params.has('idle') ? { runtimeState: { state: 'idle', busy: false, queueLength: 0 }, questions: { open: 0, revision: 2 } } : { runtimeState: { state: 'waiting', busy: false, queueLength: 0, waiting: { waitingFor: 'question' } }, questions: { open: 1, revision: 1, waiting: true, waitingQuestionIds: ['q-0000000003'] } }), queueLength: 0, messageCount: seq, latestMessageSeq: seq, historyVersion: 1 }
    const real = window.fetch
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href)
      if (url.pathname.endsWith('/history')) return Response.json({ session, messages, queuedMessages: [], queueLength: 0, historyVersion: 1, latestSeq: seq, nextMessageSeq: seq + 1, historyComplete: true })
      if (/\\/(desktop-sharing|questions|onboarding)(\\/|$)/.test(url.pathname)) return real(input, init)
      if (url.pathname.endsWith('/models')) return Response.json({ models: [] })
      return Response.json(url.pathname.endsWith('/asr/status') ? { configured: false, available: false } : {})
    }
    window.WebSocket = class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = 3 }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { [id]: id } })
        this.emit({ type: 'session-state', sessionId: id, session })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(params.get('page') === 'chat'
      ? <div className="h-full bg-fw-canvas"><Chat sessionId={id} canonicalSessionId={id} sessionDisplayName="Project documents" timelineView="detailed" isMobile={phone} fullWidth /></div>
      : <main className="h-full overflow-y-auto bg-fw-canvas p-4 text-fw-text"><Nodes /></main>))
  `
  const bundle = await build({ stdin: { contents: entry, resolveDir: webui, sourcefile: 'desktop-sharing-fixture.tsx', loader: 'tsx' }, absWorkingDir: webui, bundle: true, format: 'iife', platform: 'browser', target: 'es2022', write: false, alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body></html>`
  server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk
    const path = new URL(request.url, 'http://fixture').pathname
    const result = path.startsWith('/api/') ? api(request.method, path, body ? JSON.parse(body) : undefined) ?? [404, {}] : null
    const held = holds.findIndex(hold => hold.route === `${request.method} ${path}`)
    if (held >= 0) { const [hold] = holds.splice(held, 1); hold.reached = true; await hold.released }
    if (!result) { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(html); return }
    response.writeHead(result[0], { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result[1]))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = webkit ? await (await import(webkit)).webkit.launch()
    : await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, label) {
  for (let step = 0; step < 100; step += 1) { const value = await check(); if (value) return value; await pause(50) }
  assert.fail('Timed out: ' + label)
}
const text = selector => page.evaluate(selector => document.querySelector(selector)?.innerText.replace(/\s+/g, ' ').trim() ?? null, selector)
const shows = (selector, expected) => until(async () => expected.test(await text(selector) ?? ''), `${selector} shows ${expected}`)
const gone = selector => until(() => page.evaluate(selector => !document.querySelector(selector), selector), `${selector} is gone`)
async function click(selector) {
  await until(() => page.evaluate(selector => { const item = document.querySelector(selector); if (!item || item.disabled) return false; item.scrollIntoView({ block: 'nearest' }); return true }, selector), `${selector} can be pressed`)
  await page.click(selector)
}
const posts = () => calls.filter(call => call[0] === 'POST').map(call => call.at(-1))
const shot = async name => { if (shots) { await pause(150); await page.screenshot({ path: join(shots, `${webkit ? 'webkit-' : ''}${name}.png`), ...(webkit ? {} : { captureBeyondViewport: false }) }) } }

async function open(name, { phone = false, lang = 'en', mode = 'light', idle = false } = {}) {
  const size = phone ? { width: 390, height: 844 } : { width: 1100, height: 900 }
  await (webkit ? page?.context() : page)?.close()
  if (webkit) page = await (await browser.newContext({ viewport: size, hasTouch: phone, isMobile: phone, deviceScaleFactor: phone ? 2 : 1, reducedMotion: 'reduce' })).newPage()
  else {
    page = await browser.newPage()
    await page.setViewport({ ...size, isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 2 : 1 })
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
  }
  await page.goto(`${origin}/?page=${name}&lang=${lang}&mode=${mode}${phone ? '&phone' : ''}${idle ? '&idle' : ''}`, { waitUntil: 'load' })
}
async function details(options, node = 'studio') {
  await open('nodes', options)
  await click(`[data-system-node-id="${node}"] button[aria-expanded]`)
  await page.waitForSelector('[data-desktop-sharing]')
}
async function request(options) {
  await open('chat', options)
  await page.waitForSelector('[data-desktop-request]')
}
const row = id => `[data-desktop-picker] [data-desktop-window="${id}"]`
const fits = async label => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('[data-desktop-picker], [data-desktop-sharing], [data-question-dock-body]')].every(item => item.scrollWidth <= item.clientWidth + 1)), true, `${label}: nothing is cut or scrolls sideways`)

test('Node details show the setting, list what is shared and stop it', async () => {
  Object.assign(state, { windows: [TIMELINE, { id: 'w34-152', application: 'Preview', title: LONG }], apps: [WRITER] })
  await details()
  await shows('[data-desktop-mode]', /^Selected windows$/)
  assert.match(await text('[data-desktop-shared]'), /All windows of Writer Includes dialogs and new windows, even after a restart Stop sharing Project timeline\.pdf Preview Stop sharing/)
  assert.equal((await text('[data-desktop-sharing]')).split('may still reach other windows').length, 2, 'the limit is said once')
  assert.ok(!await page.evaluate(() => document.body.innerText.includes('desktop-sharing')), 'the service has no tag')
  // Open windows are listed only for the picker.
  assert.deepEqual(calls, [['GET', '']])
  await click('[data-desktop-shared] [data-desktop-window="w34-134"] button')
  await gone('[data-desktop-shared] [data-desktop-window="w34-134"]')
  await click(`[data-desktop-shared] [data-desktop-all="${WRITER.id}"] button`)
  await gone(`[data-desktop-shared] [data-desktop-all="${WRITER.id}"]`)
  assert.deepEqual(posts(), [{ action: 'stop', scope: 'window', id: 'w34-134' }, { action: 'stop', scope: 'app', id: WRITER.id }])
})

test('Off and Entire desktop are read-only here, and kept shares can still be stopped', async () => {
  for (const [mode, label] of [['off', /^Off$/], ['all', /^Entire desktop$/]]) {
    Object.assign(state, { mode, apps: mode === 'all' ? [WRITER] : [] })
    await details()
    await shows('[data-desktop-mode]', label)
    assert.match(await text('[data-desktop-sharing]'), /Change this in the Foxwarm menu on that computer\./)
    assert.equal(await page.$('[data-desktop-pick]'), null)
    assert.equal(!!await page.$('[data-desktop-shared]'), mode === 'all')
  }
  assert.match(await text('[data-desktop-sharing]'), /Kept for when this is set to Selected windows again\./)
  await click('[data-desktop-shared] button')
  await gone('[data-desktop-shared]')
})

test('Nodes that can’t be managed say why, and other Nodes show nothing', async () => {
  await details({}, 'older'); await shows('[data-desktop-failure="unsupported"]', /Update it there/)
  await details({}, 'away'); await shows('[data-desktop-failure="offline"]', /offline/)
  assert.deepEqual(calls, [], 'neither is asked')
  for (const [fail, message] of [['unsupported', /can’t manage sharing/], ['offline', /offline/]]) {
    state.fail = fail
    await details(); await shows(`[data-desktop-failure="${fail}"]`, message)
  }
  state.fail = null
  await click('[data-desktop-sharing] button[aria-label="Retry"]')
  await shows('[data-desktop-empty]', /Nothing shared/)
  state.fail = 'forbidden'
  await open('nodes'); await click('[data-system-node-id="studio"] button[aria-expanded]')
  await until(() => calls.length && page.evaluate(() => !document.querySelector('[data-desktop-sharing]')), 'no section for someone who may not manage it')
  await click('[data-system-node-id="server"] button[aria-expanded]')
  await until(() => page.evaluate(() => document.body.innerText.includes('vscode-fs v1')), 'other services keep their tag')
  assert.equal(await page.$('[data-desktop-sharing]'), null)
})

test('the picker shares windows at once and a whole app after a confirmation', async () => {
  await details()
  await click('[data-desktop-pick]')
  await page.waitForSelector(row('w34-134'))
  assert.equal(await page.$('[data-desktop-app="File chooser"] [data-desktop-all]'), null, 'an app that can’t be shared offers its window only')
  assert.match(await text(row('w34-136')), /Minimized/)
  await click(`${row('w34-134')} button`)
  await shows(row('w34-134'), /Shared Stop sharing$/)
  await click(`[data-desktop-picker] [data-desktop-all="${PREVIEW.id}"] button`)
  await page.waitForSelector('[data-confirm-dialog]')
  assert.match(await text('[data-confirm-dialog]'), /Share all windows of Preview\? This includes its dialogs, file pickers and new windows, and stays shared after a restart\./)
  await click('[data-confirm-dialog-cancel]')
  await gone('[data-confirm-dialog]')
  assert.equal(posts().length, 1)
  await click(`[data-desktop-picker] [data-desktop-all="${PREVIEW.id}"] button`)
  await click('[data-confirm-dialog-confirm]')
  await shows(row('w34-152'), /Shared with the app/)
  assert.equal(await page.$(`${row('w34-152')} button`), null)
  assert.deepEqual(posts(), [{ action: 'share', window: 'w34-134', scope: 'window' }, { action: 'share', window: 'w34-134', scope: 'app' }])
  await click('[data-form-dialog-submit]')
  await gone('[data-desktop-picker]')
  await shows('[data-desktop-shared]', /All windows of Preview.*Project timeline/)
  assert.ok(!await page.evaluate(() => document.body.textContent.includes('New document')), 'titles leave with the picker')
  assert.ok(!await page.evaluate(() => JSON.stringify(localStorage).includes('timeline')), 'and are not stored')
})

test('a closed window and a changed setting refresh the picker', async () => {
  await details()
  await click('[data-desktop-pick]')
  await page.waitForSelector(row('w83-521'))
  state.failPost = 'window'; state.list = LIST.filter(item => item.id !== 'w83-521')
  await click(`${row('w83-521')} button`)
  await shows('[data-desktop-picker] [data-desktop-notice="window"]', /has closed/)
  await gone(row('w83-521'))
  state.failPost = 'changed'; state.mode = 'off'
  await click(`${row('w83-524')} button`)
  await shows('[data-desktop-picker-dialog] [data-desktop-mode="off"]', /^Off/)
  assert.equal(await page.$(row('w83-524')), null)
})

test('many windows can be filtered by title or app, and none is explained', async () => {
  state.list = Array.from({ length: 60 }, (_, index) => ({ id: `w-${index}`, application: `App ${index % 12}`, title: `Document ${index}`, canShareApp: true, appId: `app-${index % 12}` }))
  await details({ phone: true })
  await click('[data-desktop-pick]')
  await page.waitForSelector(row('w-59'))
  await page.type('[data-desktop-picker] input[type="search"]', 'document 37')
  await gone(row('w-36'))
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-desktop-picker] [data-desktop-window]').length), 1)
  await page.keyboard.press('Enter')
  assert.ok(await page.$(row('w-37')), 'Enter in the filter doesn’t close the picker')
  await fits('phone picker')
  state.list = []
  await click('[data-desktop-picker] button[aria-label="Refresh"]')
  await shows('[data-desktop-picker] [data-desktop-empty]', /No windows available/)
})

test('a request is answered on a phone: several shares, then Done', async () => {
  await request({ phone: true })
  await shows('[data-desktop-reason]', /^The agent’s reason I need to compare the two project PDFs in Preview\.$/)
  assert.match(await text('[data-question-dock]'), /Window sharing request.*An agent wants to use windows on Studio Mac/)
  assert.equal(await page.evaluate(() => /answer/i.test(document.querySelector('.cm-placeholder')?.textContent ?? '')), false, 'a message doesn’t answer it')
  await page.waitForSelector(row('w34-134'))
  await fits('phone request')
  const small = await page.evaluate(() => [...document.querySelectorAll('[data-desktop-picker] button')].filter(button => button.offsetHeight < 44).length)
  assert.equal(small, 0, 'every button in the list is at least 44px high')
  await click(`${row('w34-134')} button`); await shows(row('w34-134'), /Shared/)
  await click(`${row('w34-136')} button`); await shows(row('w34-136'), /Shared/)
  assert.equal(calls.some(call => call[1].endsWith('/answer')), false, 'sharing alone answers nothing')
  const reachable = await page.evaluate(() => { const box = document.querySelector('[data-desktop-done]').getBoundingClientRect(); return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('[data-desktop-done]') !== null })
  assert.ok(reachable, 'Done stays in view beside a long list')
  await click('[data-desktop-done]')
  await gone('[data-question-dock]')
  assert.deepEqual(posts().at(-1), { answers: [{ shared: true }] })
  await shows('[data-ask-user-card="q-0000000003"]', /Asked for windows on Studio Mac Shared I need to compare/)
  assert.ok(!(await text('[data-chat-timeline="committed"]')).includes('Project timeline'), 'the Chat names no window')
})

test('Done without a share skips, and Skip needs no list', async () => {
  await request()
  await page.waitForSelector(row('w34-134'))
  await click('[data-desktop-done]')
  await gone('[data-question-dock]')
  assert.deepEqual(posts(), [{ skip: true }])
  await shows('[data-ask-user-card="q-0000000003"]', /Not shared/)
  state.questions[2] = record(3, 'open'); state.fail = 'offline'
  await request()
  await shows('[data-desktop-request] [data-desktop-failure="offline"]', /offline/)
  assert.equal(await page.$eval('[data-desktop-done]', button => button.disabled), true)
  await click('[data-desktop-skip]')
  await gone('[data-question-dock]')
  assert.deepEqual(posts().at(-1), { skip: true })
})

test('a request follows the computer’s setting', async () => {
  state.mode = 'off'
  await request()
  await shows('[data-desktop-request] [data-desktop-mode="off"]', /Turn it on in the Foxwarm menu/)
  assert.equal(await page.$eval('[data-desktop-done]', button => button.disabled), true)
  state.mode = 'all'
  await click('[data-desktop-request] button[aria-label="Refresh"]')
  await shows('[data-desktop-request] [data-desktop-mode="all"]', /already shared/)
  await click('[data-desktop-done]')
  await gone('[data-question-dock]')
  assert.deepEqual(posts().at(-1), { answers: [{ shared: true }] })
})

test('someone who can’t decide sees the reason and a waiting state only', async () => {
  state.questions[2] = record(3, 'open', { canDecide: false })
  await request({ phone: true })
  await shows('[data-desktop-waiting]', /Waiting for an administrator/)
  assert.equal(await page.$('[data-desktop-picker]'), null)
  assert.equal(await page.$('[data-desktop-done]'), null)
  assert.equal(await page.$('[data-desktop-skip]'), null)
  assert.deepEqual(calls, [], 'nothing about the computer is read')
  await shows('[data-ask-user-card="q-0000000003"]', /Waiting for an administrator/)
})

test('settled requests say only whether anything was shared', async () => {
  await request()
  await shows('[data-ask-user-card="q-0000000001"]', /^Asked for windows on Studio Mac Shared Open the meeting notes in Writer\.$/)
  await shows('[data-ask-user-card="q-0000000002"]', /Not shared Check the next appointment/)
  await shows('[data-ask-user-card="call_8"]', /Entire desktop already available/)
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-question-answer-bubble]')].map(item => item.innerText.replace(/\s+/g, ' ').trim())), ['Open the meeting notes in Writer. Shared', 'Check the next appointment in Calendar. Not shared'])
})

test('a read that began before a share never undoes it', async () => {
  await request()
  await page.waitForSelector(row('w34-134'))
  const refresh = hold(`GET ${API}`)
  await click('[data-desktop-request] button[aria-label="Refresh"]')
  await until(() => refresh.reached, 'the refresh is under way')
  await click(`${row('w34-134')} button`)
  await shows(row('w34-134'), /Stop sharing$/)
  refresh.release(); await pause(200)
  assert.match(await text(row('w34-134')), /Stop sharing$/)
  await click('[data-desktop-done]')
  await gone('[data-question-dock]')
  assert.deepEqual(posts().at(-1), { answers: [{ shared: true }] })
})

test('closing the picker reads once the share is through, and that read gives way to a stop', async () => {
  await details()
  await click('[data-desktop-pick]')
  await page.waitForSelector(row('w34-134'))
  const share = hold(`POST ${API}`)
  await click(`${row('w34-134')} button`)
  await until(() => share.reached, 'the share is under way')
  await click('[data-form-dialog-submit]')
  await gone('[data-desktop-picker]')
  const reads = calls.filter(call => call[0] === 'GET').length
  const read = hold(`GET ${API}`)
  await pause(200)
  assert.equal(calls.filter(call => call[0] === 'GET').length, reads, 'no read overlaps the share')
  share.release()
  await until(() => read.reached, 'the read after the share')
  await shows('[data-desktop-shared]', /Project timeline\.pdf/)
  await click('[data-desktop-shared] [data-desktop-window="w34-134"] button')
  await gone('[data-desktop-shared]')
  read.release(); await pause(200)
  assert.equal(await page.$('[data-desktop-shared]'), null, 'the older read is dropped')
})

test('Done asks the computer again before it answers', async () => {
  await request()
  await page.waitForSelector(row('w34-134'))
  state.windows = [TIMELINE]
  const answer = hold('POST /api/sessions/editor%2Fmain/questions/q-0000000003/answer')
  await click('[data-desktop-done]')
  await until(() => answer.reached, 'the answer is under way')
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[data-desktop-request] button')].every(button => button.disabled)), true, 'nothing can be changed meanwhile')
  const list = hold('GET /api/sessions/editor%2Fmain/questions')
  answer.release()
  await until(() => list.reached, 'the questions are read again')
  assert.equal(await page.$('[data-question-dock]'), null, 'the request leaves before that read ends')
  list.release()
  assert.deepEqual(posts(), [{ answers: [{ shared: true }] }], 'shared elsewhere since the list was read')

  for (const [change, back, selector] of [[{ fail: 'offline' }, { fail: null }, '[data-desktop-failure="offline"]'], [{ mode: 'off' }, { mode: 'selected' }, '[data-desktop-mode="off"]']]) {
    calls = []; state.questions[2] = record(3, 'open'); state.windows = [TIMELINE]
    await request()
    await page.waitForSelector(row('w34-134'))
    Object.assign(state, change)
    await click('[data-desktop-done]')
    await page.waitForSelector(`[data-desktop-request] ${selector}`)
    await until(() => page.evaluate(() => !document.querySelector('[data-desktop-skip]').disabled), 'Skip stays possible')
    assert.equal(await page.$eval('[data-desktop-done]', button => button.disabled), true)
    assert.equal(await page.$(row('w34-134')), null, 'no window can be shared')
    assert.deepEqual(posts(), [], 'nothing was answered')
    Object.assign(state, back)
    await click(`[data-desktop-request] button[aria-label="${change.fail ? 'Retry' : 'Refresh'}"]`)
    await page.waitForSelector(row('w34-134'))
    await click('[data-desktop-done]')
    await gone('[data-question-dock]')
    assert.deepEqual(posts(), [{ answers: [{ shared: true }] }])
  }
})

test('a stop that finds the computer offline leaves Retry and Skip', async () => {
  state.windows = [TIMELINE]
  await request()
  await page.waitForSelector(row('w34-134'))
  state.failPost = 'offline'
  await click(`${row('w34-134')} button`)
  await shows('[data-desktop-request] [data-desktop-failure="offline"]', /offline/)
  assert.equal(await page.$(row('w34-134')), null)
  assert.equal(await page.$eval('[data-desktop-done]', button => button.disabled), true)
})

test('a list goes with the setting and the connection it belongs to', async () => {
  state.list = Array.from({ length: 12 }, (_, index) => ({ id: `w-${index}`, application: 'Editor', title: `Document ${index}`, canShareApp: true, appId: 'app-editor' }))
  state.windows = [{ id: 'w-3', application: 'Editor', title: 'Document 3' }]
  await details()
  await click('[data-desktop-pick]')
  await page.waitForSelector(row('w-3'))
  state.mode = 'off'
  await click(`${row('w-3')} button`)
  await shows('[data-desktop-picker] [data-desktop-mode="off"]', /^Off/)
  assert.equal(await page.$('[data-desktop-picker] [data-desktop-window]'), null)
  assert.equal(await page.$('[data-desktop-picker] input'), null)
  state.mode = 'selected'
  await click('[data-desktop-picker] button[aria-label="Refresh"]')
  await page.waitForSelector(row('w-3'))
  await page.evaluate(() => window.setOnline(false))
  await shows('[data-desktop-picker] [data-desktop-failure="offline"]', /offline/)
  assert.equal(await page.$('[data-desktop-picker] [data-desktop-window]'), null)
  await page.evaluate(() => window.setOnline(true))
  await page.waitForSelector(row('w-3'))
})

test('Escape closes one dialog at a time and returns the focus', async () => {
  await details()
  await click('[data-desktop-pick]')
  const app = `[data-desktop-picker] [data-desktop-all="${PREVIEW.id}"] button`
  await page.waitForSelector(app)
  const focused = selector => page.evaluate(selector => document.activeElement === document.querySelector(selector), selector)
  await page.focus(app)
  await page.keyboard.press('Enter')
  await until(() => focused('[data-confirm-dialog-cancel]'), 'Cancel has the focus')
  await page.keyboard.press('Escape')
  await gone('[data-confirm-dialog]')
  await pause(150)
  assert.ok(await page.$('[data-desktop-picker-dialog][open]'), 'the picker stays')
  assert.equal(await focused(app), true)
  await page.keyboard.press('Escape')
  await gone('[data-desktop-picker-dialog]')
  assert.equal(await focused('[data-desktop-pick]'), true)
  assert.deepEqual(posts(), [])
})

test('a filter in use stays however few windows are left', async () => {
  state.list = [...LIST, ...[1, 2, 3].map(index => ({ id: `x-${index}`, application: 'Extra', title: `Extra ${index}`, canShareApp: false }))]
  await details()
  await click('[data-desktop-pick]')
  await page.waitForSelector(row('x-1'))
  const input = '[data-desktop-picker] input[type="search"]'
  await page.type(input, 'Design')
  await gone(row('x-1'))
  state.list = LIST
  await click('[data-desktop-picker] button[aria-label="Refresh"]')
  await until(() => calls.filter(call => call[1] === '/windows').length === 2, 'the list is read again'); await pause(150)
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-desktop-picker] [data-desktop-window]').length), 1)
  await page.focus(input)
  for (let index = 0; index < 6; index += 1) await page.keyboard.press('Backspace')
  await page.waitForSelector(row('w83-521'))
  assert.equal(await page.evaluate(selector => document.activeElement === document.querySelector(selector), input), true, 'clearing it keeps the field')
})

// For looking at: the main states, or with FOXWARM_DESKTOP_SHARING_SHOTS=all every state in both languages and themes.
test('screenshots', { skip: !shots && 'FOXWARM_SCREENSHOT_DIR is not set' }, async () => {
  const preset = structuredClone(state)
  const set = change => { state = { ...structuredClone(preset), ...change } }
  const some = { windows: [TIMELINE, { id: 'w34-152', application: 'Preview', title: LONG }], apps: [WRITER] }
  const many = Array.from({ length: 60 }, (_, index) => ({ id: `w-${index}`, application: `App ${index % 12}`, title: `Document ${index}`, canShareApp: true, appId: `app-${index % 12}` }))
  const all = process.env.FOXWARM_DESKTOP_SHARING_SHOTS === 'all'
  for (const phone of [true, false]) for (const lang of ['zh-CN', 'en']) for (const mode of all ? ['light', 'dark'] : ['light']) {
    const options = { phone, lang, mode }, tag = `${phone ? 'phone' : 'desktop'}-${lang}-${mode}`
    const picker = async name => { await click('[data-desktop-pick]'); await page.waitForSelector('[data-desktop-picker]'); await pause(200); await shot(`${name}-${tag}`) }
    set(some); await details(options); await page.waitForSelector('[data-desktop-shared]'); await shot(`node-selected-${tag}`)
    await picker('picker')
    await click(`[data-desktop-picker] [data-desktop-all="${PREVIEW.id}"] button`); await page.waitForSelector('[data-confirm-dialog]'); await shot(`picker-app-${tag}`)
    set(some); await request(options); await page.waitForSelector(row('w34-134')); await shot(`request-${tag}`)
    await page.evaluate(() => { const body = document.querySelector('[data-question-dock-body]'); body.scrollTop = 170 }); await shot(`request-scrolled-${tag}`)
    if (!all) continue
    set({}); await details(options); await page.waitForSelector('[data-desktop-empty]'); await shot(`node-empty-${tag}`)
    set({ mode: 'off' }); await details(options); await page.waitForSelector('[data-desktop-mode]'); await shot(`node-off-${tag}`)
    set({ mode: 'all', apps: [WRITER] }); await details(options); await page.waitForSelector('[data-desktop-mode]'); await shot(`node-all-${tag}`)
    set({}); await details(options, 'older'); await shot(`node-unsupported-${tag}`)
    await details(options, 'away'); await shot(`node-offline-${tag}`)
    set({ list: many }); await details(options); await picker('picker-many')
    set({ list: [] }); await details(options); await picker('picker-none')
    set({}); await details(options); await click('[data-desktop-pick]'); await page.waitForSelector(row('w34-134')); state.failPost = 'window'; state.list = LIST.slice(1); await click(`${row('w34-134')} button`); await page.waitForSelector('[data-desktop-notice]'); await shot(`picker-closed-${tag}`)
    set({ mode: 'off' }); await request(options); await page.waitForSelector('[data-desktop-request] [data-desktop-mode]'); await shot(`request-off-${tag}`)
    set({ mode: 'all' }); await request(options); await page.waitForSelector('[data-desktop-request] [data-desktop-mode]'); await shot(`request-all-${tag}`)
    set({ fail: 'offline' }); await request(options); await page.waitForSelector('[data-desktop-failure]'); await shot(`request-offline-${tag}`)
    set({}); state.questions[2] = record(3, 'open', { canDecide: false }); await request(options); await page.waitForSelector('[data-desktop-waiting]'); await shot(`request-member-${tag}`)
    set({}); state.questions[2] = record(3, 'answered', { answer: { status: 'answered', answers: [{ shared: true }] } }); await open('chat', { ...options, idle: true }); await page.waitForSelector('[data-ask-user-card="q-0000000003"]'); await pause(300); await shot(`settled-${tag}`)
  }
})
