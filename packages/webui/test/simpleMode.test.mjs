import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }

const { progressState, orderProgressCards, parseTopicSubtree, chooseTopic } = await loadTypeScriptModule('../src/simpleTopic.ts')
const { parseWebUiModeSettings } = await loadTypeScriptModule('../src/webUiMode.ts')

const idle = { runtimeState: { state: 'idle' } }

test('progress cards show running, waiting for the user, done, failed and stopped', () => {
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'requesting-model' } }), 'running')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'running-tool' } }), 'running')
  assert.equal(progressState({ id: 'a', ...idle, queueLength: 1 }), 'running')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'waiting', waiting: { waitingFor: 'any-session' } } }), 'running')
  // Anything the user must answer or approve is waiting, whatever else the Session does.
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'waiting', waiting: { waitingFor: 'question' } } }), 'waiting')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'running-tool', tool: { approval: { status: 'pending' } } } }), 'waiting')
  assert.equal(progressState({ id: 'a', ...idle, questions: { open: 1 } }), 'waiting')
  // Failures come first, including a final retry.
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'llm-failed' }, questions: { open: 1 } }), 'failed')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'idle', retry: { final: true, attempt: 3, maxAttempts: 3 } } }), 'failed')
  // Idle: done without a Task or with a completed one; a cancelled or unfinished Task stopped.
  assert.equal(progressState({ id: 'a', ...idle }), 'done')
  assert.equal(progressState({ id: 'a', ...idle, task: { taskId: 't', title: 'T', status: 'completed' } }), 'done')
  assert.equal(progressState({ id: 'a', ...idle, task: { taskId: 't', title: 'T', status: 'cancelled' } }), 'stopped')
  assert.equal(progressState({ id: 'a', ...idle, task: { taskId: 't', title: 'T', status: 'active' } }), 'stopped')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'running-tool' }, task: { taskId: 't', title: 'T', status: 'active' } }), 'running')
})

test('cards needing attention come first, newest first within a state', () => {
  const cards = orderProgressCards([
    { id: 'done-old', ...idle, lastMessageTime: 1 },
    { id: 'running', runtimeState: { state: 'running-tool' }, lastMessageTime: 5 },
    { id: 'failed', runtimeState: { state: 'llm-failed' }, lastMessageTime: 2 },
    { id: 'waiting', ...idle, questions: { open: 2 }, lastMessageTime: 1 },
    { id: 'done-new', ...idle, lastMessageTime: 9 },
  ])
  assert.deepEqual(cards.map(card => card.session.id), ['waiting', 'failed', 'running', 'done-new', 'done-old'])
})

test('subtree responses parse defensively', () => {
  const parsed = parseTopicSubtree({ sessionId: 'root', sessions: [{ id: 'a' }, null, { name: 'x' }], requests: [{ sessionId: 'a', questions: null }], total: 4, truncated: true })
  assert.deepEqual(parsed.sessions.map(row => row.id), ['a'])
  assert.deepEqual(parsed.requests, [{ sessionId: 'a', questions: [], approvals: [] }])
  assert.equal(parsed.total, 4)
  assert.equal(parsed.truncated, true)
  assert.deepEqual(parseTopicSubtree(null), { sessionId: '', root: null, sessions: [], total: 0, truncated: false, requests: [] })
})

test('the remembered topic opens while it is still a topic, otherwise the newest', () => {
  const topics = [{ id: 'new' }, { id: 'old' }]
  assert.equal(chooseTopic(topics, 'old'), 'old')
  assert.equal(chooseTopic(topics, 'gone'), 'new')
  assert.equal(chooseTopic(topics, null), 'new')
  assert.equal(chooseTopic([], 'old'), null)
})

test('an absent or unknown mode is full, and only a pending full mode shows the choice', () => {
  assert.deepEqual(parseWebUiModeSettings(undefined), { mode: 'full', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'Simple' }), { mode: 'full', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'simple' }), { mode: 'simple', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'full', modeChoicePending: true }), { mode: 'full', choicePending: true })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'simple', modeChoicePending: true }), { mode: 'simple', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ modeChoicePending: 'yes' }), { mode: 'full', choicePending: false })
})
