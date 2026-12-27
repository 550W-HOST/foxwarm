import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
    await page.setRequestInterception(true)
    page.on('request', async request => {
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
    model.prompts(async ({ text, done }) => done([await text('RUNNING-REPLY ' + 'words of it. '.repeat(40), 24, 90)]))
    await bottom()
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
  } finally {
    await host.cleanup()
    model.server.close()
    model.server.closeAllConnections()
  }
})