// "N child sessions running" and the Session panel count the same Sessions. The server counts them
// (session-list/descendant-activity `running`), the panel classifies each row (`progressState`):
// this puts descendants into every state on a real Main and compares the two, also after a restart,
// when waiting Sessions are known only from the catalog.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { createHostFixture, until } from './mainHostFixture.mjs'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }
const bundle = await build({ entryPoints: [new URL('../src/simpleTopic.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
const { progressState } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const fixture = await createHostFixture('descendant-activity')
const held = new Set()
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const text = JSON.stringify(JSON.parse(raw).input), has = id => text.includes(`"call_id":"${id}"`)
  if (text.includes('DO fail')) { response.writeHead(400, { 'content-type': 'application/json' }); return response.end('{"error":{"message":"Synthetic refusal"}}') }
  if (text.includes('DO run')) { held.add(response); return }
  const execId = text.match(/\[([a-z]+-[a-z]+)\] Still running/)?.[1]
  const output = text.includes('DO input') && !has('input') ? [call('input', 'wait', { waitForInput: true })]
    : text.includes('DO timer') && !has('timer') ? [call('timer', 'wait', { wakeIfNoActivityAfterSeconds: 7200 })]
      : text.includes('DO ask') && !has('ask') ? [call('ask', 'ask_user', { questions: [{ question: 'Which layout?', options: [{ label: 'Wide' }, { label: 'Narrow' }] }] })]
        : text.includes('DO approve') && !has('approve') ? [call('approve', 'write', { filePath: 'held.txt', content: 'x' })]
          : text.includes('DO command') && !has('command') ? [call('command', 'exec', { summary: 'Wait', command: 'sleep 120', timeout: 1 })]
            : execId && !has('command-wait') ? [call('command-wait', 'wait', { waitExecIds: [execId] })]
              : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

let failed = false
try {
  await fixture.start()
  await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-write\n    action: ask\n    reason: Writing needs a decision.\n    tool: {source: node, name: write}\n')
  const create = async (sessionId, parentSessionId) => assert((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId, ...(parentSessionId ? { parentSessionId } : {}) })).status < 300)
  await create('top')
  // Half of them one level deeper.
  const expected = { run: 'running', input: 'running', timer: 'running', command: 'running', ask: 'waiting', approve: 'waiting', fail: 'failed', finish: 'done', idle: 'done' }
  await create('middle', 'top')
  for (const [index, id] of Object.keys(expected).entries()) await create(id, index % 2 ? 'middle' : 'top')
  for (const id of Object.keys(expected)) if (id !== 'idle') await fixture.api('POST', `/api/sessions/${id}/message`, { text: `DO ${id}` })
  const states = async () => Object.fromEntries((await fixture.api('GET', '/api/sessions/top/subtree?limit=100')).body.sessions.map(session => [session.id, progressState(session)]))
  const counted = async id => (await fixture.api('POST', '/api/session-list/descendant-activity', { ids: [id] })).body.results[0]
  const running = states => Object.values(states).filter(state => state === 'running').length

  await until(async () => { const now = await states(); return Object.entries(expected).every(([id, state]) => now[id] === state) && (await counted('top')).busy === 1 }, 'every state', 60000)
    .catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await states())}`) })
  const before = await states()
  assert.equal(before.middle, 'done')
  const first = await counted('top')
  assert.deepEqual([first.running, first.busy, first.waiting], [running(before), 1, 2]); assert.equal(first.running, 4)
  assert.equal((await counted('middle')).running, 2)

  // After a restart the waits are still counted, from the catalog.
  for (const response of held) response.destroy(); held.clear()
  await fixture.stop(); await fixture.start()
  await until(async () => { const now = await states(); return now.input === 'running' && now.timer === 'running' && (await counted('top')).running === running(now) }, 'both agree after a restart', 30000)
    .catch(async error => { throw new Error(`${error.message}: ${JSON.stringify([await states(), await counted('top')])}`) })
  assert((await counted('top')).running >= 2)
  console.log(JSON.stringify({ result: 'The server and the panel count the same running Sessions.', after: await states() }))
} catch (error) {
  failed = true; console.error(fixture.output?.slice(-3000)); throw error
} finally {
  for (const response of held) response.destroy()
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
