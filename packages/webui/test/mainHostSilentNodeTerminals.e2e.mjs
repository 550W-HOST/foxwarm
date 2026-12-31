// A Node that stops answering while its connection stays open (here, a stopped CLI Node process)
// doesn't hold up the terminal list. The other Nodes' terminals are listed promptly, the silent
// Node's known terminals stay listed, and a terminal that couldn't be looked up isn't reported as
// ended. A terminal closed while a list waits isn't in that list. Run from the repository root after building the WebUI, Main and the CLI Node.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'

const fixture = await createHostFixture('silent-node-terminals', {})
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:1', models: ['wire'] } } }))
// A member whose Agent works on the steady Node, so its terminals there are its own.
const member = { token: 'synthetic-sam', surfaces: { webui: { role: 'member', agents: ['design'], sessions: [] } } }
await writeFile(join(fixture.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: fixture.port }, access: { identities: { sam: member } } }))
const rules = JSON.parse(await readFile('skills/agent-management/references/memory-templates/restricted-worker.rules.json', 'utf8'))
const clients = []
const online = id => until(async () => (await fixture.api('GET', '/api/nodes')).body.nodes?.find(node => node.id === id && node.online && node.executable), 'Node online ' + id, 40_000)

async function connect(id) {
  const directory = join(fixture.root, id)
  await mkdir(join(directory, 'agents/main'), { recursive: true })
  const pairing = (await readFile(join(fixture.data, 'state/node_token'), 'utf8')).trim()
  const child = spawn(join(process.env.DOTNET_ROOT, 'dotnet'), [
    resolve('dotnet/Foxwarm.CliNode/bin/Debug/net10.0/Foxwarm.CliNode.dll'), '--host', fixture.origin, '--no-local-trigger',
    '--id', id, '--token', pairing, '--credentials-file', join(directory, 'credentials.json'),
  ], { cwd: directory, stdio: 'ignore', env: { ...process.env, FOXWARM_AGENTS_DIR: join(directory, 'agents') } })
  clients.push(child)
  const pending = await until(async () => (await fixture.api('GET', '/api/nodes/onboarding/pending')).body.items?.find(item => item.requestedName === id && item.connected), 'pairing request ' + id)
  assert.equal((await fixture.api('POST', '/api/nodes/onboarding/approve', { pendingId: pending.id })).status, 200)
  await online(id)
  return child
}
async function open(nodeId) {
  const created = await fixture.api('POST', '/api/terminals', { nodeId, cwd: fixture.root, cols: 80, rows: 24 })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  return created.body.terminal.id
}
async function asMember(method, path, body) {
  const response = await fetch(fixture.origin + path, { method, headers: { authorization: 'Bearer ' + member.token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const text = await response.text()
  assert.equal(response.status, 200, text)
  return JSON.parse(text)
}
async function timed(work) {
  const started = performance.now()
  const response = await work()
  return { ...response, elapsed: Math.round(performance.now() - started) }
}
const list = () => timed(() => fixture.api('GET', '/api/terminals'))
const lookup = id => timed(() => fixture.api('GET', '/api/terminals/' + encodeURIComponent(id)))
const ids = response => response.body.terminals.map(terminal => terminal.id).sort()

let failed = false
try {
  await fixture.start()
  const silent = await connect('silent')
  await connect('steady')
  const onSilent = await open('silent'), onSteady = await open('steady'), onMaster = await open('master')
  const all = [onSilent, onSteady, onMaster].sort()
  assert.deepEqual(ids(await list()), all)

  const page = await fixture.openApp()
  await page.setViewport({ width: 1200, height: 800 })
  await page.waitForSelector('[data-running-terminal-count="3"]')

  silent.kill('SIGSTOP')
  const held = await list()
  assert.deepEqual(ids(held), all, 'the silent Node\'s known terminals stay listed')
  assert.ok(held.elapsed < 10_000, `the list waited ${held.elapsed} ms`)
  const refreshed = page.waitForResponse(response => response.url().endsWith('/api/terminals'))
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  assert.equal((await (await refreshed).json()).terminals.length, 3)
  assert.ok(await page.$('[data-running-terminal-count="3"]'))
  await page.close()

  // Terminals closed while a list waits for the silent Node are not in it. Closing releases the
  // member's ownership, so a stale row would show the member's terminal to administrators.
  assert.equal((await fixture.api('POST', '/api/agents', { agentId: 'design', defaultNode: 'steady', rules })).status, 201)
  const { sessionId } = await asMember('POST', '/api/sessions', { agentId: 'design' })
  const scope = '?' + new URLSearchParams({ sessionId, nodeId: 'steady' })
  const owned = (await asMember('POST', '/api/terminals' + scope, { nodeId: 'steady' })).terminal.id
  const closing = await open('master')
  let listed = false
  const waiting = list().finally(() => { listed = true })
  await new Promise(done => setTimeout(done, 300))
  await asMember('DELETE', '/api/terminals/' + encodeURIComponent(owned) + scope)
  assert.equal((await fixture.api('DELETE', '/api/terminals/' + encodeURIComponent(closing))).status, 200)
  assert.equal(listed, false, 'both closed while the list waited')
  assert.deepEqual(ids(await waiting), all)

  // A terminal that ended is dropped even though its Node was silent when it was last listed.
  silent.kill('SIGCONT')
  assert.equal((await fixture.api('DELETE', '/api/terminals/' + encodeURIComponent(onSilent))).status, 200)
  assert.deepEqual(ids(await list()), [onSteady, onMaster].sort())
  const kept = await open('silent')

  // After a restart Main knows no Node terminals until it has asked. The Nodes kept theirs.
  await fixture.crash()
  await fixture.start()
  await Promise.all([online('silent'), online('steady')])
  silent.kill('SIGSTOP')
  const found = await lookup(onSteady)
  assert.equal(found.status, 200)
  assert.ok(found.elapsed < 10_000, `the lookup on another Node waited ${found.elapsed} ms`)
  assert.deepEqual(ids(await list()), [onSteady])
  // The silent Node is lost during the lookup: whether its terminal still runs is unknown, not ended.
  const pending = lookup(kept)
  assert.equal(await Promise.race([pending.then(() => 'answered'), new Promise(done => setTimeout(done, 1000, 'waiting'))]), 'waiting')
  silent.kill('SIGKILL')
  const lost = await pending
  assert.equal(lost.status, 503, JSON.stringify(lost.body))
  assert.equal(lost.body.code, 'NodeUnavailable')
  console.log(JSON.stringify({ result: 'A silent Node does not hold up the terminal list, and its terminals are not reported as ended.', listMs: held.elapsed, otherNodeLookupMs: found.elapsed }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  await fixture.retainDiagnostics()
  throw error
} finally {
  for (const child of clients) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited }
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error }
}
