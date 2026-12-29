import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { createHostFixture } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

// A silent hour used to open on part of a single disclosure. Every page of older
// history changed that one counter and the reader never saw where the hour went.
async function seed(host, interval = 15000) {
  await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await host.start()
  const { body, status } = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'work' })
  assert.equal(status, 200, JSON.stringify(body))
  const { sessionId } = body
  await host.stop()
  const path = join(host.data, 'state/sessions', sessionId + '.json')
  const session = JSON.parse(await readFile(path, 'utf8'))
  const start = Date.UTC(2026, 3, 1, 14)
  const history = []
  for (let i = 0; i < 240; i++) {
    const id = `job-${i}`, at = start + i * interval
    const llmRequestTiming = { startedAt: at, completedAt: at + 5000, durationMs: 5000 }
    const executionTiming = { startedAt: at + 5000, completedAt: at + 15000, durationMs: 10000 }
    history.push({ role: 'model', parts: [{ functionCall: { id, name: 'exec', args: { command: `echo detail-${i}` } } }],
      __meta: { seq: 2 * i + 1, timestamp: at + 5000, llmRequestTiming, llmRequestId: `request-${i}`, usage: { inputTokens: 105, outputTokens: 16, cachedTokens: 75 } } })
    history.push({ role: 'tool', parts: [{ functionResponse: { name: 'exec', tool_use_id: id, executionTiming, response: { output: `log-${i}` } } }],
      __meta: { seq: 2 * i + 2, timestamp: at + 15000 } })
  }
  session.history = history
  session.meta.messageCount = history.length
  session.nextMessageSeq = history.length + 1
  await writeFile(path, JSON.stringify(session))
  await host.start()
  return sessionId
}

test('reading a long disclosure keeps the visible card while recycling distant batches in both directions', async () => {
  const host = await createHostFixture('conversation-detail-window')
  try {
    const id = await seed(host, 1000)
    const page = await host.openApp()
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    await page.waitForSelector(toggle)
    await page.$eval(toggle, button => button.click())
    const cards = `${details} .foxwarm-tool-card`
    const count = expected => page.waitForFunction((selector, n) => document.querySelectorAll(selector).length === n, {}, cards, expected)
    const later = () => page.$eval(`${details} > button:last-child`, button => button.click())
    await count(20)
    await later(); await count(40)
    await later(); await count(60)
    const read = async index => {
      const { x, y, deltaY } = await page.evaluate((selector, index) => {
        window.reading = document.querySelectorAll(selector)[index]
        const box = window.reading.closest('.foxwarm-chat-messages').getBoundingClientRect()
        const y = box.top + box.height / 2
        return { x: box.left + box.width / 2, y, deltaY: window.reading.getBoundingClientRect().top - y }
      }, cards, index)
      await page.mouse.move(x, y)
      await page.mouse.wheel({ deltaY })
      await page.waitForFunction(y => Math.abs(window.reading.getBoundingClientRect().top - y) < 2, {}, y)
    }
    const top = () => page.evaluate(() => window.reading.isConnected && window.reading.getBoundingClientRect().top)
    await page.waitForFunction(() => !document.querySelector('[data-timeline-activity]').style.height)
    await read(48)
    const before = await top()
    await later()
    await page.waitForSelector(`${details} > button:first-child`)
    await count(60)
    assert.ok(Math.abs(before - await top()) <= 2)
    await read(10)
    const previous = await top()
    await page.$eval(`${details} > button:first-child`, button => button.click())
    await page.waitForSelector(`${details} > button:first-child`, { hidden: true })
    await count(60)
    assert.ok(Math.abs(previous - await top()) <= 2)
    assert.ok(await page.$(`${details} [data-detail-seq="1"]`))
  } finally { await host.cleanup() }
})

const row = '[data-timeline-activity]'
const toggle = '[data-activity-toggle="top"]'
const details = '[data-activity-details]'

// Compare the same real Session against the independent minimap used by Detailed and Grouped.
async function contextFromTechnicalView({ messages, persistentMemorySnapshot }) {
  const result = await build({ entryPoints: [new URL('../src/components/contextScrollbarModel.ts', import.meta.url).pathname],
    bundle: true, platform: 'node', format: 'esm', write: false })
  const model = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
  const memory = persistentMemorySnapshot?.trim() ? { role: 'tool', parts: [{ text: persistentMemorySnapshot }], __meta: { synthetic: 'persistentMemorySnapshot' } } : null
  return {
    weights: model.getContextScrollbarLegendStats(model.buildContextScrollbarSegments(messages, memory)).map(stat => [stat.category, stat.estimatedTokens]),
    usedTokens: model.getContextScrollbarContextUsage(messages, 1000000)?.usedTokens,
  }
}
const scroller = '.foxwarm-chat-messages'

