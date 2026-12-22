import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { createHostFixture, until } from './mainHostFixture.mjs'

// A disposable Main with a real Session, a scripted Responses provider and an independent
// Live HTTP/sideband peer. Browser tests can supply a real second RTCPeerConnection.
export async function createLiveFixture(options = {}) {
  const host = await createHostFixture('live-call', options)
  const offers = [], requests = [], reports = [], failures = [], connections = []
  let event = 0, sideband
  const peer = {
    answer: () => 'synthetic-answer',
    respond: () => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Lookup complete.' }] }],
    send(message) { sideband.send(JSON.stringify({ event_id: `e${++event}`, ...message })) },
    input(text, start, end = start + 200, extra = {}) {
      peer.send({ type: 'session.input_transcript.delta', start_ms: start, end_ms: end, delta: text, ...extra })
    },
    delegate(id, offset, target = 'client') {
      peer.send({ type: 'session.delegation.created', offset_ms: offset, delegation: { id, target } })
    },
    report: (id, type = 'session.commentary.append') => until(() => reports.find(r => r.delegation_id === id && r.type === type), `report for ${id}`),
    close: () => sideband.terminate(),
  }
  const api = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk
      const body = JSON.parse(raw)
      if (request.url === '/v1/classify' && options.classify) {
        const entities = options.classify(body.text)
        response.writeHead(entities ? 200 : 503, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ entities, offset_unit: 'utf8_bytes', input_bytes: Buffer.byteLength(body.text), input_tokens: body.text.length }))
      } else if (request.url === '/v1/live/sessions') {
        assert.equal(request.headers.authorization, 'Bearer synthetic-live-key')
        offers.push(body)
        const answer = await peer.answer(body.transport.sdp)
        response.writeHead(201, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ session: { id: 'opaque/id' }, transport: { sdp: answer } }))
      } else {
        assert.match(request.url, /\/responses$/)
        requests.push(body)
        const output = await peer.respond(body, requests.length)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
      }
    } catch (error) { failures.push(error.stack); response.writeHead(500); response.end() }
  })
  const sockets = new WebSocketServer({ server: api })
  sockets.on('connection', (socket, request) => {
    connections.push([request.url, request.headers.authorization])
    sideband = socket
    socket.on('message', raw => {
      const message = JSON.parse(raw)
      reports.push(message)
      if (message.type === 'session.close') {
        peer.send({ type: 'session.closed', usage: { seconds: 16, active_seconds: 16, paused_seconds: 0 } })
      } else peer.send({ type: message.type + 'ed', client_event_id: message.event_id })
    })
    peer.send({ type: 'session.started', session: { id: 'opaque/id' } })
  })
  api.listen(0, '127.0.0.1'); await once(api, 'listening')
  const baseUrl = `http://127.0.0.1:${api.address().port}/v1`
  await writeFile(host.modelPath, JSON.stringify({
    default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl, models: ['wire'],
      textRedaction: options.classify ? { enabled: true, endpoint: baseUrl + '/classify', threshold: 0.5 } : undefined,
    } },
    live: { baseUrl, apiKey: 'synthetic-live-key' },
  }))
  if (options.prefix) options.publicRoot = host.origin + options.prefix + '/'
  await appendFile(join(host.data, 'state/config.yaml'), `\nurl: ${host.origin}${options.prefix || ''}\naccess:\n  identities:\n    visitor: { token: synthetic-visitor, surfaces: {webui: {sessions: [main/*]}} }\n`)
  async function cleanup() {
    for (const socket of sockets.clients) socket.terminate()
    sockets.close(); api.close(); api.closeAllConnections()
    await host.cleanup()
  }
  try {
    await host.start()
    const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'call' })
    assert(created.status < 300)
    const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
    return { host, peer, offers, requests, reports, connections, failures, sessionId, route, cleanup }
  } catch (error) { await cleanup(); throw error }
}
