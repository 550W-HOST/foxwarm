// The status line belongs to the one batch whose results are not committed yet: a batch cut off at
// the output limit, a Conversation Activity opened mid-batch, and providers that reuse call IDs.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const fixture = await createHostFixture('tool-batches', {
  onPage: page => page.evaluateOnNewDocument(() => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'detailed')
  }),
})
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const exec = (id, command) => call(id, 'exec', { command, summary: id, timeout: 60 })
const read = (id, filePath) => call(id, 'read', { filePath })
const hold = 'until test -f release; do sleep 0.05; done'
const batches = {
  MIXED: [
    read('before', 'note.txt'),
    ...['left', 'right'].map(id => call(id, 'run_script', { summary: id, code: `return call_tool('exec', {'command': '${hold}', 'timeout': 30})` })),
    exec('command', hold),
    read('after', 'note.txt'),
  ],
  FIRST: [exec('dup-a', 'echo first'), read('dup-b', 'note.txt')],
  AGAIN: [exec('dup-a', 'sleep 1; echo again'), read('dup-b', 'note.txt')],
  OPEN: [exec('open-a', 'sleep 4; echo a'), read('open-b', 'note.txt'), exec('open-c', 'sleep 1.5; echo c')],
}
const failures = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = value => response.write('data: ' + JSON.stringify(value) + '\n\n')
    if (request.url.endsWith('/v1/messages')) {
      // Anthropic: the last call's arguments are cut off by the output limit.
      const answered = JSON.stringify(body.messages).includes('tool_result')
      event({ type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 40, output_tokens: 1 } } })
      const tools = [['cut-a', 'exec', { command: 'sleep 1.5; echo a', summary: 'cut-a' }], ['cut-b', 'exec', { command: 'sleep 1.5; echo b', summary: 'cut-b' }], ['cut-c', 'write', undefined]]
      for (const [index, [id, name, input]] of answered ? [] : tools.entries()) {
        event({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } })
        event({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: input ? JSON.stringify(input) : '{"filePath":"cut.txt","content":"never' } })
        event({ type: 'content_block_stop', index })
      }
      if (answered) {
        event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'CUT-DONE' } })
        event({ type: 'content_block_stop', index: 0 })
      }
      event({ type: 'message_delta', delta: { stop_reason: answered ? 'end_turn' : 'max_tokens' }, usage: { output_tokens: 9 } })
      event({ type: 'message_stop' })
      return response.end()
    }
    const name = body.input.filter(row => row.role === 'user').map(row => JSON.stringify(row.content).match(/RUN-([A-Z]+)/)?.[1]).filter(Boolean).at(-1)
    const last = body.input.at(-1)
    const answered = last?.type === 'function_call_output'
    const output = answered ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: name + '-DONE' }] }] : batches[name]
    event({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } })
    response.end()
  } catch (error) { failures.push(error.stack); response.destroy(error) }
})