test('a silent hour opens on six complete activities and reads technical pages only while open', async () => {
  const host = await createHostFixture('conversation-pages')
  try {
    const id = await seed(host)
    const path = `/api/sessions/${encodeURIComponent(id)}/history/conversation`
    const response = await host.api('GET', path + '?tail=1')
    assert.equal(response.status, 200)
    assert.equal(response.body.hasEarlier, false)
    assert.doesNotMatch(JSON.stringify(response.body), /echo detail-|log-\d+/)
    assert.deepEqual(response.body.rows.map(row => row.activity.called), [40, 40, 40, 40, 40, 40])
    const summary = response.body.tail.context
    const { body: active } = await host.api('GET', path.slice(0, -'/conversation'.length))
    const expected = await contextFromTechnicalView(active)
    assert.deepEqual(summary.legendStats.map(stat => [stat.category, stat.estimatedTokens]), expected.weights)
    assert.equal(summary.usedTokens, expected.usedTokens)
    const recording = await host.api('GET', path + '?asr=1')
    assert.deepEqual(recording.body, { messages: [] }, 'ASR never uses a tool payload as dictation context')
    const debugFile = await host.api('GET', path.slice(0, -'/history/conversation'.length) + '/debug-file')
    assert.equal(debugFile.body.payload.history.length, 480)
    assert.equal(debugFile.body.payload.history[0].parts[0].functionCall.args.command, 'echo detail-0')
    const page = await host.openApp()
    const shots = process.env.CONVERSATION_SCREENSHOTS
    const shot = async name => {
      if (!shots) return
      await mkdir(shots, { recursive: true })
      await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false })
    }
    await page.emulateTimezone('UTC')
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(() => {
      localStorage.setItem('foxwarm_timeline_view_v1', 'conversation')
      localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
    })
    await page.reload({ waitUntil: 'networkidle0' })
    const requests = [], errors = [], opening = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setRequestInterception(true)
    let held
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname.startsWith(path.slice(0, -'/conversation'.length)) || url.pathname.includes('/context-blocks/')) opening.push(url)
      if (url.pathname !== path + '/details') { void request.continue(); return }
      requests.push(request.url())
      if (requests.length <= 2) held = request
      else void request.continue()
    })
    await page.evaluate(sessionId => window.foxwarmTest.switchToSession(sessionId), id)
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 6, {}, row)
    assert.deepEqual(await page.$$eval(`${row} time`, clocks => clocks.map(clock => clock.textContent)), ['14:00', '14:10', '14:20', '14:30', '14:40', '14:50'])
    assert.equal(await page.$('[data-continuous-history] button'), null)
    assert.equal(requests.length, 0)
    assert.equal(opening.filter(url => url.pathname === path && url.searchParams.has('tail')).length, 1)
    assert.ok(opening.every(url => url.pathname === path || url.pathname.endsWith('/turns')), opening.join('\n'))
    await shot('conversation-desktop')
    const third = (await page.$$(row))[2]
    const click = async () => third.$eval(toggle, button => button.click())
    await click()
    await page.waitForSelector(`${details} [aria-busy=true]`)
    if (shots) {
      await page.waitForFunction(element => {
        const animation = element.getAnimations().find(item => item.transitionProperty === 'height')
        if (!animation) return false
        animation.pause()
        animation.currentTime = animation.effect.getTiming().duration / 2
        return true
      }, {}, third)
      assert.equal(await third.evaluate(element => getComputedStyle(element).overflowClipMargin), '0px')
      await shot('conversation-opening')
      await third.evaluate(element => element.getAnimations().forEach(animation => animation.play()))
    }
    await page.waitForFunction(element => !element.style.height, {}, third)
    await shot('conversation-loading')
    await held.respond({ status: 503, body: '{}' })
    await page.waitForSelector(`${details} [role=alert] button`)
    await page.$eval(`${details} [role=alert] button`, button => button.click())
    await page.waitForSelector(`${details} [aria-busy=true]`)
    await click()
    await page.waitForSelector(details, { hidden: true })
    await held.continue().catch(() => {})
    await click()
    await page.waitForFunction(selector => document.querySelectorAll(selector + ' .foxwarm-tool-card').length === 20, {}, details)
    await page.waitForFunction(element => !element.style.height, {}, third)
    assert.ok(await third.evaluate((element, selector) => element.getBoundingClientRect().top >= document.querySelector(selector).getBoundingClientRect().top - 1, scroller))
    await page.$eval(`${details} > button:last-child`, button => button.click())
    await page.waitForFunction(selector => document.querySelectorAll(selector + ' .foxwarm-tool-card').length === 40, {}, details)
    assert.ok(requests.at(-1).includes('after='))
    await click()
    await page.waitForSelector(details, { hidden: true })
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 6, {}, row)
    await page.waitForFunction(selector => [...document.querySelectorAll(selector)].every(element => !element.style.height), {}, row)
    await waitForWebUiReady(page)
    const controls = await page.$$eval('[data-conversation-statistics]', rows => rows.map(row => {
      const [summary, usage] = [...row.children].map(button => button.getBoundingClientRect())
      return [summary.height, usage.height, usage.top - summary.top]
    }))
    assert.equal(controls.length, 6)
    assert.ok(controls.every(([left, right, delta]) => left >= 44 && right >= 44 && Math.abs(delta) < 1), JSON.stringify(controls))
    await shot('conversation-phone')
    assert.deepEqual(errors, [])
  } finally { await host.cleanup() }
})
