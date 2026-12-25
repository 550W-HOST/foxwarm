import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-chat-history-state-test-'))
const bundledPath = path.join(tempDir, 'chatHistoryState.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/chatHistoryState.ts')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const {
  buildOptimisticUserMessage,
  mergeHistorySnapshot,
  projectPendingSendQueue,
  reconcileHistoryMessage,
} = await import(pathToFileURL(bundledPath).href)

const optimistic = (id, text, timestamp) => buildOptimisticUserMessage({
  clientMessageId: id,
  parts: [{ text }],
  timestamp,
})
const persisted = (id, text, seq, timestamp) => ({
  role: 'user',
  parts: [{ text }],
  __meta: { clientMessageId: id, seq, timestamp },
})

test('identical optimistic messages reconcile by client identity rather than text', () => {
  let messages = [optimistic('same-a', 'same', 10), optimistic('same-b', 'same', 11)]
  messages = reconcileHistoryMessage(messages, persisted('same-b', 'same', 2, 13))

  assert.equal(messages[0].__meta.clientMessageId, 'same-a')
  assert.equal(messages[0].__meta.optimistic, true)
  assert.equal(messages[1].__meta.clientMessageId, 'same-b')
  assert.equal(messages[1].__meta.seq, 2)
})

test('a delayed history snapshot replays newer SSE messages and pending optimistic rows', () => {
  const currentMessages = [
    { role: 'user', parts: [{ text: 'old' }], __meta: { seq: 1, timestamp: 10 } },
    { role: 'model', parts: [{ text: 'new SSE answer' }], __meta: { seq: 2, timestamp: 20 } },
    optimistic('pending-c', 'C', 30),
  ]
  const merged = mergeHistorySnapshot({
    snapshot: [{ role: 'user', parts: [{ text: 'old' }], __meta: { seq: 1, timestamp: 10 } }],
    concurrentMessages: [currentMessages[1]],
    currentMessages,
    pendingClientMessageIds: new Set(['pending-c']),
  })

  assert.deepEqual(merged.map(message => message.parts[0].text), ['old', 'new SSE answer', 'C'])
})

test('a missing seq recovered after a later realtime row is inserted in canonical order', () => {
  const first = { role: 'user', parts: [{ text: 'first' }], __meta: { seq: 1, timestamp: 10 } }
  const third = { role: 'model', parts: [{ text: 'third' }], __meta: { seq: 3, timestamp: 30 } }
  const second = { role: 'user', parts: [{ text: 'second' }], __meta: { seq: 2, timestamp: 20 } }
  const recovered = reconcileHistoryMessage([first, third], second)
  assert.deepEqual(recovered.map(message => message.__meta.seq), [1, 2, 3])
})

test('a busy send row stays in the queue lane until the server preview or history carries its identity', () => {
  const local = buildOptimisticUserMessage({ clientMessageId: 'busy', parts: [{ text: 'queued while busy' }], timestamp: 5, queued: true })
  assert.equal(local.__meta.queuedPreview, true)
  const committed = [{ role: 'user', parts: [{ text: 'old' }], __meta: { seq: 1, timestamp: 1 } }]
  const before = projectPendingSendQueue({ messages: committed, serverQueue: [], localQueue: [local], queueLength: 0 })
  assert.deepEqual(before.queuedMessages, [local])
  assert.equal(before.pendingSendIds.size, 0, 'a queued row is not a pending committed-lane send')

  const serverRow = { role: 'user', parts: [{ text: 'queued while busy' }], __meta: { temporary: true, queuedPreview: true, synthetic: 'queued-0-user', clientMessageId: 'busy' } }
  assert.deepEqual(projectPendingSendQueue({ messages: committed, serverQueue: [serverRow], localQueue: [local], queueLength: 1 }).queuedMessages, [serverRow])

  const preview = Array.from({ length: 20 }, (_, index) => ({ role: 'user', parts: [{ text: `event ${index}` }], __meta: { queuedPreview: true, synthetic: `queued-${index}-background` } }))
  const omitted = (serverQueue, queueLength) => projectPendingSendQueue({ messages: committed, serverQueue, localQueue: [local], queueLength }).omittedCount
  assert.equal(omitted(preview, 23), 3, 'the browser row does not stand in for a row the server left out')
  assert.equal(omitted(preview.slice(1), 19), 0, 'the browser row does not fill the preview')
  assert.equal(omitted(preview.slice(1), 20), 0, 'a length that arrives before its preview leaves nothing out')

  const canonical = { role: 'user', parts: [{ text: 'queued while busy' }], __meta: { seq: 2, timestamp: 9, clientMessageId: 'busy' } }
  assert.deepEqual(projectPendingSendQueue({ messages: [...committed, canonical], serverQueue: [], localQueue: [local], queueLength: 0 }).queuedMessages, [])
})
