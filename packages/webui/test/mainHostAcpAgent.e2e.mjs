import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import WebSocket, { WebSocketServer } from 'ws'
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
import { functionCall } from './ctlModelCalls.mjs'
import { createHostFixture, requiredCompactOperations, until } from './mainHostFixture.mjs'

// Exercise the real stdio CLI with a v1 client offering no optional features. A private
// transport peer below holds individual receipts across disconnects and a Main crash.
const f = await createHostFixture('acp-agent')
const cwd = join(f.root, 'project'), token = 'synthetic-editor-access'
const messages = [], requests = [], turns = [], processes = new Set(), sockets = new Set()
const message = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const call = (id, tool, args) => [functionCall(id, tool, args)]
const outputs = body => body.input.filter(row => row.type === 'function_call_output').map(row => Array.isArray(row.output) ? row.output.map(item => item.text).join('\n') : row.output)
const model = createServer(async (req, res) => {
  let raw = ''
  for await (const part of req) raw += part
  const body = JSON.parse(raw)
  requests.push(body)
  const step = turns.shift()
  const output = typeof step === 'function' ? await step(body) : step
  if (output === null) return // cancelled by the editor
  if (output === 'reject') {
    res.writeHead(400, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: 'Planner unavailable', type: 'invalid_request_error' } }))
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: output ?? message('finished'), usage: { input_tokens: output?.usage ?? 30, output_tokens: 12 } } }) + '\n\n')
})
const config = { url: f.origin, bot: { httpHost: '127.0.0.1', httpPort: f.port }, vector: false, sessionAutoTitle: false }
function grant(grantId) {
  config.access = { identities: grantId ? { editor: { token, surfaces: { acp: { grantId, agents: ['main'] } } } } : {} }
  return JSON.stringify(config)
}
const install = async id => assert.equal((await f.api('POST', '/api/setup/config', { yaml: grant(id) })).status, 200)
const cli = (args = []) => {
  const native = process.env.FOXWARM_CLI_EXECUTABLE
  const child = spawn(native || join(process.env.DOTNET_ROOT, 'dotnet'), [
    ...native ? [] : [resolve('dotnet/Foxwarm.CliNode/bin/Debug/net10.0/Foxwarm.CliNode.dll')], 'acp', ...args,
  ], { cwd, env: { ...testEnvironment.isolatedApplicationEnv(f.data), HOME: f.root, USERPROFILE: f.root, LOCALAPPDATA: f.root, XDG_DATA_HOME: f.root } })
  processes.add(child)
  child.once('exit', () => processes.delete(child))
  child.stderr.on('data', data => assert(!data.toString().includes(token)))
  createInterface({ input: child.stdout }).on('line', line => messages.push(JSON.parse(line)))
  return child
}
let next = 0, bridge, proxy
const send = frame => bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const take = (match, label) => until(() => {
  const index = messages.findIndex(match)
  return index >= 0 && messages.splice(index, 1)[0]
}, label)
const rpc = (method, params = {}) => {
  const id = ++next
  send({ method, params, id })
  return take(frame => frame.id === id, method)
}
const init = async (clientCapabilities = {}) => {
  bridge = cli()
  assert.equal((await rpc('initialize', { protocolVersion: 2 })).result.protocolVersion, 1)
  const caps = (await rpc('initialize', { protocolVersion: 1, clientCapabilities })).result.agentCapabilities
  assert.deepEqual(caps, { loadSession: true, sessionCapabilities: { list: {}, additionalDirectories: {} } })
}
const args = (sessionId, text) => ({ sessionId, prompt: [{ type: 'text', text }] })
const prompt = (id, text) => rpc('session/prompt', args(id, text))
const permit = () => take(frame => frame.method === 'session/request_permission', 'approval')
const decide = (id, optionId) => send({ id, result: { outcome: { outcome: 'selected', optionId } } })
const cards = () => messages.splice(0).map(frame => frame.params.update).filter(Boolean)
const route = async sessionId => {
  const row = (await f.api('GET', '/api/sessions')).body.sessions.find(row => row.currentNode === 'acp-workspace/' + sessionId)
  assert(row, 'bound Session in WebUI')
  return '/api/sessions/' + encodeURIComponent(row.id)
}
const history = async route => (await f.api('GET', route + '/history')).body
const completed = (route, marker) => until(async () => {
  const view = await history(route)
  return !view.session.busy && JSON.stringify(view.messages).includes(marker) && view
}, marker)

