// The Session panel and the conversation beside it, on a real Main with a long Session and a
// streaming provider: opening, closing and resizing the panel, and a pane crossing the docking
// width, never move the text being read in any painted frame, and a reader following the latest
// row stays there while a reply streams. Then what a panel shows when its tab comes back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

const paragraph = index => Array.from({ length: 14 }, (_, part) => `Paragraph ${part + 1} of answer ${index}: ${'the harbour ledger lists every tide, crossing and repair in the order it happened, '.repeat(3)}and the clerk signs it.`).join('\n\n')

/** Replies at once, except to STREAM (a paragraph every 40 ms until `finish()`) and STREAM ONE (one paragraph that keeps growing). */
function mockProvider() {
  let sequence = 0, finished = false
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const streaming = raw.lastIndexOf('STREAM') > raw.lastIndexOf('TURN')
    const one = raw.lastIndexOf('STREAM ONE') === raw.lastIndexOf('STREAM')
    const id = `reading-${++sequence}`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = value => response.write('data: ' + JSON.stringify(value) + '\n\n')
    let text = paragraph(sequence)
    if (streaming) {
      event({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: `m-${id}`, role: 'assistant', content: [] } })
      text = ''
      for (let line = 0; !finished && !response.destroyed; line++) {
        const delta = one ? `(mark-${line}) another crossing is entered into the ledger while the reader looks elsewhere, `
          : `Line ${line}: another crossing is entered into the ledger while the reader looks elsewhere.\n\n`
        text += delta
        event({ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: `m-${id}`, delta })
        await sleep(40)
      }
    }
    event({ type: 'response.completed', response: { id, output: [{ type: 'message', id: `m-${id}`, role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 40, output_tokens: 4 } } })
    response.end()
  })
  return {
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    finish() { finished = true },
    async stop() { finished = true; server.closeAllConnections(); await new Promise(done => server.close(done)) },
  }
}

const toggle = '[data-chat-session-id="long"] [data-session-panel-toggle]'
const frame = '[data-session-panel-frame]'
const settled = 500

/** Runs `act` while recording, once per painted frame, where the text being read is. */
async function watch(page, act) {
  await page.evaluate(() => {
    const container = document.querySelector('[data-chat-session-id="long"] .foxwarm-chat-messages')
    const top = container.getBoundingClientRect().top
    // The first character of the first line fully in view.
    const text = () => {
      const box = container.getBoundingClientRect()
      for (let y = top + 4; y < box.bottom; y += 4) {
        const caret = document.caretRangeFromPoint(box.left + 60, y)
        if (caret?.startContainer.nodeType !== Node.TEXT_NODE || !caret.startContainer.parentElement.closest('[data-chat-timeline="committed"]')) continue
        const range = document.createRange()
        range.setStart(caret.startContainer, caret.startOffset)
        range.setEnd(caret.startContainer, Math.min(caret.startOffset + 1, caret.startContainer.length))
        if (range.getClientRects()[0]?.top >= top) return range
      }
      return null
    }
    const range = text()
    window.__watch = { running: true, frames: [] }
    const sample = () => {
      const line = range?.startContainer.isConnected ? range.getClientRects()[0] : null
      window.__watch.frames.push({
        offset: line ? line.top - container.getBoundingClientRect().top : null,
        gap: container.scrollHeight - container.clientHeight - container.scrollTop,
        width: container.clientWidth, height: container.scrollHeight,
      })
      if (window.__watch.running) requestAnimationFrame(sample)
    }
    sample()
  })
  await act()
  await sleep(settled)
  return page.evaluate(() => { window.__watch.running = false; return window.__watch.frames })
}

const spread = values => Math.max(...values) - Math.min(...values)

