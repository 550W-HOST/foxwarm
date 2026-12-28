// Original App with an owned normal Main: the context usage label and legend measure a native
// Session against its automatic compaction threshold. Without an override the threshold
// follows the model's context window; switching the model or changing the threshold updates
// the label from Session state without a reload.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes the open legend in English and Chinese.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { shot } from './screenshots.mjs'

const options = { env: {} }
const host = await createHostFixture('context-threshold', options)
options.cwd = host.root
const requests = [], errors = []
const event = (response, value) => response.write('data: ' + JSON.stringify(value) + '\n\n')
// Every turn reports 51,000 input tokens: 30% of the wide model's threshold, 60% of the narrow one's.
const peer = createServer(async (request, response) => {
  try {
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    const item = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done' }] }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    event(response, { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
    event(response, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Done' })
    event(response, { type: 'response.output_item.done', output_index: 0, item })
    event(response, { type: 'response.completed', response: { id: 'threshold-' + requests.length, status: 'completed', output: [item], usage: { input_tokens: 51000, output_tokens: 0 } } })
    response.end()
  } catch (error) { errors.push(error.stack); response.destroy() }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
const viewer = 'synthetic-threshold-viewer'
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} }, access: { identities: { viewer: { token: viewer, surfaces: { webui: { sessions: ['threshold'] } } } } } }))
await writeFile(host.modelPath, JSON.stringify({ default: 'local/wide', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${peer.address().port}`, models: [{ id: 'wide', contextLimit: 200000 }, { id: 'narrow', contextLimit: 100000 }], asyncCompact: false } } }))
await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')
try {
  await host.start()
  const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'threshold' })
  assert.equal(created.status, 200)
  const id = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(id)
  const state = async () => (await host.api('GET', route + '/history')).body.session
  assert.equal((await state()).effectiveCompactThresholdTokens, 170000)

  const page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1250, height: 820 })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  const chat = `[data-chat-session-id="${id}"]`
  const button = `${chat} .foxwarm-context-scrollbar-info-button`
  await page.waitForSelector(`${chat} form`)
  await page.evaluate(() => window.foxwarmTest.sendMessage('Measure the context.'))
  await until(async () => requests.length === 1 && !(await state()).busy, 'the first turn', 20000)
  const label = expected => page.waitForFunction((selector, expected) => document.querySelector(selector)?.textContent === expected, { timeout: 15000 }, button, expected)
  const legend = async () => page.$eval(`${chat} .foxwarm-context-scrollbar-tooltip`, el => ({
    summary: el.querySelector('.foxwarm-context-scrollbar-usage-summary')?.textContent,
    note: el.querySelector('[data-context-compaction-note]')?.textContent,
    free: [...el.querySelectorAll('.foxwarm-context-scrollbar-legend-row')].at(-1)?.textContent,
  }))

  // Model-derived threshold: 85% of the wide model's 200K window.
  await label('30%')
  assert.equal(await page.$eval(button, el => el.getAttribute('aria-label')), 'Context usage 30%, show details')
  const wide = await legend()
  assert.equal(wide.summary, '51K of 170K used')
  assert.equal(wide.note, 'Auto-compacts at 100% · 200K context window')
  assert.match(wide.free, /^left before compaction119K \(70%\)$/)
  await page.focus(button)
  await page.waitForSelector(`${chat} .foxwarm-context-scrollbar-tooltip`, { visible: true })
  // The legend stays above the composer.
  assert.ok(await page.evaluate(chat => {
    const legend = document.querySelector(`${chat} .foxwarm-context-scrollbar-tooltip`).getBoundingClientRect()
    return legend.top >= 0 && legend.bottom <= document.querySelector(`${chat} .foxwarm-chat-composer-inner`).getBoundingClientRect().top
  }, chat))
  await legendShot('Context usage measured against the automatic compaction threshold')

  // A pane too low for the legend above the composer still shows all of it.
  const paneHeight = () => page.$eval(`${chat} .foxwarm-chat-messages`, el => el.clientHeight)
  const around = 820 - await paneHeight(), editor = `${chat} .cm-content`
  for (const [height, lines] of [[300, 0], [420, 18]]) {
    await page.setViewport({ width: 1250, height: height + around })
    if (lines) { await page.click(editor); await page.keyboard.sendCharacter(Array.from({ length: lines }, (_, i) => `Line ${i + 1}`).join('\n')) }
    await page.focus(button)
    await page.waitForSelector(`${chat} .foxwarm-context-scrollbar-tooltip`, { visible: true })
    await page.waitForFunction((chat, height) => Math.abs(document.querySelector(`${chat} .foxwarm-chat-messages`).clientHeight - height) <= 1, {}, chat, height)
    const legendBox = await page.evaluate(chat => {
      const legend = document.querySelector(`${chat} .foxwarm-context-scrollbar-tooltip`), box = legend.getBoundingClientRect(), pane = document.querySelector(`${chat} .foxwarm-chat-messages`).getBoundingClientRect()
      return { inside: box.top >= pane.top && box.bottom <= pane.bottom, whole: legend.scrollHeight <= legend.clientHeight, memory: !!legend.querySelector('.foxwarm-memory-size'), summary: !!legend.querySelector('.foxwarm-context-scrollbar-usage-summary') }
    }, chat)
    assert.deepEqual(legendBox, { inside: true, whole: true, memory: true, summary: true }, `${height}px with ${lines} lines`)
    await legendShot(`Context usage in a ${height}px pane`, `-${height}`)
  }
  await page.click(editor); await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace')
  await page.setViewport({ width: 1250, height: 820 })

  // Switching the model moves the derived threshold; Session state carries it to the open Chat.
  assert.equal((await host.api('POST', route + '/model', { model: 'local/narrow' })).status, 200)
  assert.equal((await state()).effectiveCompactThresholdTokens, 85000)
  await label('60%')
  assert.equal((await legend()).note, 'Auto-compacts at 100% · 100K context window')

  // A Session override replaces the derived threshold until it is cleared.
  await page.evaluate(() => window.foxwarmTest.sendMessage('/session compact-threshold 102k'))
  await until(async () => (await state()).effectiveCompactThresholdTokens === 102000, 'the threshold override')
  await label('50%')
  assert.match((await legend()).summary, /^51(\.\d)?K of 102K used$/)
  await page.evaluate(() => window.foxwarmTest.sendMessage('/session compact-threshold clear'))
  await until(async () => (await state()).effectiveCompactThresholdTokens === 85000, 'the cleared override')
  await label('60%')

  // Saving a new window for the current model in Models beside the Chat moves the derived
  // threshold; the open Chat reads it again when its model options refresh.
  // Wide enough for the Chat beside Models to keep its overview column.
  await page.setViewport({ width: 1920, height: 900 })
  await page.evaluate(() => { location.hash = 'setup' })
  await chooseManagementSection(page, 'models')
  await page.click('[data-management-open-beside]')
  await page.waitForSelector('[data-management-center="detached"]', { visible: true })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`${chat} form`, { visible: true })
  await label('60%')
  await page.$eval(chat, el => { el.dataset.testMounted = 'kept' })
  await page.waitForSelector('[data-model-row="local/narrow"]', { visible: true })
  await page.click('[data-model-row="local/narrow"]')
  await page.waitForSelector('[data-sheet-row="contextLimit"] [data-sheet-edit="contextLimit"]', { visible: true })
  await page.click('[data-sheet-row="contextLimit"] [data-sheet-edit="contextLimit"]')
  const windowInput = '[data-sheet-row="contextLimit"] input'
  await page.$eval(windowInput, el => el.select())
  await page.type(windowInput, '120000')
  await page.keyboard.press('Enter')
  await page.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Save models').click())
  await page.waitForFunction(() => document.querySelector('[data-save-feedback="models"]')?.textContent.includes('Models saved'))
  assert.match(await readFile(host.modelPath, 'utf8'), /120000/)
  await label('50%')
  assert.equal(await page.$eval(chat, el => el.dataset.testMounted), 'kept')
  const saved = await legend()
  assert.match(saved.summary, /^51(\.\d)?K of 102K used$/)
  assert.equal(saved.note, 'Auto-compacts at 100% · 120K context window')

  // A scoped viewer receives the threshold with the rest of the Session's model state.
  const scoped = await fetch(host.origin + route + '/history', { headers: { authorization: 'Bearer ' + viewer } })
  assert.equal(scoped.status, 200)
  assert.equal((await scoped.json()).session.effectiveCompactThresholdTokens, 102000)
  const display = await fetch(host.origin + route + '/history/conversation?tail=1', { headers: { authorization: 'Bearer ' + viewer } })
  assert.equal(display.status, 200)
  const { tail } = await display.json()
  assert.equal(tail.session.effectiveCompactThresholdTokens, 102000)
  assert.equal(tail.memorySize, undefined)
  assert.equal(tail.persistentMemorySnapshot, undefined)
  assert.equal(tail.context.legendStats.find(item => item.category === 'snapshot').estimatedTokens, 0)
  assert.ok(tail.context.usedTokens >= 51000 && tail.context.usedTokens < 52000)

  if (process.env.FOXWARM_SCREENSHOT_DIR) {
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForFunction(() => !!window.foxwarmTest)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    await label('50%')
    assert.equal((await legend()).note, '达到 100% 时自动压缩 · 上下文窗口 120K')
    await page.focus(button)
    await page.waitForSelector(`${chat} .foxwarm-context-scrollbar-tooltip`, { visible: true })
    await legendShot('上下文用量以自动压缩阈值为上限')
  }
  assert.deepEqual(errors, [])
  await host.stop()
  console.log(JSON.stringify({ qualified: 'Context usage follows the effective compaction threshold', requests: requests.length }))

  async function legendShot(caption, suffix = '') {
    const box = async selector => (await page.$(selector)).boundingBox()
    const tip = await box(`${chat} .foxwarm-context-scrollbar-tooltip`), info = await box(button)
    const x = Math.max(0, Math.min(tip.x, info.x) - 16), y = Math.max(0, tip.y - 16)
    await shot(page, { journey: 'J07', step: 'compaction-recall', caption, name: 'context-threshold-legend-' + await page.evaluate(() => document.documentElement.lang || 'en') + suffix, clip: { x, y, width: Math.max(tip.x + tip.width, info.x + info.width) + 16 - x, height: info.y + info.height + 16 - y } })
  }
} catch (error) { console.error(host.output); await host.retainDiagnostics(); throw error }
finally { await host.cleanup(); peer.closeAllConnections(); await new Promise(done => peer.close(done)) }
