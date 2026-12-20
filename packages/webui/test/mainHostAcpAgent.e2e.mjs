import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import WebSocket, { WebSocketServer } from 'ws'
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
import { functionCall } from './ctlModelCalls.mjs'
import { createHostFixture, until } from './mainHostFixture.mjs'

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
  const output = typeof step === 'function' ? step(body) : step
  if (output === null) return // cancelled by the editor
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: output ?? message('finished'), usage: { input_tokens: 30, output_tokens: 12 } } }) + '\n\n')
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
const init = async () => {
  bridge = cli()
  assert.equal((await rpc('initialize', { protocolVersion: 2 })).result.protocolVersion, 1)
  const caps = (await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })).result.agentCapabilities
  assert.deepEqual(caps, { loadSession: true, sessionCapabilities: { list: {} } })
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
  await writeFile(f.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await writeFile(join(f.data, 'state/config.yaml'), grant('first-device'))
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
  // An independent WebUI turn produces no unsolicited updates on a conservative client.
  cards(); turns.push(message('mobile reply'))
  assert.equal((await f.api('POST', path + '/message', { text: 'from mobile' })).status, 202)
  await completed(path, 'mobile reply')
  assert.deepEqual(cards(), [])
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
      const status = await readFile(`/proc/${pid}/stat`, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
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
  console.log('ACP v1: minimal client, tools, reload, approvals, revocation, uncertain effects and restart passed')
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