async function checkPairing() {
  const editors = '/api/acp/editors'
  const list = async () => (await f.api('GET', editors)).body
  const manage = body => f.api('POST', editors, body)
  const pair = async (rotate = false) => {
    const child = cli(rotate ? ['rotate'] : ['pair', '--url', f.origin])
    let output = ''
    child.stderr.on('data', bytes => { output += bytes })
    const exited = once(child, 'exit')
    const pending = await until(async () => (await list()).pending?.[0], 'editor pairing')
    await until(() => output.includes(pending.code), 'CLI confirmation code')
    assert.match(pending.code, /^\d{6}$/)
    assert.equal(Boolean(pending.rotate), rotate)
    const approve = { action: 'approve', id: pending.id, agents: ['main'], usage: true, modelSelection: true }
    assert.equal((await manage(approve)).status, 200)
    assert.equal((await manage(approve)).status, 409)
    assert.equal((await exited)[0], 0)
    const profile = JSON.parse(await readFile(join(f.root, 'Foxwarm/acp/profile-default.json'), 'utf8'))
    const state = await list()
    assert(!output.includes(profile.credential) && !JSON.stringify(state).includes(profile.credential))
    return state.editors.find(row => row.device === pending.device && row.id !== 'editor' && row.usage)
  }
  const abandoned = cli(['pair', '--url', f.origin])
  const waiting = await until(async () => (await list()).pending[0], 'request before disconnect')
  abandoned.kill()
  await until(async () => !(await list()).pending.length, 'withdraw abandoned pairing')
  assert.equal((await manage({ action: 'approve', id: waiting.id, agents: ['main'] })).status, 409)
  const unconfirmed = async (credential, device) => {
    const ws = new WebSocket(f.origin.replace('http:', 'ws:') + '/acp_pair', 'foxwarm-acp-v1',
      { headers: credential ? { authorization: 'Bearer ' + credential } : {} })
    sockets.add(ws)
    ws.once('close', () => sockets.delete(ws))
    await once(ws, 'open')
    ws.send(JSON.stringify({ device }))
    const [raw] = await once(ws, 'message')
    const { code } = JSON.parse(raw)
    return { ws, code }
  }
  const approve = item => manage({ action: 'approve', id: item.id, agents: ['main'] })
  const silent = await unconfirmed(null, 'Lost device')
  const firstApproval = approve((await list()).pending[0])
  await once(silent.ws, 'message')
  // A silent device can stay connected without acknowledging the proposed credential.
  assert.equal((await firstApproval).status, 409)
  silent.ws.terminate()
  assert.equal((await list()).editors.length, 1)
  const enrolled = await pair()
  const file = join(f.root, 'Foxwarm/acp/profile-default.json')
  const profile = async () => JSON.parse(await readFile(file, 'utf8'))
  const original = await profile()
  // A new pairing cannot clobber a candidate that its original server could not verify.
  const offline = { ...original, url: 'http://127.0.0.1:0' }
  await writeFile(file + '.pending', JSON.stringify(offline), { mode: 0o600 })
  const blocked = cli(['pair', '--url', f.origin])
  let diagnostic = ''
  blocked.stderr.on('data', data => { diagnostic += data })
  assert.notEqual((await once(blocked, 'exit'))[0], 0)
  assert.match(diagnostic, /--profile/)
  assert.deepEqual(JSON.parse(await readFile(file + '.pending', 'utf8')), offline)
  assert.deepEqual(await profile(), original)
  // Authentication succeeds, but the local profile cannot be replaced. Keep the
  // candidate for recovery even if the rename reports access denied.
  await writeFile(file + '.pending', JSON.stringify(original))
  await rm(file)
  await mkdir(file)
  assert.notEqual((await once(cli(['rotate']), 'exit'))[0], 0)
  assert.deepEqual(JSON.parse(await readFile(file + '.pending', 'utf8')), original)
  await rm(file, { recursive: true })
  // A directory at the candidate path makes atomic replacement fail even as root.
  const failed = cli(['rotate'])
  const failedExit = once(failed, 'exit')
  const item = await until(async () => (await list()).pending[0], 'rotation before failed write')
  await mkdir(file + '.pending')
  assert.equal((await approve(item)).status, 409)
  assert.notEqual((await failedExit)[0], 0)
  await rm(file + '.pending', { recursive: true })
  assert.deepEqual(await profile(), original)
  // Fill the anonymous queue. A rotation still has its own slot.
  const other = await Promise.all(Array.from({ length: 32 }, (_, i) => unconfirmed(null, `device-${i}`)))
  const rotation = await unconfirmed(original.credential, 'Rotation')
  const request = (await list()).pending.find(x => x.code === rotation.code)
  assert.equal(request.rotate, enrolled.id)
  for (const { ws } of other) ws.terminate()
  const uncertain = approve(request)
  const candidate = JSON.parse((await once(rotation.ws, 'message'))[0])
  await writeFile(file + '.pending', JSON.stringify({ url: f.origin, credential: candidate.credential }), { mode: 0o600 })
  // The save receipt never reached Main. On startup discard the rejected candidate
  // and use the still-authorized original without another pairing.
  rotation.ws.terminate()
  assert.equal((await uncertain).status, 409)
  await init({ elicitation: { form: {} }, session: { compaction: {} } })
  const project = await checkOptions()
  await assert.rejects(stat(file + '.pending'), { code: 'ENOENT' })
  assert.deepEqual(await profile(), original)
  // Conversely, lose the final response after Main received the receipt. The next
  // rotation must pick up the installed candidate before authenticating.
  const recovery = await unconfirmed(original.credential, 'Recovery')
  const commit = approve((await list()).pending.find(x => x.code === recovery.code))
  const proposal = JSON.parse((await once(recovery.ws, 'message'))[0])
  await writeFile(file + '.pending', JSON.stringify({ url: f.origin, credential: proposal.credential }), { mode: 0o600 })
  const revoked = once(bridge, 'exit')
  recovery.ws.send(JSON.stringify({ saved: proposal.receipt }))
  assert.equal((await commit).status, 200)
  recovery.ws.terminate()
  await revoked
  assert.deepEqual(await pair(true), enrolled)
  await assert.rejects(stat(file + '.pending'), { code: 'ENOENT' })
  await init()
  assert((await rpc('session/load', { sessionId: project, cwd, mcpServers: [] })).result)
  const baseline = await readFile(join(f.data, 'state/config.yaml'), 'utf8')
  const disconnected = once(bridge, 'exit')
  assert.equal((await manage({ action: 'revoke', id: enrolled.id, grantId: enrolled.grantId })).status, 200)
  await disconnected
  const stale = await f.api('POST', '/api/setup/config', { baseYaml: baseline, yaml: baseline + '\n# edit' })
  assert.equal(stale.status, 409)
  assert(!(await list()).editors.some(row => row.id === enrolled.id))
  const fresh = await pair()
  assert.notEqual(fresh.grantId, enrolled.grantId)
  await init()
  assert.equal((await rpc('session/load', { sessionId: project, cwd, mcpServers: [] })).error.code, -32002)
  const freshClosed = once(bridge, 'exit')
  assert.equal((await manage({ action: 'revoke', id: fresh.id, grantId: fresh.grantId })).status, 200)
  await freshClosed
  cards()
}

