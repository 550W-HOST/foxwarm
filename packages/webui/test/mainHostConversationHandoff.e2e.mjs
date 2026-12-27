import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

// A slow display read used to remove the entire draft while the normal messages
// catch up, clamping a reader in the middle of the reply to an earlier position.
test('Conversation hands input and streamed text to history in place', async () => {
  const reply = Array.from({ length: 50 }, (_, i) => `A line to read ${i}.`).join('\n\n')
  let release
  const commit = new Promise(resolve => { release = resolve })
  const model = createServer(async (request, response) => {
    request.resume()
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
  const host = await createHostFixture('conversation-handoff')
  try {
    await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: {
      providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'synthetic', models: ['wire'],
    } } }))
    await host.start()
    const { sessionId } = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'handoff' })).body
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
    await until(() => page.evaluate(() => document.querySelector('[data-activity-toggle], [data-conversation-usage]') &&
      !!window.watch.first.reply.closest('[data-chat-message-anchor-key]')), 'the committed response and usage')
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