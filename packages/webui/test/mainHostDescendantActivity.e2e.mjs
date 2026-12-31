// "N child sessions running" and the Session panel count the same Sessions. The server counts them
// (session-list/descendant-activity `running`), the panel classifies each row (`progressState`):
// this puts descendants into every state on a real Main and compares the two, also after a restart,
// when waiting Sessions are known only from the catalog and some of them have waited for days.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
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
  const old = ['old-input', 'old-timer', 'old-command', 'old-ask']
  const expected = { 'old-input': 'running', 'old-timer': 'running', 'old-command': 'running', 'old-ask': 'waiting', run: 'running', input: 'running', timer: 'running', command: 'running', ask: 'waiting', approve: 'waiting', fail: 'failed', finish: 'done', idle: 'done' }
  await create('middle', 'top')
  for (const [index, id] of Object.keys(expected).entries()) await create(id, index % 2 ? 'middle' : 'top')
  for (const id of Object.keys(expected)) if (id !== 'idle') await fixture.api('POST', `/api/sessions/${id}/message`, { text: `DO ${id.replace('old-', '')}` })
  const states = async () => Object.fromEntries((await fixture.api('GET', '/api/sessions/top/subtree?limit=100')).body.sessions.map(session => [session.id, progressState(session)]))
  const counted = async id => (await fixture.api('POST', '/api/session-list/descendant-activity', { ids: [id] })).body.results[0]
  const running = states => Object.values(states).filter(state => state === 'running').length

  await until(async () => { const now = await states(); return Object.entries(expected).every(([id, state]) => now[id] === state) && (await counted('top')).busy === 1 }, 'every state', 60000)
    .catch(async error => { throw new Error(`${error.message}: ${JSON.stringify(await states())}`) })
  const before = await states()
  assert.equal(before.middle, 'done')
  const first = await counted('top')
  assert.deepEqual([first.running, first.busy, first.waiting], [running(before), 1, 3]); assert.equal(first.running, 7)
  assert.equal((await counted('middle')).running, 3)

  // After a restart the waits are still counted, from the catalog. Those whose last message is
  // four days old count only while they resume by themselves.
  for (const response of held) response.destroy(); held.clear()
  await fixture.stop()
  const time = Date.now() - 4 * 86400000
  const catalog = new DatabaseSync(join(fixture.data, 'state/catalog.sqlite'))
  for (const id of old) {
    const path = join(fixture.data, 'state/sessions', id + '.json'), session = JSON.parse(await readFile(path, 'utf8'))
    session.meta.lastMessageTime = time
    await writeFile(path, JSON.stringify(session))
    assert.equal(catalog.prepare("UPDATE session_catalog SET last_message_time=?, metadata_json=json_set(metadata_json,'$.meta.lastMessageTime',?) WHERE session_id=?").run(time, time, id).changes, 1)
  }
  catalog.close()
  await fixture.start()
  await until(async () => { const now = await states(); return now.input === 'running' && now.timer === 'running' && now.command === 'running' && (await counted('top')).running === running(now) }, 'both agree after a restart', 30000)
    .catch(async error => { throw new Error(`${error.message}: ${JSON.stringify([await states(), await counted('top')])}`) })
  const after = await states()
  assert.deepEqual(old.map(id => after[id]), ['done', 'running', 'running', 'waiting'])

  // Fifty newer Sessions finish, so the old ones are past the subtree's first page. The panel
  // still lists all that are at work, wait for the user or failed.
  for (let index = 0; index < 50; index++) { await create(`later-${index}`, 'top'); await fixture.api('POST', `/api/sessions/later-${index}/message`, { text: 'DO finish' }) }
  await until(async () => { const { sessions } = (await fixture.api('GET', '/api/sessions/top/subtree')).body; return sessions.filter(session => session.id.startsWith('later-') && !session.busy && session.messageCount > 1).length >= 47 }, 'the newer Sessions', 60000)

  // Chat shows that number; the panel lists the old wait with the finished ones, as an idle Session.
  const page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 1000 })
  await page.evaluate(() => window.foxwarmTest.switchToSession('top'))
  const { running: shown } = await counted('top')
  await page.waitForFunction(count => document.querySelector('[data-background-line]')?.textContent.includes(String(count)), { timeout: 20000 }, shown)
  await page.click('[data-chat-session-id="top"] [data-session-panel-toggle]')
  const active = Object.values(after).filter(state => state !== 'done').length, total = Object.keys(after).length + 50
  await page.waitForFunction(text => document.querySelector('[data-session-panel-finished]')?.textContent === text, { timeout: 20000 }, `Finished (${total - active})`)
    .catch(async () => { throw new Error('The panel reads ' + await page.$eval('[data-session-panel-finished]', element => element.textContent) + `, not Finished (${total - active})`) })
  await page.click('[data-session-panel-more="children-active"]')
  const listed = await page.$$eval('[data-session-panel-section="children"] ul:not([data-session-panel-finished-list]) [data-session-panel-child]', rows => rows.map(row => [row.dataset.sessionPanelChild, row.dataset.progressState]))
  assert.deepEqual(Object.fromEntries(listed.filter(([id]) => id !== 'middle')), Object.fromEntries(Object.entries(after).filter(([, state]) => state !== 'done')))
  assert.equal(listed.filter(([, state]) => state === 'running').length, shown)
  await page.click('[data-session-panel-finished]')
  // The finished ones are read page by page until the oldest.
  while (!await page.$('[data-session-panel-finished-list] [data-session-panel-child="old-input"]')) {
    const count = await page.$$eval('[data-session-panel-finished-list] [data-session-panel-child]', rows => rows.length)
    await page.click('[data-session-panel-more="children-finished"]')
    await page.waitForFunction(count => document.querySelectorAll('[data-session-panel-finished-list] [data-session-panel-child]').length > count, { timeout: 20000 }, count)
  }
  const row = await page.waitForSelector('[data-session-panel-finished-list] [data-session-panel-child="old-input"]')
  assert.deepEqual(await row.evaluate(element => [element.dataset.progressState, element.querySelector('[data-session-panel-status]')?.textContent]), ['done', 'Done'])
  if (process.env.FOXWARM_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.FOXWARM_SCREENSHOT_DIR, 'old-waits.png') })
  console.log(JSON.stringify({ result: 'The server and the panel count the same running Sessions.', after }))
} catch (error) {
  failed = true; console.error(fixture.output?.slice(-3000)); throw error
} finally {
  for (const response of held) response.destroy()
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
