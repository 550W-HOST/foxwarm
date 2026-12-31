// Original App with an owned normal Main: a request that failed waits a long retry delay, and
// Retry now beside `Retrying in` starts the next attempt at once, exactly once.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light and dark screenshots of the status row there.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const options = { env: {} }
const host = await createHostFixture('retry-now', options)
options.cwd = host.root
const requests = [], errors = []
const event = (response, value) => response.write('data: ' + JSON.stringify(value) + '\n\n')
const peer = createServer(async (request, response) => {
  try {
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    if (requests.length === 1 || JSON.stringify(requests.at(-1).input).includes('Check invoices')) {
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'synthetic overload' } }))
      return
    }
    const item = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Recovered' }] }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    event(response, { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
    event(response, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Recovered' })
    event(response, { type: 'response.output_item.done', output_index: 0, item })
    event(response, { type: 'response.completed', response: { id: 'retry-now', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1 } } })
    response.end()
  } catch (error) { errors.push(error.stack); response.destroy() }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
// Ten minutes: without Retry now the second attempt can't happen within the test.
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${peer.address().port}`, models: ['wire'], contextLimit: 100000, asyncCompact: false, retryIntervalsMs: [600000] } } }))
await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')
const shots = screenshotDir(import.meta.url)
try {
  await host.start()
  const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'retry-now' })
  assert.equal(created.status, 200)
  const id = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(id)
  const page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1100, height: 760 })
  const loaded = page.waitForResponse(response => response.url().includes(route + '/history'))
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await loaded
  await page.waitForSelector('[aria-label="Open session options"]')
  await page.evaluate(() => window.foxwarmTest.sendMessage('hello'))
  await until(() => requests.length === 1, 'the first attempt', 10000)

  // The failed attempt waits: the status counts down with Retry now to its right.
  await page.waitForSelector('[data-retry-now]:not([disabled])', { timeout: 20000 })
  const status = await page.$eval('[data-runtime-presentation="retry"]', node => node.textContent)
  assert.match(status, /Retrying in \d+s · 2\/6/)
  assert.equal(requests.length, 1)
  if (shots) {
    await mkdir(shots, { recursive: true })
    for (const mode of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: mode }])
      await new Promise(done => setTimeout(done, 300))
      const row = await (await page.$('[data-processing-status-slot]')).boundingBox()
      await page.screenshot({ path: join(shots, `retry-now-${mode}.png`), clip: { x: Math.max(0, row.x - 24), y: Math.max(0, row.y - 120), width: Math.min(760, row.width + 48), height: row.height + 144 } })
    }
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])
  }

  const waitId = (await host.api('GET', route + '/history')).body.session.runtimeState.retry.waitId
  assert.ok(waitId)
  const answer = page.waitForResponse(response => response.url().endsWith(route + '/retry-now'))
  await page.click('[data-retry-now]')
  const result = await answer
  assert.equal(result.status(), 200)
  assert.deepEqual(JSON.parse(result.request().postData()), { waitId })
  assert.deepEqual(await result.json(), { retried: true })
  await until(() => requests.length === 2, 'the second attempt', 10000)
  await until(async () => !(await host.api('GET', route + '/history')).body.session.busy, 'the recovered turn', 10000)
  await page.waitForFunction(() => !document.querySelector('[data-retry-now]'))
  const history = (await host.api('GET', route + '/history')).body.messages
  assert.ok(history.some(row => row.role === 'model' && row.parts?.some(part => part.text === 'Recovered')))
  // The wait already ended: a late request for it is a harmless no-op and starts nothing.
  assert.deepEqual((await host.api('POST', route + '/retry-now', { waitId })).body, { retried: false })
  assert.equal(requests.length, 2)
  // The immutable first notice survives a recovered retry and a terminal retry sequence.
  await host.save({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${peer.address().port}`, models: ['wire'], contextLimit: 100000, asyncCompact: false, retryIntervalsMs: [100] } } })
  const failed = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'invoices' })).body.sessionId
  const failedRoute = '/api/sessions/' + encodeURIComponent(failed)
  await host.api('POST', failedRoute + '/message', { text: 'Check invoices' })
  await until(async () => (await host.api('GET', failedRoute + '/history')).body.session.runtimeState.state === 'llm-failed', 'terminal failure', 20000)
  assert.ok(requests.length > 3)
  const sequence = (await host.api('POST', '/api/session-sequence', { limit: 100 })).body
  assert.equal(sequence.events.filter(event => event.sessionId === failed && event.status === 'error').length, 1)
  await page.evaluate(() => { location.hash = '#overview' })
  await page.waitForSelector(`[data-overview-session="${failed}"][data-overview-activity="failed"]`)
  await page.click('[data-overview-timeline]')
  for (const session of [id, failed]) await page.locator(`[data-waterfall-key="session|${session}"] button`).click()
  await page.waitForFunction(() => {
    const labels = [...document.querySelectorAll('[data-waterfall-row="call"]')].map(row => row.getAttribute('aria-label'))
    return labels.some(label => label.includes('Retry succeeded after a failure')) && labels.some(label => label.includes('Model request failed'))
  })
  if (shots) await page.screenshot({ path: join(shots, 'retry-timeline.png'), captureBeyondViewport: false })
  const moved = new Promise(resolve => page.once('popup', resolve))
  await page.click('[data-tab-id="system:agents"]', { button: 'right' })
  await page.locator('[data-context-menu-key="move-new-window"]').click()
  const popup = await moved
  await popup.bringToFront()
  await popup.waitForSelector('[data-session-waterfall]')
  assert.equal(new URL(popup.url()).searchParams.get('section'), 'timeline')
  await popup.close()
  assert.deepEqual(errors, [])
  await host.stop()
  console.log(JSON.stringify({ qualified: 'Retry now ends the retry wait with one immediate attempt', requests: requests.length }))
} catch (error) { console.error(host.output); await host.retainDiagnostics(); throw error }
finally { await host.cleanup(); peer.closeAllConnections(); await new Promise(done => peer.close(done)) }
