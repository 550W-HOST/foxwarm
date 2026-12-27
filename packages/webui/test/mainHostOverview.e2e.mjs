// Original App with an owned normal Main and a stub Responses provider: Management › Overview
// follows real traffic. The status bar's running count opens it; a turn's input, a provider
// error and its retry, a streamed answer, an asked and approved write, a denied edit and a
// Session in another Agent appear as rows, wires, marks and counters. Hidden, the page drops
// the overview topic; shown again, it starts from a fresh snapshot, and a request that began
// meanwhile shows from its Session's row in the trace. Inspect selects the Session in System ›
// Sessions. The page also renders in zh-CN.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light and dark screenshots and the frames of a
// recording of one turn (request out and back, an ask and a denial) there.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { functionCall } from './ctlModelCalls.mjs'
import { screenshotDir } from './screenshots.mjs'

const socketFrames = []
const options = {
  env: {},
  // The realtime socket opens after sign-in, well after this session is listening.
  onPage: page => { void page.createCDPSession().then(async cdp => {
    await cdp.send('Network.enable')
    cdp.on('Network.webSocketFrameSent', event => socketFrames.push({ sent: true, data: event.response.payloadData }))
    cdp.on('Network.webSocketFrameReceived', event => socketFrames.push({ sent: false, data: event.response.payloadData }))
  }) },
}
const host = await createHostFixture('overview', options)
options.cwd = host.root
const errors = [], requests = []
const holds = new Map()
const textOf = item => (item.content || []).map(part => part.text || '').join('')
const event = (response, value) => response.write('data: ' + JSON.stringify(value) + '\n\n')

// Each request waits a moment so packets are seen flying; `hold:` keys wait for the test.
const peer = createServer(async (request, response) => {
  try {
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const user = body.input.filter(item => item.role === 'user').map(textOf).join('\n')
    const key = [...user.matchAll(/OV:([a-z0-9-]+)/g)].at(-1)?.[1] || 'none'
    const outputs = new Set(body.input.filter(item => item.type === 'function_call_output').map(item => item.call_id))
    const attempt = requests.filter(item => item.key === key).length + 1
    const record = { key, attempt, outputs: [...outputs] }
    requests.push(record)
    if (key.startsWith('turn') && attempt === 1) {
      await sleep(700)
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'synthetic overload' } }))
      return
    }
    if (key.startsWith('hold')) await new Promise(done => holds.set(key, done))
    else await sleep(900)
    const id = key + '-' + attempt
    const calls = key.startsWith('turn')
      ? !outputs.has(key + '-write') ? [functionCall(key + '-write', 'write', { filePath: 'overview-note.txt', content: 'noted' })]
        : !outputs.has(key + '-edit') ? [functionCall(key + '-edit', 'edit', { filePath: 'overview-note.txt', oldText: 'noted', newText: 'changed' })]
          : []
      : key === 'helper' && !outputs.has('helper-exec') ? [functionCall('helper-exec', 'exec', { summary: 'Wait a few seconds', command: 'sleep 6; echo ready' })]
        : []
    const text = calls.length ? 'Working on it' : 'DONE-' + key
    const message = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    event(response, { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [] } })
    for (const word of text.split(' ')) {
      event(response, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: word + ' ' })
      await sleep(250)
    }
    event(response, { type: 'response.output_item.done', output_index: 0, item: message })
    for (const [index, call] of calls.entries()) {
      event(response, { type: 'response.output_item.added', output_index: index + 1, item: call })
      event(response, { type: 'response.output_item.done', output_index: index + 1, item: call })
    }
    event(response, { type: 'response.completed', response: { id, status: 'completed', output: [message, ...calls], usage: { input_tokens: 10, output_tokens: 3 } } })
    response.end()
    record.calls = calls.map(call => call.name)
  } catch (error) { errors.push(error.stack); response.destroy() }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