const results = [], only = process.env.TOOL_BATCH_CASE
async function check(name, run) {
  if (only && only !== name) return
  try { await run(); results.push([name, 'ok']) }
  catch (error) { results.push([name, error.message]) }
}
let failed = false
try {
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  const baseUrl = `http://127.0.0.1:${model.address().port}`
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: {
    local: { providerType: 'openai-responses', apiKey: 'synthetic-model', baseUrl: baseUrl + '/v1', asyncCompact: false, models: ['wire'] },
    cut: { providerType: 'anthropic', apiKey: 'synthetic-model', baseUrl, asyncCompact: false, models: ['wire'] },
  } }))
  await writeFile(join(fixture.work, 'note.txt'), 'NOTE\n')
  await fixture.start()
  const create = async (name, chosen) => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
    assert.equal(created.status, 200)
    const route = '/api/sessions/' + encodeURIComponent(created.body.sessionId)
    if (chosen) assert.equal((await fixture.api('POST', route + '/model', { model: chosen })).status, 200)
    const history = async () => (await fixture.api('GET', route + '/history')).body
    return {
      id: created.body.sessionId,
      send: async text => assert((await fixture.api('POST', route + '/message', { text })).status < 300),
      settled: text => until(async () => { const value = await history(); return !value.session?.busy && JSON.stringify(value.messages).includes(text) }, text, 60000),
    }
  }
  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  const open = async (session, view) => {
    await page.evaluate(view => localStorage.setItem('foxwarm_timeline_view_v1', view), view)
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
    await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), session.id)
    await page.waitForSelector('[data-chat-timeline="committed"]')
  }
  const cards = () => page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-card', list => list.map(card => ({
    text: card.querySelector('.foxwarm-tool-header').textContent, status: card.querySelector('[data-tool-status]')?.dataset.toolStatus || null,
    height: Math.round(card.getBoundingClientRect().height * 10) / 10,
  })))

  await check('mixed', async () => {
    const session = await create('tool-mixed')
    await open(session, 'detailed')
    await session.send('RUN-MIXED')
    try {
      // Running subcalls replace the script status line with a live tag on each card.
      await until(async () => page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-card', list =>
        list.map(card => card.querySelector('[data-tool-status]')?.dataset.toolStatus
          ?? (card.querySelector('.animate-pulse + [data-tool-tag-tone]')?.textContent)).join() === 'done,exec,exec,running,pending'
      ), 'mixed tool statuses')
    } finally {
      await writeFile(join(fixture.work, 'release'), '')
    }
    await session.settled('MIXED-DONE')
    await until(async () => (await cards()).every(card => !card.status), 'mixed batch settled')
  })

  await check('truncated', async () => {
    const session = await create('tool-cut', 'cut/wire')
    await open(session, 'detailed')
    await session.send('RUN-CUT')
    // The cards appear, and the first two calls start, one after another.
    await until(async () => (await cards()).map(card => card.status).join() === 'running,running,pending', 'statuses while the cut batch runs')
    assert((await page.$eval('[data-chat-timeline="committed"]', node => node.textContent)).includes('output limit'), 'the notice stays visible')
    await session.settled('CUT-DONE'); await sleep(800)
    assert.deepEqual((await cards()).map(card => card.status).filter(Boolean), [], 'no status once the Session is idle')
    // The next turn leaves the old calls alone as well.
    await session.send('again'); await session.settled('CUT-DONE'); await sleep(500)
    assert.deepEqual((await cards()).map(card => card.status).filter(Boolean), [])
  })

  await check('conversation', async () => {
    const session = await create('tool-open')
    await open(session, 'conversation')
    await session.send('RUN-FIRST'); await session.settled('FIRST-DONE')
    await session.send('RUN-OPEN')
    await page.waitForFunction(() => document.querySelectorAll('[data-timeline-activity] button[aria-controls]').length === 2)
    // Open both Activities: the earlier one must gain no status line, the live one keeps them.
    await page.$$eval('[data-timeline-activity] button[aria-controls]', buttons => buttons.forEach(button => button.click()))
    await page.waitForFunction(() => document.querySelectorAll('[data-activity-details] .foxwarm-tool-card').length === 5)
    await page.$$eval('[data-activity-details] .foxwarm-tool-card .foxwarm-tool-header-toggle', toggles => toggles.slice(-3).forEach(toggle => toggle.click()))
    await sleep(600)
    await page.evaluate(() => {
      window.__samples = []
      const tick = () => {
        const list = [...document.querySelectorAll('[data-activity-details] .foxwarm-tool-card')]
        window.__samples.push(list.map(card => ({ status: card.querySelector('[data-tool-status]')?.dataset.toolStatus || null, result: !!card.querySelector('.foxwarm-tool-result-content [data-search-surface="response"]'), height: Math.round(card.getBoundingClientRect().height * 10) / 10 })))
        requestAnimationFrame(tick)
      }
      tick()
    })
    await session.settled('OPEN-DONE'); await sleep(500)
    const samples = (await page.evaluate(() => window.__samples)).filter(list => list.length === 5)
    const live = samples.filter(list => !list.at(-1).result)
    assert(live.length > 20, 'frames while the batch runs: ' + live.length)
    assert(live.every(list => list.slice(0, 2).every(card => !card.status)), 'earlier calls stay without a status')
    for (const index of [2, 3, 4]) {
      const heights = live.map(list => list[index].height).filter((height, i, all) => !i || height !== all[i - 1])
      assert.equal(heights.length, 1, `opened card ${index - 1} changed height before its result: ${heights}; ${[...new Set(live.map(list => list[index].status))]}`)
    }
  })

  await check('reused-ids', async () => {
    const session = await create('tool-reuse')
    await open(session, 'detailed')
    const frames = [], client = await page.createCDPSession()
    await client.send('Network.enable')
    client.on('Network.webSocketFrameReceived', event => frames.push(event.response.payloadData))
    // Frames are observed only for sockets opened after Network.enable.
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
    await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), session.id)
    await page.waitForSelector('[data-chat-timeline="committed"]')
    await session.send('RUN-FIRST'); await session.settled('FIRST-DONE'); await sleep(500)
    const start = frames.length
    await session.send('RUN-AGAIN'); await session.settled('AGAIN-DONE'); await sleep(500)
    const later = frames.slice(start)
    const published = later.findIndex(frame => frame.startsWith('{"type":"message"') && frame.includes('"functionCall"'))
    const cleared = later.findIndex(frame => frame.includes('tool-call-snapshot') && frame.includes('"finishedCallIds":[]'))
    assert(published >= 0 && cleared >= 0, `frames seen: published ${published}, cleared ${cleared} of ${later.length}`)
    assert(cleared < published, `the finished IDs are cleared before the new call shows: cleared ${cleared}, published ${published}`)
  })

  assert.deepEqual(failures, [])
  console.log(JSON.stringify(results))
  assert(results.every(([, value]) => value === 'ok'), JSON.stringify(results))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? '').slice(-4000))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
