// A single-model provider through the original App over an owned Main: the catalog lists it as
// `provider/model`, and Sessions that stored either its bare provider key (an older writer) or
// its qualified key show the real context usage in Detailed and Conversation.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { writeModelFixture } from './mainModelFixture.mjs'

const fixture = await createHostFixture('model-keys'), route = id => '/api/sessions/' + encodeURIComponent(id)
const errors = []
const peer = createServer(async (request, response) => {
  try {
    for await (const _ of request) { /* drain */ }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'DONE' }] }]
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 2000, output_tokens: 20 } } }) + '\n\n')
  } catch (error) { errors.push(error.stack); response.writeHead(500); response.end() }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
// The configured default is the bare key, as configurations of the original shape wrote it.
await writeModelFixture(fixture.data, { default: 'solo', providers: { solo: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:' + peer.address().port, models: [{ id: 'wire', contextLimit: 10000 }] } } })
const authorityPath = id => join(fixture.data, 'state', 'sessions', id + '.json')
const state = async id => (await fixture.api('GET', route(id) + '/state')).body.session

/** The usage label of the view the page shows, once it is measured. */
async function usageLabel(page, selector) {
  await page.waitForSelector(selector)
  await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('data-context-usage') === 'measured', { timeout: 15000 }, selector)
  return page.$eval(selector, button => ({
    name: button.getAttribute('aria-label'),
    legend: button.parentElement.querySelector('.foxwarm-context-scrollbar-tooltip').textContent,
  }))
}

try {
  await fixture.start()
  const models = (await fixture.api('GET', '/api/models')).body
  assert.equal(models.defaultKey, 'solo/wire')
  assert.deepEqual(models.models.map(option => [option.key, option.isDefault, option.contextLimit]), [['solo/wire', true, 10000]])

  for (const id of ['bare', 'qualified']) {
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })).status, 200)
    assert.equal((await fixture.api('POST', route(id) + '/message', { text: 'Measure the context of ' + id })).status, 202)
    await until(async () => {
      const history = (await fixture.api('GET', route(id) + '/history')).body
      return !history.session.busy && history.messages.some(row => row.parts?.some(part => part.text === 'DONE'))
    }, id + ' reply')
  }
  await fixture.stop()
  // Stored selections as earlier writers left them; loading must not rewrite them.
  for (const [id, model] of [['bare', 'solo'], ['qualified', 'solo/wire']]) {
    const authority = JSON.parse(await readFile(authorityPath(id), 'utf8'))
    authority.model = model
    await writeFile(authorityPath(id), JSON.stringify(authority))
  }
  await fixture.start()
  for (const id of ['bare', 'qualified']) {
    const session = await state(id)
    assert.equal(session.model, 'solo/wire', id)
    assert.equal(session.modelKey, 'solo/wire', id)
  }
  assert.equal(JSON.parse(await readFile(authorityPath('bare'), 'utf8')).model, 'solo', 'reported canonically, stored unchanged')

  const page = await fixture.openApp()
  await page.setViewport({ width: 1200, height: 800 })
  const labels = {}
  for (const view of ['detailed', 'conversation']) {
    await page.evaluate(view => localStorage.setItem('foxwarm_timeline_view_v1', view), view)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.evaluate(() => location.hash = 'chat'); await page.waitForSelector('.foxwarm-chat-root')
    const selector = view === 'detailed'
      ? '.foxwarm-context-scrollbar-shell .foxwarm-context-scrollbar-info-button'
      : '.foxwarm-context-usage-slot .foxwarm-context-scrollbar-info-button'
    for (const id of ['bare', 'qualified']) {
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
      await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-root')].some(root => root.textContent.includes('DONE')))
      const label = await usageLabel(page, selector)
      assert.match(label.name, /^Context usage [1-9]\d*%, show details$/, `${view} ${id}`)
      assert.match(label.legend, /free context/, `${view} ${id}`)
      assert.doesNotMatch(label.legend, /unknown/, `${view} ${id}`)
      labels[`${view} ${id}`] = label
    }
  }
  // Both stored forms are the same model: the same usage in every view.
  assert.equal(new Set(Object.values(labels).map(label => label.name)).size, 1, JSON.stringify(labels))
  assert.deepEqual(errors, [])
  await fixture.stop()
  console.log(JSON.stringify({ ok: true, labels }))
} catch (error) {
  await fixture.retainDiagnostics()
  console.error(fixture.output)
  throw error
} finally {
  await new Promise(done => peer.close(done)); await fixture.cleanup()
}