test('opening, closing and resizing the Session panel keeps the reading position', { timeout: 180_000 }, async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('session-panel-reading')
  const api = async (method, path, body) => { const result = await fixture.api(method, path, body); assert.ok(result.status < 300, `${path}: ${JSON.stringify(result.body)}`); return result.body }
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-reading-provider\n    models: [wire]\n`)
    await fixture.start()
    for (const id of ['long', 'other']) await api('POST', '/api/sessions', { agentId: 'main', sessionId: id })
    for (let index = 1; index <= 30; index++) {
      await api('POST', '/api/sessions/long/message', { text: `TURN ${index} Read the ledger.` })
      await until(async () => { const { messages, session } = await api('GET', '/api/sessions/long/history'); return !session?.busy && messages.filter(row => row.role === 'model').length >= index }, `turn ${index}`, 20_000)
    }
    const page = await fixture.openApp()
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(() => window.foxwarmTest.switchToSession('long'))
    await page.waitForFunction(() => document.querySelectorAll('[data-chat-session-id="long"] [data-chat-message-anchor-key]').length > 5)
    await sleep(1000)
    const chrome = 1440 - await page.$eval('.foxwarm-chat-root[data-chat-session-id="long"]', element => Math.round(element.getBoundingClientRect().width))
    const paneWidth = width => page.setViewport({ width: width + chrome, height: 900 })
    const drag = async dx => {
      const from = await page.$eval('[data-session-panel-resize]', element => { const box = element.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + 300 } })
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      for (let step = 1; step <= 12; step++) { await page.mouse.move(from.x + dx * step / 12, from.y); await sleep(20) }
      await page.mouse.up()
    }
    const steps = [
      ['open', () => page.click(toggle)],
      ['widen', () => drag(-120)],
      ['narrow', () => drag(160)],
      // 1100 px: docked, the conversation is in the narrow width band; closed, in the wide one.
      ['pane 1100', () => paneWidth(1100)],
      ['close across the width band', () => page.click(toggle)],
      ['open across the width band', () => page.click(toggle)],
      ['pane below the docking width', () => paneWidth(900)],
      ['float', () => page.click(toggle)],
      ['pane above the docking width', () => paneWidth(1000)],
      ['close', () => page.click(toggle)],
    ]
    const wheel = async delta => {
      const box = await page.$eval('[data-chat-session-id="long"] .foxwarm-chat-messages', element => { const rect = element.getBoundingClientRect(); return { x: rect.left + 200, y: rect.top + 200 } })
      await page.mouse.move(box.x, box.y)
      await page.mouse.wheel({ deltaY: delta })
      await sleep(settled)
    }
    const reset = async () => { await paneWidth(1440 - chrome); await sleep(settled) }
    const detached = async label => {
      for (const [name, act] of steps) {
        const frames = await watch(page, act)
        const offsets = frames.map(entry => entry.offset)
        assert.ok(offsets.every(value => value !== null), `${label}, ${name}: the text stays mounted`)
        assert.ok(spread(offsets) <= 1.5, `${label}, ${name}: the text moved ${spread(offsets)} px (${offsets.map(Math.round).join(' ')})`)
        assert.ok(frames.at(-1).gap > 100, `${label}, ${name}: still detached`)
      }
    }
    const following = async label => {
      for (const [name, act] of steps) {
        const frames = await watch(page, act)
        const gaps = frames.map(entry => entry.gap)
        assert.ok(Math.max(...gaps) <= 1.5, `${label}, ${name}: left the latest row by ${Math.max(...gaps)} px (${gaps.map(Math.round).join(' ')})`)
      }
    }

    // The conversation's width really changes, so a kept position isn't an unchanged layout.
    const widths = (await watch(page, () => page.click(toggle))).map(entry => entry.width)
    assert.ok(spread(widths) > 250, widths.join(' '))
    await page.click(toggle)
    await page.waitForFunction(selector => !document.querySelector(selector), {}, frame)

    await following('at rest')
    await reset()
    await wheel(-2600)
    // Mid-answer: the text above the reader in the same message wraps again at another width.
    const paragraphAtTop = () => page.$eval('[data-chat-session-id="long"] .foxwarm-chat-messages', container => {
      const top = container.getBoundingClientRect().top
      const shown = [...container.querySelectorAll('[data-chat-timeline="committed"] p')].find(element => element.getBoundingClientRect().bottom > top + 30)
      return Number(/^Paragraph (\d+) /.exec(shown?.textContent)?.[1] ?? 0)
    })
    for (let tries = 0; ![7, 8, 9].includes(await paragraphAtTop()); tries++) { assert.ok(tries < 20, 'a place mid-answer'); await wheel(-120) }
    await detached('reading up')
    await reset()

    // While a reply streams.
    await api('POST', '/api/sessions/long/message', { text: 'STREAM the ledger.' })
    await page.waitForFunction(() => document.querySelector('[data-chat-session-id="long"]').textContent.includes('Line 5:'), { timeout: 20_000 })
    await detached('reading up while a reply streams')
    await reset()
    await page.click('[data-chat-scroll-button="bottom"]')
    await sleep(1000)
    const before = await page.$eval('[data-chat-session-id="long"] .foxwarm-chat-messages', element => element.scrollHeight)
    await following('following a streaming reply')
    await reset()
    assert.ok(await page.$eval('[data-chat-session-id="long"] .foxwarm-chat-messages', element => element.scrollHeight) > before, 'the reply kept growing')
    provider.finish()
    assert.deepEqual(errors, [])
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

test('resizing the Session panel keeps the place inside a paragraph that is still streaming', { timeout: 90_000 }, async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('session-panel-growing')
  const api = async (method, path, body) => { const result = await fixture.api(method, path, body); assert.ok(result.status < 300, `${path}: ${JSON.stringify(result.body)}`); return result.body }
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-reading-provider\n    models: [wire]\n`)
    await fixture.start()
    await api('POST', '/api/sessions', { agentId: 'main', sessionId: 'long' })
    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(() => window.foxwarmTest.switchToSession('long'))
    await page.waitForSelector(toggle)
    await api('POST', '/api/sessions/long/message', { text: 'STREAM ONE paragraph.' })
    const messages = '[data-chat-session-id="long"] .foxwarm-chat-messages'
    await page.waitForFunction(selector => { const element = document.querySelector(selector); return element.scrollHeight > element.clientHeight * 2.5 }, { timeout: 40_000 }, messages)
    const box = await page.$eval(messages, element => { const rect = element.getBoundingClientRect(); return { x: rect.left + 200, y: rect.top + 200 } })
    await page.mouse.move(box.x, box.y)
    await page.mouse.wheel({ deltaY: -700 })
    await sleep(settled)
    // Follows one numbered mark by its text, whatever node holds it.
    const mark = await page.$eval(messages, container => {
      const place = window.__place = name => {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
        for (let node; (node = walker.nextNode());) {
          const at = node.data.indexOf(name)
          if (at < 0) continue
          const range = document.createRange()
          range.setStart(node, at); range.setEnd(node, at + 1)
          return { top: range.getClientRects()[0].top - container.getBoundingClientRect().top, before: at, length: node.length }
        }
        return null
      }
      const view = container.getBoundingClientRect()
      for (let index = 0; ; index++) {
        const found = place(`(mark-${index})`)
        if (!found) return null
        if (found.top >= 0 && found.top < view.height) return { name: `(mark-${index})`, ...found }
      }
    })
    assert.ok(mark?.before > 1000, `mid-paragraph: ${JSON.stringify(mark)}`)
    const follow = async act => {
      await page.evaluate(name => {
        window.__watch = { running: true, frames: [] }
        const sample = () => { window.__watch.frames.push(window.__place(name)); if (window.__watch.running) requestAnimationFrame(sample) }
        sample()
      }, mark.name)
      await act()
      await sleep(settled)
      return page.evaluate(() => { window.__watch.running = false; return window.__watch.frames })
    }
    // Slow steps let each resize settle before the next; quick ones don't, while the text grows.
    const drag = async (dx, steps, pause) => {
      const from = await page.$eval('[data-session-panel-resize]', element => { const box = element.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + 300 } })
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      for (let step = 1; step <= steps; step++) { await page.mouse.move(from.x + dx * step / steps, from.y); await sleep(pause) }
      await page.mouse.up()
    }
    for (const [name, act] of [['open', () => page.click(toggle)], ['widen slowly', () => drag(-120, 20, 50)], ['narrow slowly', () => drag(160, 20, 50)],
      ['widen quickly', () => drag(-120, 120, 8)], ['narrow quickly', () => drag(160, 120, 8)], ['close', () => page.click(toggle)]]) {
      const frames = await follow(act)
      assert.ok(frames.at(-1).length > frames[0].length, `${name}: the same paragraph kept growing`)
      const tops = frames.map(entry => entry.top)
      // The mark is on the line held, at another character, so it can wrap to the next one.
      assert.ok(spread(tops) <= 30, `${name}: the mark moved ${Math.round(spread(tops))} px (${tops.map(Math.round).join(' ')})`)
    }
    provider.finish()
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})