async function checkOptions() {
  const setup = { cwd, mcpServers: [] }
  const dirs = [f.root, f.work]
  const invalid = (await rpc('session/new', { ...setup, additionalDirectories: ['relative'] })).error
  assert.equal(invalid.code, -32602)
  assert.match(invalid.message, /relative.*absolute/)
  const missing = join(cwd, 'absent')
  assert.match((await rpc('session/new', { ...setup, additionalDirectories: [missing] })).error.message, /absent.*does not exist/)
  const { sessionId, configOptions } = (await rpc('session/new', { ...setup, additionalDirectories: [cwd, ...dirs, f.root] })).result
  const path = await route(sessionId)
  const update = async name => (await take(x => x.params?.sessionId === sessionId && x.params.update?.sessionUpdate === name, name)).params.update
  const roots = async () => (await rpc('session/list', { cwd })).result.sessions[0].additionalDirectories
  assert.deepEqual(await roots(), dirs)
  assert.equal((await prompt(sessionId, '/compact now')).error.message, '/compact takes no arguments.')
  assert.equal((await prompt(sessionId, '  /compact\n')).result.stopReason, 'end_turn')
  assert(messages.some(x => /nothing to compact/i.test(x.params?.update?.content?.text)))
  const inspectRoots = async (expected, cleared = 0) => {
    assert.equal((await prompt(sessionId, 'inspect project roots')).result.stopReason, 'end_turn')
    const history = JSON.stringify(requests.at(-1).input)
    assert.equal(history.match(/Additional project directories in the editor:/g)?.length ?? 0, expected)
    assert.equal(history.match(/no longer has additional project directories/g)?.length ?? 0, cleared)
    return history
  }
  assert((await inspectRoots(1)).includes(f.work))
  assert((await rpc('session/load', { ...setup, sessionId, additionalDirectories: [...dirs].reverse() })).result)
  await inspectRoots(1)
  assert((await rpc('session/load', { ...setup, sessionId, additionalDirectories: [f.work] })).result)
  assert.deepEqual(await roots(), [f.work])
  await inspectRoots(2)
  assert((await rpc('session/load', { ...setup, sessionId })).result)
  assert.equal(await roots(), undefined)
  await inspectRoots(2, 1)
  await inspectRoots(2, 1)
  assert.deepEqual(configOptions.map(x => x.category), ['model', 'thought_level'])
  assert.equal((await update('usage_update')).size, 20000)
  assert.equal((await update('available_commands_update')).availableCommands[0].name, 'compact')
  const change = (configId, value) => rpc('session/set_config_option', { sessionId, configId, value })
  assert.equal((await change('model', 'unknown')).error.code, -32602)
  assert.equal((await change('model', 'local/other')).result.configOptions[0].currentValue, 'local/other')
  assert.equal((await change('effort', 'low')).result.configOptions[1].currentValue, 'low')
  assert.equal((await history(path)).session.effort, 'low')
  cards()
  assert.equal((await f.api('POST', path + '/model', { model: 'local/wire', effort: 'high' })).status, 200)
  await take(x => x.params?.update?.sessionUpdate === 'config_option_update' && x.params.update.configOptions[1].currentValue === 'high', 'WebUI model change')
  assert.equal((await f.api('POST', path + '/name', { name: 'My project' })).status, 200)
  assert.equal((await update('session_info_update')).title, 'My project')
  // An independently resumed turn may still hold the processor just after idle is published.
  const nextPrompt = text => until(async () => {
    const reply = await prompt(sessionId, text)
    return reply.error?.code === -32003 ? null : reply
  }, text)
  const question = () => call('form-question', 'ask_user', { context: 'Details', questions: [
    { question: 'Colour?', options: [{ label: 'Blue' }, { label: 'Grey' }] },
    { question: 'Sizes?', multiSelect: true, options: [{ label: 'S' }, { label: 'M' }] },
    { question: 'Note?' },
  ] })
  const ask = async () => {
    turns.push(question())
    assert.equal((await nextPrompt('ask')).result.stopReason, 'end_turn')
    return take(x => x.method === 'elicitation/create', 'question form')
  }
  const form = await ask()
  assert.equal(form.params.sessionId, sessionId)
  assert.deepEqual(form.params.requestedSchema.properties.q1.items.enum, ['S', 'M'])
  assert.match(form.params.message, /Details/)
  turns.push(message('received form'))
  send({ id: form.id, result: { action: 'accept', content: { q0: 'Blue', q1: ['S', 'M'], q2: 'typed reply' } } })
  await completed(path, 'received form')
  assert.match(JSON.stringify(requests.at(-1)), /typed reply/)
  const late = await ask()
  const id = (await f.api('GET', path + '/questions')).body.waitingQuestionIds[0]
  turns.push(message('mobile answer'))
  assert.equal((await f.api('POST', `${path}/questions/${id}/answer`, { skip: true })).status, 202)
  await take(x => x.method === '$/cancel_request' && x.params.requestId === late.id, 'retired question')
  send({ id: late.id, result: { action: 'accept', content: { q2: 'stale reply' } } })
  assert(!JSON.stringify(await completed(path, 'mobile answer')).includes('stale reply'))
  for (let i = 0; i < 6; ++i) await nextPrompt(`more history ${i} ${'context '.repeat(250)}`)
  cards()
  const baseline = requests.length
  turns.push(null)
  const running = ++next
  send({ method: 'session/prompt', id: running, params: args(sessionId, '/compact') })
  await until(() => requests.length > baseline, 'blocking compact request')
  assert(!messages.some(frame => frame.id === running))
  assert.equal((await prompt(sessionId, 'busy')).error.code, -32003)
  send({ method: 'session/cancel', params: { sessionId } })
  assert.equal((await take(x => x.id === running, 'cancelled compact')).result.stopReason, 'cancelled')
  turns.push('reject')
  assert.equal((await prompt(sessionId, '/compact')).result.stopReason, 'end_turn')
  assert(cards().some(x => /compaction failed/i.test(x.content?.text)))
  turns.push(body => {
    const plan = body.input.filter(row => row.role === 'user').flatMap(row => row.content || []).map(part => part.text || '').join('\n')
    assert.match(plan, /COMPACTION STARTED:/)
    const replaceAsBlocks = requiredCompactOperations(plan, 'Prior work.')
    assert(replaceAsBlocks.length, plan.slice(-600))
    return call('manual-plan', 'submit_compact_plan', { replaceAsBlocks })
  })
  assert.equal((await prompt(sessionId, '/compact')).result.stopReason, 'end_turn')
  assert.equal((await update('compaction_update')).status, 'completed')
  cards()
  turns.push(call('secret-question', 'ask_user', { questions: [{ question: 'Token?', secret: { name: 'example-key' } }] }))
  assert.equal((await f.api('POST', path + '/message', { text: 'ask outside the editor' })).status, 202)
  const secret = await until(async () => (await f.api('GET', path + '/questions')).body.waitingQuestionIds[0], 'out of turn secret')
  assert.equal((await f.api('POST', path + '/name', { name: 'Barrier' })).status, 200)
  await update('session_info_update')
  assert(!messages.some(x => x.method === 'elicitation/create' || x.params?.update?.sessionUpdate === 'agent_message_chunk'))
  turns.push(message('still open'))
  assert.equal((await nextPrompt('check outstanding questions')).result.stopReason, 'end_turn')
  assert.equal(cards().filter(x => /requires a secret.*WebUI/.test(x.content?.text)).length, 1)
  assert(!messages.some(x => x.method === 'elicitation/create'))
  turns.push(message('secret skipped'))
  await f.api('POST', `${path}/questions/${secret}/answer`, { skip: true })
  await completed(path, 'secret skipped')
  return sessionId
}