const base = `http://127.0.0.1:${peer.address().port}`
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
await writeFile(host.modelPath, JSON.stringify({
  default: 'local',
  providers: {
    local: { providerType: 'openai-responses', baseUrl: base, models: ['wire'], contextLimit: 100000, asyncCompact: false, retryIntervalsMs: [600] },
    backup: { providerType: 'openai-responses', baseUrl: base, models: ['spare'], contextLimit: 100000, asyncCompact: false },
  },
}))
await writeFile(join(host.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n- id: confirm-write\n  action: ask\n  match: {tool: {source: node, name: write}}\n- id: no-edit\n  action: deny\n  match: {tool: {source: node, name: edit}}\n')
await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')
const shots = screenshotDir(import.meta.url)
const route = id => '/api/sessions/' + encodeURIComponent(id)
const history = async id => (await host.api('GET', route(id) + '/history')).body
const idle = id => until(async () => !(await history(id)).session.busy, id + ' idle', 30000)
const send = async (id, text) => assert.equal((await host.api('POST', route(id) + '/message', { text })).status, 202)
const approvalOf = id => until(async () => (await history(id)).session.runtimeState?.tool?.approval?.id, id + ' approval', 20000)
const decide = async (id, decision) => assert.equal((await host.api('POST', route(id) + '/approvals/' + encodeURIComponent(await approvalOf(id)), { decision })).status, 202)
const overviewSent = () => socketFrames.filter(frame => frame.sent).map(frame => JSON.parse(frame.data)).filter(frame => frame.type === 'set-subscriptions')
const received = type => socketFrames.filter(frame => !frame.sent && frame.data.includes(`"type":"${type}"`)).length

try {
  await host.start()
  const create = async (agentId, sessionId) => { const result = await host.api('POST', '/api/sessions', { agentId, sessionId }); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.sessionId }
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'ops' })).status, 201)
  const main = await create('main', 'overview'), helper = await create('main', 'helper'), watch = await create('ops', 'watch')
  assert.equal((await host.api('POST', route(watch) + '/model', { model: 'backup' })).status, 200)
  await create('main', 'quiet-one'); await create('ops', 'quiet-two')

  const page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1440, height: 940 })

  // The running count opens Management › Overview.
  await page.click('[data-status-running]')
  await page.waitForSelector('[data-management-section="overview"]')
  await page.waitForSelector('[data-system-overview][data-overview-ready]')
  await until(() => overviewSent().some(frame => frame.overview?.id), 'the overview subscription')
  assert.equal(await page.$eval('.ov-status', node => node.dataset.status), 'connected')
  const agents = await page.$$eval('[data-overview-agent]', nodes => nodes.map(node => node.dataset.overviewAgent))
  assert.deepEqual(agents, [], 'idle Agents share the quiet line')
  assert.match(await page.$eval('.ov-quiet', node => node.textContent), /main.*ops/)
  assert.equal(await page.$eval('[data-overview-policy]', node => node.textContent), 'Installation rules2 rules · else allow')
  // Idle targets share their group's line and have no wires, standby or otherwise.
  assert.equal(await page.$eval('[data-ov-idle="node"]', node => node.textContent), 'Idle: master')
  assert.match(await page.$eval('[data-ov-idle="api"]', node => node.textContent), /^Idle: (local · backup|backup · local)$/)
  assert.equal(await page.$$eval('[data-wire]', nodes => nodes.length), 0)

  // One turn: input, a 503 and its retry, a streamed answer, an asked write, a denied edit.
  const frames = []
  let recorder = null
  if (shots) {
    await mkdir(join(shots, 'frames'), { recursive: true })
    recorder = await page.createCDPSession()
    recorder.on('Page.screencastFrame', async frame => {
      frames.push({ data: frame.data, at: frame.metadata.timestamp })
      await recorder.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {})
    })
    await recorder.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 })
    await sleep(600)
  }
  await send(main, 'OV:turn')
  const row = `[data-overview-session="${main}"]`
  // Start each activity timeout after the scripted response, excluding queueing and retries.
  const waitForCall = (key, tool) => until(() => requests.some(request => request.key === key && request.calls?.includes(tool)), `${key} ${tool} response`)
  const waitForAsk = async key => {
    await waitForCall(key, 'write')
    await page.waitForSelector(`${row}[data-overview-activity="ask"]`, { timeout: 20000 })
  }
  await page.waitForSelector(`${row}[data-overview-activity="input"], ${row}[data-overview-activity="model"]`, { timeout: 10000 })
  await page.waitForSelector('[data-overview-provider="local"] .ov-pill.ov-tone-err', { timeout: 10000 })
  await page.waitForSelector(`${row}[data-overview-activity="model"]`, { timeout: 10000 })
  await page.waitForSelector(`[data-wire^="sm|${main}|"][data-state="flow"]`, { timeout: 10000 })
  await waitForAsk('turn')
  await page.waitForSelector('.ov-mark-ask')
  await page.waitForSelector(`[data-wire="sr|${main}"][data-state="lit"]`)
  await sleep(1600)
  await decide(main, 'approve')
  await page.waitForSelector(`${row}[data-overview-activity="denied"]`, { timeout: 15000 })
  await idle(main)
  await page.waitForFunction(() => !document.querySelector('.ov-mark-ask'))
  if (recorder) {
    await sleep(2500)
    await recorder.send('Page.stopScreencast')
    for (const [index, frame] of frames.entries()) await writeFile(join(shots, 'frames', String(index).padStart(4, '0') + '.png'), Buffer.from(frame.data, 'base64'))
    await writeFile(join(shots, 'frames', 'timing.json'), JSON.stringify(frames.map(frame => frame.at)))
  }
  const counters = async () => page.$$eval('[data-overview-counters] b', nodes => nodes.map(node => Number(node.textContent.replace(/\D/g, ''))))
  await until(async () => { const [models, tools, failures, denied] = await counters(); return models >= 4 && tools >= 1 && failures >= 1 && denied >= 1 }, 'the counters')
  const latest = await page.$$eval('[data-overview-latest]', nodes => nodes.map(node => node.dataset.overviewLatest))
  assert.ok(latest.includes('deny'), latest.join(' '))
  // View all opens every call each time, also after the system sections were unmounted.
  const activityKind = '[data-management-section="activity"] [data-activity-kind="all"]'
  for (let visit = 1; visit <= 2; visit++) {
    await page.click('[data-overview-latest-all]')
    await page.waitForSelector('[data-management-section="activity"] [data-system-activity]')
    await page.waitForSelector(activityKind, { timeout: 3000 }).catch(() => assert.fail(`View all, visit ${visit}, does not show all calls`))
    await chooseManagementSection(page, 'tasks')
    await page.waitForFunction(() => !document.querySelector('[data-system-activity]'))
    await page.click('[data-status-running]')
    await page.waitForSelector('[data-system-overview][data-overview-ready]')
  }
  // The feed and the Activity index record the end of a call within the margin the list matches them by.
  const ends = socketFrames.filter(frame => !frame.sent && frame.data.includes('"overview-delta"')).flatMap(frame => JSON.parse(frame.data).events || []).filter(item => item.kind === 'tool' && item.phase === 'end')
  const indexed = (await host.api('POST', '/api/activity', { kind: 'all', limit: 40 })).body.items.filter(item => item.outcome === 'ok')
  assert.ok(ends.length && indexed.length)
  for (const item of indexed) {
    const gap = Math.min(...ends.map(end => Math.abs(end.at - item.startedAt - item.durationMs)))
    assert.ok(gap < 250, `${item.tool} ended ${gap} ms apart in the two records`)
  }

  // Three Sessions at once: an approval pending, a held request in another Agent, a command running.
  // Start the short-lived command last so a slow retry or approval save cannot outlast it.
  await send(main, 'OV:turn-two')
  await waitForAsk('turn-two')
  await send(watch, 'OV:hold-watch')
  await until(() => holds.has('hold-watch'), 'the held request')
  await page.waitForSelector(`[data-overview-session="${watch}"][data-overview-activity="model"]`, { timeout: 10000 })
  await send(helper, 'OV:helper')
  await waitForCall('helper', 'exec')
  await page.waitForSelector(`[data-overview-session="${helper}"][data-overview-activity="tool"]`, { timeout: 10000 })
  // The exec gives master a card with its kind and what runs there.
  await page.waitForSelector('[data-ov-target="node:master"]')
  assert.equal(await page.$eval('[data-ov-target="node:master"] .ov-type', node => node.textContent), 'Main server')
  assert.match(await page.$eval('[data-ov-target="node:master"] .ov-right', node => node.textContent), /^1 running · \d active$/)
  await page.waitForSelector('[data-overview-provider="backup"] .ov-pill.ov-tone-model')
  // No wire leaves the Main server; pointing at the other Agent's row highlights its key's API instead.
  assert.deepEqual(await page.$$eval('[data-wire]', nodes => nodes.map(node => node.dataset.wire.split('|')[0]).filter(kind => !['sm', 'sr', 'rb', 'in', 'ss'].includes(kind))), [])
  await page.hover(`[data-overview-session="${watch}"]`)
  await page.waitForSelector('[data-overview-provider="backup"][data-related="true"]')
  assert.equal(await page.$eval('[data-ov-target="node:master"]', node => node.dataset.related), 'true', 'a Session without a Node runs on master')
  await page.mouse.move(2, 2)
  await page.click(row)
  await page.waitForSelector(`[data-overview-trace="${main}"]`)
  assert.match(await page.$eval(`[data-overview-trace="${main}"]`, node => node.textContent), /write.*confirm-write/)
  // Packets land and leave: nothing stays in the air.
  await page.waitForFunction(() => !document.querySelector('.ov-packet'), { timeout: 8000 })
  if (shots) {
    await page.setViewport({ width: 1440, height: 940, deviceScaleFactor: 2 })
    for (const mode of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: mode }, { name: 'prefers-reduced-motion', value: 'reduce' }])
      await sleep(400)
      await page.screenshot({ path: join(shots, `overview-${mode}.png`), captureBeyondViewport: false })
    }
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
    await page.setViewport({ width: 1440, height: 940 })
  }
  await decide(main, 'reject')
  holds.get('hold-watch')?.()
  await Promise.all([idle(main), idle(watch), idle(helper)])

  // Idle rows linger before leaving the diagram. Once they leave, a workbench layout pass
  // can still request a frame, but there must be a full 1.5 s without any animation frames.
  await page.waitForFunction(() => !document.querySelector('[data-overview-session]'), { polling: 'mutation', timeout: 30000 })
  await until(() => page.evaluate(async () => {
    let requested = false
    const original = window.requestAnimationFrame
    window.requestAnimationFrame = callback => { requested = true; return original.call(window, callback) }
    try {
      await new Promise(done => setTimeout(done, 1500))
      return !requested
    } finally { window.requestAnimationFrame = original }
  }), '1.5 seconds without frame requests on idle Overview', 10000)

  // Hidden, the page drops the topic; shown again, it starts from a fresh snapshot.
  const snapshots = received('overview-snapshot')
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), main)
  await until(() => !overviewSent().at(-1).overview, 'the overview topic dropped')
  await page.click('[data-status-running]')
  await page.waitForSelector('[data-management-section="overview"]')
  await until(() => overviewSent().at(-1).overview?.id, 'the overview topic again')
  await until(() => received('overview-snapshot') > snapshots, 'a fresh snapshot')

  // A request that began while nobody watched is known only from the Session's row.
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), main)
  await until(() => !overviewSent().at(-1).overview, 'the overview topic dropped again')
  await send(watch, 'OV:hold-late')
  await until(() => requests.some(item => item.key === 'hold-late'), 'the late request')
  await page.click('[data-status-running]')
  const watchRow = `[data-overview-session="${watch}"]`
  await page.waitForSelector(`${watchRow}[data-overview-activity="model"]`, { timeout: 10000 })
  await page.click(watchRow)
  const trace = `[data-overview-trace="${watch}"]`
  await page.waitForSelector(`${trace} .ov-pill.ov-tone-model`)
  assert.match(await page.$eval(trace, node => node.textContent), /requesting/)
  // A trace targets the selected Session even while another Session is current.
  await page.click(`${trace} [data-overview-trace-action="timeline"]`)
  const connected = '[data-sequence-shown="connected"]'
  const all = '[data-sequence-shown="all"]'
  const scope = async (id, related) => {
    await page.waitForSelector(`${related ? connected : all}[aria-pressed="true"]`, { timeout: 8000 })
    await page.waitForFunction((selector, name) => document.querySelector(selector)?.textContent.includes(name), { timeout: 8000 }, connected, id.split('/').at(-1))
  }
  const overview = async () => {
    await page.click('[data-status-running]')
    await page.waitForSelector(watchRow)
  }
  const showWatch = async () => {
    await page.click(watchRow)
    await page.waitForSelector(trace)
    await page.click(`${trace} [data-overview-trace-action="timeline"]`)
  }
  await scope(watch, true)
  await page.waitForSelector(`[data-waterfall-key="session|${watch}"]`)
  // Explicit navigation resets the scope to the current Chat; returning to a tab retains it.
  await page.click('[data-management-nav="usage"]')
  await page.waitForSelector('[data-management-section-content="usage"]')
  await page.click('[data-management-nav="timeline"]')
  await scope(main, true)
  await overview()
  await page.click('[data-overview-timeline]')
  await scope(main, false)
  await overview()
  await showWatch()
  await scope(watch, true)
  await page.click(all)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), main)
  await page.waitForSelector('[data-chat-timeline="committed"]')
  await page.click('[data-tab-id="system:agents"]')
  await scope(watch, false)

  await page.evaluate(() => { location.hash = '#tab/manage:timeline' })
  await scope(main, true)
  await overview()
  await page.click(watchRow)
  await page.waitForSelector(trace)
  // Inspect selects that Session in System › Sessions.
  await page.click(`${trace} [data-overview-trace-action="inspect"]`)
  await page.waitForSelector('[data-management-section="sessions"]')
  await page.waitForSelector(`[data-architecture-session-id="${watch}"][data-architecture-session-selected="true"]`)
  // With master, a Session without a Node is on master.
  const inspector = `[data-architecture-inspector-session-id="${watch}"]`
  const placement = await (await page.waitForSelector(inspector)).$$eval('dt', terms => Object.fromEntries(terms.map(term => [term.textContent, term.nextElementSibling.textContent])))
  assert.deepEqual([placement.Node, placement['Node ID']], ['master', 'master'])
  assert.equal(await page.$(`${inspector} [data-inspector-no-node]`), null)

  // zh-CN, with an approval waiting.
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.reload({ waitUntil: 'networkidle0' })
  await send(main, 'OV:turn-three')
  await page.waitForSelector('[data-status-running]')
  await page.click('[data-status-running]')
  await waitForAsk('turn-three')
  await page.click(row)
  await page.waitForSelector(`[data-overview-trace="${main}"]`)
  assert.match(await page.$eval('.ov-rules header', node => node.textContent), /1 个等待审批|等待审批/)
  assert.equal(await page.$eval('[data-ov-idle="node"]', node => node.textContent), '空闲：master')
  if (shots) {
    await page.setViewport({ width: 1440, height: 940, deviceScaleFactor: 2 })
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }])
    await sleep(600)
    await page.screenshot({ path: join(shots, 'overview-zh-CN.png'), captureBeyondViewport: false })
    await page.setViewport({ width: 1440, height: 940 })
  }
  // Put Overview and the detached Timeline in the same pane. Switching tabs unmounts SystemView.
  await page.click('[data-overview-timeline]')
  await page.waitForSelector('[data-session-waterfall]')
  await page.click('[data-management-open-beside]')
  await page.waitForSelector('[data-management-center="detached"]')
  await page.click('[data-workbench-tab-close="system:agents"], [data-tab-id="system:agents"] button[aria-label="关闭标签页"]')
  await page.click('[data-waterfall-span]')
  await overview()
  assert.equal(await page.$('[data-session-waterfall]'), null)
  await showWatch()
  await scope(watch, true)
  await overview()
  await page.click('[data-overview-timeline]')
  await scope(main, false)
  await decide(main, 'reject')
  holds.get('hold-late')?.()
  await Promise.all([idle(main), idle(watch)])

  assert.deepEqual(errors, [])
  await host.stop()
  console.log(JSON.stringify({ qualified: 'Management › Overview follows real Main traffic', requests: requests.length, recordedFrames: frames.length }))
} catch (error) {
  console.error(host.output, JSON.stringify(requests))
  const main = await history('overview').catch(() => null)
  if (main) console.error(JSON.stringify({ runtimeState: main.session.runtimeState, messages: main.messages.slice(-6) }).slice(0, 6000))
  await host.retainDiagnostics(); throw error
}
finally { for (const release of holds.values()) release(); await host.cleanup(); peer.closeAllConnections(); await new Promise(done => peer.close(done)) }
