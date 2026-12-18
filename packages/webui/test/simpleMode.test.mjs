import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }

const { progressState, orderProgressCards, partitionProgressCards, parseTopicSubtree, chooseTopic, reusableTopic } = await loadTypeScriptModule('../src/simpleTopic.ts')
const { allowanceUsedShare } = await loadTypeScriptModule('../src/platformUsage.ts')
const { readSignedInAccount } = await loadTypeScriptModule('../src/accountLogin.ts')
const { approvalActionKind, approvalModelSummary } = await loadTypeScriptModule('../src/sessionApprovals.ts')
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

test('finished work collapses once the user has written since, failures until opened', () => {
  const done = (id, at) => ({ id, ...idle, lastMessageTime: at })
  const failed = (id, at) => ({ id, runtimeState: { state: 'llm-failed' }, lastMessageTime: at })
  const stopped = (id, at) => ({ id, ...idle, task: { taskId: 't', title: 'x', status: 'active' }, lastMessageTime: at })
  const running = { id: 'run', runtimeState: { state: 'requesting-model' }, lastMessageTime: 10 }
  const sessions = [done('old', 50), done('new', 150), failed('f-old', 60), failed('f-new', 160), stopped('s-new', 170), running]
  const ids = part => part.map(card => card.session.id).sort()

  // Nothing known about the user's messages: everything shows.
  let result = partitionProgressCards(sessions, { since: 0, opened: {} })
  assert.deepEqual(ids(result.finished), [])

  // After a user message at 100: earlier done and failed work collapses; running work never does.
  result = partitionProgressCards(sessions, { since: 100, opened: {} })
  assert.deepEqual(ids(result.shown), ['f-new', 'new', 'run', 's-new'])
  assert.deepEqual(ids(result.finished), ['f-old', 'old'])

  // An opened failure collapses; a failure after the opening shows again; the open card stays.
  result = partitionProgressCards(sessions, { since: 100, opened: { 'f-new': 160, 's-new': 120 } })
  assert.deepEqual(ids(result.shown), ['new', 'run', 's-new'])
  result = partitionProgressCards(sessions, { since: 100, opened: { 'f-new': 160 } }, 'f-new')
  assert.ok(ids(result.shown).includes('f-new'))
  result = partitionProgressCards(sessions, { since: 100, opened: {} }, 'old')
  assert.ok(ids(result.shown).includes('old'))
})

test('a simple approval leads with the request summary or the kind of action', () => {
  assert.equal(approvalModelSummary({ args: { command: 'rm -r drafts', summary: ' Remove old drafts ' } }), 'Remove old drafts')
  assert.equal(approvalModelSummary({ args: { command: 'ls' } }), null)
  assert.equal(approvalModelSummary({ args: ['summary'] }), null)
  assert.equal(approvalActionKind({ name: 'exec' }), 'command')
  assert.equal(approvalActionKind({ name: 'run_script' }), 'command')
  assert.equal(approvalActionKind({ name: 'write' }), 'files')
  assert.equal(approvalActionKind({ name: 'apply_patch' }), 'files')
  assert.equal(approvalActionKind({ name: 'call_tool', invocationName: 'edit' }), 'files')
  assert.equal(approvalActionKind({ name: 'list_issues', source: 'mcp', server: 'github' }), 'external')
  assert.equal(approvalActionKind({ name: 'web_fetch' }), 'external')
  assert.equal(approvalActionKind({ name: 'send_to_session' }), 'other')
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

test('New topic reuses only a topic that is the same as a new one', () => {
  const topics = [
    { id: 'sending', messageCount: 0, latestMessageSeq: 0, busy: true, runtime: 'foxwarm' },
    { id: 'queued', messageCount: 0, latestMessageSeq: 0, queueLength: 1, runtime: 'foxwarm' },
    { id: 'external', messageCount: 0, latestMessageSeq: 0, runtime: 'acp' },
    { id: 'cleared', messageCount: 0, latestMessageSeq: 12, runtime: 'foxwarm' },
    { id: 'fresh', messageCount: 0, latestMessageSeq: 0, runtime: 'foxwarm' },
    { id: 'older-fresh', messageCount: 0, latestMessageSeq: 0, runtime: 'foxwarm' },
  ]
  assert.equal(reusableTopic(topics), 'fresh')
  assert.equal(reusableTopic(topics.slice(0, 4)), null)
  assert.equal(reusableTopic([{ id: 'unknown' }]), null)
})

test('the allowance share rounds down and stops at all of it', () => {
  assert.equal(allowanceUsedShare({ budgetUsd: 5, spentUsd: 0.32 }), 0.06)
  assert.equal(allowanceUsedShare({ budgetUsd: 5, spentUsd: 4.999 }), 0.99)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 1.4 }), 0.07)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 5.8 }), 0.29)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 19.9999999 }), 0.99)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 20 }), 1)
  assert.equal(allowanceUsedShare({ budgetUsd: 5, spentUsd: 5.2 }), 1)
  assert.equal(allowanceUsedShare({ budgetUsd: 0, spentUsd: 0 }), 0)
})

test('the signed-in account reads its name, picture and sign-in', () => {
  assert.deepEqual(readSignedInAccount({ id: 'a1', displayName: 'Alice Example', avatarUrl: 'https://avatars.example.test/a.png', identities: [{ provider: 'github', value: 'alice', emailVerified: false }] }),
    { displayName: 'Alice Example', avatarUrl: 'https://avatars.example.test/a.png', provider: 'github', handle: 'alice' })
  // Without a name, the handle stands in; an unknown provider shows no sign-in.
  assert.deepEqual(readSignedInAccount({ displayName: ' ', avatarUrl: null, identities: [{ provider: 'google', value: 'bob@example.test' }] }),
    { displayName: 'bob@example.test', avatarUrl: null, provider: 'google', handle: 'bob@example.test' })
  assert.deepEqual(readSignedInAccount({ displayName: 'Carol', identities: [{ provider: 'other', value: 'c' }] }), { displayName: 'Carol', avatarUrl: null, provider: null, handle: 'c' })
  assert.equal(readSignedInAccount({ identities: [] }), null)
  assert.equal(readSignedInAccount(undefined), null)
})

test('an absent or unknown mode is full, and only a pending full mode shows the choice', () => {
  assert.deepEqual(parseWebUiModeSettings(undefined), { mode: 'full', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'Simple' }), { mode: 'full', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'simple' }), { mode: 'simple', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'full', modeChoicePending: true }), { mode: 'full', choicePending: true })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'simple', modeChoicePending: true }), { mode: 'simple', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ modeChoicePending: 'yes' }), { mode: 'full', choicePending: false })
})
