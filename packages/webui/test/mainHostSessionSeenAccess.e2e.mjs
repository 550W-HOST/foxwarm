// What a viewer has seen follows a renamed Session on an open page, is shown only for Sessions they
// can still reach, and is reported again after a failure.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

const host = await createHostFixture('session-seen-access')
const model = createServer(async (request, response) => {
  for await (const _chunk of request);
  const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 4, output_tokens: 1 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
// Sam works in an Agent; Pat has the same Agent and, by name, one Session wherever it goes.
const config = agents => JSON.stringify({ bot: { httpPort: host.port }, access: { identities: {
  sam: { token: 'synthetic-sam', surfaces: { webui: { role: 'member', agents } } },
  pat: { token: 'synthetic-pat', surfaces: { webui: { role: 'member', agents: ['main'], sessions: ['plan'] } } },
} } })
await writeFile(join(host.data, 'state/config.yaml'), config(['main']))

let page
const request = async (who, path, body) => {
  const response = await fetch(host.origin + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${who === 'admin' ? host.token : `synthetic-${who}`}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  assert.ok(response.ok, `${path}: ${response.status}`)
  return response.json()
}
const seen = async who => Object.keys((await request(who, '/api/session-list/seen')).seen).sort()
const results = async () => Object.fromEntries((await request('admin', '/api/session-list/sidebar?mode=flat-time')).sessions.map(row => [row.id, row.lastResultAt]))
const move = (from, to) => request('admin', `/api/sessions/${encodeURIComponent(from)}/message`, { text: `/session move ${from} ${to.split('/').at(-1)}${to.includes('/') ? ` --new-agent-name ${to.split('/')[0]}` : ''}` })
const marked = id => page.$eval(`[data-session-id="${id}"]`, item => [...item.querySelectorAll('[aria-label]')].some(child => child.getAttribute('aria-label') === 'New result')).catch(() => undefined)
async function finish(id) {
  const before = (await results())[id]
  await request('admin', `/api/sessions/${encodeURIComponent(id)}/message`, { text: 'go' })
  return until(async () => { const at = (await results())[id]; return at && at !== before && at }, `${id} finishes`)
}

before(async () => {
  await host.start()
  await host.api('POST', '/api/agents', { agentId: 'private' })
  for (const sessionId of ['plan', 'notes', 'other']) await host.api('POST', '/api/sessions', { agentId: 'main', sessionId })
  for (const who of ['sam', 'pat']) await seen(who)
  page = await host.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(() => window.foxwarmTest.switchToSession('other'))
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup(); await new Promise(done => model.close(done)) }
})

test('an open page keeps a renamed Session seen', async () => {
  await finish('notes')
  await until(async () => await marked('notes') === true, 'marked')
  await page.evaluate(() => window.foxwarmTest.switchToSession('notes'))
  await until(async () => await marked('notes') === false, 'seen')
  await page.evaluate(() => window.foxwarmTest.switchToSession('other'))
  await move('notes', 'minutes')
  await until(async () => await marked('minutes') !== undefined, 'the renamed row')
  await sleep(1000)
  assert.equal(await marked('minutes'), false)
  await finish('minutes')
  await until(async () => await marked('minutes') === true, 'a later result is new')
})

test('a report that failed is repeated', async () => {
  await finish('plan')
  await until(async () => await marked('plan') === true, 'marked')
  await page.setRequestInterception(true)
  let failed = 0
  const refuse = request => request.method() === 'POST' && request.url().endsWith('/session-list/seen') ? (failed++, request.respond({ status: 500, body: '{}' })) : request.continue()
  page.on('request', refuse)
  await page.evaluate(() => window.foxwarmTest.switchToSession('plan'))
  await until(() => failed === 1, 'the refused report')
  assert.equal(await marked('plan'), false, 'seen here at once')
  assert.ok(!(await seen('admin')).includes('plan'))
  page.off('request', refuse); await page.setRequestInterception(false)
  await page.evaluate(() => window.foxwarmTest.switchToSession('other'))
  await until(async () => (await seen('admin')).includes('plan'), 'the repeated report', 25_000)
})

test('seen results never name a Session outside the viewer\'s reach', async () => {
  const at = (await results()).plan
  const sockets = {}
  for (const who of ['sam', 'pat']) {
    await request(who, '/api/session-list/seen', { sessionId: 'plan', resultAt: at })
    assert.deepEqual(await seen(who), ['plan'])
    const view = await (await page.browser().createBrowserContext()).newPage()
    const client = await view.createCDPSession(); await client.send('Network.enable')
    sockets[who] = []
    client.on('Network.webSocketFrameReceived', ({ response }) => sockets[who].push(response.payloadData))
    await view.setCookie({ name: 'foxwarm_token', value: `synthetic-${who}`, url: host.origin })
    await view.evaluateOnNewDocument(token => localStorage.setItem('foxwarm_token', token), `synthetic-${who}`)
    await view.goto(host.origin, { waitUntil: 'networkidle0' })
    await view.waitForSelector('[data-session-id="plan"]')
  }
  await move('plan', 'private/secret-plan')
  await until(async () => (await results())['private/secret-plan'], 'moved')
  // A named Session stays in reach after it moved; an Agent's Session doesn't.
  assert.deepEqual(await seen('sam'), [])
  assert.deepEqual(await seen('pat'), ['private/secret-plan'])
  const later = await finish('private/secret-plan')
  await request('sam', '/api/session-list/seen', { sessionId: 'plan', resultAt: later })
  await request('pat', '/api/session-list/seen', { sessionId: 'private/secret-plan', resultAt: later })
  await until(() => sockets.pat.some(frame => frame.includes('session-seen') && frame.includes('private/secret-plan')), 'the push to Pat')
  await sleep(500)
  assert.deepEqual(sockets.sam.filter(frame => frame.includes('secret-plan')), [])

  // Narrowed access hides what was seen under the wider one.
  const other = await finish('other')
  await request('sam', '/api/session-list/seen', { sessionId: 'other', resultAt: other })
  assert.deepEqual(await seen('sam'), ['other'])
  await request('admin', '/api/setup/config', { yaml: config(['private']) })
  await until(async () => !(await seen('sam')).includes('other'), 'narrowed')
  assert.ok(!(await seen('sam')).includes('other'))
})
