// Stage-one external Node qualification against the real host and official clients.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import WebSocket from 'ws'
import puppeteer from 'puppeteer-core'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { functionCall } from './ctlModelCalls.mjs'

const env = {}
const fixture = await createHostFixture('external-nodes', { env })
const hostUrl = fixture.origin + '/node-proof/'
await writeFile(join(fixture.data, 'state/config.yaml'), (await readFile(join(fixture.data, 'state/config.yaml'), 'utf8')) + 'url: ' + hostUrl + '\n')
const scripts = new Map(), rounds = new Map(), errors = [], requests = [], processes = [], sockets = []
let browser
const exists = path => access(path).then(() => true, () => false)
const saved = id => readFile(join(fixture.data, 'state/sessions', id + '.json'), 'utf8').then(JSON.parse)
const route = id => '/api/sessions/' + encodeURIComponent(id)
const call = functionCall
const final = key => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'NODE-DONE-' + key }] }]
const pair = (state, id) => state.history.flatMap(row => row.parts || []).find(part => part.functionResponse?.tool_use_id === id)?.functionResponse?.response
const peer = createServer(async (request, response) => {
  if (request.url === '/owned-page') { response.end('<html><body><h1>Owned external Node tab</h1><input id="field"></body></html>'); return }
  if (request.method !== 'POST') { response.writeHead(404); response.end(); return }
  try {
    let text = ''; for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    for (const tool of body.tools || []) { assert.equal(tool.type, 'function'); assert.equal(typeof tool.name, 'string'); assert.equal(tool.parameters?.type, 'object') }
    assert(!(body.tools || []).some(tool => tool.name === 'set_agent_isolated'), 'the retired binding setter is not offered')
    requests.push(body)
    const prompt = (body.input || []).filter(row => row.role === 'user').flatMap(row => row.content || []).map(part => part.text || '').join('\n')
    const key = [...prompt.matchAll(/NODE:([\w-]+)/g)].at(-1)?.[1] || 'background'
    const round = rounds.get(key) || 0; rounds.set(key, round + 1)
    const step = scripts.get(key)?.[round]
    const output = step ? typeof step === 'function' ? await step(body) : step : final(key)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 35, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { errors.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${peer.address().port}`, models: ['wire'] } } }))
async function turn(id, key, calls) {
  scripts.set(key, calls.length ? [calls] : []); rounds.set(key, 0)
  assert.equal((await fixture.api('POST', route(id) + '/message', { text: 'NODE:' + key })).status, 202)
  return until(async () => {
    if (errors.length) throw new Error(errors.join('\n'))
    const state = await saved(id), current = (await fixture.api('GET', route(id) + '/history')).body.session
    return !current.busy && !current.runtimeState.queueLength && state.history.some(row => row.parts?.some(part => part.text === 'NODE-DONE-' + key)) ? state : null
  }, 'real model/tool turn ' + key)
}
async function create(name, agent = 'main') {
  const result = await fixture.api('POST', '/api/sessions', { agentId: agent, sessionId: name })
  assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.sessionId
}
const nodes = async () => (await fixture.api('GET', '/api/nodes')).body.nodes
const online = id => until(async () => (await nodes()).find(node => node.id === id && node.online && node.executable), 'Node online ' + id)
function client(directory, args, [executable, entry] = [process.execPath, resolve('packages/cli-node/dist/client.js')]) {
  const child = spawn(executable, [entry, '--host', hostUrl.replace(/\/$/, ''), '--no-local-trigger', ...args], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FOXWARM_AGENTS_DIR: join(directory, 'agents') } })
  const handle = { child, output: '' }; processes.push(handle)
  child.stdout.on('data', data => { handle.output += data }); child.stderr.on('data', data => { handle.output += data })
  return handle
}
async function stopClient(handle) {
  if (handle.child.exitCode === null && handle.child.signalCode === null) { const exited = once(handle.child, 'exit'); handle.child.kill('SIGTERM'); await exited }
}
async function socket(credentials = null, pairing = false) {
  const query = pairing ? '?token=' + pairing : credentials ? '?id=' + credentials.nodeId + '&auth=' + credentials.authToken : '?token=' + fixture.token
  const ws = new WebSocket(hostUrl.replace(/^http/, 'ws').replace(/\/$/, '') + '/node_ws' + query)
  sockets.push(ws); const messages = []
  ws.on('message', data => messages.push(JSON.parse(data)))
  await once(ws, 'open')
  return { ws, messages, send: value => ws.send(JSON.stringify(value)), take: type => until(() => { const index = messages.findIndex(message => message.type === type); return index < 0 ? null : messages.splice(index, 1)[0] }, 'peer message ' + type) }
}
const offer = (protocol, tools = [{ name: 'probe', description: 'Synthetic protocol probe.', parameters: { type: 'object', properties: {} } }]) => ({ type: 'node_register', nodeType: 'test-peer', capabilities: { tools, features: { remoteExecBackgroundRegistration: true, externalExecOwner: true } }, ...(protocol === undefined ? {} : { nodeProtocol: protocol }) })
try {
  await fixture.start()
  assert.equal((await fetch(fixture.origin + '/node-proof/api/nodes')).status, 401)
  const commands = await fixture.api('POST', '/api/nodes/onboarding/commands', {})
  assert.equal(commands.status, 200)
  assert(commands.body.commands.bareMetal.includes(hostUrl.replace(/\/$/, '') + '/node/run.sh'))
  for (const path of ['run.sh', 'run.ps1', 'docker-compose.yaml', 'run-interactive.sh']) {
    const asset = await fetch(hostUrl + 'node/' + path); assert.equal(asset.status, 200)
    const body = await asset.text(); assert(body.length > 200); assert(!body.includes('__FOXWARM_DEFAULT_BASE_URL__'))
  }
  const archive = await fetch(hostUrl + 'node/source.tar.gz'); assert.equal(archive.status, 200); assert((await archive.arrayBuffer()).byteLength > 5000)
  const rejectedAdmin = await socket(); const rejected = once(rejectedAdmin.ws, 'close'); await rejected; assert.equal(rejectedAdmin.ws.readyState, WebSocket.CLOSED)
  const pairingToken = (await readFile(join(fixture.data, 'state/node_token'), 'utf8')).trim()
  const remote = join(fixture.root, 'official-cli'); await mkdir(join(remote, 'agents/main'), { recursive: true })
  const credentialPath = join(remote, 'state/credentials.json')
  let cli = client(remote, ['--id', 'official-cli', '--token', pairingToken, '--credentials-file', credentialPath])
  const pending = await until(async () => {
    const { body } = await fixture.api('GET', '/api/nodes/onboarding/pending')
    return body.items.find(item => item.requestedName === 'official-cli' && item.connected)
  }, 'connected official pending request')
  const publicPending = JSON.stringify((await fixture.api('GET', '/api/nodes/onboarding/pending')).body)
  assert(!publicPending.includes('tokenHash')); assert(!publicPending.includes(pairingToken))
  assert.equal((await fixture.api('POST', '/api/nodes/onboarding/approve', { pendingId: pending.id })).status, 200)
  await online('official-cli')
  const credential = await until(async () => {
    try { return JSON.parse(await readFile(credentialPath, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
  }, 'official client saved its pairing credential')
  assert.equal(credential.nodeId, 'official-cli'); assert(credential.authToken)
  const actor = await create('actor')
  let state = await turn(actor, 'select-write', [call('select', 'node', { action: 'select', nodeId: 'official-cli' }), call('write', 'write', { filePath: 'remote.txt', content: 'remote-one' })])
  assert.equal(pair(state, 'select').nodeId, 'official-cli'); assert.equal(state.currentNode, 'official-cli'); assert.equal(state.cwd, undefined)
  assert.equal(await readFile(join(remote, 'agents/main/remote.txt'), 'utf8'), 'remote-one')
  assert(!await exists(join(fixture.work, 'remote.txt')))
  state = await turn(actor, 'edit-patch-read', [call('edit', 'edit', { filePath: 'remote.txt', oldText: 'one', newText: 'two' }), call('patch', 'edit', { apply_patch: '*** Begin Patch\n*** Update File: remote.txt\n@@\n-remote-two\n+remote-three\n*** End Patch' }), call('read', 'read', { filePath: 'remote.txt' })])
  assert(JSON.stringify(pair(state, 'read')).includes('remote-three'))
  assert.equal(await readFile(join(remote, 'agents/main/remote.txt'), 'utf8'), 'remote-three')
  state = await turn(actor, 'native', [call('native', 'run_script', { code: "call_tool('node:official-cli/write', {'filePath':'native.txt','content':'native-node'})\nreturn call_tool('read', {'filePath':'native.txt'})" })])
  assert.equal(pair(state, 'native').status, 'completed', JSON.stringify(pair(state, 'native')))
  assert.equal(pair(state, 'native').result.content, 'native-node')
  // Main computes the span for a unified CLI without editSpan. Dollars stay literal.
  state = await turn(actor, 'span', [call('span', 'edit', { filePath: 'native.txt', oldText: 'nat', oldTextEnd: 'node', newText: '$&' })])
  assert.match(pair(state, 'span').output, /Replaced line 1/)
  assert.equal(await readFile(join(remote, 'agents/main/native.txt'), 'utf8'), '$&')
  state = await turn(actor, 'main-memory', [call('memory', 'write_memory', { filePath: 'node-note.md', content: 'Main-owned note' }), call('local', 'call_tool', { toolId: 'node:master/write', args: { filePath: 'main-only.txt', content: 'Main-only' } }), call('source', 'run_script', { filePath: 'not-main.py' })])
  assert(!pair(state, 'local').error, JSON.stringify(pair(state, 'local')))
  assert.equal(await readFile(join(fixture.work, 'main-only.txt'), 'utf8'), 'Main-only')
  assert.equal(await readFile(join(fixture.work, 'memory/node-note.md'), 'utf8'), 'Main-owned note')
  assert(!await exists(join(remote, 'agents/main/main-only.txt')))
  assert.equal(typeof pair(state, 'source').error, 'string')
  assert.match(pair(state, 'source').error, /ENOENT/)
  assert(pair(state, 'source').error.includes(join(remote, 'agents/main/not-main.py')), 'missing source is read on the selected Node')
  state = await turn(actor, 'search', [call('search', 'search_tools', { sources: ['node'], limit: 20 }), call('exec', 'call_tool', { toolId: 'node:official-cli/exec', args: { command: 'printf ordinary-exec > ordinary-exec' } })])
  // The selected Node's declared tools are listed once, as declared tools; its other tools by tool ID.
  const nodeSearch = pair(state, 'search').output
  for (const name of ['read', 'exec']) assert(nodeSearch.includes(`\n${name} (declared tool) — `), nodeSearch)
  assert(nodeSearch.includes('node:official-cli/get_default_cwd'), nodeSearch); assert(!nodeSearch.includes('node:official-cli/read'), nodeSearch)
  assert(!pair(state, 'exec').error, JSON.stringify(pair(state, 'exec')))
  assert.equal(state.currentNode, 'official-cli'); assert.equal(state.cwd, undefined)
  assert.equal(await readFile(join(remote, 'ordinary-exec'), 'utf8'), 'ordinary-exec')
  assert(!await exists(join(fixture.work, 'ordinary-exec')))
  // A wrapped failed selection fences all later calls, including another selection.
  state = await turn(actor, 'failed-select', [call('failed', 'call_tool', { toolId: 'builtin:node', argsJson: JSON.stringify({ action: 'select', nodeId: 'missing' }) }), call('later-select', 'node', { action: 'select', nodeId: 'master' }), call('never', 'write', { filePath: 'never-started', content: 'no' })])
  assert(pair(state, 'failed').error)
  assert.equal(pair(state, 'later-select').code, 'tool_call_skipped'); assert.equal(pair(state, 'never').code, 'tool_call_skipped')
  assert.equal(state.currentNode, 'official-cli'); assert(!await exists(join(remote, 'agents/main/never-started')))
  state = await turn(actor, 'direct-failed-select', [call('direct-failed', 'node', { action: 'select', nodeId: 'missing' }), call('direct-never', 'write', { filePath: 'direct-never', content: 'no' })])
  assert(pair(state, 'direct-failed').error); assert.equal(pair(state, 'direct-never').code, 'tool_call_skipped')
  state = await turn(actor, 'canceled-select', [call('canceled-select', 'node', { action: 'select', nodeId: 'master', __cancelTool: true }), call('canceled-never', 'node', { action: 'select', nodeId: 'master' })])
  assert(pair(state, 'canceled-select').canceled); assert.equal(pair(state, 'canceled-never').code, 'tool_call_skipped'); assert.equal(state.currentNode, 'official-cli')
  const fork = await fixture.api('POST', route(actor) + '/fork', { suffix: 'remote-placement' }); assert.equal(fork.status, 200)
  assert.equal((await saved(fork.body.newSessionId)).currentNode, 'official-cli')
  const directRoot = join(fixture.root, 'direct-official'); await mkdir(join(directRoot, 'agents/main'), { recursive: true })
  const directCredential = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'direct-official' })).body
  const directClient = client(directRoot, ['--id', directCredential.nodeId, '--auth-token', directCredential.authToken, '--credentials-file', join(directRoot, 'credentials.json')]); await online('direct-official')
  // A direct Session edit on the .NET Node carries its original lines through Main to history.
  const managedRoot = join(fixture.root, 'managed-cli')
  await mkdir(join(managedRoot, 'agents/main'), { recursive: true })
  const managed = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'managed-cli' })).body
  const managedClient = client(managedRoot, ['--id', managed.nodeId, '--auth-token', managed.authToken, '--credentials-file', join(managedRoot, 'credentials.json')],
    [join(process.env.DOTNET_ROOT, 'dotnet'), resolve('dotnet/Foxwarm.CliNode/bin/Debug/net10.0/Foxwarm.CliNode.dll')])
  await online(managed.nodeId)
  const managedOwner = await create('managed-files')
  assert.equal((await fixture.api('POST', route(managedOwner) + '/node', { nodeId: managed.nodeId })).status, 200)
  const file = join(managedRoot, 'agents/main/block.txt')
  await writeFile(file, 'keep\nstart\nbody\nend')
  const edited = await turn(managedOwner, 'managed-span', [call('managed-span', 'edit', { filePath: 'block.txt', oldText: 'start', oldTextEnd: 'end', newText: 'short' })])
  const receipt = edited.history.flatMap(row => row.parts || []).find(part => part.functionResponse?.tool_use_id === 'managed-span').functionResponse
  assert.deepEqual(receipt.response, { output: 'Replaced lines 2–4 (3 lines).' })
  assert.deepEqual(receipt.__meta.replacedLines, [{ editIndex: 0, startLine: 2, endLine: 4 }])
  assert.equal(await readFile(file, 'utf8'), 'keep\nshort')
  await stopClient(managedClient)
  // Concrete targetNode authorization is shared by model and native ToolScript dispatch.
  await writeFile(join(fixture.work, 'deny-node.yaml'), 'version: 1\nrules:\n  - id: deny-remote-write\n    action: deny\n    match:\n      tool: {source: node, name: write}\n      targetNode: official-cli\n')
  state = await turn(actor, 'install-policy', [call('policy', 'set_config', { target: 'tool-rules', filePath: 'deny-node.yaml' })]); assert(!pair(state, 'policy').error, JSON.stringify(pair(state, 'policy')))
  state = await turn(actor, 'denied', [call('denied', 'write', { filePath: 'denied', content: 'no' }), call('native-denied', 'run_script', { code: "return call_tool('node:official-cli/write', {'filePath':'native-denied','content':'no'})" })])
  assert.equal(pair(state, 'denied').code, 'tool_authorization_denied'); assert.equal(pair(state, 'native-denied').status, 'failed')
  assert(!await exists(join(remote, 'agents/main/denied'))); assert(!await exists(join(remote, 'agents/main/native-denied')))
  await writeFile(join(fixture.work, 'restore-policy.yaml'), 'version: 1\n')
  state = await turn(actor, 'restore-policy', [call('restore-policy', 'set_config', { target: 'tool-rules', filePath: 'restore-policy.yaml' })]); assert(!pair(state, 'restore-policy').error)
  // An Agent with a default Node and local rules: new Sessions start on the Node, explicit
  // master effects and rule-denied tools are refused before any effect.
  const restrictedRules = [
    { id: 'no-master-node-tools', action: 'deny', match: { tool: { source: 'node' }, targetNode: 'master' } },
    { id: 'no-pairing', action: 'deny', match: { tool: { source: 'builtin', name: 'node_pair_list' } } },
    { id: 'no-remote-edit', action: 'deny', match: { tool: { source: 'node', name: 'edit' }, targetNode: 'official-cli' } },
  ]
  assert.equal((await fixture.api('POST', '/api/agents', { agentId: 'bound', defaultNode: 'official-cli' })).status, 201)
  assert.equal((await fixture.api('PUT', '/api/agents/bound', { rules: restrictedRules })).status, 200)
  assert.equal((await saved('bound/main')).currentNode, 'official-cli')
  state = await turn('bound/main', 'local-rule', [call('rule-denied', 'edit', { filePath: 'deny-before-effect', oldText: 'x', newText: 'y' })]); assert.equal(pair(state, 'rule-denied').code, 'tool_authorization_denied')
  await stopClient(directClient)
  const bound = await create('owned', 'bound'); await mkdir(join(remote, 'agents/bound'), { recursive: true })
  state = await turn(bound, 'bound', [call('bound-write', 'write', { filePath: 'bound-only', content: 'bound' }), call('main-denied', 'call_tool', { toolId: 'node:master/write', args: { filePath: 'bound-escape', content: 'no' } }), call('pair-denied', 'node_pair_list', {})])
  assert.equal(state.currentNode, 'official-cli'); assert(!pair(state, 'bound-write').error)
  assert.equal(pair(state, 'main-denied').code, 'tool_authorization_denied'); assert.equal(pair(state, 'pair-denied').code, 'tool_authorization_denied')
  assert.equal(await readFile(join(remote, 'agents/bound/bound-only'), 'utf8'), 'bound')
  assert(!await exists(join(fixture.data, 'agents/bound/bound-escape')))
  // Official CLI restart uses persisted direct credentials. Main restart preserves both trust and selection.
  await stopClient(cli); await until(async () => !(await nodes()).find(node => node.id === 'official-cli').online, 'official disconnected')
  state = await turn(actor, 'offline', [call('offline', 'read', { filePath: 'remote.txt' }), call('status', 'session', { action: 'status' })])
  assert(pair(state, 'offline').error); assert(!pair(state, 'status').error)
  await fixture.stop(); await fixture.start()
  assert.equal((await saved(actor)).currentNode, 'official-cli')
  cli = client(remote, ['--credentials-file', credentialPath]); await online('official-cli')
  state = await turn(actor, 'restart-read', [call('restart-read', 'read', { filePath: 'remote.txt' })]); assert(JSON.stringify(pair(state, 'restart-read')).includes('remote-three'))
  assert(!fixture.output.includes(credential.authToken)); assert(!fixture.output.includes(pairingToken))
  const revoked = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'revoked-before-register' })).body
  const staleHandshake = await socket(revoked)
  staleHandshake.send(offer({ min: 1.5, max: 3 })); assert.match((await staleHandshake.take('error')).error, /nodeProtocol/)
  assert.equal((await fixture.api('DELETE', '/api/nodes/revoked-before-register')).status, 200)
  const fresh = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'revoked-before-register' })).body
  staleHandshake.send(offer({ min: 1, max: 3 })); assert.match((await staleHandshake.take('error')).error, /credentials were replaced/)
  assert(!(await nodes()).find(node => node.id === fresh.nodeId).online)
  // Protocol 1 legacy and 2 peers retain arbitrary JSON values. A Node without get_default_cwd stays unknown.
  const probeCredentials = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'probe-peer' })).body
  let probe = await socket(probeCredentials)
  probe.send(offer(undefined, [{ name: 'probe' }, { name: 'write' }])); assert.equal((await probe.take('registered')).nodeProtocol.negotiated, 1)
  const begin = async (key, calls) => {
    scripts.set(key, [calls]); rounds.set(key, 0)
    assert.equal((await fixture.api('POST', route(actor) + '/message', { text: 'NODE:' + key })).status, 202)
  }
  const finish = key => until(async () => { const state = await saved(actor); return state.history.some(row => row.parts?.some(part => part.text === 'NODE-DONE-' + key)) && !(await fixture.api('GET', route(actor) + '/history')).body.session.busy ? state : null }, key)
  state = await turn(actor, 'unknown-default', [call('select-probe', 'node', { action: 'select', nodeId: 'probe-peer' })]); assert.equal(pair(state, 'select-probe').defaultCwd, 'unknown')
  // Remote namespace cwd remains literal through rule changes and reaches the exact selected peer.
  assert.equal((await fixture.api('POST', '/api/agents', { agentId: 'namespace' })).status, 201)
  const namespace = 'namespace/main', namespaceCwd = 'C:\\owned-node\\project'
  for (const clearPath of ['http', 'model']) {
    assert.equal((await fixture.api('POST', route(namespace) + '/node', { nodeId: 'probe-peer' })).status, 200)
    assert.equal((await fixture.api('POST', route(namespace) + '/cwd', { cwd: namespaceCwd })).status, 200)
    // Agent rule changes leave the Session's placement and literal cwd alone.
    assert.equal((await fixture.api('PUT', '/api/agents/namespace', { rules: clearPath === 'http' ? [] : [{ id: 'allow-all', action: 'allow' }] })).status, 200)
    assert.equal((await saved(namespace)).currentNode, 'probe-peer'); assert.equal((await saved(namespace)).cwd, namespaceCwd)
    const effectId = 'namespace-effect-' + clearPath
    const effect = turn(namespace, effectId, [call(effectId, 'write', { filePath: effectId, content: 'remote-namespace' })])
    const invocation = await probe.take('tool_call'); assert.equal(invocation.tool, 'write'); assert.equal(invocation.sessionId, namespace); assert.equal(invocation.sessionCwd, namespaceCwd)
    probe.send({ type: 'tool_call_response', callId: invocation.callId, result: { output: 'effect-on-exact-Node-' + clearPath } })
    state = await effect; assert.equal(pair(state, effectId).output, 'effect-on-exact-Node-' + clearPath)
    assert(!await exists(join(fixture.data, 'agents/namespace', effectId)))
  }
  const defaultPeer = await socket(probeCredentials); defaultPeer.send(offer({ min: 1, max: 3 }, [{ name: 'probe' }, { name: 'get_default_cwd' }])); await defaultPeer.take('registered'); probe = defaultPeer
  await begin('unavailable-default', [call('select-unavailable-default', 'node', { action: 'select', nodeId: 'probe-peer' })])
  const unavailableDefault = await probe.take('tool_call'); assert.equal(unavailableDefault.tool, 'get_default_cwd')
  probe.send({ type: 'tool_call_error', callId: unavailableDefault.callId, error: 'Optional cwd data unavailable' })
  state = await finish('unavailable-default'); assert.equal(pair(state, 'select-unavailable-default').defaultCwd, 'unknown'); assert.equal(state.currentNode, 'probe-peer')
  await begin('scalar-value', [call('scalar', 'call_tool', { toolId: 'node:probe-peer/probe', args: {} })])
  const scalar = await probe.take('tool_call'); probe.send({ type: 'tool_call_response', callId: scalar.callId, result: false })
  state = await finish('scalar-value'); assert.equal(pair(state, 'scalar').output, false)
  const replacement = await socket(probeCredentials); replacement.send(offer({ min: 2, max: 2 })); assert.equal((await replacement.take('registered')).nodeProtocol.negotiated, 2)
  probe = replacement
  await begin('reply-identity', [call('identity', 'call_tool', { toolId: 'node:probe-peer/probe', args: {} })])
  const identity = await probe.take('tool_call')
  const attackerCreds = (await fixture.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: fixture.origin, nodeId: 'other-peer' })).body
  const attacker = await socket(attackerCreds); attacker.send(offer({ min: 1, max: 3 })); await attacker.take('registered')
  attacker.send({ type: 'tool_call_response', callId: identity.callId, result: 'spoofed' }); await sleep(70)
  probe.send({ type: 'tool_call_response', callId: identity.callId, result: ['actual', 0, false, null] })
  state = await finish('reply-identity'); assert.deepEqual(pair(state, 'identity'), ['actual', 0, false, null])
  await begin('untrusted-data', [call('untrusted', 'call_tool', { toolId: 'node:probe-peer/probe', args: {} })])
  const dataCall = await probe.take('tool_call'); probe.send({ type: 'tool_call_response', callId: dataCall.callId, result: { output: 'peer data', sentNotifications: 99, cwd: 'C:\\peer-path', __foxwarmResolvedToolPaths: [{ raw: 'x', resolved: '/not-main' }] } })
  state = await finish('untrusted-data'); assert.equal(pair(state, 'untrusted').sentNotifications, 99)
  assert.equal(pair(state, 'untrusted').__foxwarmResolvedToolPaths, undefined); assert.equal(state.cwd, undefined)
  const untrustedRow = state.history.find(row => row.parts?.some(part => part.functionResponse?.tool_use_id === 'untrusted'))
  assert(!JSON.stringify(untrustedRow.__meta).includes('"sentNotifications":99')); assert(!JSON.stringify(untrustedRow.__meta).includes('/not-main'))
  // Replace a live connection with an in-flight tool. Its late close cannot evict the successor.
  await begin('replacement', [call('replaced', 'call_tool', { toolId: 'node:probe-peer/probe', args: {} })]); await probe.take('tool_call')
  const successor = await socket(probeCredentials); successor.send(offer({ min: 1, max: 3 })); await successor.take('registered')
  state = await finish('replacement'); assert.equal(typeof pair(state, 'replaced').error, 'string')
  assert.match(pair(state, 'replaced').error, /may have occurred/); assert.match(pair(state, 'replaced').error, /not retried/)
  await sleep(80); await online('probe-peer'); probe = successor
  assert.equal(probe.messages.filter(message => message.type === 'tool_call').length, 0, 'the replaced call was not retried on its successor')
  await begin('successor', [call('successor', 'call_tool', { toolId: 'node:probe-peer/probe', args: {} })]); const successorCall = await probe.take('tool_call')
  probe.send({ type: 'tool_call_response', callId: successorCall.callId, result: 'successor' }); state = await finish('successor'); assert.equal(pair(state, 'successor').output, 'successor')
  // Incompatible authenticated Nodes stay alive for JSON heartbeat diagnostics but cannot be selected.
  const quarantine = await socket(probeCredentials); quarantine.send(offer({ min: 4, max: 6 })); await quarantine.take('node_incompatible')
  quarantine.send({ type: 'ping' }); await quarantine.take('pong')
  const quarantined = (await nodes()).find(node => node.id === 'probe-peer'); assert(quarantined.online); assert(!quarantined.executable); assert.equal(quarantined.tools.length, 0)
  state = await turn(actor, 'incompatible', [call('incompatible', 'node', { action: 'select', nodeId: 'probe-peer' }), call('skip', 'node', { action: 'select', nodeId: 'master' })])
  assert(pair(state, 'incompatible').error); assert.equal(pair(state, 'skip').code, 'tool_call_skipped')
  quarantine.send({ type: 'node_register', ...offer({ min: 1.5, max: 3 }) }); await quarantine.take('error')
  // An approved, disconnected pairing is claimed by the real official client, not a stub.
  const offlineRequest = await socket(null, pairingToken)
  offlineRequest.send({ ...offer({ min: 1, max: 3 }), type: 'pair_request', requestedName: 'offline-claim', nodeType: 'cli-node' })
  const offlinePending = await offlineRequest.take('pair_pending'); offlineRequest.ws.close(); await once(offlineRequest.ws, 'close')
  assert.equal((await fixture.api('POST', '/api/nodes/onboarding/approve', { pendingId: offlinePending.pendingId })).status, 200)
  const claimRoot = join(fixture.root, 'claim-cli'); await mkdir(join(claimRoot, 'agents/main'), { recursive: true })
  const claimedCli = client(claimRoot, ['--id', 'offline-claim', '--token', pairingToken, '--credentials-file', join(claimRoot, 'credentials.json')]); await online('offline-claim'); await stopClient(claimedCli)
  const rejectRequest = await socket(null, pairingToken); rejectRequest.send({ ...offer(undefined), type: 'pair_request', requestedName: 'reject-owned' })
  const rejectPending = await rejectRequest.take('pair_pending'); assert.equal((await fixture.api('POST', '/api/nodes/onboarding/reject', { pendingId: rejectPending.pendingId })).status, 200); await rejectRequest.take('pair_rejected')
  // Browser extension uses the unchanged MV3 service worker, real Chrome tabs and its 25-second JSON heartbeat.
  const extension = resolve('packages/browser-node')
  // Install after Puppeteer's root auto-attachment is ready, before Chrome creates the worker.
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, pipe: true, enableExtensions: true, userDataDir: join(fixture.root, 'extension-browser'), args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  await browser.installExtension(extension)
  const target = await browser.waitForTarget(target => target.type() === 'service_worker' && target.url().endsWith('/background/main.js'), { timeout: 15000 })
  const popup = await browser.newPage()
  const extensionId = new URL(target.url()).host
  await popup.goto('chrome-extension://' + extensionId + '/popup/popup.html')
  await popup.evaluate(async ({ host, token }) => {
    const result = await chrome.runtime.sendMessage({ type: 'connect', host, pairingToken: token, nodeName: 'owned-browser' })
    if (result.error) throw new Error(result.error)
  }, { host: hostUrl, token: pairingToken })
  const browserPending = await until(async () => (await fixture.api('GET', '/api/nodes/onboarding/pending')).body.items.find(value => value.requestedName === 'owned-browser'), 'real extension pairing')
  assert.equal((await fixture.api('POST', '/api/nodes/onboarding/approve', { pendingId: browserPending.id })).status, 200); await online('owned-browser')
  const tab = await browser.newPage(); await tab.goto(`http://127.0.0.1:${peer.address().port}/owned-page`)
  const sharedWindow = await popup.evaluate(async () => (await chrome.tabs.query({ url: '*://127.0.0.1/*' }))[0].windowId)
  await popup.evaluate(windowId => chrome.runtime.sendMessage({ type: 'set_window_permission', windowId, level: 'auto' }), sharedWindow)
  state = await turn(actor, 'browser-list', [call('browser-select', 'node', { action: 'select', nodeId: 'owned-browser' }), call('browser-list', 'browser_tabs', {})])
  const ownedTab = pair(state, 'browser-list').tabs.find(tab => tab.url.endsWith('/owned-page')); assert(ownedTab)
  state = await turn(actor, 'browser-text', [call('browser-text', 'browser_read', { tabId: ownedTab.tabId, format: 'text' })]); assert.match(pair(state, 'browser-text').text, /Owned external Node tab/)
  state = await turn(actor, 'browser-image', [call('browser-image', 'browser_screenshot', { tabId: ownedTab.tabId })])
  const screenshotRow = state.history.find(row => row.parts?.some(part => part.functionResponse?.tool_use_id === 'browser-image'))
  const image = screenshotRow.parts.find(part => part.inlineDataRef)?.inlineDataRef
  assert(image?.blobId, JSON.stringify(screenshotRow.parts.map(part => ({ keys: Object.keys(part), inlineData: part.inlineData ? Object.keys(part.inlineData) : null }))))
  assert.equal(image.mimeType, 'image/png')
  const blob = await fetch(fixture.origin + '/api/blobs/' + image.blobId, { headers: { authorization: 'Bearer ' + fixture.token } }); assert.equal(blob.status, 200); assert.equal(blob.headers.get('content-type'), 'image/png')
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer()).subarray(0, 8)], [137,80,78,71,13,10,26,10])
  await sleep(27000); assert.equal((await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'get_state' }))).state, 'registered'); await online('owned-browser')
  await browser.close(); browser = null
  // Rename/removal are persisted trust changes, not environment destruction.
  await stopClient(cli)
  assert.equal((await fixture.api('POST', '/api/nodes/official-cli/rename', { nodeId: 'renamed-cli' })).status, 200)
  const wrong = await socket(credential); const wrongClose = once(wrong.ws, 'close'); await wrongClose
  cli = client(remote, ['--id', 'renamed-cli', '--auth-token', credential.authToken, '--credentials-file', join(remote, 'renamed.json')]); await online('renamed-cli')
  assert.equal((await fixture.api('DELETE', '/api/nodes/renamed-cli')).status, 200)
  await until(async () => !(await nodes()).some(node => node.id === 'renamed-cli'), 'removed credentials absent')
  assert(await exists(join(remote, 'agents/main/remote.txt')))
  const history = await fixture.api('GET', route(bound) + '/history'); assert.equal(history.status, 200)
  assert.equal((await fixture.api('DELETE', route(bound))).status, 200)
  const bootstrap = await fixture.api('POST', '/api/nodes/onboarding/create-shell', { nodeId: 'bootstrap-cli' })
  assert.equal(bootstrap.status, 200); assert.equal(bootstrap.body.nodeId, 'bootstrap-cli')
  assert.equal(typeof bootstrap.body.command, 'string')
  assert(bootstrap.body.command.includes(hostUrl.replace(/\/$/, '') + '/node/run-shell.sh'))
  assert(bootstrap.body.command.includes("--node-id='bootstrap-cli'"))
  assert(bootstrap.body.command.includes('NODE_AUTH_TOKEN='))
  assert.equal(bootstrap.body.authToken, undefined)
  await fixture.stop(); assert.equal(errors.length, 0)
  console.log(JSON.stringify({ result: 'passed', hostProcesses: fixture.hostPids.length, realModelRequests: requests.length, officialCli: 'pair, reconnect, credentials, files, restart, offline claim', browserExtension: 'MV3 pairing, tabs, text, screenshot image pipeline, JSON heartbeat', androidHardware: 'unavailable; not qualified', phase: 'ordinary tools only' }))
} catch (error) {
  console.error(fixture.output)
  for (const handle of processes) console.error(handle.output.replaceAll((await readFile(join(fixture.data, 'state/node_token'), 'utf8').catch(() => '')).trim(), '[pairing-token]'))
  throw error
} finally {
  if (browser) await browser.close().catch(() => {})
  for (const ws of sockets) ws.terminate()
  for (const handle of processes) await stopClient(handle).catch(() => {})
  await fixture.cleanup(); await new Promise(done => peer.close(done))
}
