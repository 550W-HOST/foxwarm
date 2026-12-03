// A Main-like Node protocol peer for the Foxwarm Node app qualification: it accepts the app's
// /node_ws connection with the credential it issued, registers it, answers Session events and
// can play Main's close signals (removed, replaced, incompatible) and outages.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'

// ws comes from the isolated driver install (NODE_PATH), not the repository dependencies.
const { WebSocketServer } = createRequire(import.meta.url)('ws')

export class NodePeer {
  constructor() {
    this.frames = []
    this.connections = []
    this.credentials = new Map()
    this.incompatible = false
    this.acknowledge = true
    this.port = 0
    this.sequence = 0
  }

  get url() { return `http://127.0.0.1:${this.port}` }

  // The credential that explicit creation would return for a Node.
  issue(nodeId, token) { this.credentials.set(nodeId, token) }

  async start(port = this.port) {
    this.http = createServer((request, response) => { response.statusCode = 404; response.end() })
    this.server = new WebSocketServer({ server: this.http, path: '/node_ws' })
    this.server.on('connection', (socket, request) => this.accept(socket, request))
    this.http.listen(port, '127.0.0.1')
    await once(this.http, 'listening')
    this.port = this.http.address().port
  }

  // Main stopped: connections drop and new attempts are refused.
  async stop() {
    for (const connection of this.connections) connection.socket.terminate()
    this.server.close()
    this.http.closeAllConnections?.()
    await new Promise(done => this.http.close(done))
  }

  accept(socket, request) {
    const query = new URL(request.url, this.url).searchParams
    const connection = { socket, nodeId: query.get('id'), registered: false, closed: null, index: this.connections.length }
    this.connections.push(connection)
    socket.on('error', () => {})
    socket.on('close', (code, reason) => { connection.closed = { code, reason: reason.toString() } })
    if (this.credentials.get(connection.nodeId) !== query.get('auth')) {
      socket.close(1008, 'Invalid node credentials')
      return
    }
    socket.on('message', bytes => {
      const value = JSON.parse(bytes)
      this.frames.push({ connection, value })
      if (value.type === 'node_register') {
        connection.registration = value
        socket.send(JSON.stringify(this.incompatible
          ? { type: 'registered', nodeId: connection.nodeId, nodeProtocol: { negotiated: 5, master: { min: 5, max: 6 } } }
          : { type: 'registered', nodeId: connection.nodeId, nodeProtocol: { negotiated: 3, master: { min: 1, max: 3 } } }))
        connection.registered = !this.incompatible
      }
      if (value.type === 'session_event') {
        if (value.execId && this.acknowledge) socket.send(JSON.stringify({ type: 'session_event_accepted', requestId: value.requestId }))
        if (!value.execId) socket.send(JSON.stringify({ type: 'cli_response', requestId: value.requestId, ok: true, result: { queued: true } }))
      }
    })
  }

  // The newest open, registered connection.
  get current() {
    return [...this.connections].reverse().find(connection => connection.registered && !connection.closed)
  }

  close(code, reason) { this.current?.socket.close(code, reason) }

  send(connection, frame) { connection.socket.send(JSON.stringify(frame)) }

  // A tool call on the current connection; resolves with its response or error frame.
  async tool(name, args, extra = {}, timeout = 60000) {
    const connection = this.current
    if (!connection) throw new Error('No registered connection for ' + name)
    const callId = 'qualify-' + ++this.sequence
    this.send(connection, { type: 'tool_call', callId, tool: name, sessionId: 'main/owned', agentName: 'main', args, ...extra })
    return await until(() => this.frames.find(row => row.value.callId === callId && ['tool_call_response', 'tool_call_error'].includes(row.value.type))?.value, name + ' reply', timeout)
  }

  framesOf(type) { return this.frames.filter(row => row.value.type === type).map(row => row.value) }
}

export async function until(check, label, timeout = 30000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) { last = error }
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error('Timed out: ' + label + (last ? ' (' + last.message + ')' : ''))
}

// The pairing link exactly as the WebUI composes it: unpadded base64url of the payload JSON.
export function pairingLink(baseUrl, nodeId, authToken) {
  const payload = { type: 'foxwarm-node', version: 1, baseUrl, nodeId, authToken }
  return 'foxwarm-node://pair?p=' + Buffer.from(JSON.stringify(payload)).toString('base64url')
}
