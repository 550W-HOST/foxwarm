import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

// A scripted Responses provider for real-Main tests. `prompts` replaces the handler for the next turn.
function scriptedModel() {
  let handle = async () => {}
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = value => response.write('data: ' + JSON.stringify(value) + '\n\n')
    const done = output => response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 100, output_tokens: 20 } } }) + '\n\n')
    const text = async (value, chunks = 1, gap = 0) => {
      event({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } })
      const size = Math.ceil(value.length / chunks)
      for (let at = 0; at < value.length; at += size) { event({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: value.slice(at, at + size) }); if (gap) await sleep(gap) }
      const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }
      event({ type: 'response.output_item.done', output_index: 0, item }); return item
    }
    try { await handle({ body: JSON.parse(raw || '{}'), event, done, text }) } catch { response.end() }
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1`, prompts: next => { handle = next } })))
}

// A slow display read used to remove the entire draft while the normal messages
// catch up, clamping a reader in the middle of the reply to an earlier position.
for (const acp of [false, true]) test(`Conversation hands input and streamed text to history in place (${acp ? 'ACP' : 'native'})`, async () => {
  const reply = Array.from({ length: 50 }, (_, i) => `A line to read ${i}.`).join('\n\n')
  let release
  const commit = new Promise(resolve => { release = resolve })
  const model = createServer(async (request, response) => {
    request.resume()
    if (acp) {
      if (request.url === '/settings') return response.end(JSON.stringify({ retired: true }))
      if (request.url === '/commit') { await commit; return response.end() }
      return response.end(JSON.stringify({ text: reply, hold: true }))
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = value => response.write('data: ' + JSON.stringify(value) + '\n\n')
    const item = { type: 'message', role: 'assistant', content: [] }
    emit({ type: 'response.output_item.added', output_index: 0, item })
    emit({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: reply })
    await commit
    item.content.push({ type: 'output_text', text: reply })
    emit({ type: 'response.output_item.done', output_index: 0, item })
    emit({ type: 'response.completed', response: { output: [item], usage: { input_tokens: 100, output_tokens: 20 } } })
    response.end()
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const host = await createHostFixture('conversation-handoff', { env: { ACP_TEST_CONTROL: `http://127.0.0.1:${model.address().port}` } })
  try {
    if (acp) {
      const launcher = join(host.root, 'launcher')
      const script = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url))
      const quote = word => "'" + word.replaceAll("'", "'\\''") + "'"
      await writeFile(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}\n`, { mode: 0o700 })
      const config = join(host.data, 'state/config.yaml')
      await writeFile(config, (await readFile(config, 'utf8')) + `acpRuntimes:\n  peer:\n    profile: antigravity\n    executable: ${JSON.stringify(launcher)}\n`)
    }
    await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: {
      providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'synthetic', models: ['wire'],
    } } }))
    await host.start()
    const { sessionId } = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'handoff', runtime: acp ? 'peer' : undefined })).body
    const page = await host.openApp()
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
    await page.waitForSelector('[data-chat-session-id="handoff"] .cm-content')
    const reads = []
    await page.setRequestInterception(true)
    page.on('request', async request => {
      if (new URL(request.url()).pathname.endsWith('/history/conversation')) reads.push(request.url())
      if (/\/history\/conversation$|\/messages?$/.test(new URL(request.url()).pathname)) await sleep(200)
      await request.continue().catch(() => {})
    })
    await page.evaluate(() => {
      const watch = window.watch = { y: [], missing: [], first: {}, reading: false }
      function sample() {
        for (const [name, selector] of [['input', '.foxwarm-user-message-bubble'], ['reply', '.foxwarm-assistant-message-card']]) {
          const rows = document.querySelectorAll('.foxwarm-chat-messages ' + selector)
          if (rows[0]) watch.first[name] ??= rows[0]
          if (watch.first[name] && (rows.length !== 1 || watch.first[name] !== rows[0])) watch.missing.push(name)
        }
        if (watch.reading) watch.y.push([...document.querySelectorAll('.foxwarm-assistant-message-card p')]
          .find(p => p.textContent === 'A line to read 39.')?.getBoundingClientRect().top)
        requestAnimationFrame(sample)
      }
      sample()
    })
    await page.click('.foxwarm-chat-root .cm-content')
    await page.keyboard.type('Please write a long reply')
    await page.click('[data-composer-action="send"]')
    await page.waitForFunction(() => window.watch.first.reply?.textContent.includes('A line to read 49.'))
    const box = await (await page.$('.foxwarm-chat-messages')).boundingBox()
    await page.mouse.move(box.x + 50, box.y + 120)
    await page.mouse.wheel({ deltaY: -180 })
    await page.waitForSelector('[data-chat-scroll-button="bottom"]')
    await sleep(180)
    await page.evaluate(() => { window.watch.reading = true })
    release()
    await until(() => page.evaluate(() => !!window.watch.first.reply.closest('[data-chat-message-anchor-key]')), 'the committed response')
    if (!acp) await page.waitForSelector('[data-activity-toggle], [data-conversation-usage]')
    await sleep(350)
    const { y, missing } = await page.evaluate(() => ({ y: window.watch.y, missing: window.watch.missing }))
    assert.deepEqual([...new Set(missing)], [])
    assert.deepEqual(reads, [], 'normal commits reach the display without rereading history')
    assert.ok(y.length > 2 && y.every(Number.isFinite) && Math.max(...y) - Math.min(...y) <= 2, JSON.stringify(y))
  } finally {
    release()
    await host.cleanup()
    model.close()
    model.closeAllConnections()
  }
})

test('Conversation keeps the top live activity row and queued input order through commit', async () => {
  const model = await scriptedModel(), host = await createHostFixture('conversation-handoff-live')
  try {
    await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: model.url, apiKey: 'synthetic', models: ['wire'] } } }))
    await host.start()
    const route = '/api/sessions/handoff-live'
    assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'handoff-live' })).status, 200)
    const page = await host.openApp()
    await page.setViewport({ width: 1280, height: 860 })
    await page.evaluate(() => window.foxwarmTest.switchToSession('handoff-live'))
    await page.waitForSelector('[data-chat-session-id="handoff-live"] .cm-content')
    await page.setRequestInterception(true)
    page.on('request', async request => { if (/\/history\/conversation$|\/messages?$/.test(new URL(request.url()).pathname)) await sleep(200); await request.continue().catch(() => {}) })
    const bottom = async () => { await page.evaluate(() => document.querySelector('[data-chat-scroll-button="bottom"]')?.click()); await sleep(500) }
    for (const want of [3, -8]) {
      let release; const gate = new Promise(resolve => { release = resolve })
      const marker = `EDGE-${want}`, lastLine = `Line 29 of it ${want}.`, measured = `Line 8 of it ${want}.`
      const reply = marker + '\n\n' + Array.from({ length: 30 }, (_, i) => `Line ${i} of it ${want}.`).join('\n\n')
      model.prompts(async ({ event, done }) => {
        const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }
        event({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
        event({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: reply })
        await gate; event({ type: 'response.output_item.done', output_index: 0, item }); done([item])
      })
      await bottom()
      assert.equal((await host.api('POST', route + '/message', { text: `ask-${want}` })).status, 202)
      await page.waitForFunction(({ marker, lastLine }) => document.body.textContent.includes(marker) && [...document.querySelectorAll('p')].some(p => p.textContent === lastLine), {}, { marker, lastLine })
      await sleep(700)
      const top = () => page.evaluate(() => { const root = document.querySelector('.foxwarm-chat-messages'), last = [...document.querySelectorAll('[data-timeline-activity]')].at(-1); return last ? Math.round(last.getBoundingClientRect().top - root.getBoundingClientRect().top) : NaN })
      const beforeTop = await top(); assert.ok(Number.isFinite(beforeTop), 'live activity row is mounted')
      const box = await (await page.$('.foxwarm-chat-messages')).boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel({ deltaY: beforeTop - want }); await sleep(500)
      const actualTop = await top(); assert.ok(Math.abs(actualTop - want) <= 2, `live activity row at ${actualTop}px instead of ${want}px`)
      await page.evaluate(measured => {
        const log = window.__edge = { y: [], count: [] }
        const tick = () => {
          if (window.__edge !== log) return
          const lines = [...document.querySelectorAll('p')].filter(p => p.textContent === measured), line = lines.at(-1)
          log.count.push(lines.length); log.y.push(line ? Math.round(line.getBoundingClientRect().top) : null); requestAnimationFrame(tick)
        }
        tick()
      }, measured)
      release()
      await page.waitForFunction(marker => { const card = [...document.querySelectorAll('.foxwarm-assistant-message-card')].find(card => card.textContent.includes(marker)); return !!card?.closest('[data-chat-message-anchor-key]') }, {}, marker)
      await sleep(350)
      const edge = await page.evaluate(() => { const value = window.__edge; window.__edge = null; return value })
      assert.ok(edge.count.length > 2 && edge.count.every(count => count === 1), JSON.stringify(edge.count))
      assert.ok(edge.y.every(Number.isFinite), JSON.stringify(edge.y))
      const spread = Math.max(...edge.y) - Math.min(...edge.y)
      assert.ok(spread <= 2, `Line 8 moved ${spread}px: ${JSON.stringify(edge.y)}`)
    }
    let prompt = 0
    model.prompts(async ({ text, done }) => done([await text(++prompt === 1
      ? 'RUNNING-REPLY ' + 'words of it. '.repeat(40) : 'QUEUE-ANSWER', 24, 90)]))
    await bottom()
    await page.evaluate(() => {
      const log = window.__handoff = { seen: [], violations: [] }
      const sample = () => {
        if (window.__handoff !== log) return
        const text = document.querySelector('.foxwarm-chat-messages').textContent
        for (const token of ['MAIN-ASK', 'RUNNING-REPLY', 'QUEUED-ONE', 'QUEUE-ANSWER']) {
          const count = text.split(token).length - 1
          if (count && !log.seen.includes(token)) log.seen.push(token)
          if (log.seen.includes(token) && count !== 1) log.violations.push([token, count])
        }
        requestAnimationFrame(sample)
      }
      sample()
    })
    const send = async value => {
      await page.click('.foxwarm-chat-root .cm-content')
      await page.keyboard.type(value)
      await page.keyboard.down('Control')
      await page.keyboard.press('Enter')
      await page.keyboard.up('Control')
    }
    await send('MAIN-ASK')
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages')?.textContent.includes('RUNNING-REPLY'))
    await sleep(250); await send('QUEUED-ONE')
    await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-messages [data-queued="true"]')].some(element => element.textContent.includes('QUEUED-ONE')) && !!document.querySelector('.foxwarm-chat-messages [data-processing-queue-status]'))
    await sleep(200)
    const order = await page.evaluate(() => {
      const root = document.querySelector('.foxwarm-chat-messages')
      const reply = [...root.querySelectorAll('.foxwarm-assistant-message-card')].find(element => element.textContent.includes('RUNNING-REPLY'))
      const running = root.querySelector('[data-processing-runtime-state]')
      const queued = [...root.querySelectorAll('[data-queued="true"]')].find(element => element.textContent.includes('QUEUED-ONE'))
      const footer = root.querySelector('[data-processing-queue-status]')
      const after = (first, second) => Boolean(first && second && !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING))
      return { reply: !!reply, running: !!running, queued: !!queued, footer: !!footer, runningLabel: running?.textContent?.trim() ?? '',
        replyBeforeRunning: after(reply, running), runningBeforeQueued: after(running, queued), queuedBeforeFooter: footer ? after(queued, footer) : true }
    })
    assert.ok(order.reply && order.running && order.queued && order.runningLabel, JSON.stringify(order))
    assert.ok(order.replyBeforeRunning && order.runningBeforeQueued && order.queuedBeforeFooter, JSON.stringify(order))
    await page.waitForFunction(() => window.__handoff.seen.length === 4 && !document.querySelector('[data-processing-runtime-state]'))
    const log = await page.evaluate(() => { const value = window.__handoff; window.__handoff = null; return value })
    assert.deepEqual(log.seen, ['MAIN-ASK', 'RUNNING-REPLY', 'QUEUED-ONE', 'QUEUE-ANSWER'])
    assert.deepEqual(log.violations, [])
  } finally {
    await host.cleanup()
    model.server.close()
    model.server.closeAllConnections()
  }
})

test('a Conversation subscription projects committed activity, streams visible text and omits hidden payloads', async () => {
  const projection = 'commentary=1&communications=all&usage=1'
  const args = { summary: 'Inspect a sample', command: `printf '%s%s' 'HIDDEN-' 'RESULT' # ${'sample text '.repeat(640)}HIDDEN-ARGUMENT` }
  const thought = '**Inspect the sample**\n' + 'background '.repeat(60) + 'HIDDEN-REASONING'
  const complete = 'Inspection finished.'
  let release
  const pause = new Promise(resolve => { release = resolve })
  let started = false
  const model = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = value => response.write('data: ' + JSON.stringify(value) + '\n\n')
    const finished = responsesHistory(JSON.parse(raw)).some(item => item.type === 'function_call_output')
    const item = finished ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: complete }] } : functionCall('sample-call', 'exec', args)
    const output = []
    if (!finished) {
      const reasoning = { type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: thought }] }
      emit({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', summary: [] } })
      emit({ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: thought })
      emit({ type: 'response.output_item.done', output_index: 0, item: reasoning })
      output.push(reasoning)
    }
    emit({ type: 'response.output_item.added', output_index: output.length, item: finished ? { ...item, content: [] } : { ...item, arguments: '' } })
    if (finished) emit({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: complete })
    else {
      emit({ type: 'response.function_call_arguments.delta', output_index: output.length, delta: item.arguments })
      started = true
      await pause
    }
    emit({ type: 'response.output_item.done', output_index: output.length, item })
    output.push(item)
    emit({ type: 'response.completed', response: { output, usage: { input_tokens: 100, output_tokens: 20 } } })
    response.end()
  }).listen(0, '127.0.0.1')
  await once(model, 'listening')
  const host = await createHostFixture('conversation-wire'), sockets = []
  try {
    await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: {
      providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'synthetic', models: ['wire'],
    } } }))
    await host.start()
    const { sessionId } = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'wire' })).body
    const route = `/api/sessions/${encodeURIComponent(sessionId)}`
    async function subscribe(view, expanded = false) {
      const socket = new WebSocket(host.origin.replace('http:', 'ws:') + '/api/webui/stream', { headers: { authorization: `Bearer ${host.token}` } })
      sockets.push(socket)
      const frames = []
      socket.on('message', value => frames.push(JSON.parse(String(value))))
      await once(socket, 'open')
      socket.send(JSON.stringify({ type: 'set-subscriptions', revision: 1, sessionListActive: false, sessionListIds: [], sessionIds: view ? [] : [sessionId],
        conversations: view ? [{ sessionId, projection: view, expanded }] : [] }))
      await until(() => frames.some(frame => frame.type === 'subscriptions-applied'), 'subscription snapshots')
      return frames
    }
    const display = await subscribe(projection), technical = await subscribe()
    assert.equal((await host.api('POST', route + '/message', { text: 'Inspect a sample' })).status, 202)
    await until(() => started, 'first model request')
    await until(() => JSON.stringify(technical).includes('HIDDEN-ARGUMENT'), 'technical parameter stream')
    const joined = await subscribe(projection), expanded = await subscribe(projection, true)
    assert.match(JSON.stringify(expanded), /HIDDEN-ARGUMENT/)
    release()
    await until(() => display.some(frame => frame.rows?.some(row => row.message?.parts[0]?.text === complete))
      && !display.findLast(frame => frame.state)?.state.busy, 'committed Conversation answer')
    for (const frames of [display, joined]) {
      assert.doesNotMatch(JSON.stringify(frames), /HIDDEN-(ARGUMENT|RESULT|REASONING)/)
      assert.ok(frames.every(frame => !['history-append', 'message'].includes(frame.type)))
      const summaries = new Map()
      for (const frame of frames.filter(frame => frame.state)) {
        const runtime = frame.state.runtimeState
        for (const [key, value] of [['keepReasoning', runtime?.activity?.reasoning], ['keepTool', runtime?.activity?.tool], ['keepPreview', runtime?.tool?.argsPreview]]) {
          if (frame[key]) { assert.ok(summaries.has(key)); assert.equal(value, undefined) }
          else if (value) {
            assert.ok(value.length <= 200)
            assert.notEqual(value, summaries.get(key))
            summaries.set(key, value)
          } else summaries.delete(key)
        }
      }
    }
    const cold = (await host.api('GET', route + '/history/conversation?' + projection)).body
    let rows = []
    for (const frame of display) if (frame.rows) {
      const start = frame.after ? rows.findIndex(row => row.key === frame.after) + 1 : 0
      if (frame.after) assert.ok(start, `overlap ${frame.after}`)
      rows = [...rows.slice(0, start), ...frame.rows]
    }
    assert.deepEqual(rows, cold.rows)
    assert.ok(rows.some(row => row.activity?.called === 1))
    assert.ok(display.some(frame => frame.turns?.some(turn => turn.kind === 'user')))
    assert.match(JSON.stringify(technical), /HIDDEN-REASONING/)
    assert.ok(technical.some(frame => frame.message?.parts?.some(part => JSON.stringify(part.functionResponse ?? {}).includes('HIDDEN-RESULT'))))
  } finally {
    release()
    for (const socket of sockets) socket.terminate()
    await host.cleanup()
    model.close()
    model.closeAllConnections()
  }
})

