// Normal .NET Main, original restricted App, live configuration, and held transport/effect boundaries.
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile, readdir, access } from 'node:fs/promises'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import WebSocket from 'ws'
import sharp from 'sharp'
import { chooseManagementSection, createHostFixture, requiredCompactOperations, until } from './mainHostFixture.mjs'
import { restoreStateSnapshot, stateSnapshot } from './stateSeeds.mjs'
import { functionCall } from './ctlModelCalls.mjs'
import { chooseSelectOption } from './selectDriver.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const options = { env: {} }, host = await createHostFixture('scoped-access', options)
options.cwd = host.root
options.publicRoot = host.origin + '/nested/app/'
const route = id => '/api/sessions/' + encodeURIComponent(id)

const requests = [], errors = [], sockets = [], streams = [], browserErrors = [], scopedRequests = []
let heldTurns = 0
let releaseAdmitted, enteredAdmitted, browser, aliceToken = 'synthetic-alice-1'
let candidatePath = join(host.work, 'candidate.yaml')
const admitted = new Promise(done => { enteredAdmitted = done })
const release = new Promise(done => { releaseAdmitted = done })
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const call = functionCall
const peer = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw), text = JSON.stringify(body.input); requests.push(body)
    let output
    if (text.includes('MEMBER-CONTINUE')) {
      heldTurns++
      // Neither attempt settles until its caller stops it. Continue must return before then.
      await once(response, 'close')
      return
    }
    if (text.includes('COMPACTION STARTED:')) {
      const prompt = body.input.filter(row => row.role === 'user').flatMap(row => row.content || []).map(part => part.text || '').join('\n')
      const blocks = requiredCompactOperations(prompt, 'Original records remain in effective Archive.')
      assert(blocks.length); output = [call('compact-plan', 'submit_compact_plan', { replaceAsBlocks: blocks })]
    } else if (text.includes('INSTALL-ACCESS') && !body.input.some(row => row.type === 'function_call_output')) {
      output = [call('install-access', 'set_config', { target: 'config', filePath: candidatePath })]
    } else {
      if (text.includes('ADMITTED-HOLD')) { enteredAdmitted(); await release }
      output = final(text.includes('INSTALL-ACCESS') ? 'INSTALL-DONE' : text.includes('ADMITTED-HOLD') ? 'ADMITTED-DONE' : 'SCOPED-REPLY')
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'scoped-' + requests.length, output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { errors.push(error.stack); response.destroy() }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${peer.address().port}`, models: ['wire'], contextLimit: 100000, asyncCompact: false } } }))
await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n'); await writeFile(join(host.work, 'memory/MEMORY.md'), 'PRIVATE-PROMPT-SNAPSHOT')
const png = await sharp({ create: { width: 3, height: 2, channels: 4, background: { r: 20, g: 110, b: 180, alpha: 1 } } }).png().toBuffer()
await writeFile(join(host.work, 'reference.png'), png)
const seed = await restoreStateSnapshot(stateSnapshot('continuous-history-unreferenced'), host.data)
const seededImage = await readFile(join(host.data, 'state', 'image-blobs', seed.image.blobId.slice(0, 2), seed.image.blobId))
const config = (token = aliceToken, extra = {}) => ({
  url: host.origin + '/nested/app', bot: { httpPort: host.port }, llm: { maxOutput: 713, compactKeepPercent: 0.3 }, channels: { webui: {} },
  access: { identities: { alice: { token, surfaces: { webui: { sessions: ['continuous-alias', 'chat'] }, mcp: {} } }, bob: { token: 'synthetic-bob', surfaces: { webui: { sessions: ['main/*'] } } }, ...extra } },
})
await writeFile(join(host.data, 'state/webui.json'), JSON.stringify({ mode: 'full', sendKeyDefault: 'enter' }))
let current = config()
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify(current))
const exists = path => access(path).then(() => true, () => false)
const saved = async id => JSON.parse(await readFile(join(host.data, 'state/sessions', id + '.json'), 'utf8'))
async function api(token, method, path, body) {
  const response = await fetch(host.origin + '/nested/app' + path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: response.status, body: await response.json().catch(() => ({})) }
}
const admin = (method, path, body) => api(host.token, method, path, body)
const alice = (method, path, body) => api(aliceToken, method, path, body)
const bob = (method, path, body) => api('synthetic-bob', method, path, body)
async function install(next) {
  const raw = '# retained access candidate\r\n' + JSON.stringify(next, null, 2) + '\r\n'
  const result = await admin('POST', '/api/setup/config', { yaml: raw })
  assert.equal(result.status, 200, JSON.stringify(result)); assert.deepEqual(result.body.applied, ['access.identities', 'access.surfaces.mcp', 'channels']); assert.deepEqual(result.body.notApplied, []); assert(!result.body.restartRequired.some(value => value.startsWith('access')))
  assert.equal(await readFile(join(host.data, 'state/config.yaml'), 'utf8'), raw); current = next
  return result
}
async function rotate() { aliceToken = 'synthetic-alice-' + (Number(aliceToken.split('-').at(-1)) + 1); await install(config()) }
async function ws(token, id, projection) {
  const socket = new WebSocket(host.origin.replace('http:', 'ws:') + '/nested/app/api/webui/stream', { headers: { authorization: 'Bearer ' + token } })
  const result = { socket, frames: [], closed: false }; sockets.push(result)
  socket.on('message', raw => result.frames.push(JSON.parse(String(raw)))); socket.on('close', () => { result.closed = true }); socket.on('error', () => {})
  await once(socket, 'open'); socket.send(JSON.stringify({ type: 'set-subscriptions', revision: 1, sessionListActive: false, sessionListIds: [], sessionIds: projection ? [] : [id],
    ...(projection ? { conversations: [{ sessionId: id, projection, expanded: false }] } : {}) }))
  return result
}
async function sse(token, id) {
  const controller = new AbortController(), response = await fetch(host.origin + '/nested/app' + route(id) + '/stream', { headers: { authorization: 'Bearer ' + token }, signal: controller.signal })
  assert.equal(response.status, 200)
  const state = { text: '', closed: false, controller }; streams.push(state)
  state.reading = (async () => { try { for await (const bytes of response.body) state.text += new TextDecoder().decode(bytes) } catch {} finally { state.closed = true } })()
  await until(() => state.text.includes('session-state'), 'SSE state')
  return state
}
async function upload(token, id, filename = 'owned.txt', bytes = Buffer.from('owned attachment')) {
  const form = new FormData(); if (id) form.append('sessionId', id); form.append('file', new Blob([bytes]), filename)
  const response = await fetch(host.origin + '/nested/app/api/upload' + (id ? '?sessionId=' + encodeURIComponent(id) : ''), { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: form })
  return { status: response.status, body: await response.json().catch(() => ({})) }
}
function heldBody(path, token, type, bodyPrefix) {
  let finish
  const result = { closed: false, status: null, done: new Promise(done => { finish = done }) }
  const request = httpRequest(host.origin + '/nested/app' + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': type, 'content-length': Buffer.byteLength(bodyPrefix) + 50000 } }, response => { result.status = response.statusCode; response.resume() })
  request.on('error', () => {}); request.on('close', () => { result.closed = true; finish() }); request.flushHeaders(); request.write(bodyPrefix); result.request = request
  return result
}
async function complete(id, marker) { return until(async () => { const value = await admin('GET', route(id) + '/history'); return !value.body.session.busy && value.body.messages.some(row => row.parts?.some(part => part.text === marker)) && value.body }, marker) }
try {
  await host.start()
  assert.equal((await admin('POST', '/api/sessions', { agentId: 'main', sessionId: 'chat' })).status, 200)
  const adminCookie = await fetch(host.origin + '/nested/app/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: host.token }) })
  assert.equal(adminCookie.headers.get('set-cookie'), null)
  const scopedCookie = await fetch(host.origin + '/nested/app/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: aliceToken }) })
  assert.equal(scopedCookie.headers.get('set-cookie'), null)
  const introspection = await alice('GET', '/api/auth/session'); assert.equal(introspection.body.role, 'webui'); assert.equal(introspection.body.sendKeyDefault, 'enter'); assert.deepEqual(new Set(introspection.body.sessionIds), new Set([seed.parent, 'chat'])); assert.equal(introspection.body.features.commands, false)
  assert((await bob('GET', '/api/auth/session')).body.sessionIds.includes('chat'), 'Agent scope includes unprefixed main identity')
  for (const [method, path, body] of [['GET', '/api/setup/status'], ['GET', '/api/models'], ['GET', route('chat') + '/state'], ['GET', route('chat') + '/debug-file'], ['GET', '/api/nodes'], ['POST', '/api/download/sign', { path: join(host.work, 'reference.png') }], ['POST', '/api/sessions', { sessionId: 'forbidden' }], ['GET', route('chat') + '/nodes'], ['POST', route('chat') + '/node', { nodeId: 'master' }], ['GET', '/vscode-web'], ['GET', '/api/vscode-web/fs/workspace-roots'], ['GET', '/api/vscode-web/git/status'], ['GET', '/api/session-list/search?q=chat'], ['GET', '/api/history/search?query=chat&view=compact']]) {
    assert.equal((await alice(method, path, body)).status, 403, path)
  }
  assert.equal((await api('synthetic-mcp-only', 'POST', '/mcp', {})).status, 401)
  const rejectedBefore = requests.length
  for (const body of [{ text: '/stop' }, { text: ' @main /session clear' }, { text: 'ordinary', parts: [{ text: '/stop' }] }, { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] }, { text: 'ordinary', parts: [{ text: 'ordinary', system: 'forged' }] }]) {
    assert([400, 403].includes((await alice('POST', route('chat') + '/message', body)).status))
  }
  assert.equal(requests.length, rejectedBefore)
  const aUpload = await upload(aliceToken, 'chat'), bUpload = await upload('synthetic-bob', 'chat')
  assert.equal(aUpload.status, 200); assert.equal(bUpload.status, 200)
  assert.equal((await upload(aliceToken, '')).status, 400)
  assert.equal((await bob('POST', route('chat') + '/message', { text: 'not mine', uploadedFiles: [aUpload.body] })).status, 403)
  assert.equal((await alice('POST', route('chat') + '/message', { text: 'mixed ownership', uploadedFiles: [aUpload.body, bUpload.body] })).status, 403)
  assert(await exists(aUpload.body.path)); assert(await exists(bUpload.body.path))
  assert.equal((await alice('POST', route('chat') + '/message', { text: 'attachment', uploadedFiles: [aUpload.body] })).status, 202); await complete('chat', 'SCOPED-REPLY')
  assert(!await exists(aUpload.body.path)); assert(await exists(bUpload.body.path))
  const history = await alice('GET', route('chat') + '/history'); assert.equal(history.body.persistentMemorySnapshot, null); assert(!JSON.stringify(history).includes('PRIVATE-PROMPT-SNAPSHOT')); assert(!('parentSessionId' in history.body.session)); assert(history.body.session.runtimeState)
  assert.equal((await admin('GET', route('chat') + '/history')).body.persistentMemorySnapshot.includes('PRIVATE-PROMPT-SNAPSHOT'), true)
  const identityMessage = history.body.messages.find(row => row.__meta?.author?.displayName === 'alice')
  assert.ok(identityMessage)
  assert.equal(identityMessage.__meta.sender, undefined)
  assert.ok(requests.some(request => request.input.some(row => row.content?.some?.(part => part.text?.includes('channelType="webui" sender="alice"')))))

  // A real held input body, held multipart upload, WS and SSE are all in flight at rotation.
  const projection = 'commentary=1&communications=all&usage=1'
  const display = await ws(aliceToken, 'chat', projection)
  await until(() => display.frames.some(frame => frame.type === 'conversation-start'), 'scoped Conversation state')
  assert.doesNotMatch(JSON.stringify(display.frames), /PRIVATE-PROMPT-SNAPSHOT|parentSessionId/)
  for (const rejected of [await ws(aliceToken, 'unshared', projection), await ws(aliceToken, 'chat', projection + '&aroundSeq=1')]) {
    await until(() => rejected.closed, 'invalid Conversation subscription')
    assert.ok(rejected.frames.every(frame => !frame.type.startsWith('conversation-')))
  }
  const aliceWs = await ws(aliceToken, 'chat'), bobWs = await ws('synthetic-bob', 'chat')
  await until(() => aliceWs.frames.some(frame => frame.type === 'subscriptions-applied') && bobWs.frames.some(frame => frame.type === 'subscriptions-applied'), 'WS snapshots')
  const aliceSse = await sse(aliceToken, 'chat'), bobSse = await sse('synthetic-bob', 'chat')
  const heldInput = heldBody(route('chat') + '/message', aliceToken, 'application/json', '{"text":"NEVER-ADMITTED')
  const heldUpload = heldBody('/api/upload?sessionId=chat', aliceToken, 'multipart/form-data; boundary=held', '--held\r\nContent-Disposition: form-data; name="sessionId"\r\n\r\nchat\r\n--held\r\nContent-Disposition: form-data; name="file"; filename="held.txt"\r\nContent-Type: text/plain\r\n\r\npartial')
  const oldToken = aliceToken; await rotate()
  await until(() => display.closed && aliceWs.closed && aliceSse.closed && heldInput.closed && heldUpload.closed, 'selective transport and body revocation')
  assert(!bobWs.closed); assert(!bobSse.closed)
  bobWs.socket.send(JSON.stringify({ type: 'set-subscriptions', revision: 2, sessionListActive: false, sessionListIds: [], sessionIds: ['chat'] }))
  await until(() => bobWs.frames.some(frame => frame.type === 'subscriptions-applied' && frame.revision === 2), 'unrelated WS remains functional')
  assert.equal((await api(oldToken, 'GET', '/api/auth/session')).status, 401)
  assert.equal((await bob('GET', '/api/auth/session')).status, 200)
  assert.equal((await bob('POST', route(seed.parent) + '/message', { text: 'wrong session', uploadedFiles: [bUpload.body] })).status, 403)
  assert(!JSON.stringify(requests).includes('NEVER-ADMITTED'))
  assert(await exists(bUpload.body.path), 'unrelated staged upload survives rotation')

  // An unrelated surface edit must not reset a live browser or its upload owner.
  const stableWs = await ws(aliceToken, 'chat'); await until(() => stableWs.frames.some(frame => frame.type === 'subscriptions-applied'), 'stable WS')
  const stableUpload = await upload(aliceToken, 'chat')
  const webUiOnly = config(); delete webUiOnly.access.identities.alice.surfaces.mcp
  const webUiOnlyResult = await admin('POST', '/api/setup/config', { yaml: JSON.stringify(webUiOnly) }); assert.equal(webUiOnlyResult.status, 200)
  assert(!stableWs.closed); assert(await exists(stableUpload.body.path)); assert.equal((await alice('GET', '/api/auth/session')).status, 200)
  await install(config())
  const forbiddenWs = await ws(aliceToken, 'chat'); forbiddenWs.socket.send(JSON.stringify({ type: 'set-subscriptions', revision: 2, sessionListActive: true, sessionListIds: ['main'], sessionIds: ['chat'] }))
  await until(() => forbiddenWs.closed, 'catalog subscription rejection'); assert(!forbiddenWs.frames.some(frame => frame.type.startsWith('session-list-')))
  const logsWs = await ws(aliceToken, 'chat'); logsWs.socket.send(JSON.stringify({ type: 'set-subscriptions', revision: 2, sessionListActive: false, sessionListIds: [], sessionIds: ['chat'], logs: { id: 'forbidden-log-view' } }))
  await until(() => logsWs.closed, 'log subscription rejection'); assert(!logsWs.frames.some(frame => frame.type.startsWith('logs-')))

  // Exact aliases follow moves; Agent scopes follow actual membership and close stale streams.
  const movingSse = await sse('synthetic-bob', seed.parent)
  assert.equal((await admin('POST', '/api/agents', { agentId: 'team' })).status, 201)
  assert.equal((await admin('POST', route(seed.parent) + '/message', { text: '/session move --new-agent-name team --new-session-id moved' })).status, 200)
  await until(() => movingSse.closed, 'stale canonical SSE closes after move')
  assert.equal((await alice('GET', route('continuous-alias') + '/history')).status, 200)
  assert.equal((await bob('GET', route('team/moved') + '/history')).status, 403)
  assert.equal((await admin('POST', '/api/sessions', { agentId: 'main', sessionId: 'future' })).status, 200)
  assert((await bob('GET', '/api/sessions')).body.sessions.some(row => row.id === 'future'))
  assert((await alice('GET', '/api/sessions')).body.sessions.every(row => Object.keys(row).every(key => ['id', 'displayName', 'busy'].includes(key))))

  // Member work follows the catalog owner, even for an old unprefixed alias. The extra
  // Session is chat-only: excluded from work search (before counts) and task assignment.
  const workerToken = 'synthetic-worker'
  const worker = (method, path, body) => api(workerToken, method, path, body)
  await install(config(aliceToken, { worker: { token: workerToken, surfaces: { webui: { role: 'member', agents: ['team'], sessions: ['chat', 'team/*'] } } } }))
  const workerAuth = (await worker('GET', '/api/auth/session')).body
  const sharing = (await admin('GET', '/api/agents/team/sharing')).body
  assert.equal(sharing.agent.unrestrictedMasterExec, true)
  assert.equal(sharing.agent.unrestrictedSessionAccess, true)
  const status = await worker('GET', '/api/history/status')
  assert.equal(status.status, 200)
  assert.deepEqual(Object.keys(status.body.capabilities), ['historySearch'])
  assert.equal(typeof status.body.capabilities.historySearch.available, 'boolean')
  assert.ok(sharing.identities.some(row => row.id === 'worker' && row.work))
  assert.equal(workerAuth.sendKeyDefault, 'enter')
  assert.equal(workerAuth.role, 'member'); assert.deepEqual(workerAuth.agents, ['team'])
  assert.equal((await worker('GET', route('continuous-alias') + '/history')).status, 200)
  assert.equal((await worker('GET', route('chat') + '/history')).status, 200)
  assert.equal((await worker('POST', route('chat') + '/message', { text: 'ScopeMarker chat' })).status, 202)
  await complete('chat', 'SCOPED-REPLY')
  const created = await worker('POST', '/api/sessions', { agentId: 'team' })
  assert.equal(created.status, 200, JSON.stringify(created)); const work = created.body.sessionId
  assert.ok(work.startsWith('team/'))
  const child = await worker('POST', '/api/sessions', { agentId: 'team', parentSessionId: work })
  assert.equal(child.status, 200, JSON.stringify(child)); assert.equal(child.body.parentSessionId, work)
  assert.match(JSON.stringify((await worker('GET', route(child.body.sessionId) + '/history')).body), /user-child-created/)
  for (const [id, name] of [[work, 'ScopeMarker work'], ['chat', 'ScopeMarker discussion'], ['future', 'ScopeMarker private']]) {
    const renamed = await (id === work ? worker : admin)('POST', route(id) + '/name', { name })
    assert.equal(renamed.status, 200, JSON.stringify(renamed))
  }
  assert.equal((await worker('POST', route(work) + '/message', { text: 'ScopeMarker work' })).status, 202)
  await complete(work, 'SCOPED-REPLY')
  const sidebar = await worker('GET', '/api/session-list/sidebar?mode=flat-time&limit=100')
  assert.equal(sidebar.status, 200, JSON.stringify(sidebar)); assert.ok(sidebar.body.sessions.some(row => row.id === work))
  assert.ok(sidebar.body.sessions.some(row => row.id === 'chat')); assert.ok(!JSON.stringify(sidebar).includes('ScopeMarker private'))
  const search = await worker('GET', '/api/session-list/search?q=ScopeMarker&limit=1')
  assert.equal(search.body.total, 1, JSON.stringify(search)); assert.equal(search.body.sessions[0].id, work); assert.equal(search.body.hasMore, false)
  for (const [method, path, body] of [
    ['GET', '/api/setup/status'], ['GET', '/api/agents'], ['GET', '/api/nodes'], ['GET', '/vscode-web'], ['GET', '/api/terminals'],
    ['GET', route('future') + '/history'], ['GET', route('future') + '/stream'], ['GET', '/api/history/search?query=ScopeMarker&sessionId=chat'],
    ['POST', '/api/sessions', { agentId: 'main' }], ['POST', '/api/sessions', { agentId: 'team', parentSessionId: 'chat' }],
    ['POST', route('chat') + '/name', { name: 'denied' }], ['POST', route('chat') + '/stop'], ['POST', route('chat') + '/fork', {}],
    ['POST', route('chat') + '/model', { model: 'local' }], ['POST', route(work) + '/move', {}], ['DELETE', route(work)],
    ['POST', '/api/session-list/archive', { sessionIds: [work], archived: true }], ['POST', '/api/session-list/archive/preview', { sessionIds: [work] }],
    ['POST', route(work) + '/node', { nodeId: 'master' }], ['POST', route(work) + '/message', { text: '/session clear' }],
  ]) assert.equal((await worker(method, path, body)).status, 403, path)
  assert.equal((await worker('POST', '/api/sessions', { agentId: 'team', sessionId: 'chosen' })).status, 403)
  const fork = await worker('POST', route(work) + '/fork', { displayName: 'Copy' })
  assert.equal(fork.status, 200, JSON.stringify(fork)); assert.ok(fork.body.newSessionId.startsWith('team/'))
  assert.equal((await worker('POST', route(work) + '/stop')).status, 200)
  const resume = route(child.body.sessionId)
  assert.equal((await worker('POST', resume + '/message', { text: 'MEMBER-CONTINUE' })).status, 202)
  await until(() => heldTurns === 1, 'first attempt')
  assert.equal((await worker('POST', resume + '/continue')).status, 409)
  assert.equal((await worker('POST', resume + '/stop')).status, 200)
  await until(async () => !(await worker('GET', resume + '/history')).body.session.busy, 'stopped turn')
  const accepted = await fetch(host.origin + '/nested/app' + resume + '/continue', {
    method: 'POST', signal: AbortSignal.timeout(5000), headers: { authorization: 'Bearer ' + workerToken },
  })
  assert.equal(accepted.status, 204)
  await until(() => heldTurns === 2, 'admitted continuation')
  assert.equal((await worker('POST', resume + '/stop')).status, 200)
  await until(async () => !(await worker('GET', resume + '/history')).body.session.busy, 'stopped continuation')
  assert.equal((await worker('POST', route(work) + '/model', { model: 'unlisted' })).status, 400)
  const task = await worker('POST', '/api/tasks', { title: 'In scope', ownerSessionId: work })
  assert.equal(task.status, 201, JSON.stringify(task))
  const hidden = await admin('POST', '/api/tasks', { title: 'Out of scope', ownerSessionId: 'chat' })
  assert.equal(hidden.status, 201)
  const taskList = await worker('GET', '/api/tasks?limit=1')
  assert.equal(taskList.status, 200, JSON.stringify(taskList))
  assert.equal(taskList.body.total, 1, JSON.stringify(taskList)); assert.equal(taskList.body.tasks[0].id, task.body.task.id)
  assert.equal((await worker('GET', `/api/tasks/${hidden.body.task.id}`)).status, 403)
  for (const ownerSessionId of ['chat', 'future', null]) {
    assert.equal((await worker('POST', '/api/tasks', { title: 'Refused', ownerSessionId })).status, 403)
    assert.equal((await worker('POST', `/api/tasks/${task.body.task.id}/assign`, { ownerSessionId })).status, 403)
  }
  assert.equal((await worker('POST', `/api/tasks/${task.body.task.id}/assign`, { ownerSessionId: fork.body.newSessionId })).status, 200)
  // Completing and cancelling follow the same boundary as every other Task change.
  for (const action of ['complete', 'cancel'])
    assert.equal((await worker('POST', `/api/tasks/${hidden.body.task.id}/${action}`, {})).status, 403)
  assert.equal((await admin('GET', `/api/tasks/${hidden.body.task.id}`)).body.task.status, 'active')
  assert.equal((await worker('POST', `/api/tasks/${task.body.task.id}/complete`, { result: 'Finished' })).status, 200)
  // A denied ID and an absent ID reveal exactly the same thing. A new
  // revision on the same socket must not make the private work visible.
  const memberWs = await ws(workerToken, 'future')
  const refusedFrames = async (id, revision) => {
    await until(() => memberWs.frames.some(f => f.type === 'subscriptions-applied' && f.revision === revision), 'unavailable binding settled')
    assert.equal(memberWs.closed, false)
    assert.deepEqual(memberWs.frames.splice(0).filter(f => f.type !== 'connected'), [
      { type: 'subscriptions-accepted', revision, sessionResolutions: {}, sessionListResolutions: {} },
      { type: 'session-deleted', sessionId: id },
      { type: 'subscriptions-applied', revision },
    ])
  }
  await refusedFrames('future', 1)
  assert.equal((await admin('POST', route('future') + '/message', { text: 'Private activity after rejection' })).status, 202)
  await complete('future', 'SCOPED-REPLY')
  for (const [id, revision] of [['absent', 2], ['future', 3]]) {
    memberWs.socket.send(JSON.stringify({ type: 'set-subscriptions', revision, sessionListActive: false, sessionListIds: [],
      sessionIds: [], conversations: [{ sessionId: id, projection, expanded: false }] }))
    await refusedFrames(id, revision)
  }
  const workWs = await ws(workerToken, work), workSse = await sse(workerToken, work)
  await until(() => workWs.frames.some(frame => frame.type === 'subscriptions-applied'), 'work subscriptions')
  await install(config())
  await until(() => workWs.closed && workSse.closed, 'work revocation')

  // Actual committed effective Archive reference, active reference, unrelated blob, and independent grants.
  const moved = 'team/moved'
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.unreferenced.blobId + '?archiveSeq=150')).status, 403)
  assert.equal((await alice('POST', route(moved) + '/blobs/' + seed.unreferenced.blobId + '/download', { archiveSeq: '150' })).status, 403)
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.image.blobId)).status, 200)
  const activeGrant = await alice('POST', route(moved) + '/blobs/' + seed.image.blobId + '/download', { filename: 'active.png' }); assert.equal(activeGrant.status, 200)
  assert.equal((await admin('POST', route(moved) + '/message', { text: '/compact' })).status, 200)
  await until(async () => !(await saved(moved)).busy && (await saved(moved)).history.some(row => row.__meta?.contextBlock), 'actual compacted authority')
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.image.blobId)).status, 403)
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.image.blobId + '?archiveSeq=150')).status, 200)
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.image.blobId + '?archiveSeq=999999')).status, 403)
  assert.equal((await alice('GET', '/api/blobs/' + seed.image.blobId)).status, 403)
  // A thumbnail needs the same proof as its original, on the same routes, cached or not.
  for (const blobId of [seed.image.blobId, seed.unreferenced.blobId]) assert.equal((await admin('GET', '/api/blobs/' + blobId + '?thumb=1')).status, 200)
  assert.equal((await alice('GET', '/api/blobs/' + seed.image.blobId + '?thumb=1')).status, 403)
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.image.blobId + '?thumb=1')).status, 403)
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.image.blobId + '?archiveSeq=150&thumb=1')).status, 200)
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.unreferenced.blobId + '?archiveSeq=150&thumb=1')).status, 403)
  const archive = await alice('GET', route(moved) + '/history/continuous?afterSeq=149'); assert(archive.body.messages[0].parts.some(part => part.inlineDataRef?.apiPath?.includes('?archiveSeq=150')))
  const grant = await alice('POST', route(moved) + '/blobs/' + seed.image.blobId + '/download', { archiveSeq: '150', filename: 'archive.png' }); assert.equal(grant.status, 200)
  const signed = new URL(grant.body.url, host.origin + '/nested/app' + route(moved) + '/blobs/').href
  await rotate()
  const native = await fetch(signed); assert.equal(native.status, 200); assert.deepEqual(Buffer.from(await native.arrayBuffer()), seededImage)
  const head = await fetch(signed, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(Number(head.headers.get('content-length')), seededImage.length)
  const wrongSession = signed.replace(encodeURIComponent(moved), 'chat'); assert.equal((await fetch(wrongSession)).status, 401)
  assert.equal((await alice('GET', route(moved) + '/blobs/' + seed.image.blobId + '?archiveSeq=150&signature=bad')).status, 200)

  // Already-admitted input is not cancelled or replayed by browser credential revocation.
  assert.equal((await alice('POST', route('chat') + '/message', { text: 'ADMITTED-HOLD' })).status, 202)
  await admitted; await rotate(); releaseAdmitted(); await complete('chat', 'ADMITTED-DONE')
  assert.equal((await saved('chat')).history.filter(row => JSON.stringify(row).includes('ADMITTED-HOLD')).length, 1)
  // Same serialized installer through a real model set_config call, not a second configuration API.
  await writeFile(candidatePath, JSON.stringify(config(aliceToken, { declared: { token: 'synthetic-mcp-only', surfaces: { mcp: {} } } })))
  assert.equal((await admin('POST', '/api/sessions', { agentId: 'main', sessionId: 'installer' })).status, 200)
  assert.equal((await admin('POST', route('installer') + '/message', { text: 'INSTALL-ACCESS' })).status, 202)
  const installed = await complete('installer', 'INSTALL-DONE')
  const instanceMessage = installed.messages.find(row => row.parts.some(part => part.system?.includes('INSTALL-ACCESS')))
  assert.equal(instanceMessage.__meta.author, undefined)
  const time = instanceMessage.parts.find(part => part.system?.includes('INSTALL-ACCESS')).system.match(/time="([^"]+)"/)[1]
  const original = `<foxwarm-message type="channel" channelType="webui" time="${time}" hint="direct user message via channel" seq="1">\nINSTALL-ACCESS\n</foxwarm-message>`
  const wire = requests.flatMap(request => request.input).flatMap(row => row.content ?? []).find(part => part.text?.includes('INSTALL-ACCESS')).text
  assert.deepEqual(Buffer.from(wire), Buffer.from(original))
  const installation = installed.messages.flatMap(row => row.parts).find(part => part.functionResponse?.tool_use_id === 'install-access').functionResponse.response
  assert(JSON.stringify(installation).includes('access.identities')); assert(JSON.stringify(installation).includes('access.surfaces.mcp'))
  assert.equal((await api('synthetic-mcp-only', 'GET', '/api/auth/session')).status, 401)
  assert.notEqual((await api('synthetic-mcp-only', 'POST', '/mcp', {})).status, 200)
  assert.equal((await admin('POST', route('chat') + '/message', { text: '/stop', controlRequestId: 'admin-stop-selected' })).status, 200)
  assert(!bobWs.closed); assert(!bobSse.closed)
  assert(bobWs.frames.some(frame => JSON.stringify(frame).includes('ADMITTED-DONE'))); assert(bobSse.text.includes('ADMITTED-DONE'))

  // Original App chooses the restricted root even when a management hash is requested.
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const context = await browser.createBrowserContext(), page = await context.newPage()
  page.on('pageerror', error => browserErrors.push(error.message)); page.on('request', request => { if (new URL(request.url()).pathname.includes('/api/')) scopedRequests.push(new URL(request.url()).pathname) })
  await page.goto(host.origin + '/nested/app/#setup', { waitUntil: 'networkidle0' }); await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', aliceToken); await page.click('button[type="submit"]')
  await page.waitForSelector('[data-webui-role="webui"] .foxwarm-chat-root'); await waitForWebUiReady(page)
  assert.equal(await page.$('[data-management-center]'), null); assert.equal(await page.$('.foxwarm-model-selector-trigger'), null)
  // Global search belongs to the administrator workbench: the scoped root has no field and no shortcut.
  await page.keyboard.down('Control'); await page.keyboard.press('KeyK'); await page.keyboard.up('Control')
  await new Promise(done => setTimeout(done, 200))
  assert.equal(await page.$('[data-global-search], [data-global-search-field]'), null)
  await chooseSelectOption(page, '[role="combobox"][aria-label="Session"]', moved)
  await page.evaluate(() => { localStorage.setItem('foxwarm_timeline_view_v1', 'conversation') }); await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await chooseSelectOption(page, '[role="combobox"][aria-label="Session"]', moved)
  await page.waitForSelector('[data-continuous-history]')
  // Read upward with the wheel, as a user does, until the earlier page loads and the older
  // lazy image enters the viewport and loads.
  const scroller = await (await page.$('.foxwarm-chat-messages')).boundingBox()
  await page.mouse.move(scroller.x + scroller.width / 2, scroller.y + scroller.height / 2)
  const olderImageLoaded = () => page.evaluate(() => [...document.querySelectorAll('img')].some(image => image.src.includes('/blobs/') && image.naturalWidth === 3))
  for (let step = 0; step < 80 && !await olderImageLoaded(); step++) {
    const before = await page.$eval('.foxwarm-chat-messages', element => ({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      loading: !!document.querySelector('[data-continuous-history]')?.textContent.includes('Loading'),
    }))
    if (before.loading) {
      await page.waitForFunction(previousHeight => {
        const element = document.querySelector('.foxwarm-chat-messages')
        return !document.querySelector('[data-continuous-history]')?.textContent.includes('Loading') || element.scrollHeight !== previousHeight
      }, {}, before.scrollHeight)
      continue
    }
    await page.mouse.wheel({ deltaY: -1500 })
    await page.waitForFunction(before => {
      const element = document.querySelector('.foxwarm-chat-messages')
      if ([...document.querySelectorAll('img')].some(image => image.src.includes('/blobs/') && image.naturalWidth === 3)) return true
      const loading = !!document.querySelector('[data-continuous-history]')?.textContent.includes('Loading')
      return element.scrollTop !== before.scrollTop || element.scrollHeight !== before.scrollHeight || loading
    }, {}, before)
  }
  await page.waitForFunction(() => [...document.querySelectorAll('img')].some(image => image.src.includes('/blobs/') && image.naturalWidth === 3))
  const downloads = join(host.root, 'scoped-native-downloads'); await mkdir(downloads)
  const cdp = await page.createCDPSession(); await cdp.send('Network.enable')
  await context.setDownloadBehavior({ policy: 'allow', downloadPath: downloads })
  let scopedNative = false, signedInApp = false
  const nativeEvidence = []
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/sessions/*/blobs/*/download', requestStage: 'Response' }, { urlPattern: '*signature=*', requestStage: 'Request' }] })
  cdp.on('Fetch.requestPaused', async event => {
    try {
      nativeEvidence.push({ url: event.request.url, status: event.responseStatusCode })
      if (event.responseStatusCode) { signedInApp = true; await cdp.send('Network.clearBrowserCookies') }
      else { scopedNative = true; assert(!Object.keys(event.request.headers).some(key => key.toLowerCase() === 'cookie')) }
      await cdp.send('Fetch.continueRequest', { requestId: event.requestId })
    } catch (error) { errors.push(error.stack) }
  })
  await page.$eval('.foxwarm-image-item', element => element.click())
  await page.waitForSelector('[data-image-preview][open]')
  await page.$eval('[data-image-preview] [data-preview-control="download"]', element => element.click())
  await until(() => exists(join(downloads, 'Image 1')), 'original scoped native cookie-less download').catch(async error => { throw new Error(error.message + ': ' + JSON.stringify({ nativeEvidence, files: await readdir(downloads), alerts: await page.evaluate(() => [...document.querySelectorAll('[role=alert]')].map(node => node.textContent)) })) })
  assert.deepEqual(await readFile(join(downloads, 'Image 1')), seededImage); assert(signedInApp && scopedNative)
  await cdp.send('Fetch.disable')
  assert(!scopedRequests.some(path => /\/(?:models|commands|nodes|setup|code)(?:\/|$)/.test(path)), JSON.stringify(scopedRequests))
  // Proposals are the administrator's: no count, review status or review request from a scoped page.
  assert(!scopedRequests.some(path => /\/api\/proposals(?:\/|$)|\/review(?:\/|$)/.test(path)), JSON.stringify(scopedRequests))
  assert.deepEqual(browserErrors, []); assert.deepEqual(errors, [])
  await context.close()
  const administrator = await host.openApp()
  await administrator.evaluate(() => window.foxwarmTest.switchToSession('chat'))
  await administrator.waitForFunction(() => document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId?.startsWith('chat'))
  await administrator.waitForSelector('.foxwarm-model-selector-trigger')
  assert.equal(await administrator.$('[data-webui-role="webui"]'), null)
  if (process.env.FOXWARM_SCREENSHOT_DIR) {
    await install(config(aliceToken, { claire: { token: workerToken, surfaces: { webui: { role: 'member', agents: ['team'] } } } }))
    const folder = join(process.env.FOXWARM_SCREENSHOT_DIR, 'mainHostScopedAccess.e2e')
    await mkdir(folder, { recursive: true })
    await administrator.setViewport({ width: 1440, height: 900 })
    await administrator.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    for (const locale of ['en', 'zh-CN']) {
      await administrator.evaluate(value => { localStorage.setItem('foxwarm_locale_v1', value); location.hash = 'system' }, locale)
      await administrator.reload()
      await waitForWebUiReady(administrator)
      await chooseManagementSection(administrator, 'agents')
      await (await administrator.waitForSelector('[data-architecture-agent-id="team"]', { visible: true })).click()
      await (await administrator.waitForSelector('[data-architecture-agent-inspector-id="team"] [data-agent-share]', { visible: true })).click()
      await administrator.waitForSelector('[data-agent-sharing] [data-sharing-warning]', { visible: true })
      await administrator.waitForSelector('[data-session-list-loading]', { hidden: true })
      await administrator.screenshot({ captureBeyondViewport: false, path: join(folder, `risk-desktop-${locale}.png`) })
    }
  }
  // An inaccessible URL must not keep the whole subscription union reconnecting or
  // cause the sidebar to replay a branch it can never own. Keep a guest open too.
  const root = host.origin + '/nested/app/'
  const scope = agent => config(aliceToken, { worker: { token: workerToken, surfaces: { webui: { role: 'member', agents: [agent] } } } })
  await install(scope('team'))
  const openAs = async (token, sessionId) => {
    const profile = await browser.createBrowserContext()
    await profile.setCookie({ name: 'foxwarm_token', value: token, url: root, path: '/nested/app/' })
    const tab = await profile.newPage()
    await tab.goto(root + '#tab/' + encodeURIComponent('chat:' + sessionId))
    return tab
  }
  // Move an open chat out of the member's scope. Hold the sidebar
  // refresh so the socket settles the Chat before normal tab fallback.
  const departing = (await worker('POST', '/api/sessions', { agentId: 'team' })).body.sessionId
  assert.ok(departing.startsWith('team/'))
  const reading = await openAs(workerToken, departing)
  await reading.waitForFunction(id => document.querySelector(`[data-chat-session-id="${id}"] [data-composer-action]`)
    && !document.querySelector('[data-chat-connection-status]') && !document.body.innerText.includes('Loading messages'), {}, departing)
  await reading.evaluate(id => {
    window.reopens = 0
    window.denied = false
    const realFetch = window.fetch
    window.fetch = (input, ...rest) => /\/api\/(session-list\/|sessions\/.*\/history)/.test(String(input))
      ? new Promise(() => {}) : realFetch(input, ...rest)
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        window.reopens++
        this.addEventListener('message', event => {
          const frame = JSON.parse(event.data)
          if (frame.type === 'session-deleted' && frame.sessionId === id) window.denied = true
        })
      }
    }
  }, departing)
  assert.equal((await admin('POST', route(departing) + '/message', { text: '/session move --new-agent-name outside --create-agent --new-session-id private-moved' })).status, 200)
  await reading.waitForFunction(() => window.denied && document.body.innerText.includes('Session not found'), { timeout: 10000 })
  await new Promise(resolve => setTimeout(resolve, 1600))
  assert.equal(await reading.evaluate(() => window.reopens), 1)
  assert.doesNotMatch(await reading.evaluate(() => document.body.innerText), /Loading messages|Reconnecting|Disconnected|private-moved/)
  await reading.browserContext().close()
  const member = await openAs(workerToken, 'future')
  const guest = await openAs(aliceToken, moved)
  const composer = '.foxwarm-chat-root [contenteditable="true"]'
  const waitForKey = (tab, mode) => tab.waitForFunction((selector, mode) => {
    const el = document.querySelector(selector)
    return (el?.dataset.placeholder || el?.ariaLabel || '').includes(`· ${mode} to send`)
  }, {}, composer, mode)
  const liveChat = async (agent) => {
    await member.waitForFunction(agent => {
      const id = document.querySelector('[data-chat-session-id]')?.dataset.chatSessionId
      return id && (agent === 'team' ? id.startsWith('team/') : !id.includes('/')) && !document.body.innerText.includes('Reconnecting...')
        && !document.body.innerText.includes('Loading messages…') && decodeURIComponent(location.hash).endsWith(':' + id)
    }, { timeout: 10000 }, agent)
    const requests = []
    const count = request => { if (/session-list\/(group-pages|children|descendant-activity)/.test(request.url())) requests.push(request.url()) }
    member.on('request', count)
    await new Promise(resolve => setTimeout(resolve, 600))
    member.off('request', count)
    assert(requests.length < 9, `the sidebar kept replaying: ${requests.length} requests`)
  }
  await liveChat('team')
  await waitForKey(member, 'Enter'); await waitForKey(guest, 'Enter')
  await member.evaluate(() => localStorage.setItem('foxwarm_send_key_mode_v1', 'modEnter'))
  await member.reload(); await waitForKey(member, 'Ctrl+Enter')
  const changed = member.waitForNavigation()
  await install(scope('main')); await changed
  await liveChat('main'); await waitForKey(member, 'Ctrl+Enter')
  const refused = await worker('GET', route(work) + '/history')
  assert.equal(refused.status, 403); assert.equal(refused.body.code, 'WEBUI_SESSION_NOT_ALLOWED')
  // One request-driven path and one idle page, which only has a WebSocket.
  await member.setOfflineMode(true)
  const cleared = await admin('POST', '/api/setup/config', { yaml: `url: ${host.origin}/nested/app\nbot:\n  httpPort: ${host.port}\nchannels:\n  webui: {}\naccess:\n  identities:\n` })
  assert.equal(cleared.status, 200, JSON.stringify(cleared))
  await member.setOfflineMode(false)
  await member.evaluate(() => fetch('./api/tasks')).catch(() => {})
  for (const tab of [guest, member]) {
    await tab.waitForFunction(() => location.pathname.endsWith('/nested/app/login.html') && document.querySelector('#error')?.textContent.includes('expired'), { timeout: 10000 })
    assert.equal((await tab.cookies()).some(item => item.name === 'foxwarm_token'), false)
  }
  await host.stop()
  console.log(JSON.stringify({ normalHost: true, hostPids: host.hostPids, originalRestrictedApp: true, scopedNativeCookieLess: true, distinctIdentities: true, setupAndToolInstall: true, exactAndAgentMoves: true, activeAndCommittedArchiveImages: true, signedHeadAfterRotation: true, heldHttpWsSseUploadInput: true, admittedEffectsRetained: true, scopedRequests: scopedRequests.length, providerRequests: requests.length }))
} finally {
  releaseAdmitted()
  for (const stream of streams) stream.controller.abort()
  for (const { socket } of sockets) socket.terminate()
  if (browser) await browser.close().catch(() => {})
  await host.cleanup(); await new Promise(done => peer.close(done))
}
