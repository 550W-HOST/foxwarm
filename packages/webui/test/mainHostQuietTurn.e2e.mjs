import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { screenshotDir } from './screenshots.mjs'

// A command the Session started in the background finishes after the Session has reported, and the
// turn that event starts has nothing to say. It ended normally, so neither mode calls it
// interrupted; the same turn stopped by the user still is.

const shots = screenshotDir(import.meta.url)
const FINISHED = 'background-process-finished'
const reasoning = { type: 'reasoning', id: 'rs-quiet', summary: [{ type: 'summary_text', text: 'The preview server ended. Nothing to add.' }] }
const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })

function mockProvider() {
  const held = []
  let sequence = 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(404).end(); return }
    let raw = ''; for await (const chunk of request) raw += chunk
    const history = responsesHistory(JSON.parse(raw)), text = JSON.stringify(history)
    const complete = output => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'quiet-' + (++sequence), output, usage: { input_tokens: 1200, output_tokens: 18 } } }) + '\n\n')
    }
    if (text.includes(FINISHED)) {
      if (text.includes('CASE-stopped')) { held.push(response); return }
      return complete(text.includes('CASE-reasoning') ? [reasoning] : [])
    }
    if (text.includes('CASE-user')) return complete([])
    if (!text.includes('function_call_output')) return complete([functionCall('bg', 'exec', { summary: '打开预览', command: 'sleep 3', timeout: 1 })])
    complete([message('首页标题已经改好了。')])
  })
  return {
    held,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    async stop() { for (const response of held) response.destroy(); server.closeAllConnections(); await new Promise(done => server.close(done)) },
  }
}

test('a turn started by a finished command that says nothing is not shown as interrupted', { timeout: 180000 }, async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('quiet-turn')
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const rows = async id => (await fixture.api('GET', route(id) + '/history')).body.messages ?? []
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-quiet\n    models:\n      - wire\n`)
    await fixture.start()
    const ids = {}
    for (const key of ['reasoning', 'empty', 'stopped', 'user']) {
      const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'quiet-' + key })
      assert.equal(created.status, 200, JSON.stringify(created.body))
      ids[key] = created.body.sessionId
      assert.equal((await fixture.api('POST', route(ids[key]) + '/message', { text: `把首页标题改成「小林的茶铺」。CASE-${key}` })).status, 202)
    }
    const idle = async id => (await fixture.api('GET', route(id) + '/history')).body.session?.busy === false
    for (const key of ['reasoning', 'empty', 'stopped'])
      await until(async () => JSON.stringify(await rows(ids[key])).includes(FINISHED), key + ' event', 40000)
    await until(() => provider.held.length === 1, 'the held turn')
    assert.equal((await fixture.api('POST', route(ids.stopped) + '/stop', {})).status, 200)
    for (const id of Object.values(ids)) await until(() => idle(id), id + ' idle', 30000)

    const page = await fixture.openApp()
    page.on('dialog', dialog => { void dialog.accept() })
    await page.setViewport({ width: 1280, height: 800 })
    const state = { reasoning: null, empty: null, stopped: 'interrupted', user: 'interrupted' }
    for (const mode of ['simple', 'full']) {
      assert.equal((await fixture.api('POST', '/api/webui/settings', { mode })).status, 200)
      for (const view of mode === 'simple' ? ['conversation'] : ['conversation', 'detailed']) {
        for (const [key, expected] of Object.entries(state)) {
          const id = ids[key]
          await page.evaluate((id, view) => {
            localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
            localStorage.setItem('foxwarm_simple_topic_v1', id)
            localStorage.setItem('foxwarm_timeline_view_v1', view)
          }, id, view)
          await page.goto('about:blank')
          await page.goto(fixture.origin + (mode === 'simple' ? '/' : '/#tab/chat:' + id))
          await waitForWebUiReady(page)
          await page.waitForFunction(text => document.body.innerText.includes(text), {}, 'CASE-' + key)
          const status = () => page.evaluate(() => document.querySelector('[data-processing-runtime-state]')?.getAttribute('data-processing-runtime-state') ?? null)
          if (expected) await until(async () => await status() === expected, `${mode} ${view} ${key} ${expected}`)
          else await sleep(700)
          if (shots) {
            await mkdir(shots, { recursive: true })
            await page.screenshot({ path: join(shots, `${mode}-${view}-${key}.png`), captureBeyondViewport: false })
          }
          assert.equal(await status(), expected, `${mode} ${view} ${key}`)
        }
      }
    }
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})
