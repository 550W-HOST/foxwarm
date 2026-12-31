import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const result = await build({ entryPoints: [new URL('../src/continuousHistory.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
const { pageChatHistory, extendChatHistory, appendContinuousCommits, mergeContinuousHistory } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
const raw = (seq, text = `Original ${seq}`) => ({ role: 'user', parts: [{ text }], __meta: { seq } })


test('a newly committed live image remains readable after its active reference is compacted away', () => {
  const liveImage = { role: 'model', parts: [{ inlineDataRef: { blobId: 'synthetic.png', apiPath: '/blobs/synthetic.png' } }], __meta: { seq: 12 } }
  const archive = appendContinuousCommits([raw(11)], [raw(11), liveImage], 11)
  assert.equal(archive[1].parts[0].inlineDataRef.apiPath, '/blobs/synthetic.png?archiveSeq=12')
  assert.equal(liveImage.parts[0].inlineDataRef.apiPath, '/blobs/synthetic.png', 'the model-context array is not rewritten')
  assert.equal(appendContinuousCommits(archive, [], 12)[1], archive[1])
  assert.equal(mergeContinuousHistory(archive, [archive[1]])[1].parts[0].inlineDataRef.apiPath, '/blobs/synthetic.png?archiveSeq=12')
})


test('a rolling transcript keeps a bounded live tail or the detached reader, with both edges pageable', () => {
  const rows = first => Array.from({ length: 100 }, (_, i) => raw(first + i))
  const page = first => ({ rows: rows(first), latestSeq: first + 99, hasEarlier: first > 1, hasLater: first < 1901 })
  let live = pageChatHistory(undefined, page(1), 'replace')
  live.hasLater = false
  for (let i = 101; i < 2001; i += 100) live = extendChatHistory(live, rows(i), true)
  assert.equal(live.rows.length, 400)
  assert.equal(live.rows[0].__meta.seq, 1601)
  assert.equal(live.rows.at(-1).__meta.seq, 2000)
  assert.equal(live.hasEarlier, true)
  const detached = extendChatHistory(live, rows(2001), false)
  assert.equal(detached.hasLater, true)
  assert.equal(detached.rows, live.rows)
  let reading = detached
  for (let i = 1501; i >= 1; i -= 100) reading = pageChatHistory(reading, page(i), 'earlier')
  assert.equal(reading.hasEarlier, false)
  assert.equal(reading.rows.length, 400)
  assert.equal(reading.rows.at(-1).__meta.seq, 400)
  assert.equal(extendChatHistory(reading, rows(2101), false), reading)
  const newer = pageChatHistory(reading, page(401), 'later')
  assert.equal(newer.rows[0].__meta.seq, 101)
  assert.equal(newer.hasEarlier, true)
  assert.equal(newer.hasLater, true)
  assert.deepEqual(pageChatHistory(newer, page(1901), 'replace'), page(1901))
})

test('a page never pushes out the messages in view, even in a folded run longer than the window', () => {
  const rows = (first, count) => Array.from({ length: count }, (_, i) => raw(first + i))
  const seqs = window => [window.rows[0].__meta.seq, window.rows.at(-1).__meta.seq]
  const window = { rows: rows(201, 400), latestSeq: 600, hasEarlier: true, hasLater: true }
  const earlier = { rows: rows(101, 100), latestSeq: 2000, hasEarlier: true, hasLater: false }
  assert.deepEqual(seqs(pageChatHistory(window, earlier, 'earlier', { start: 210, end: 250 })), [101, 500])
  assert.deepEqual(seqs(pageChatHistory(window, earlier, 'earlier', { start: 201, end: 590 })), [101, 590])
  const later = { rows: rows(601, 100), latestSeq: 2000, hasEarlier: false, hasLater: true }
  assert.deepEqual(seqs(pageChatHistory(window, later, 'later', { start: 580, end: 600 })), [301, 700])
  assert.deepEqual(seqs(pageChatHistory(window, later, 'later', { start: 220, end: 600 })), [220, 700])
})

test('a deleted tail does not drop the next live message or re-admit a delayed deleted row', () => {
  const window = { rows: [raw(5)], latestSeq: 8, hasEarlier: false, hasLater: false }
  assert.deepEqual(extendChatHistory(window, [raw(8), raw(9)], true).rows, [raw(5), raw(9)])
  assert.deepEqual(extendChatHistory({ ...window, rows: [] }, [raw(8)], true).rows, [])
})

test('active snapshots cannot silently bridge an unloaded Archive gap', () => {
  const loaded = [raw(10), raw(11)]
  assert.equal(appendContinuousCommits(loaded, [raw(20), raw(21)], 11), loaded)
  assert.deepEqual(appendContinuousCommits(loaded, [raw(12), raw(14)], 11).map(message => message.__meta.seq), [10, 11, 12])
})
