#!/usr/bin/env node
// An agent asks for windows on a real Main, with a scripted model and a Node that answers the
// desktop-sharing service as the Foxwarm Node app does. The administrator shares a window from the
// question dock, then manages it in Management › Nodes. The agent, the Session file and Main's log
// never see a window title.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import WebSocket from 'ws'
import { createHostFixture, until } from './mainHostFixture.mjs'

const fixture = await createHostFixture('desktop-sharing')
const TITLES = ['Quarterly plan.pdf', 'Travel receipts.pdf']
const APP = 'org.example.Preview'
const REASONS = { first: 'Compare the plan with the notes.', second: 'Check the receipts.', third: 'Read the whole screen.' }
const desktop = { mode: 'selected', windows: [], apps: [], operations: [] }
const failures = [], requests = []
const text = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    requests.push(raw)
    const input = JSON.parse(raw).input
    const outputs = new Set(input.filter(row => row.type === 'function_call_output').map(row => row.call_id))
    const asked = [...raw.matchAll(/ASK\[(\w+)\]/g)].at(-1)?.[1]
    const output = asked && !outputs.has('ask-' + asked)
      ? [{ type: 'function_call', call_id: 'ask-' + asked, name: 'desktop_request_access', arguments: JSON.stringify({ node: 'studio', reason: REASONS[asked] }) }]
      : text('DONE-' + asked)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const open = () => TITLES.map((title, index) => ({ id: `w1-${index + 1}`, application: 'Preview', title }))
const status = () => ({ mode: desktop.mode, windows: desktop.windows, apps: desktop.apps })
function serve(operation, args) {
  desktop.operations.push(operation)
  const refuse = (code, message) => { throw { code, message, statusCode: 409 } }
  if (operation === 'mode') return { mode: desktop.mode }
  if (operation === 'windows' || operation === 'share') {
    if (desktop.mode !== 'selected') refuse('desktop_access_changed', 'Desktop sharing changed.')
    if (operation === 'windows') return { windows: open().map(window => ({ ...window, canShareApp: true, appId: APP })) }
    const window = open().find(item => item.id === args.window) ?? refuse('window_unavailable', 'This window is no longer available.')
    if (args.scope === 'app') desktop.apps = [{ id: APP, name: 'Preview' }]
    else desktop.windows = [...desktop.windows, window]
  }
  if (operation === 'stop') { const key = args.scope === 'app' ? 'apps' : 'windows'; desktop[key] = desktop[key].filter(item => item.id !== args.id) }
  return status()
}

let failed = false, socket
try {
  await fixture.start()
  const credentials = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'studio' })).body
  socket = new WebSocket(`${fixture.origin.replace(/^http/, 'ws')}/node_ws?id=${credentials.nodeId}&auth=${credentials.authToken}`)
  socket.on('message', data => {
    const message = JSON.parse(data)
    if (message.type !== 'node_service_request') return
    let reply
    try { reply = { type: 'node_service_response', requestId: message.requestId, result: serve(message.operation, message.args) } }
    catch (error) { reply = { type: 'node_service_error', requestId: message.requestId, error } }
    socket.send(JSON.stringify(reply))
  })
  await once(socket, 'open')
  socket.send(JSON.stringify({ type: 'node_register', nodeType: 'cli-node', nodeProtocol: { min: 1, max: 3 }, capabilities: { tools: [{ name: 'desktop_status', description: 'Status.', parameters: { type: 'object', properties: {} } }], services: { 'desktop-sharing': 1 }, features: { remoteExecBackgroundRegistration: true, externalExecOwner: true } } }))
  await until(async () => (await fixture.api('GET', '/api/nodes')).body.nodes.find(node => node.id === 'studio' && node.online && node.services['desktop-sharing'] === 1), 'the Node')

  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  const shows = (selector, pattern) => page.waitForFunction((selector, source) => new RegExp(source).test(document.querySelector(selector)?.innerText.replace(/\s+/g, ' ') ?? ''), {}, selector, pattern.source)
  const click = async selector => { await page.waitForSelector(selector); await page.$eval(selector, element => element.click()) }
  const session = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'sharing' })).body.sessionId
  const send = key => fixture.api('POST', `/api/sessions/${encodeURIComponent(session)}/message`, { text: `ASK[${key}]` })
  const done = key => until(async () => JSON.stringify((await fixture.api('GET', `/api/sessions/${encodeURIComponent(session)}/history`)).body).includes('DONE-' + key), 'the reply to ' + key)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), session)

  // The request alone asks only for the setting; the picker lists the windows.
  await send('first')
  await shows('[data-desktop-reason]', /Compare the plan with the notes\./)
  await page.waitForSelector('[data-desktop-picker] [data-desktop-window="w1-1"]')
  assert.equal(desktop.operations[0], 'mode')
  await click('[data-desktop-picker] [data-desktop-window="w1-1"] button')
  await shows('[data-desktop-picker] [data-desktop-window="w1-1"]', /Stop sharing/)
  await click('[data-desktop-done]')
  await done('first')
  assert.match(requests.at(-1), /Desktop access was shared\./)
  await page.waitForFunction(() => !document.querySelector('[data-question-dock]'))
  // Both the default view and the detailed one show the outcome, and no title.
  await shows('[data-desktop-request-card]', /Asked for windows on studio Shared/)
  await shows('[data-question-answer-bubble]', /Compare the plan with the notes\. Shared/)

  await send('second')
  await page.waitForSelector('[data-desktop-skip]:not([disabled])')
  await click('[data-desktop-skip]')
  await done('second')
  assert.match(requests.at(-1), /Nothing was shared\./)

  // The entire desktop needs no request: the call returns at once.
  desktop.mode = 'all'
  await send('third')
  await done('third')
  await page.waitForFunction(() => [...document.querySelectorAll('[data-desktop-request-card]')].some(card => /Entire desktop already available/.test(card.innerText)))
  assert.equal(await page.$('[data-question-dock]'), null)
  desktop.mode = 'selected'

  await page.evaluate(() => { location.hash = '#nodes' })
  await click('[data-system-node-id="studio"] button[aria-expanded]')
  await shows('[data-desktop-shared]', /Quarterly plan\.pdf Preview Stop sharing/)
  await click('[data-desktop-pick]')
  await click(`[data-desktop-picker] [data-desktop-all="${APP}"] button`)
  await click('[data-confirm-dialog-confirm]')
  await shows('[data-desktop-picker] [data-desktop-window="w1-2"]', /Shared with the app/)
  desktop.mode = 'off'
  await click('[data-desktop-picker] [data-desktop-all] button')
  await shows('[data-desktop-shared]', /Quarterly plan/)
  assert.deepEqual(desktop.apps, [], 'stopping works whatever the setting')
  socket.close()
  await until(async () => (await fixture.api('GET', '/api/nodes')).body.nodes.find(node => node.id === 'studio' && !node.online), 'the Node to go offline')
  // Closing the picker reads the state again.
  await click('[data-form-dialog-submit]')
  await shows('[data-desktop-failure="offline"]', /offline/)

  const kept = await readFile(join(fixture.data, 'state/sessions', session + '.json'), 'utf8')
  for (const title of TITLES) {
    assert(!requests.some(raw => raw.includes(title)), 'the model never sees a title')
    assert(!kept.includes(title), 'the Session keeps no title')
    assert(!(fixture.output ?? '').includes(title), 'the log has no title')
  }
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'A request for windows is answered from the dock, managed in Node details, and leaks no title.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  socket?.close()
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
