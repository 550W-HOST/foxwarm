// The phone's composer and Session menu against a real Main: context usage and the execution Node
// live in the menu, dictation and calls share one button, and the model name keeps its room when
// the row is crowded. The Node picker and the Sidebar's Nodes menu list online Nodes first.
// Voice services, Nodes and media devices are synthetic. All data is fictional.
import test, { before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'
import { WebSocket } from 'ws'

const shots = screenshotDir(import.meta.url)
const host = await createHostFixture('mobile-composer', {})
const errors = []
const MODEL = 'claude-opus-5-6'
const composer = '.foxwarm-chat-composer-form', voice = '[data-composer-voice]', menuButton = '[data-mobile-chat-header] button[aria-haspopup="dialog"]'
let page, sessionId, held
let services = { asr: true, live: true }
// Real Node connections without tools behind them.
const sockets = new Map(), tokens = new Map()
async function online(id) {
  if (!tokens.has(id)) tokens.set(id, (await host.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: host.origin, nodeId: id })).body.authToken)
  const socket = new WebSocket(`${host.origin.replace(/^http/, 'ws')}/node_ws?id=${id}&auth=${tokens.get(id)}`)
  sockets.set(id, socket)
  await once(socket, 'open')
  socket.send(JSON.stringify({ type: 'node_register', nodeType: 'cli-node', nodeProtocol: { min: 1, max: 3 }, capabilities: { tools: [{ name: 'exec', description: 'Run.', parameters: { type: 'object', properties: {} } }], services: {}, features: { remoteExecBackgroundRegistration: true, externalExecOwner: true } } }))
  await listed(id, true)
}
async function offline(id) { sockets.get(id).close(); await listed(id, false) }
const listed = (id, state) => until(async () => (await host.api('GET', '/api/nodes')).body.nodes.find(node => node.id === id)?.online === state, `${id} ${state ? 'online' : 'offline'}`)
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const last = JSON.parse(raw).input?.filter(row => row.role === 'user').at(-1)
  if (JSON.stringify(last ?? '').includes('持续核对')) { held = response; return }
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '对账脚本已经改好，全部测试通过。' }] }], usage: { input_tokens: 116700, output_tokens: 40 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

const route = path => `/api/sessions/${encodeURIComponent(sessionId)}${path}`
const shot = async name => { if (shots) { await sleep(300); await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) } }
const visible = selector => page.waitForSelector(selector, { visible: true })
const gone = selector => page.waitForSelector(selector, { hidden: true })
const phone = (height = 844) => page.setViewport({ width: 390, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
const desktop = () => page.setViewport({ width: 1280, height: 860, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
async function load({ locale = 'en', theme = 'light' } = {}) {
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
  await page.evaluate(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale)
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await visible(composer)
}
const openMenu = async () => { await page.tap(menuButton); await visible('[data-session-ui-settings-menu]') }
const backdrop = async () => { await page.touchscreen.tap(195, 20); await gone('[data-bottom-sheet]') }
/** Touches `selector` until the long press has opened the voice menu. */
async function hold(selector) {
  const box = await (await page.$(selector)).boundingBox()
  const touch = await page.touchscreen.touchStart(box.x + box.width / 2, box.y + box.height / 2)
  await visible('[data-context-menu-sheet] [data-context-menu-key="call"]'); await touch.end()
}
/** The toolbar's controls left to right, and how much of the model name shows. */
const toolbar = () => page.$eval(composer, form => {
  const rect = node => node.getBoundingClientRect()
  const name = form.querySelector('[data-model-trigger-name]'), effort = form.querySelector('[data-model-trigger-effort]')
  const trigger = rect(form.querySelector('.foxwarm-model-selector-trigger'))
  const controls = [...form.querySelectorAll('button')].filter(node => rect(node).width).map(rect)
  return { name: rect(name).width, full: name.scrollWidth, effort: rect(effort).top < trigger.bottom && rect(effort).right <= trigger.right + 1,
    overlap: controls.some((box, index) => index && box.left < controls[index - 1].right - 1) }
})
const order = selector => page.$$eval(selector, rows => rows.map(row => row.dataset.nodeOption ?? row.dataset.nodesRow))

before(async () => {
  await writeFile(host.modelPath, JSON.stringify({ default: 'local/' + MODEL, defaultEffort: 'medium',
    providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: [MODEL] } } }))
  const config = join(host.data, 'state/config.yaml'), launcher = join(host.root, 'launcher')
  const quote = word => "'" + word.replaceAll("'", "'\\''") + "'"
  await writeFile(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url)))}\n`, { mode: 0o700 })
  await writeFile(config, (await readFile(config, 'utf8')) + `acpRuntimes:\n  peer:\n    profile: antigravity\n    executable: ${JSON.stringify(launcher)}\n`)
  await host.start()
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'peer', runtime: 'peer' })).status, 200)
  sessionId = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'ledger' })).body.sessionId
  assert.equal((await host.api('POST', route('/message'), { text: '修好跨月退款重复入账的问题。' })).status, 202)
  await until(async () => { const history = (await host.api('GET', route('/history'))).body; return !history.session.busy && history.messages.length > 1 }, 'first turn')
  for (const id of ['archive', 'build-1', 'laptop']) await online(id)
  await offline('archive')
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.evaluateOnNewDocument(() => {
    if (!navigator.mediaDevices) return // about:blank between tests
    window.connectCall = () => { window.rtc.connectionState = 'connected'; window.rtc.onconnectionstatechange() }
    const track = { stop() {}, enabled: true, kind: 'audio' }
    navigator.mediaDevices.getUserMedia = async () => { window.captured = (window.captured || 0) + 1; return { getAudioTracks: () => [track], getTracks: () => [track] } }
    const Native = window.WebSocket
    class Live {
      static OPEN = 1
      readyState = 1
      constructor() { setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) }), 50) }
      send(raw) {
        const { type } = JSON.parse(raw)
        if (type === 'hangup') setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'closed' }) }), 20)
        // By now the page listens to its peer connection; "connecting" shows well before that.
        if (type === 'offer') { window.offered = true; if (!window.holdCall) setTimeout(window.connectCall, 50) }
      }
      close() {}
    }
    window.WebSocket = new Proxy(Native, { construct: (target, args) => /\/live(\?|$)/.test(args[0]) ? new Live() : new target(...args) })
    window.RTCPeerConnection = class {
      connectionState = 'new'; iceGatheringState = 'complete'; localDescription = { sdp: 'a=candidate:1' }
      constructor() { window.rtc = this }
      addTrack() {} addTransceiver() { return { currentDirection: 'inactive', sender: {} } } createDataChannel() { return {} }
      async createOffer() { return {} } async setLocalDescription() {} async setRemoteDescription() {} close() {}
    }
  })
  await page.setRequestInterception(true)
  page.on('request', request => {
    const url = new URL(request.url()), json = value => request.respond({ contentType: 'application/json', body: JSON.stringify(value) })
    if (url.pathname.endsWith('/api/asr/status')) return json({ configured: services.asr, available: services.asr })
    if (url.pathname.endsWith('/api/live/status')) return json({ enabled: services.live, service: 'voice.example', model: 'live' })
    return request.continue()
  })
})
// Every test starts from the same place, also after one that stopped halfway.
beforeEach(async () => {
  services = { asr: true, live: true }
  for (const id of ['build-1', 'laptop']) if (sockets.get(id).readyState !== WebSocket.OPEN) await online(id)
  if (sockets.get('archive').readyState === WebSocket.OPEN) await offline('archive')
  if ((await host.api('GET', route('/history'))).body.session.currentNode !== 'master') assert.equal((await host.api('POST', route('/node'), { nodeId: 'master' })).status, 200)
  // Cleared while no page is open, so nothing the last one saves on leaving comes back.
  await page.goto('about:blank')
  const cdp = await page.createCDPSession()
  await cdp.send('Storage.clearDataForOrigin', { origin: host.origin, storageTypes: 'local_storage' }); await cdp.detach()
  await phone()
  await page.goto(host.origin, { waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await load(); await visible('[data-composer-voice-mark]')
})
after(async () => {
  try { held?.end(); model.close(); for (const socket of sockets.values()) socket.close(); if (page) await host.stop() } finally { await host.cleanup() }
  assert.deepEqual(errors, [])
})

test('the phone menu shows context usage in every view and opens the desktop breakdown in place', async () => {
  const readings = []
  for (const view of ['conversation', 'grouped', 'detailed']) {
    await openMenu()
    await page.tap(`[data-session-ui-settings-menu] [data-timeline-view="${view}"]`)
    await page.waitForFunction(() => /\d+%/.test(document.querySelector('[data-session-context-usage]')?.innerText ?? ''))
    const row = await page.$eval('[data-session-context-usage]', node => [node.innerText.replace(/\s+/g, ' ').trim(), node.getAttribute('aria-expanded'), node.offsetHeight])
    assert.match(row[0], /^Context usage \d+%$/); assert.equal(row[1], 'false'); assert(row[2] >= 44)
    readings.push(row[0])
    await page.tap('[data-session-context-usage]'); await visible('[data-session-context-details]')
    const details = await page.$eval('[data-session-context-details]', node => ({ text: node.innerText, swatch: node.querySelector('.foxwarm-context-scrollbar-legend-swatch').offsetWidth, bar: node.querySelector('.foxwarm-context-scrollbar-usage-bar').offsetHeight }))
    assert.match(details.text, /116\.7K of/); assert.match(details.text, /user prompts/)
    assert(details.swatch > 0 && details.bar > 0, 'the breakdown keeps its marks outside the desktop overview')
    if (view === 'conversation') await shot('menu-usage-en')
    await backdrop()
  }
  assert.equal(new Set(readings).size, 1, readings.join())
  assert.equal(await page.$('[data-mobile-chat-header] [data-session-context-usage]'), null)
})

test('the phone chooses the execution Node from the menu, online Nodes first, and only warns beside the composer', async () => {
  assert.equal(await page.$('.foxwarm-node-picker-trigger'), null)
  await openMenu()
  assert.match(await page.$eval('[data-session-action="node"]', node => node.innerText.replace(/\s+/g, ' ')), /^Execution node master/)
  await shot('menu-en')
  await page.tap('[data-session-action="node"]')
  await visible('[data-bottom-sheet] [data-node-option="laptop"]')
  assert.equal(await page.$('[data-session-ui-settings-menu]'), null)
  assert.deepEqual(await order('[data-node-option]'), ['master', 'build-1', 'laptop', 'archive'])
  assert.deepEqual(await page.$$eval('[data-node-option]', rows => rows.map(row => [row.getAttribute('aria-pressed'), row.disabled])), [['true', false], ['false', false], ['false', false], ['false', true]])
  assert.notEqual(await page.evaluate(() => document.activeElement.tagName), 'INPUT', 'no keyboard is raised')
  await shot('node-sheet-en')
  await backdrop()
  await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), {}, menuButton)

  await openMenu(); await page.tap('[data-session-action="node"]')
  await visible('[data-node-option="laptop"]'); await page.tap('[data-node-option="laptop"]')
  await gone('[data-bottom-sheet]')
  await until(async () => (await host.api('GET', route('/history'))).body.session.currentNode === 'laptop', 'the Session on laptop')
  await sleep(500)
  assert.equal(await page.$('.foxwarm-node-picker-trigger'), null, 'a working Node takes no room')
  await offline('laptop')
  await visible('.foxwarm-node-picker-trigger[data-node-status="problem"]')
  assert.deepEqual(await page.$eval('.foxwarm-node-picker-trigger', node => [node.getAttribute('aria-label'), node.innerText.trim()]), ['Execution node: laptop · Offline', ''])
  await shot('node-offline-en')
  await page.tap('.foxwarm-node-picker-trigger'); await visible('[data-bottom-sheet] [data-node-option="laptop"]')
  assert.deepEqual(await order('[data-node-option]'), ['master', 'build-1', 'laptop', 'archive'])
  await page.tap('[data-node-option="master"]'); await gone('[data-bottom-sheet]')
  await gone('.foxwarm-node-picker-trigger')
  await online('laptop')
})

test('one voice button dictates or calls, and only a confirmed call is remembered', async () => {
  const label = () => page.$eval(voice, node => node.getAttribute('aria-label'))
  assert.equal(await label(), 'Start recording')
  assert.equal(await page.$('[data-composer-voice-menu]'), null)
  assert(await page.$('[data-composer-voice-mark]'))
  await hold(voice)
  assert.equal(await page.evaluate(() => window.captured), undefined, 'the press that opens the menu does not record')
  assert.deepEqual(await page.$$eval('[data-context-menu-sheet] [role="menuitemradio"]', rows => rows.map(row => [row.innerText.trim(), row.getAttribute('aria-checked')])), [['Voice input', 'true'], ['Live call…', 'false']])
  await shot('voice-menu-en')
  await page.tap('[data-context-menu-key="call"]')
  await visible('[data-confirm-dialog]')
  await page.keyboard.press('Escape'); await gone('[data-confirm-dialog]')
  assert.equal(await label(), 'Start recording', 'a canceled call changes nothing')

  await hold(voice); await page.tap('[data-context-menu-key="call"]')
  await visible('[data-confirm-dialog]'); await page.click('[data-confirm-dialog-confirm]')
  await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-label') === 'On call' || document.querySelector(selector)?.disabled, {}, voice)
  await visible('[data-live-state="connected"]')
  await shot('voice-call-en')
  await page.click('[data-live-hangup]'); await visible('[data-live-state="ended"]')
  await page.waitForSelector(voice + ':not([disabled])')
  assert.equal(await label(), 'Live call')

  // The menu switches without a long press.
  await openMenu()
  await page.$eval('[data-session-ui-advanced]', node => { node.open = true })
  await page.tap('[data-session-ui-voice] [data-voice-mode="dictation"]')
  await backdrop()
  assert.equal(await label(), 'Start recording')

  services = { asr: false, live: true }; await load()
  await visible(voice + '[data-live-dial]')
  assert.equal(await page.$('[data-composer-voice-mark]'), null)
  await openMenu(); assert.equal(await page.$('[data-session-ui-voice]'), null); await backdrop()
  services = { asr: true, live: true }; await load(); await visible('[data-composer-voice-mark]')
})

test('a call keeps the microphone from Sessions that cannot place one, until it ends', async () => {
  const peer = '[data-chat-session-id="peer"] ' + voice, native = `[data-chat-session-id="${sessionId}"] ${voice}`
  const reading = selector => page.$eval(selector, node => [node.getAttribute('aria-label'), node.disabled])
  const dial = async () => {
    await page.click(`[data-chat-session-id="${sessionId}"] [data-composer-voice-menu]`); await visible('[data-context-menu-key="call"]'); await page.click('[data-context-menu-key="call"]')
    await visible('[data-confirm-dialog]'); await page.click('[data-confirm-dialog-confirm]')
  }
  await desktop(); await load()
  // Both Sessions side by side.
  const pane = (id, tab) => ({ id, kind: 'pane', tabIds: [tab], activeTabId: tab, collapsed: false })
  const key = await (await page.waitForFunction(() => Object.keys(localStorage).find(key => localStorage.getItem(key).includes('"tabsById"')))).jsonValue()
  await page.evaluate((key, state, tab) => {
    localStorage.setItem(key, JSON.stringify({ state, version: 1 })); history.replaceState(null, '', '#tab/' + encodeURIComponent(tab))
  }, key, { version: 4, focusedPaneId: 'left', recentPaneIds: ['left'],
    tabsById: Object.fromEntries([sessionId, 'peer'].map(id => [`chat:${id}`, { id: `chat:${id}`, type: 'chat', sessionId: id, title: id }])),
    root: { id: 'root', kind: 'split', direction: 'row', sizes: [50, 50], children: [pane('left', `chat:${sessionId}`), pane('right', 'chat:peer')] } }, `chat:${sessionId}`)
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await visible(native); await visible(peer); await visible(`[data-chat-session-id="${sessionId}"] [data-composer-voice-menu]:not([disabled])`)
  assert.deepEqual(await reading(peer), ['Start recording', false])
  await page.evaluate(() => { window.holdCall = true })
  await dial()
  await visible('[data-live-state="connecting"]')
  assert.deepEqual([await reading(native), await reading(peer)], [['On call', true], ['On call', true]])
  await page.waitForFunction(() => window.offered); await page.evaluate(() => window.connectCall()); await visible('[data-live-state="connected"]')
  assert.deepEqual([await reading(native), await reading(peer)], [['On call', true], ['On call', true]])
  await page.click('[data-live-hangup]'); await visible('[data-live-state="ended"]')
  await page.waitForSelector(peer + ':not([disabled])')
  assert.deepEqual(await reading(peer), ['Start recording', false])

  // Switching to the other Session in one pane, as on a phone.
  await phone(); await load()
  await visible(voice + '[data-live-dial]'); await page.tap(voice); await visible('[data-confirm-dialog]'); await page.click('[data-confirm-dialog-confirm]')
  await visible('[data-live-state="connected"]')
  const captured = await page.evaluate(() => window.captured)
  await page.evaluate(() => window.foxwarmTest.switchToSession('peer')); await visible(peer)
  assert.deepEqual(await reading(peer), ['On call', true])
  await page.touchscreen.tap(...await page.$eval(peer, node => { const box = node.getBoundingClientRect(); return [box.x + 16, box.y + 16] }))
  assert.equal(await page.evaluate(() => window.captured), captured, 'the microphone is not opened again')
  await page.click('[data-live-hangup]'); await page.waitForSelector(peer + ':not([disabled])')
})

test('a crowded phone toolbar drops the effort before the model name', async () => {
  services = { asr: false, live: false }; await load({ locale: 'zh-CN' })
  await visible('[data-model-trigger-effort]')
  const roomy = await toolbar()
  assert(roomy.effort && roomy.name >= roomy.full - 1 && !roomy.overlap, JSON.stringify(roomy))
  services = { asr: true, live: true }; await load(); await visible('[data-composer-voice-mark]')
  await host.api('POST', route('/message'), { text: '持续核对 12 月的流水。' })
  await visible('[data-composer-action="stop"]')
  await page.tap('.cm-content'); await page.waitForFunction(() => document.activeElement?.matches('.cm-content')); await page.keyboard.type('把上线时间改到周四，')
  await page.waitForFunction(() => Object.values(localStorage).some(value => value.includes('把上线时间改到周四'))) // The reloads below bring it back.
  await phone(508)
  await visible('[data-composer-side-stop]')
  const crowded = await toolbar()
  assert(!crowded.effort && crowded.name >= 60 && crowded.name < crowded.full && !crowded.overlap, JSON.stringify(crowded))
  assert.match(await page.$eval('.foxwarm-model-selector-trigger', node => node.textContent), /opus-5-6.*Medium/, 'the effort stays in the accessible name')
  await shot('crowded-en')
  await page.tap('.foxwarm-model-selector-trigger'); await visible('[data-model-selector-popup] input[type="range"], [data-model-selector-popup] [role="slider"]')
  await page.keyboard.press('Escape'); await gone('[data-model-selector-popup]')
  for (const [locale, theme] of [['zh-CN', 'light'], ['zh-CN', 'dark']]) {
    await load({ locale, theme }); await visible('[data-composer-side-stop]'); await shot(`crowded-${locale}-${theme}`)
    if (shots) {
      await phone(); await openMenu(); await page.tap('[data-session-context-usage]'); await shot(`menu-usage-${locale}-${theme}`)
      await page.tap('[data-session-action="node"]'); await visible('[data-bottom-sheet] [data-node-option="laptop"]'); await shot(`node-sheet-${locale}-${theme}`); await backdrop()
      await hold(voice); await shot(`voice-menu-${locale}-${theme}`); await page.keyboard.press('Escape'); await phone(508)
    }
  }
})

test('the desktop voice button has an arrow, and both Node menus keep their rows still while open', async () => {
  await desktop(); await load()
  await visible('[data-composer-voice-menu]:not([disabled])')
  await page.focus('[data-composer-voice-menu]'); await page.keyboard.press('Enter')
  await visible('[role="menu"] [data-context-menu-key="dictation"]')
  await page.waitForFunction(() => document.activeElement?.dataset.contextMenuKey === 'dictation')
  await shot('desktop-voice-menu-en')
  await page.keyboard.press('Escape'); await gone('[role="menu"]')
  await page.waitForFunction(() => document.activeElement?.matches('[data-composer-voice-menu]'))
  assert.equal(await page.$eval('[data-node-picker-name]', node => node.textContent), 'master')

  await page.click('.foxwarm-node-picker-trigger'); await visible('[data-node-option="laptop"]')
  assert.deepEqual(await order('[data-node-option]'), ['master', 'build-1', 'laptop', 'archive'])
  await page.waitForFunction(() => document.activeElement?.matches('[data-node-picker-popup] [data-nodes-filter]'))
  await page.keyboard.press('ArrowDown'); await page.waitForFunction(() => document.activeElement?.dataset.nodeOption === 'master')
  await shot('desktop-node-picker-en')
  await page.type('[data-node-picker-popup] [data-nodes-filter]', 'build')
  assert.deepEqual(await order('[data-node-option]'), ['build-1'])
  await page.keyboard.press('Escape'); await gone('[data-node-picker-popup]')

  const rows = '[data-nodes-popover] [data-nodes-row]'
  await page.click('[data-sidebar-nav="nodes"]'); await visible(rows)
  assert.deepEqual(await order(rows), ['master', 'build-1', 'laptop', 'archive'])
  await shot('desktop-nodes-menu-en')
  await online('archive'); await offline('build-1')
  await page.waitForFunction(() => document.querySelector('[data-nodes-row="archive"] [data-status="online"]') && document.querySelector('[data-nodes-row="build-1"] [data-status="offline"]'))
  assert.deepEqual(await order(rows), ['master', 'build-1', 'laptop', 'archive'], 'nothing moves while the menu is open')
  await page.keyboard.press('Escape'); await gone(rows)
  await page.click('[data-sidebar-nav="nodes"]'); await visible(rows)
  assert.deepEqual(await order(rows), ['master', 'archive', 'laptop', 'build-1'])
  await page.keyboard.press('Escape')
})
