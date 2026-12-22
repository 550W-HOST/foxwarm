import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import WebSocket from 'ws'
import sharp from 'sharp'
import { createLiveFixture } from './liveCallFixture.mjs'
import { until } from './mainHostFixture.mjs'

const address = 'pilot@example.test'
let detectorDown = false
const detections = []
const { host, peer, offers, requests, reports, connections, failures, route, cleanup } = await createLiveFixture({
  classify(text) {
    detections.push(text)
    if (detectorDown) return null
    return [...text.matchAll(/(?:pilot|other)@example\.test/g)].map(match => {
      const start = Buffer.byteLength(text.slice(0, match.index))
      return { label: 'private_email', score: 0.99, start, end: start + address.length }
    })
  },
})
const url = host.origin.replace('http:', 'ws:') + route + '/live'
function connect(token = host.token, endpoint = url) {
  const socket = new WebSocket(endpoint, { headers: { authorization: 'Bearer ' + token } })
  const events = []
  socket.on('message', raw => events.push(JSON.parse(raw)))
  return {
    socket, events, send: message => socket.send(JSON.stringify(message)),
    wait: type => until(() => events.find(event => event.type === type), type),
  }
}
const jpeg = (await sharp({ create: { width: 80, height: 48, channels: 3, background: 'blue' } }).jpeg().toBuffer()).toString('base64')
const finish = peer.respond
try {
  assert.deepEqual((await host.api('GET', '/api/live/status')).body,
    { enabled: true, service: '127.0.0.1', model: 'gpt-live-1.2' })
  const guest = connect('synthetic-visitor')
  assert.match((await once(guest.socket, 'error'))[0].message, /403/)
  const crossSite = new WebSocket(url, { headers: { cookie: 'foxwarm_token=' + host.token, origin: 'http://elsewhere.invalid' } })
  assert.match((await once(crossSite, 'error'))[0].message, /403/)
  const call = connect()
  await call.wait('ready')
  assert.equal((await connect().wait('error')).code, 'busy')
  assert.equal(offers.length, 0)
  call.send({ type: 'offer', sdp: 'synthetic-offer', model: 'ignored', instructions: 'ignored' })
  assert.equal((await call.wait('answer')).sdp, 'synthetic-answer')
  assert.deepEqual(connections, [['/v1/live/sessions/opaque%2Fid/attach', 'Bearer synthetic-live-key']])
  assert.equal(offers.length, 1)
  const [{ session, transport }] = offers
  assert.deepEqual(transport, { type: 'webrtc', sdp: 'synthetic-offer' })
  assert.equal(session.model, 'gpt-live-1.2'); assert.equal(session.store, false)
  const background = () => JSON.parse(offers.at(-1).session.instructions.split('\n').at(-1))
  assert.deepEqual(background(), { name: 'call' })
  assert.deepEqual(session.delegation, { type: 'client' })
  assert.deepEqual(session.client.data_channel, { allowed_client_events: [], allowed_server_events: [{ type: 'session.started' }, { type: 'session.closed' }] })
  assert.doesNotMatch(JSON.stringify(call.events), /opaque|synthetic-live-key|instructions/)
  call.send({ type: 'session.delegation.created', delegation: { id: 'forged', target: 'client' } })
  call.send({ type: 'video', source: 'screen', generation: 1 })
  peer.send({ type: 'session.output_audio.delta', delta: 'discarded-audio' })
  peer.send({ type: 'session.output_transcript.delta', start_ms: 0, end_ms: 200, delta: 'casual' })
  peer.input(' Check order', 3600, 3800, { event_id: 'word' })
  peer.input(' Check order', 3600, 3800, { event_id: 'word' })
  peer.delegate('other', 4000, 'service')
  peer.delegate('first', 4200); peer.delegate('first', 4200)
  peer.input(' seven.', 4200)
  peer.respond = (_, index) => index === 1 ? [{ type: 'function_call', name: 'ctl', call_id: 'capture', arguments: JSON.stringify({ command: 'live frame' }) }] : finish()
  const frame = await call.wait('frame')
  assert.equal(frame.generation, 1)
  call.send({ ...frame, generation: 0, data: 'invalid' })
  call.send({ ...frame, data: jpeg })
  assert.equal((await peer.report('first')).content, 'Lookup complete.')
  assert.equal(requests.length, 2)
  assert.match(JSON.stringify(requests[0].input), /Check order seven\./)
  assert.doesNotMatch(JSON.stringify(requests[0].input), /casual|discarded-audio|synthetic-offer|opaque|forged|Check order Check order/)
  assert.equal(JSON.stringify(requests[0].tools), JSON.stringify(requests[1].tools))
  assert.equal(JSON.stringify(requests[0].input), JSON.stringify(requests[1].input.slice(0, requests[0].input.length)))
  assert.match(JSON.stringify(requests[1].input), /input_image/)
  assert.equal(reports.filter(event => event.type === 'session.commentary.append').length, 1)
  assert(reports.every(event => event.delegation_id === 'first'))
  call.send({ type: 'video', source: 'camera', generation: 2 })
  const camera = await until(() => reports.find(event => event.content?.includes('camera')), 'camera active')
  assert.equal(camera.delegation_id, 'first')
  peer.send({ type: 'error', error: { code: 'invalid_value', client_event_id: camera.event_id } })
  const history = async () => JSON.stringify((await host.api('GET', route + '/history')).body)
  assert.match(await history(), /capture#1/)
  assert.doesNotMatch(await history(), /casual|discarded-audio|synthetic-offer|opaque|synthetic-live-key/)
  // A spoken Stop cancels the real tool waiting for a frame. The receipt is display-only.
  peer.respond = () => [{ type: 'function_call', name: 'ctl', call_id: 'inFlight', arguments: JSON.stringify({ command: 'live frame' }) }]
  peer.input(' Look again.', 6200); peer.delegate('look', 6400)
  await until(() => call.events.filter(e => e.type === 'frame').length === 2, 'frame tool waiting')
  peer.input(' Stop that task.', 7400); peer.delegate('stop', 7600)
  await peer.report('stop')
  await until(() => call.events.some(event => event.state === 'stopped'), 'confirmed stop')
  await until(async () => (await history()).includes('live-stop'), 'stop receipt')
  assert.equal(requests.length, 3)
  let release
  const held = new Promise(done => { release = done })
  peer.respond = async () => { await held; return [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'After hangup.' }] }] }
  peer.input(' Start another job.', 9000); peer.delegate('second', 9200)
  await until(() => requests.length === 4, 'second job began')
  assert.doesNotMatch(JSON.stringify(requests.at(-1).input), /Stop that task|live-stop/)
  peer.send({ type: 'session.usage.updated', usage: { seconds: 14 } })
  call.send({ type: 'hangup' })
  await call.wait('closed')
  assert.equal(reports.filter(message => message.type === 'session.close').length, 1)
  release()
  await until(async () => (await history()).includes('After hangup.'), 'job survived hangup')
  async function expectFrameError(error) {
    const index = requests.length + 1
    peer.respond = (_, i) => i === index
      ? [{ type: 'function_call', name: 'ctl', call_id: 'frame-' + i, arguments: JSON.stringify({ command: 'live frame' }) }]
      : finish()
    assert.equal((await host.api('POST', route + '/message', { text: 'Capture a frame.' })).status, 202)
    await until(() => requests.length >= index + 1, 'frame tool failure returned to the Session')
    assert.match(JSON.stringify(requests.at(-1).input.at(-1)), error)
  }
  await expectFrameError(/no live call/i)
  const disconnected = connect()
  await disconnected.wait('ready')
  disconnected.send({ type: 'offer', sdp: 'another-offer' })
  await disconnected.wait('answer')
  await expectFrameError(/not sharing a camera or screen/)
  disconnected.send({ type: 'video', source: 'camera', generation: 1 })
  await expectFrameError(/Timed out capturing/)
  assert.equal(reports.filter(event => event.content?.includes('camera')).length, 1)
  peer.send({ type: 'session.usage.updated', usage: { seconds: 14 } })
  peer.input(' Never submitted.', 300); peer.delegate('pending', 500)
  peer.close()
  const [code] = await once(disconnected.socket, 'close')
  assert.equal(disconnected.events.at(-1)?.code, 'sideband', JSON.stringify({ code, events: disconnected.events }))
  assert.doesNotMatch(await history(), /Never submitted/)
  // The same Session is available again as soon as the browser sees the disconnect.
  const fatal = connect()
  assert.equal(JSON.parse((await once(fatal.socket, 'message'))[0]).type, 'ready')
  fatal.send({ type: 'offer', sdp: 'synthetic-offer' })
  await fatal.wait('answer')
  peer.send({ type: 'error', error: { code: 'server_error' } })
  assert.equal((await fatal.wait('error')).code, 'upstream')
  // A real redacting model route restores the email to local history, but Live
  // only receives the wire answer and the authorized wire summary.
  async function redial() {
    const next = connect()
    await next.wait('ready')
    next.send({ type: 'offer', sdp: 'context-offer' })
    await next.wait('answer')
    return next
  }
  const guarded = await redial()
  assert(background().recent.some(row => row.role === 'user' && row.text === 'Capture a frame.'))
  assert.doesNotMatch(JSON.stringify(background()), /input_image|inlineData|functionResponse|live-stop|no live call|Stop that task/)
  const answer = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
  const marker = body => JSON.stringify(body.input).match(/\[\[PRIVATE_[0-9a-f]{16}\]\]/)?.[0]
  const technical = 'Use `a/b` when x=3. '
  // The known address straddles the chat cutoff. The second address is only
  // in the brief, so the detector must see past that field's cutoff too.
  const brief = 'Current contact: ' + 'x '.repeat(305) + 'other@example.test more'
  await writeFile(join(host.work, 'brief.md'), brief)
  const bind = requests.length + 1
  peer.respond = (body, i) => i === bind ? [
    { type: 'function_call', name: 'ctl', call_id: 'bind', arguments: JSON.stringify({ command: 'session brief brief.md' }) },
    { type: 'function_call', name: 'ctl', call_id: 'name', arguments: JSON.stringify({ command: `session rename "Mail ${marker(body)}"` }) },
  ] : answer(technical + marker(body))
  peer.input('w '.repeat(154) + address + ' and more', 200); peer.delegate('idle', 400)
  assert.equal((await peer.report('idle')).content, technical + '[redacted]')
  assert((await history()).includes(technical + address))
  guarded.send({ type: 'hangup' }); await guarded.wait('closed')

  let finishEarlier
  const earlier = new Promise(resolve => { finishEarlier = resolve })
  const start = requests.length
  const long = '第一段。' + '路径 /out 与 `tools`。'.repeat(30) + '操作成功。'
  peer.respond = async (body, i) => {
    const hidden = marker(body)
    if (i === start + 1) return [{ type: 'function_call', name: 'run_script', call_id: 'activity',
      arguments: JSON.stringify({ summary: 'Processing ' + hidden, code: 'return "not-a-caption"' }) }]
    if (i === start + 2) { await earlier; return answer('Earlier unrelated work.') }
    return answer(long + hidden)
  }
  assert.equal((await host.api('POST', route + '/message', { text: 'Begin ordinary work.' })).status, 202)
  await until(() => requests.length === start + 2, 'chat tool ran')
  detectorDown = true
  const unavailable = await redial()
  assert.deepEqual(background(), { name: 'call', activity: 'Processing [redacted]' })
  unavailable.send({ type: 'hangup' }); await unavailable.wait('closed')
  detectorDown = false
  const before = detections.length
  const busy = connect()
  await busy.wait('ready')
  await until(() => detections.length > before, 'snapshot detection runs while gathering ICE')
  busy.send({ type: 'offer', sdp: 'busy-offer' }); await busy.wait('answer')
  assert.equal(detections.length, before + 1)
  assert(!detections.at(-1).includes(address))
  assert(detections.at(-1).includes('other@example.test'))
  assert.equal(background().name, 'Mail [redacted]')
  assert.match(background().brief, /\[redacted\]/)
  assert(background().recent.some(row => row.role === 'user' && row.text.endsWith('[redacted] …')))
  assert.equal(background().activity, 'Processing [redacted]')
  assert(background().recent.some(row => row.text === technical + '[redacted]'))
  assert.doesNotMatch(JSON.stringify(background()), /not-a-caption|function_call|run_script/)
  peer.input(' Tell me the status.', 300); peer.delegate('mixed', 500)
  assert.match((await peer.report('mixed')).content, /Processing \[redacted\]/)
  finishEarlier()
  await until(() => busy.events.some(e => e.state === 'completed'), 'mixed terminal reply')
  const mixed = reports.filter(e => e.delegation_id === 'mixed')
  assert.equal(mixed.filter(e => e.type === 'session.commentary.append').length, 2)
  const parts = mixed.slice(mixed.findIndex(e => e.type === 'session.commentary.append') + 1)
  assert(parts.length > 1 && parts.slice(0, -1).every(e => e.type === 'session.thinking.append'))
  assert.equal(parts.at(-1).type, 'session.commentary.append')
  assert.equal(parts.map(e => e.content).join(''), long + '[redacted]')
  assert.doesNotMatch(JSON.stringify(reports), /Earlier unrelated work|not-a-caption/)
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Session background|activity.*Processing \[redacted\]/)
  busy.send({ type: 'hangup' }); await busy.wait('closed')
  assert.doesNotMatch(JSON.stringify([offers, reports]), /pilot@|other@|PRIVATE_|FW_SECRET/)
  assert.deepEqual(failures, [])
  assert.doesNotMatch(host.output, /synthetic-live-key|synthetic-offer|discarded-audio/)
  await host.stop()
} catch (error) { console.error(failures, host.output); throw error }
finally { await cleanup() }
