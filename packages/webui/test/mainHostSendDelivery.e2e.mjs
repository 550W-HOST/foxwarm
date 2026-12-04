// Original App with an owned Main: the composer's send delivery choices (chevron and right-click
// menu, Alt and Alt+Shift shortcuts), the queued message menu, Run queued and Stop, each checked
// against what the Main and the model provider actually receive.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

const options = { env: {} }
const host = await createHostFixture('send-delivery', options)
options.cwd = host.root
const requests = [], errors = [], held = []
// The first request carrying each of these markers is held until the test releases it.
const holdMarkers = new Set(['D-NOW-1', 'D-NOW-2', 'D-NOW-3'])
const peer = createServer(async (request, response) => {
  try {
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const text = JSON.stringify(JSON.parse(Buffer.concat(chunks).toString()).input)
    const index = requests.push(text) - 1
    const finish = () => {
      if (response.destroyed || response.writableEnded) return
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'delivery-' + index, status: 'completed',
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE-' + index }] }],
        usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n\n')
    }
    const marker = [...holdMarkers].find(value => text.includes(value))
    if (marker) { holdMarkers.delete(marker); held.push({ marker, finish }) } else finish()
  } catch (error) { errors.push(error.stack); response.destroy() }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${peer.address().port}`, models: ['wire'], contextLimit: 100000, asyncCompact: false } } }))
await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')

const composer = '.foxwarm-chat-composer .cm-content', chevron = '.foxwarm-composer-send-options'
const sent = [], commands = [], queueChanges = []
let page, route
const history = async () => (await host.api('GET', route + '/history')).body
const queued = async () => Object.fromEntries((await history()).queuedMessages.map(row => [JSON.stringify(row.parts).match(/D-[A-Z]+-[A-Z0-9]+/)?.[0], row.__meta?.delivery ?? 'now']))
const committed = async marker => (await history()).messages.find(row => row.role === 'user' && JSON.stringify(row.parts).includes(marker))
const heldMarker = marker => until(() => held.some(row => row.marker === marker), 'held request ' + marker)
const release = marker => held.find(row => row.marker === marker).finish()
const idle = label => until(async () => { const body = await history(); return !body.session.busy && body.queuedMessages.length === 0 }, label)
// The composer clears an accepted send when its request returns; type after that.
async function type(text) {
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent === '', {}, composer)
  await page.click(composer); await page.keyboard.type(text)
}
async function chord(keys) { for (const key of keys) await page.keyboard.down(key); await page.keyboard.press('Enter'); for (const key of [...keys].reverse()) await page.keyboard.up(key) }
async function choose(index) {
  await page.waitForSelector('[role="menu"]')
  const items = await page.$$('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"]')
  await items[index].click()
}
async function chooseLabel(label) {
  await page.waitForSelector('[role="menu"]')
  for (const item of await page.$$('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"]')) {
    if (await item.evaluate((element, label) => element.textContent.includes(label), label)) return item.click()
  }
  throw new Error('Menu item not found: ' + label)
}
async function sendCount(count) { await until(() => sent.length === count, count + ' WebUI sends'); return sent.at(-1) }
// The `…` button of the queued row showing this text.
async function manage(marker) {
  const button = await page.waitForFunction(marker => {
    for (const note of document.querySelectorAll('[data-message-delivery]')) {
      let row = note.parentElement
      while (row && row.querySelectorAll('[data-message-delivery]').length === 1 && !row.textContent.includes(marker)) row = row.parentElement
      if (row && row.querySelectorAll('[data-message-delivery]').length === 1 && row.textContent.includes(marker)) return note.querySelector('button')
    }
    return null
  }, {}, marker)
  await button.click()
}

try {
  await host.start()
  const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'delivery' })
  assert.equal(created.status, 200)
  const id = created.body.sessionId; route = '/api/sessions/' + encodeURIComponent(id)
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    // Run queued and Stop post their commands to the same route.
    if (request.method() === 'POST' && request.url().endsWith(route + '/message')) { const body = JSON.parse(request.postData()); (body.parts?.[0]?.text?.startsWith('/') || body.text?.startsWith('/') ? commands : sent).push(body) }
    else if (request.url().includes(route + '/queue/')) queueChanges.push({ method: request.method(), url: request.url(), body: request.postData() ? JSON.parse(request.postData()) : null })
  })
  const loaded = page.waitForResponse(response => response.url().includes(route + '/history'))
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await loaded
  await page.waitForSelector(composer)

  // Administrator composer on a real Main: the Session-message placeholder and attachments.
  assert.match(await page.$eval('[role="textbox"]', node => node.dataset.placeholder), /^Message this session · .+ to send$/)
  assert.ok(await page.$('label[for="file-upload"]'))
  // Idle with an empty draft the chevron is there but disabled, like Send.
  assert.equal(await page.$eval(chevron, node => node.disabled), true)
  await type('D-NOW-1 start the work')
  await page.waitForFunction(selector => !document.querySelector(selector).disabled, {}, chevron)
  await page.click(chevron)
  const labels = await page.$$eval('[role="menu"] [role="menuitem"]', items => items.map(item => item.textContent))
  assert.deepEqual(labels.map(label => label.match(/^Send(?: when idle| without waking)?/)?.[0]), ['Send', 'Send when idle', 'Send without waking'])
  await choose(0)
  assert.equal('delivery' in await sendCount(1), false)
  await heldMarker('D-NOW-1')

  // Running with an empty draft the button is Stop and there are no choices; input brings them back.
  await page.waitForSelector('[data-composer-action="stop"]')
  assert.equal(await page.$(chevron), null)
  await type('D-IDLE-MENU after that, summarize')
  await page.waitForSelector(chevron)
  await page.click(chevron); await choose(1)
  assert.equal((await sendCount(2)).delivery, 'when-idle')
  await type('D-QUIET-MENU fyi only')
  await page.click('[data-composer-action="send"]', { button: 'right' }); await choose(2)
  assert.equal((await sendCount(3)).delivery, 'no-wake')
  await type('D-IDLE-KEY and then the changelog')
  await chord(['Control', 'Alt'])
  assert.equal((await sendCount(4)).delivery, 'when-idle')
  await type('D-QUIET-KEY the runner is down')
  await chord(['Control', 'Alt', 'Shift'])
  assert.equal((await sendCount(5)).delivery, 'no-wake')
  await type('D-REMOVE-KEY never mind')
  await chord(['Control', 'Alt'])
  assert.equal((await sendCount(6)).delivery, 'when-idle')
  assert.ok(sent.every(body => body.clientMessageId))

  // The Main holds each with its delivery; the browser shows the held rows with their menu.
  await until(async () => Object.keys(await queued()).length === 5, 'five queued items')
  assert.deepEqual(await queued(), { 'D-IDLE-MENU': 'when-idle', 'D-QUIET-MENU': 'no-wake', 'D-IDLE-KEY': 'when-idle', 'D-QUIET-KEY': 'no-wake', 'D-REMOVE-KEY': 'when-idle' })
  await page.waitForFunction(() => document.querySelectorAll('[data-message-delivery] button').length === 5)
  const notes = await page.$$eval('[data-message-delivery]', items => items.map(item => [item.dataset.messageDelivery, item.textContent]))
  assert.deepEqual(notes.map(([mode]) => mode), ['when-idle', 'no-wake', 'when-idle', 'no-wake', 'when-idle'])
  assert.match(notes[0][1], /When idle/); assert.match(notes[1][1], /Won't wake/)
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Run queued'))

  // The queued message menu changes the delivery or removes the message on the Main.
  await manage('D-QUIET-KEY'); await chooseLabel('Send when idle')
  await until(async () => (await queued())['D-QUIET-KEY'] === 'when-idle', 'changed delivery')
  await manage('D-REMOVE-KEY'); await chooseLabel('Remove from queue')
  await until(async () => !('D-REMOVE-KEY' in await queued()), 'removed queued message')
  assert.deepEqual(queueChanges.map(change => [change.method, change.body]), [['POST', { delivery: 'when-idle' }], ['DELETE', null]])
  assert.equal(requests.length, 1)

  // The final answer continues with the no-wake input; when-idle input waits for that turn to end.
  release('D-NOW-1')
  await idle('first turn and held input')
  const first = marker => requests.findIndex(text => text.includes(marker))
  assert.equal(first('D-QUIET-MENU'), 1)
  for (const marker of ['D-IDLE-MENU', 'D-IDLE-KEY', 'D-QUIET-KEY']) assert.equal(first(marker), 2, marker + ': ' + JSON.stringify(requests.map(text => text.match(/D-[A-Z]+-[A-Z0-9]+/g))))
  assert.equal(first('D-REMOVE-KEY'), -1)
  assert.equal((await committed('D-IDLE-MENU')).__meta.delivery, 'when-idle')
  assert.equal((await committed('D-QUIET-MENU')).__meta.delivery, 'no-wake')
  await page.waitForFunction(() => {
    const notes = [...document.querySelectorAll('[data-message-delivery]')].map(note => note.textContent)
    return notes.includes('Held until idle') && notes.includes('Sent without waking') && !document.querySelector('[data-message-delivery] button')
  })

  // Run queued releases held input at once.
  await type('D-NOW-2 another task'); await page.click('[data-composer-action="send"]')
  await heldMarker('D-NOW-2')
  await type('D-IDLE-RUN afterwards'); await chord(['Control', 'Alt'])
  assert.equal((await sendCount(8)).delivery, 'when-idle')
  await until(async () => (await queued())['D-IDLE-RUN'] === 'when-idle', 'held for Run queued')
  const beforeRun = requests.length
  const runQueued = await page.waitForFunction(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Run queued' && !button.disabled))
  await runQueued.click()
  await until(() => requests.slice(beforeRun).some(text => text.includes('D-IDLE-RUN')), 'Run queued request')
  await idle('Run queued')

  // Stop commits held and no-wake input without running it.
  await type('D-NOW-3 one more'); await page.click('[data-composer-action="send"]')
  await heldMarker('D-NOW-3')
  await type('D-IDLE-STOP later'); await chord(['Control', 'Alt'])
  await type('D-QUIET-STOP quietly'); await chord(['Control', 'Alt', 'Shift'])
  await sendCount(11)
  await until(async () => Object.keys(await queued()).length === 2, 'queued before Stop')
  const beforeStop = requests.length
  // Once the last accepted send clears the draft, the button is Stop again.
  await (await page.waitForSelector('[data-composer-action="stop"]')).click()
  await idle('Stop')
  await sleep(500)
  assert.equal(requests.length, beforeStop)
  assert.equal((await committed('D-IDLE-STOP')).__meta.delivery, 'when-idle')
  assert.equal((await committed('D-QUIET-STOP')).__meta.delivery, 'no-wake')

  assert.deepEqual(errors, [])
  await host.stop()
  console.log(JSON.stringify({ qualified: 'WebUI send delivery choices on an owned Main', requests: requests.length, sends: sent.length }))
} catch (error) { await host.retainDiagnostics(); console.error(host.output); throw error }
finally { for (const row of held) row.finish(); await host.cleanup(); peer.closeAllConnections(); await new Promise(done => peer.close(done)) }
