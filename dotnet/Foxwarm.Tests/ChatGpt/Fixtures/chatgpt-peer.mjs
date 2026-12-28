// A loopback stand-in for Sign in with ChatGPT and the plan's Responses API, shared by the managed
// tests (ChatGptPeer.cs) and the browser tests. Run directly it prints {"url"} and stops with stdin.
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'

const PLAN = 'chatgpt.tokens.use.direct'
// Request fields OpenAI documents as unsupported on this route.
const UNSUPPORTED = ['background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation', 'user']
const model = (slug, display_name, context_window, extra = {}) => ({
  slug, display_name, visibility: 'list', context_window, max_context_window: 872000, input_modalities: ['text', 'image'],
  supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'].map(effort => ({ effort })), default_reasoning_level: 'medium', ...extra,
})

export async function createChatGptPeer() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' }
  const codes = new Map(), access = new Map(), refresh = new Map(), sockets = new Set()
  const state = {
    decision: 'approve', subject: 'user-1', email: 'you@example.com', tokenSeconds: 3600, renewSeconds: 3240,
    wrongNonce: false, wrongSignature: false, modelsStatus: 200, refreshStatus: 0, refreshError: null,
    refreshDelayMs: 0, exchangeDelayMs: 0, modelsDelayMs: 0, revokeStatus: 200, lists: 0,
    models: [
      model('gpt-6.3-astra', 'GPT-6.3 Astra', 500000), model('gpt-6.2-sol', 'GPT-6.2 Sol', 272000),
      model('gpt-hidden', 'Hidden', 272000, { visibility: 'hide' }),
    ],
    // Errors for the next Responses requests: {status, code, param} or {status, body};
    // with afterOutput, the stream fails after its first text.
    failures: [], reply: 'Hello from your ChatGPT plan.', upgrades: 0, handshakeFailure: null,
    authorizations: [], exchanges: 0, refreshes: 0, revocations: 0, clients: 0, requests: [],
  }
  const b64 = value => Buffer.from(value).toString('base64url')
  const jwt = claims => {
    const text = b64(JSON.stringify({ alg: 'RS256', kid: jwk.kid })) + '.' + b64(JSON.stringify(claims))
    const signature = createSign('RSA-SHA256').update(text).sign(privateKey)
    if (state.wrongSignature) signature[0] ^= 1
    return text + '.' + signature.toString('base64url')
  }
  const issue = (grant, nonce) => {
    const now = Math.floor(Date.now() / 1000)
    const tokens = { access_token: 'cgpt-access-' + randomBytes(18).toString('hex'), refresh_token: 'cgpt-refresh-' + randomBytes(18).toString('hex') }
    access.set(tokens.access_token, { grant, expires: now + state.tokenSeconds })
    refresh.set(tokens.refresh_token, grant)
    return {
      ...tokens, token_type: 'Bearer', expires_in: state.tokenSeconds, earliest_refresh_at: now + state.renewSeconds, scope: grant.scope,
      ...(nonce ? { id_token: jwt({ iss: url, aud: grant.client, sub: grant.subject, email: grant.email, exp: now + 3600, iat: now, nonce: state.wrongNonce ? 'other' : nonce }) } : {}),
    }
  }
  const body = async request => { const parts = []; for await (const part of request) parts.push(part); return Buffer.concat(parts).toString() }
  const send = (response, status, value) => { response.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_fixture' }); response.end(value === undefined ? '' : JSON.stringify(value)) }
  const sleep = ms => new Promise(done => setTimeout(done, ms))
  const authorized = request => {
    const entry = access.get(String(request.headers.authorization || '').replace(/^Bearer /, ''))
    return entry && entry.expires > Date.now() / 1000 && entry.grant.scope.split(' ').includes(PLAN) ? entry.grant : null
  }

  // Validates one Responses body like the real route; returns an error or the events of a reply.
  function respond(headers, payload, transport) {
    state.requests.push({ transport, headers, body: payload })
    const failure = state.failures.shift()
    if (failure && !failure.afterOutput) return { error: { status: failure.status, body: failure.body ?? { error: { code: failure.code, message: 'Fixture ' + failure.code, param: failure.param ?? null, type: 'invalid_request_error' } } } }
    const unsupported = UNSUPPORTED.find(field => field in payload)
      || (payload.input || []).some?.(item => item.type === 'configuration_update' || item.role === 'system') && 'input'
      || (payload.tools || []).some(tool => tool.type === 'image_generation') && 'tools'
      || payload.store !== false && 'store'
      || transport === 'http' && payload.stream !== true && 'stream'
    if (unsupported) return { error: { status: 400, body: { error: { code: 'subscription_sharing_unsupported_capability', message: 'Unsupported.', param: unsupported } } } }
    const id = 'resp_' + randomBytes(8).toString('hex')
    const item = { type: 'message', id: 'msg_' + id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: state.reply, annotations: [] }] }
    const base = { id, object: 'response', model: payload.model, prompt_cache_key: headers.session_id ?? null }
    const events = [
      { type: 'response.created', response: { ...base, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: state.reply },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { ...base, status: 'completed', output: [item], usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1020 } } },
    ]
    return { events: failure ? [...events.slice(0, 3), { type: 'response.failed', response: { ...base, status: 'failed', output: [], error: { code: failure.code, message: 'Fixture ' + failure.code } } }] : events }
  }

  const server = createServer(async (request, response) => {
    const target = new URL(request.url, url)
    const route = request.method + ' ' + target.pathname
    if (route === 'GET /fixture/state') return send(response, 200, { ...state, renewable: refresh.size })
    if (route === 'POST /fixture/state') { Object.assign(state, JSON.parse(await body(request))); return send(response, 200, {}) }
    if (route === 'POST /fixture/disconnect') { access.clear(); refresh.clear(); return send(response, 200, {}) }
    if (route === 'POST /fixture/expire-access') { access.clear(); return send(response, 200, {}) }
    if (route === 'GET /.well-known/jwks.json') return send(response, 200, { keys: [jwk] })
    if (route === 'GET /api/accounts/authorize') {
      const query = Object.fromEntries(target.searchParams)
      state.authorizations.push(query)
      const redirect = new URL(query.redirect_uri)
      redirect.searchParams.set('state', query.state)
      // The consent page, open until the test decides.
      if (state.decision === 'hold') { response.writeHead(200, { 'content-type': 'text/html' }); return response.end('<title>Consent</title>Consent') }
      if (state.decision === 'decline') redirect.searchParams.set('error', 'access_denied')
      else {
        const client = query.client_id === 'dynamic_agent_client' ? 'oaiapp_fixture_' + ++state.clients : query.client_id
        const scope = state.decision === 'identity' ? 'openid profile email offline_access' : query.scope
        const code = randomBytes(12).toString('hex')
        codes.set(code, { query, client, scope, subject: state.subject, email: state.email })
        // Only a new registration returns its client ID.
        for (const [key, value] of Object.entries({ code, scope, iss: url, ...(client === query.client_id ? {} : { client_id: client }) })) redirect.searchParams.set(key, value)
      }
      response.writeHead(302, { location: redirect.href }); return response.end()
    }
    if (route === 'POST /api/accounts/oauth/token') {
      const form = Object.fromEntries(new URLSearchParams(await body(request)))
      if (form.grant_type === 'authorization_code') {
        state.exchanges++
        await sleep(state.exchangeDelayMs)
        const pending = codes.get(form.code); codes.delete(form.code)
        const challenge = createHash('sha256').update(form.code_verifier || '').digest('base64url')
        if (!pending || pending.client !== form.client_id || pending.query.redirect_uri !== form.redirect_uri || pending.query.code_challenge !== challenge || form.resource !== url + '/v1')
          return send(response, 400, { error: 'invalid_grant' })
        return send(response, 200, issue({ client: pending.client, scope: pending.scope, subject: pending.subject, email: pending.email }, pending.query.nonce))
      }
      state.refreshes++
      if (state.refreshStatus) return send(response, state.refreshStatus, { error: state.refreshError ?? 'server_error' })
      const grant = refresh.get(form.refresh_token)
      if (!grant || grant.client !== form.client_id) return send(response, 400, { error: 'invalid_grant' })
      refresh.delete(form.refresh_token)
      const replacement = issue(grant)
      await sleep(state.refreshDelayMs)
      return send(response, 200, replacement)
    }
    if (route === 'POST /api/accounts/oauth/revoke') {
      state.revocations++
      if (state.revokeStatus !== 200) return send(response, state.revokeStatus, {})
      const form = Object.fromEntries(new URLSearchParams(await body(request)))
      const grant = refresh.get(form.token)
      if (grant && grant.client === form.client_id && form.token_type_hint === 'refresh_token') {
        refresh.delete(form.token)
        for (const [token, entry] of access) if (entry.grant === grant) access.delete(token)
      }
      response.writeHead(200); return response.end()
    }
    if (target.pathname.startsWith('/v1/') && !authorized(request)) return send(response, 401, { detail: { error_code: 'invalid_token' } })
    if (route === 'GET /v1/models') {
      const status = state.modelsStatus
      state.lists++
      await sleep(state.modelsDelayMs)
      return send(response, status, status === 200 ? { models: state.models } : { error: { code: status === 403 ? 'subscription_sharing_user_not_eligible' : 'server_error' } })
    }
    if (route === 'POST /v1/responses') {
      const result = respond(request.headers, JSON.parse(await body(request)), 'http')
      if (result.error) return send(response, result.error.status, result.error.body)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of result.events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      return response.end()
    }
    send(response, 404, { error: { code: 'not_found' } })
  })
  const websocket = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    state.upgrades++
    if (state.handshakeFailure) {
      const { status, code } = state.handshakeFailure
      state.handshakeFailure = null
      const body = JSON.stringify({ error: { code } })
      return socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
    }
    if (!authorized(request)) return socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
    websocket.handleUpgrade(request, socket, head, connection => connection.on('message', data => {
      const { type: _type, ...payload } = JSON.parse(data)
      if (state.failures[0]?.disconnect) {
        state.failures.shift()
        state.requests.push({ transport: 'ws', headers: request.headers, body: payload })
        return connection.terminate()
      }
      const result = respond(request.headers, payload, 'ws')
      if (result.error) return connection.send(JSON.stringify({ type: 'error', status: result.error.status, ...result.error.body }))
      for (const event of result.events) connection.send(JSON.stringify(event))
    }))
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}`
  return { url, state, disconnect() { access.clear(); refresh.clear() }, async close() { for (const socket of sockets) socket.destroy(); await new Promise(done => server.close(done)) } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const peer = await createChatGptPeer()
  console.log(JSON.stringify({ url: peer.url }))
  process.stdin.resume().on('end', () => process.exit(0))
}
