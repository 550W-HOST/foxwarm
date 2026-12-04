import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

// Browser classification of committed rows after the server turn index (WebUiTurnIndex).
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-conversation-turns-test-'))
const bundledPath = path.join(tempDir, 'conversationTurns.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/conversationTurns.ts')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const { getConversationTurn, getTurnKind, getTurnPreview, nextTurnWindowStart, TURN_PREVIEW_LENGTH } = await import(pathToFileURL(bundledPath).href)

const input = (...parts) => ({ role: 'user', parts, __meta: { seq: 7, timestamp: 70 } })

test('a person\'s input is a user turn and input from other Sessions is incoming', () => {
  assert.equal(getTurnKind(input({ text: 'Fix the test' })), 'user')
  assert.equal(getTurnKind({ ...input({ text: 'scoped' }), __meta: { seq: 1, sender: { kind: 'identity', id: 'alice' } } }), 'user')
  assert.equal(getTurnKind(input({ system: '<foxwarm-system kind="session" event="created" />' }, { system: '<foxwarm-system kind="time" />' }, { text: 'after framing' })), 'user')
  assert.equal(getTurnKind(input({ system: '<foxwarm-message type="channel" channelInstanceId="tg" sender="alice">' }, { text: 'hi' }, { system: '</foxwarm-message>' })), 'user')
  assert.equal(getTurnKind(input({ system: '<foxwarm-message type="inter-agent" sourceSessionId="a/b">\nreport\n</foxwarm-message>' })), 'incoming')
  assert.equal(getTurnKind(input({ system: '<foxwarm-message type="task" taskId="t">\nwork\n</foxwarm-message>' })), 'incoming')
  assert.equal(getTurnKind(input({ system: '<foxwarm-system kind="external-input" externalId="client">payload</foxwarm-system>' })), 'incoming')
})

test('notices, timers, ToolScript self-sends, compaction rows and uncommitted rows are not turns', () => {
  for (const system of [
    '<foxwarm-message type="toolscript" sourceSessionId="a/b">\nqueued\n</foxwarm-message>',
    '<foxwarm-message type="timer" timerId="x">\nfired\n</foxwarm-message>',
    '<foxwarm-system kind="event" type="background-process-finished">done</foxwarm-system>',
    '<foxwarm-system kind="session-boundary" event="compact-completed" />',
  ]) assert.equal(getTurnKind(input({ system })), null, system)
  assert.equal(getTurnKind({ ...input({ text: 'display only' }), modelVisible: false }), null)
  assert.equal(getTurnKind({ role: 'model', parts: [{ text: 'reply' }] }), null)
  assert.equal(getConversationTurn({ ...input({ text: 'queued' }), __meta: { seq: 8, queuedPreview: true } }), null)
  assert.equal(getConversationTurn({ ...input({ text: 'pending' }), __meta: { synthetic: 'pending-1' } }), null)
  assert.deepEqual(getConversationTurn(input({ text: 'Committed' })), { seq: 7, timestamp: 70, kind: 'user', preview: 'Committed' })
})

test('previews keep the input\'s own words, collapsed and bounded by grapheme', () => {
  assert.equal(getTurnPreview(input({ system: '<foxwarm-message type="inter-agent" sourceSessionId="a/b">\nPlease   review\nthis\n</foxwarm-message>' })), 'Please review this')
  const long = getTurnPreview(input({ text: '长'.repeat(400) }))
  assert.equal(Array.from(long).length, TURN_PREVIEW_LENGTH + 1)
  assert.ok(long.endsWith('…'))
})

test('the nearby window follows reading with hysteresis and holds under a press', () => {
  // 5,000 turns, a window of 80: margin 16 turns.
  assert.equal(nextTurnWindowStart(0, 5000, 80, 4999, 'end'), 4920)
  assert.equal(nextTurnWindowStart(4920, 5000, 80, 4990, 'follow'), 4920, 'the last turns cannot move the window past the end')
  assert.equal(nextTurnWindowStart(4920, 5000, 80, 4940, 'follow'), 4920, 'inside the middle the window holds')
  assert.equal(nextTurnWindowStart(4920, 5000, 80, 4935, 'follow'), 4896, 'near an edge with turns beyond it recentres')
  assert.equal(nextTurnWindowStart(10, 5000, 80, 12, 'follow'), 0, 'clamped at the start')
  assert.equal(nextTurnWindowStart(2000, 5000, 80, 2003, 'contain'), 2000, 'a resting pointer keeps the window while the anchor is inside')
  assert.equal(nextTurnWindowStart(2000, 5000, 80, 1500, 'contain'), 1461, 'an anchor outside moves it')
  assert.equal(nextTurnWindowStart(2000, 5000, 80, 10, 'hold'), 2000, 'a press holds it whatever the anchor')
  assert.equal(nextTurnWindowStart(30, 30, 80, 5, 'follow'), 0, 'fewer turns than the window')
})