// The details of a call are read from the server after it commits. The text of its draft used to be
// gone until they arrived, which took a reader in the middle of it somewhere else.
test('a reader inside the arguments of a running call stays there when it commits', async () => {
  const model = await scriptedModel(), host = await createHostFixture('conversation-handoff-details')
  const gate = () => { let open; const wait = new Promise(resolve => { open = resolve }); return { wait, open } }
  const first = gate(), second = gate(), next = gate()
  try {
    await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: model.url, apiKey: 'synthetic', models: ['wire'] } } }))
    await host.start()
    let request = 0
    const lines = name => Array.from({ length: 300 }, (_, i) => `${name}-${i + 1} text`).join('\n')
    model.prompts(async ({ event, done, text }) => {
      const call = async (id, name, args, commit) => {
        const item = { type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(args) }, split = item.arguments.length - 40
        event({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } })
        event({ type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments.slice(0, split) })
        await commit?.wait
        event({ type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments.slice(split) })
        event({ type: 'response.output_item.done', output_index: 0, item }); done([item])
      }
      request += 1
      // Writing is quick, so the next request starts before the details of the first call arrive.
      if (request === 1) await call('one', 'write', { filePath: 'one.txt', content: lines('ONE') }, first)
      else if (request === 2) { await call('step', 'exec', { command: 'echo step' }) }
      else if (request === 3) { await next.wait; await call('two', 'write', { filePath: 'two.txt', content: lines('TWO') }, second) }
      else done([await text('All written.')])
    })
    assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'details' })).status, 200)
    const page = await host.openApp()
    await page.setViewport({ width: 1280, height: 860 })
    await page.evaluate(() => window.foxwarmTest.switchToSession('details'))
    await page.waitForSelector('[data-chat-session-id="details"] .cm-content')
    await page.setRequestInterception(true)
    page.on('request', async request => { if (request.url().includes('/history/conversation/details')) await sleep(150); await request.continue().catch(() => {}) })
    assert.equal((await host.api('POST', '/api/sessions/details/message', { text: 'write two files' })).status, 202)
    await page.waitForSelector('[data-activity-toggle="top"]')
    await page.click('[data-activity-toggle="top"]')
    await page.evaluate(() => {
      window.card = file => [...document.querySelectorAll('[data-activity-details] .foxwarm-tool-card')].find(card => card.textContent.includes(file))
      window.lineTop = text => {
        const walker = document.createTreeWalker(document.querySelector('.foxwarm-chat-messages'), NodeFilter.SHOW_TEXT), range = document.createRange()
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.data.indexOf(text)
          if (at >= 0) { range.setStart(node, at); range.setEnd(node, at + text.length); return range.getBoundingClientRect().top }
        }
        return null
      }
    })
    for (const [name, commit] of [['one', first], ['two', second]]) {
      const file = `${name}.txt`, line = `${name.toUpperCase()}-90 text`
      const press = async selector => { await page.waitForFunction((file, selector) => window.card(file)?.querySelector(selector), {}, file, selector); await page.evaluate((file, selector) => window.card(file).querySelector(selector).click(), file, selector); await sleep(400) }
      await press('.foxwarm-tool-header-toggle'); await press('[data-output-gap]')
      await page.mouse.move(640, 400)
      await until(async () => {
        const distance = await page.evaluate(line => window.lineTop(line) - 350, line)
        if (Math.abs(distance) < 3) return true
        await page.mouse.wheel({ deltaY: distance }); await sleep(100)
      }, `${line} in view`)
      await sleep(300)
      await page.evaluate(line => { const watch = window.watch = { on: true, tops: [] }; const sample = () => { if (!watch.on) return; watch.tops.push(window.lineTop(line)); requestAnimationFrame(sample) }; sample() }, line)
      commit.open()
      await sleep(1500)
      const tops = await page.evaluate(() => { window.watch.on = false; return window.watch.tops })
      assert.ok(tops.every(top => top !== null && Math.abs(top - tops[0]) <= 2), `${name}: ${JSON.stringify([...new Set(tops)].slice(0, 8))}`)
      assert.ok(await page.evaluate(file => !!window.card(file).querySelector('[data-output-collapse]'), file), `${name} stays open`)
      if (name === 'one') {
        await page.evaluate(() => document.querySelector('[data-chat-scroll-button="bottom"]')?.click()); await sleep(500)
        next.open()
        await until(async () => await page.evaluate(() => { document.querySelector('[data-activity-details] > button:last-child')?.click(); return !!window.card('two.txt') }), 'the second call')
      }
    }
  } finally {
    for (const item of [first, second, next]) item.open()
    await host.cleanup()
    model.server.closeAllConnections(); model.server.close()
  }
})
