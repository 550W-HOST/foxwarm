import assert from 'node:assert/strict'
import { once } from 'node:events'
import WebSocket from 'ws'
import sharp from 'sharp'
import { createLiveFixture } from './liveCallFixture.mjs'
import { until } from './mainHostFixture.mjs'

const { host, peer, offers, requests, reports, connections, failures, route, cleanup } = await createLiveFixture()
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
  const another = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'fatal' })).body.sessionId
  const fatal = connect(host.token, host.origin.replace('http:', 'ws:') + '/api/sessions/' + encodeURIComponent(another) + '/live')
  await fatal.wait('ready')
  fatal.send({ type: 'offer', sdp: 'synthetic-offer' })
  await fatal.wait('answer')
  peer.send({ type: 'error', error: { code: 'server_error' } })
  assert.equal((await fatal.wait('error')).code, 'upstream')
  assert.deepEqual(failures, [])
  assert.doesNotMatch(host.output, /synthetic-live-key|synthetic-offer|discarded-audio/)
  await host.stop()
} catch (error) { console.error(failures, host.output); throw error }
finally { await cleanup() }