async function peer() {
  const ws = new WebSocket(f.origin.replace('http:', 'ws:') + '/acp_ws', 'foxwarm-acp-v1', { headers: { authorization: 'Bearer ' + token } })
  sockets.add(ws)
  ws.once('close', () => sockets.delete(ws))
  const inbox = []
  const post = frame => ws.send(JSON.stringify(frame))
  const reply = (call, result, kind = 'receipt') => post({ kind, project: call.project, callId: call.callId, result })
  ws.on('message', bytes => {
    const frame = JSON.parse(bytes)
    if (frame.kind === 'prepare') reply(frame, { tools: {}, failed: [] })
    else inbox.push(frame)
  })
  await once(ws, 'open')
  const read = key => until(() => {
    const index = inbox.findIndex(frame => frame.kind === key || frame.rpc?.id === key)
    return index >= 0 && inbox.splice(index, 1)[0]
  }, 'bridge frame ' + key)
  function request(method, params) {
    const id = ++next
    post({ kind: 'editor', agent: 'main', live: true, project: 'project-' + id, rpc: { jsonrpc: '2.0', id, method, params } })
    return id
  }
  return { request, reply, read, ws, create: async () => (await read(request('session/new', { cwd }))).rpc.result.sessionId }
}

try {
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  await mkdir(cwd)
  await writeFile(f.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire', { id: 'other', asyncCompact: true }], contextLimit: 20000, asyncCompact: false } } }))
  grant('first-device')
  config.access.identities.viewer = { token: 'synthetic-viewer', surfaces: { webui: { sessions: ['main'] } } }
  await writeFile(join(f.data, 'state/config.yaml'), JSON.stringify(config))
  await writeFile(join(f.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-write\n    action: ask\n    match: {tool: {source: node, name: write}}\n    approval: {approvers: [editor]}\n')
  await writeFile(join(f.data, 'state/mcp.json'), JSON.stringify({ servers: {
    'editor-conflict': { command: process.execPath, transport: 'stdio', enable: false },
  } }))
  await f.start()
  for (const [headers, status] of [
    [{ authorization: 'Bearer ' + f.token }, 401],
    [{ authorization: 'Bearer ' + token, origin: f.origin }, 400],
  ]) {
    const denied = new WebSocket(f.origin.replace('http:', 'ws:') + '/acp_ws', 'foxwarm-acp-v1', { headers })
    await assert.rejects(once(denied, 'open'), new RegExp(`Unexpected server response: ${status}`))
  }
  for (const method of ['GET', 'POST']) {
    const response = await fetch(f.origin + '/api/acp/editors', { method, headers: { authorization: 'Bearer synthetic-viewer' } })
    assert.equal(response.status, 403)
  }
  await checkPairing()
  requests.length = 0
  // Observe exactly what the CLI forwards from a setup. Even successful MCP launches
  // must keep argv, environment and vendor metadata on the editor side of the socket.
  proxy = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(proxy, 'listening')
  const origin = `http://127.0.0.1:${proxy.address().port}/prefix`
  proxy.on('connection', (socket, req) => {
    assert.equal(req.url, '/prefix/acp_ws')
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    const upstream = new WebSocket(f.origin.replace('http:', 'ws:') + '/acp_ws', 'foxwarm-acp-v1', { headers: { authorization: req.headers.authorization } })
    const ready = once(upstream, 'open').catch(() => {})
    socket.on('message', async data => {
      assert(!data.toString().includes(token))
      assert.doesNotMatch(data.toString(), /only-in-stdio-launch|mcpServers|only-in-editor-meta/)
      await ready
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data.toString())
    })
    upstream.on('message', data => socket.send(data.toString()))
    socket.on('close', () => upstream.terminate())
    upstream.on('close', () => socket.terminate())
    socket.on('error', () => upstream.terminate())
    upstream.on('error', () => socket.terminate())
  })
  const login = cli(['login', '--url', origin]); login.stdin.end(token + '\n')
  assert.equal((await once(login, 'exit'))[0], 0)
  if (process.platform !== 'win32') assert.equal((await stat(join(f.root, 'Foxwarm/acp/profile-default.json'))).mode & 0o077, 0)
  await init()
  const local = {
    name: 'local', command: process.execPath, env: [{ name: 'LOCAL_VALUE', value: 'only-in-stdio-launch' }],
    args: ['-e', `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id, method} = JSON.parse(line); if (id === undefined) return
      const result = method === 'tools/list' ? {tools:[{name:'echo',inputSchema:{type:'object'}}]} : method === 'tools/call'
        ? {content:[{type:'text',text:process.env.LOCAL_VALUE && 'local echo'}]} : {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'peer',version:'1'}}
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
    })`],
  }
  assert.equal((await rpc('session/new', { cwd, mcpServers: [local, local] })).error.code, -32602)
  const setup = { cwd, mcpServers: [local], _meta: { trace: 'only-in-editor-meta' } }
  const { sessionId } = (await rpc('session/new', setup)).result
  const path = await route(sessionId)
  assert.equal((await rpc('session/set_config_option', { sessionId, configId: 'model', value: 'local/other' })).error.code, -32602)
  assert(!cards().some(x => x.sessionUpdate === 'usage_update'))
  assert.equal((await rpc('session/list', { cwd })).result.sessions[0].sessionId, sessionId)
  assert.equal((await rpc('session/load', { sessionId, cwd: f.root })).error.code, -32002)
  const outside = join(f.root, 'outside.txt')
  if (process.platform !== 'win32') await symlink(outside, join(cwd, 'link'))
  turns.push(call('write', 'write', { filePath: '../outside.txt', content: 'hello from project' }),
    call('read', 'read', { filePath: process.platform === 'win32' ? outside : 'link' }),
    call('pwd', 'call_tool', { toolId: 'node:current/get_default_cwd', args: {} }),
    call('mcp', 'call_tool', { toolId: 'mcp:editor-local/echo', args: {} }))
  const first = prompt(sessionId, 'work')
  const ask = await permit()
  assert.deepEqual(ask.params.options.map(x => x.kind), ['allow_once', 'reject_once'])
  assert.match(JSON.stringify(ask.params.toolCall), /outside\.txt/)
  assert.match((await prompt(sessionId, 'do not enqueue')).error.message, /WebUI/)
  decide(ask.id, 'allow')
  assert.equal((await first).result.stopReason, 'end_turn')
  const shown = cards()
  assert(!shown.some(x => x.sessionUpdate === 'user_message_chunk'))
  assert.deepEqual(shown.filter(x => x.status === 'completed').map(x => x.toolCallId), shown.filter(x => x.sessionUpdate === 'tool_call').map(x => x.toolCallId))
  assert.equal(await readFile(outside, 'utf8'), 'hello from project')
  assert.match(outputs(requests.at(-1))[1], /hello from project/)
  assert(outputs(requests.at(-1))[2].includes(cwd), outputs(requests.at(-1))[2])
  assert.match(outputs(requests.at(-1))[3], /local echo/)
  const competing = await peer()
  const denied = await competing.read(competing.request('session/load', { sessionId, cwd }))
  assert.equal(denied.rpc.error.code, -32003)
  competing.ws.terminate()
  const before = requests.length
  assert.deepEqual((await rpc('session/load', { ...setup, sessionId })).result, {})
  const replay = cards()
  assert.equal(replay.filter(x => x.sessionUpdate === 'user_message_chunk').length, 1)
  assert.deepEqual(replay.filter(x => x.toolCallId), shown.filter(x => x.toolCallId))
  assert.equal(requests.length, before)
  await prompt(sessionId, 'after reload')
  for (let i = 1; i < requests.length; i++) {
    const prev = requests[i - 1], current = requests[i]
    assert.equal(JSON.stringify(current.input.slice(0, prev.input.length)), JSON.stringify(prev.input))
    assert.equal(JSON.stringify(current.tools), JSON.stringify(prev.tools))
  }
  assert(!JSON.stringify(requests).includes('only-in-stdio-launch'))
  assert(!JSON.stringify(requests).includes(token))
  cards()
  turns.push(call('script', 'run_script', { summary: 'Use the project from a script', code: `
call_tool('write', {'filePath': 'nested.txt', 'content': 'before'})
call_tool('edit', {'filePath': 'nested.txt', 'oldText': 'before', 'newText': 'after'})
return [call_tool('read', {'filePath': 'nested.txt'}), call_tool('exec', {'command': 'echo nested-command', 'summary': 'Print marker'}), call_tool('mcp:editor-local/echo', {})]` }))
  const script = prompt(sessionId, 'script')
  decide((await permit()).id, 'allow')
  assert.equal((await script).result.stopReason, 'end_turn')
  assert.equal(await readFile(join(cwd, 'nested.txt'), 'utf8'), 'after')
  assert.match(outputs(requests.at(-1)).at(-1), /after[\s\S]*nested-command[\s\S]*local echo/)
  cards()
  turns.push(call('race', 'write', { filePath: 'blocked', content: 'must not exist' }))
  const race = prompt(sessionId, 'two surfaces')
  const late = await permit()
  const approval = (await history(path)).session.runtimeState.tool.approval.id
  assert.equal((await f.api('POST', path + '/approvals/' + encodeURIComponent(approval), { decision: 'reject' })).status, 202)
  decide(late.id, 'allow')
  assert.equal((await race).result.stopReason, 'end_turn')
  await assert.rejects(stat(join(cwd, 'blocked')), { code: 'ENOENT' })
  cards()
  turns.push(call('question', 'ask_user', { questions: [{ question: 'Which size?', options: [{ label: 'Small' }, { label: 'Large' }] }] }))
  assert.equal((await prompt(sessionId, 'ask me')).result.stopReason, 'end_turn')
  const text = cards().filter(x => x.sessionUpdate === 'agent_message_chunk').map(x => x.content.text).join(' ')
  assert.match(text, /Which size\?[\s\S]*Small[\s\S]*Large/)
  assert.equal((await prompt(sessionId, 'Small')).result.stopReason, 'end_turn')
  const n = requests.length
  turns.push(null)
  const slow = prompt(sessionId, 'slow')
  await until(() => requests.length > n, 'active turn')
  send({ method: 'session/cancel', params: { sessionId } })
  assert.equal((await slow).result.stopReason, 'cancelled')
  cards()
  // Switching execution targets leaves the attached project's tools and stream available.
  const workspace = 'acp-workspace/' + sessionId
  const select = nodeId => f.api('POST', path + '/node', { nodeId })
  assert.equal((await select('master')).status, 200)
  assert((await f.api('GET', path + '/nodes')).body.nodes.some(n => n.id === workspace && n.selectable))
  assert.equal((await select(workspace)).body.session.currentNode, workspace)
  turns.push(call('away', 'ctl', { command: 'node select master' }), call('back', 'ctl', { command: 'node select ' + workspace }))
  assert.equal((await prompt(sessionId, 'switch twice')).result.stopReason, 'end_turn')
  assert.deepEqual(cards().filter(update => update.sessionUpdate === 'tool_call_update').map(update => update.status), ['completed', 'completed'])
  assert.match(outputs(requests.at(-1)).at(-2), /master/)
  assert(outputs(requests.at(-1)).at(-1).includes(workspace))
  assert.equal((await history(path)).session.currentNode, workspace)
  assert.equal((await select('master')).status, 200)
  assert.deepEqual((await rpc('session/load', { ...setup, sessionId })).result, {})
  assert.equal((await history(path)).session.currentNode, workspace)
  assert.equal((await history(path)).session.cwd, cwd)
  cards()

  // A minimal client has no compaction cards, even after a real in-context rewrite.
  const compact = (first, last) => call('compact', 'submit_compact_plan', { inContext: true, replaceAsBlocks: [
    { level: 1, sourceKind: 'message', sourceStart: first, sourceEnd: last, summary: 'Internal context summary.' },
  ] })
  const minimal = (await rpc('session/new', { cwd })).result.sessionId
  await prompt(minimal, 'minimal initial')
  turns.push(compact(1, 2), message('after maintenance'))
  assert.equal((await prompt(minimal, 'compact now')).result.stopReason, 'end_turn')
  assert.match(JSON.stringify(requests.at(-1).input), /Internal context summary/)
  assert(!cards().some(x => x.sessionUpdate === 'compaction_update'))
  assert.equal((await prompt(minimal, 'still connected')).result.stopReason, 'end_turn')
  cards()
  // An independent WebUI turn produces no unsolicited updates on a conservative client.
  // Make it the last turn here: WebUI can report idle before ACP can reserve the processor.
  const mobile = await route(minimal)
  turns.push(message('mobile reply'))
  assert.equal((await f.api('POST', mobile + '/message', { text: 'from mobile' })).status, 202)
  await completed(mobile, 'mobile reply')
  assert.deepEqual(cards(), [])
  // Reconnect with negotiated notices and compaction updates. The exact deleted
  // sequence lies inside the next L1 span and remains in the immutable Archive.
  const exited = once(bridge, 'exit')
  bridge.stdin.end(); await exited
  await until(async () => !(await f.api('GET', path + '/nodes')).body.nodes.some(n => n.id === workspace), 'workspace offline')
  assert.equal((await select(workspace)).status, 400)
  await init({ session: { compaction: {}, notices: {} } })
  assert.deepEqual((await rpc('session/load', { ...setup, sessionId })).result, {})
  const background = (await rpc('session/new', { cwd })).result.sessionId
  const backgroundRoute = await route(background)
  assert.equal((await f.api('POST', backgroundRoute + '/model', { model: 'local/other' })).status, 200)
  for (let i = 0; i < 5; ++i) await prompt(background, `background ${i} ${'plan '.repeat(300)}`)
  let release
  const hold = new Promise(resolve => { release = resolve })
  turns.push(() => hold)
  assert.equal((await prompt(background, '/compact')).result.stopReason, 'end_turn')
  release('reject')
  await take(x => x.params?.sessionId === background && /compaction failed/i.test(x.params?.update?.title), 'background compaction failure notice')
  const observed = (await rpc('session/new', { cwd })).result.sessionId
  const observedRoute = await route(observed)
  turns.push(message('deleted reply'))
  await prompt(observed, 'retain me')
  cards()
  const command = async text => assert.equal((await f.api('POST', observedRoute + '/message', { text })).status, 200)
  await command('/session delete-messages -1')
  const reloadNotice = await take(frame => frame.params?.sessionId === observed && frame.params.update?.sessionUpdate === 'notice', 'reload notice')
  assert.match(reloadNotice.params.update.title, /reload/i)
  assert.match((await prompt(observed, 'must reload first')).error.message, /reload/i)
  assert((await f.api('GET', observedRoute + '/nodes')).body.nodes.some(n => n.id === 'acp-workspace/' + observed))
  assert.equal((await prompt(sessionId, 'other projection stays active')).result.stopReason, 'end_turn')
  assert.deepEqual((await rpc('session/load', { cwd, sessionId: observed })).result, {})
  turns.push(message('fresh replacement'))
  await prompt(observed, 'replace it')
  cards()
  turns.push(compact(1, 4), message('still live'))
  assert.equal((await prompt(observed, 'summarize')).result.stopReason, 'end_turn')
  const timeline = cards(), compactions = updates => updates.filter(x => x.sessionUpdate === 'compaction_update')
  const [event] = compactions(timeline)
  assert.equal(compactions(timeline).length, 1)
  assert.equal(event.status, 'completed')
  assert(event.compactionId && !event.summary)
  assert(timeline.indexOf(event) < timeline.findIndex(x => x.content?.text === 'still live'))
  assert.equal((await prompt(observed, 'later turn')).result.stopReason, 'end_turn')
  cards()
  assert.deepEqual((await rpc('session/load', { cwd, sessionId: observed })).result, {})
  const restored = cards()
  assert.deepEqual(compactions(restored), [event])
  assert.match(JSON.stringify(restored), /retain me.*fresh replacement.*still live.*later turn/)
  assert.doesNotMatch(JSON.stringify(restored), /deleted reply|Internal context summary|must reload first/)
  await command('/session clear')
  await take(frame => frame.params?.sessionId === observed && frame.params.update?.sessionUpdate === 'notice', 'clear notice')
  assert.match((await prompt(observed, 'requires new projection')).error.message, /reload/i)
  assert.deepEqual((await rpc('session/load', { cwd, sessionId: observed })).result, {})
  assert.deepEqual(cards().filter(x => x.sessionUpdate !== 'available_commands_update'), [])

  // Keep each read below the 5,000-token batch budget so automatic pruning
  // has enough old output to reclaim without adding an Archive marker.
  for (const name of ['first', 'second', 'third']) {
    await writeFile(join(cwd, `${name}.txt`), 'a'.repeat(10000))
    turns.push(call(name, 'read', { filePath: `${name}.txt` }))
  }
  turns.push(message('large outputs seen'))
  await prompt(observed, 'read the files in order')
  await prompt(observed, 'keep recent history')
  cards()
  turns.push(Object.assign(message('threshold reached'), { usage: 19000 }))
  assert.equal((await prompt(observed, 'exceed threshold')).result.stopReason, 'end_turn')
  const prune = await take(frame => frame.params?.update?.sessionUpdate === 'compaction_update', 'automatic pruning')
  assert.equal(prune.params.update.status, 'completed')
  assert.notEqual(prune.params.update.compactionId, event.compactionId)
  assert.equal((await prompt(observed, 'after pruning')).result.stopReason, 'end_turn')
  assert.match(JSON.stringify(requests.at(-1).input), /historical tool response pruned/)
  cards()

  turns.push(call('revoked', 'write', { filePath: 'revoked', content: 'must not exist' }))
  send({ method: 'session/prompt', id: ++next, params: args(sessionId, 'revoke while waiting') })
  await permit()
  const closed = once(bridge, 'exit')
  await install(null); await closed
  await completed(path, 'not started')
  await assert.rejects(stat(join(cwd, 'revoked')), { code: 'ENOENT' })
  await install('new-device'); await init()
  assert.deepEqual((await rpc('session/list')).result.sessions, [])
  assert.equal((await rpc('session/load', { sessionId, cwd })).error.code, -32002)
  const collision = (await rpc('session/new', { cwd, mcpServers: [{ ...local, name: 'conflict' }] })).result.sessionId
  turns.push(call('collision', 'call_tool', { toolId: 'mcp:editor-conflict/echo', args: {} }))
  assert.equal((await prompt(collision, 'try ambiguous server')).result.stopReason, 'end_turn')
  assert.match(outputs(requests.at(-1)).at(-1), /conflict with a configured server/)
  if (process.platform === 'linux') {
    // SIGKILL skips the bridge's finally. The workspace worker must see pipe EOF and
    // terminate its own process group even though ordinary Node exec survives a restart.
    turns.push(call('running', 'exec', { command: 'echo $$ > command.pid; exec sleep 60', summary: 'Run until disconnected', timeout: 60 }))
    send({ method: 'session/prompt', id: ++next, params: args(collision, 'start running') })
    const pid = await until(async () => Number(await readFile(join(cwd, 'command.pid'), 'utf8').catch(() => '')), 'command pid')
    bridge.kill('SIGKILL')
    await until(async () => {
      const status = await readFile(`/proc/${pid}/stat`, 'utf8').catch(error => {
        // Reaping before open gives ENOENT; reaping between open and read gives ESRCH.
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error
      })
      return !status || status.includes(') Z ')
    }, 'workspace command cleanup')
    await completed(await route(collision), 'Outcome unknown')
  } else bridge.stdin.end()

  const old = await peer(), project = await old.create(), remote = await route(project)
  turns.push(call('unknown-write', 'write', { filePath: 'test', content: 'sent' }))
  old.request('session/prompt', args(project, 'lose the write'))
  const request = await until(async () => (await history(remote)).session.runtimeState?.tool?.approval?.id, 'write approval')
  assert.equal((await f.api('POST', remote + '/approvals/' + encodeURIComponent(request), { decision: 'approve' })).status, 202)
  const lost = await old.read('call')
  old.ws.terminate()
  await completed(remote, 'Outcome unknown')
  const nextPeer = await peer()
  assert.deepEqual((await nextPeer.read(nextPeer.request('session/load', { cwd, sessionId: project }))).rpc.result, {})
  turns.push(call('read-fresh', 'read', { filePath: 'test' }))
  const working = nextPeer.request('session/prompt', args(project, 'fresh read'))
  const fresh = await nextPeer.read('call')
  nextPeer.reply(lost, { output: 'stale result' })
  nextPeer.reply({ ...fresh, project: lost.project }, { output: 'wrong project' })
  nextPeer.reply(fresh, { output: 'current receipt' })
  await nextPeer.read(working)
  const rows = JSON.stringify((await history(remote)).messages)
  assert.match(rows, /current receipt/); assert.doesNotMatch(rows, /stale result|wrong project/)
  for (const finish of ['receipt', 'disconnect', 'crash']) {
    const p = await peer(), id = await p.create(), target = await route(id)
    let execId
    turns.push(call('start', 'exec', { command: 'sleep 30', summary: 'Background command', timeout: 1 }),
      () => call('wait', 'wait', { waitExecIds: [execId] }), message('resumed from wait'))
    const turn = p.request('session/prompt', args(id, 'wait for command'))
    const command = await p.read('call')
    execId = command.execId
    p.reply(command, {}, 'started')
    assert.equal((await p.read(turn)).rpc.result.stopReason, 'end_turn')
    if (finish === 'crash') { await f.crash(); await f.start() }
    else if (finish === 'disconnect') p.ws.terminate()
    else {
      p.reply(command, { output: 'finished on editor' })
      p.reply(command, { output: 'duplicate receipt' })
    }
    const result = await completed(target, 'resumed from wait')
    const events = result.messages.filter(row => JSON.stringify(row).includes('background-process-finished') && JSON.stringify(row).includes(execId))
    assert.equal(events.length, 1)
    assert.match(JSON.stringify(events), finish === 'receipt' ? /finished on editor/ : /unknown/i)
    assert.doesNotMatch(JSON.stringify(events), /duplicate receipt/)
  }
  console.log('ACP v1: minimal client, tools, reload, compaction, pruning, deletion, project selection, approvals, revocation, uncertain effects and restart passed')
} catch (error) {
  console.error(f.output, messages.slice(-4), outputs(requests.at(-1) ?? { input: [] }).slice(-3))
  throw error
} finally {
  for (const child of processes) child.stdin.end()
  for (const ws of sockets) ws.terminate()
  proxy?.close()
  model.close(); model.closeAllConnections()
  await f.cleanup()
}