test('a Session panel comes back with the lists and scroll position it had, then reads again', { timeout: 90_000 }, async () => {
  const fixture = await createHostFixture('session-panel-memory')
  const api = async (method, path, body) => { const result = await fixture.api(method, path, body); assert.ok(result.status < 300, `${path}: ${JSON.stringify(result.body)}`); return result.body }
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-reading-provider\n    models: [wire]\n')
    await fixture.start()
    for (const id of ['long', 'other']) await api('POST', '/api/sessions', { agentId: 'main', sessionId: id })
    for (let index = 0; index < 8; index++) await api('POST', '/api/sessions', { agentId: 'main', sessionId: `child-${index}`, parentSessionId: 'long' })
    const task = async title => { const created = await api('POST', '/api/tasks', { title }); await api('POST', `/api/tasks/${created.task.id}/assign`, { ownerSessionId: 'long' }) }
    for (let index = 0; index < 12; index++) await task(`Task ${index}`)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 520 })
    const open = async id => { await page.evaluate(id => window.foxwarmTest.switchToSession(id), id); await page.waitForSelector(`[data-chat-session-id="${id}"]`) }
    await open('long')
    await page.waitForSelector(toggle)
    await page.click(toggle)
    await page.waitForSelector('[data-session-panel-finished]')
    await page.click('[data-session-panel-finished]')
    const counts = () => page.evaluate(() => ['child', 'task'].map(kind => document.querySelectorAll(`[data-session-panel="long"] [data-session-panel-${kind}]`).length))
    for (const more of ['children-finished', 'tasks']) { await page.waitForSelector(`[data-session-panel-more="${more}"]`); await page.$eval(`[data-session-panel-more="${more}"]`, button => button.click()) }
    await until(async () => (await counts()).join() === '8,12', 'every child and Task listed')
    const scroll = () => page.$eval('[data-session-panel="long"] [data-session-panel-body]', element => Math.round(element.scrollTop))
    await page.$eval('[data-session-panel="long"] [data-session-panel-body]', element => { element.scrollTop = 260 })
    await sleep(200)
    assert.equal(await scroll(), 260)
    await open('other')
    await page.waitForSelector('[data-session-panel="other"]')
    await task('Task added meanwhile')

    // Its reads are held, so what shows is what the page kept.
    const held = []
    let hold = true
    await page.setRequestInterception(true)
    page.on('request', request => { if (hold && request.method() === 'GET' && /\/(subtree|files|tasks)(\?|$)/.test(request.url())) held.push(request); else void request.continue() })
    await open('long')
    await page.waitForSelector('[data-session-panel="long"]')
    await sleep(300)
    assert.deepEqual([await counts(), await scroll()], [[8, 12], 260])
    assert.ok(held.length > 0, 'it reads again')
    hold = false
    for (const request of held) void request.continue()
    await until(async () => (await counts())[1] === 13, 'the new Task')
    assert.equal(await scroll(), 260)
  } catch (error) {
    await fixture.retainDiagnostics?.()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
