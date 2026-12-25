import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const result = await build({ entryPoints: [new URL('../src/continuousHistory.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
const { pageChatHistory, extendChatHistory, extendArchiveHistory, appendContinuousCommits, mergeContinuousHistory, projectContinuousHistory, resolveContinuousContextRanges } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
const raw = (seq, text = `Original ${seq}`) => ({ role: 'user', parts: [{ text }], __meta: { seq } })


test('a newly committed live image remains readable after its active reference is compacted away', () => {
  const liveImage = { role: 'model', parts: [{ inlineDataRef: { blobId: 'synthetic.png', apiPath: '/blobs/synthetic.png' } }], __meta: { seq: 12 } }
  const archive = appendContinuousCommits([raw(11)], [raw(11), liveImage])
  assert.equal(archive[1].parts[0].inlineDataRef.apiPath, '/blobs/synthetic.png?archiveSeq=12')
  assert.equal(liveImage.parts[0].inlineDataRef.apiPath, '/blobs/synthetic.png', 'the model-context array is not rewritten')
  assert.equal(appendContinuousCommits(archive, [])[1], archive[1])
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

test('live commits keep an ordinary Session bounded without moving a detached reader', () => {
  const rows = (first, count) => Array.from({ length: count }, (_, i) => raw(first + i))
  const window = { rows: rows(1, 390), latestSeq: 0, hasEarlier: false, hasLater: false }
  const near = extendArchiveHistory(window, rows(391, 5), false)
  assert.equal(near.rows.length, 395)
  assert.equal(near.hasLater, false, 'a reader near the end still gets new messages')
  const detached = extendArchiveHistory(near, rows(396, 20), false)
  assert.deepEqual([detached.rows[0].__meta.seq, detached.rows.at(-1).__meta.seq, detached.hasLater], [1, 400, true])
  assert.equal(extendArchiveHistory(detached, rows(416, 1), false), detached)
  const following = extendArchiveHistory(near, rows(396, 20), true)
  assert.deepEqual([following.rows.length, following.rows.at(-1).__meta.seq, following.hasEarlier, following.hasLater], [300, 415, true, false])
})

test('a deleted tail does not drop the next live message or re-admit a delayed deleted row', () => {
  const window = { rows: [raw(5)], latestSeq: 8, hasEarlier: false, hasLater: false }
  assert.deepEqual(extendChatHistory(window, [raw(8), raw(9)], true).rows, [raw(5), raw(9)])
  assert.deepEqual(extendChatHistory({ ...window, rows: [] }, [raw(8)], true).rows, [])
})

test('active snapshots cannot silently bridge an unloaded Archive gap', () => {
  const loaded = [raw(10), raw(11)]
  assert.equal(appendContinuousCommits(loaded, [raw(20), raw(21)]), loaded)
  assert.deepEqual(appendContinuousCommits(loaded, [raw(12), raw(14)]).map(message => message.__meta.seq), [10, 11, 12])
})

const block = (start, end) => ({ role: 'model', parts: [{ text: 'Summary' }], __meta: { contextBlock: { id: start, level: 1, sourceKind: 'message', rawStartSeq: start, rawEndSeq: end } } })

test('active contents and absence own current scope, including oldest and newest deletion', () => {
  const originals = Array.from({ length: 10 }, (_, i) => raw(i + 1))
  const active = [block(1, 3), raw(5, 'Current five'), raw(7), raw(9)]
  const displayed = projectContinuousHistory(originals, active)
  assert.deepEqual(displayed.map(message => message.__meta.seq), [1, 2, 3, 5, 7, 9])
  assert.equal(displayed[3].parts[0].text, 'Current five')
  assert.deepEqual(projectContinuousHistory(mergeContinuousHistory(originals, [raw(4), raw(10)]), active), displayed,
    'fresh Archive pages do not resurrect absent active rows')
  assert.equal(originals[4].parts[0].text, 'Original 5', 'projection never rewrites Archive')
})

test('a block compacted across deleted rows shows them again, as Find over the whole Session finds them', () => {
  // 3 and 4 were deleted before 1-2 and 5-6 were compacted into one block.
  const originals = Array.from({ length: 7 }, (_, i) => raw(i + 1))
  assert.deepEqual(projectContinuousHistory(originals, [raw(1), raw(2), raw(5), raw(6), raw(7)]).map(message => message.__meta.seq), [1, 2, 5, 6, 7])
  assert.deepEqual(projectContinuousHistory(originals, [block(1, 6), raw(7)]).map(message => message.__meta.seq), [1, 2, 3, 4, 5, 6, 7])
})

test('clear and a new active run do not reveal the previous Archive', () => {
  const originals = [raw(1), raw(2), raw(3)]
  assert.deepEqual(projectContinuousHistory(originals, []), [])
  assert.deepEqual(projectContinuousHistory([...originals, raw(4)], [raw(4)]), [raw(4)])
})

test('higher CTX membership follows explicit children rather than a raw envelope', async () => {
  const higher = (id, start, end) => ({ ...block(start, end), __meta: { contextBlock: { id, sourceKind: 'block', level: 2, rawStartSeq: start, rawEndSeq: end } } })
  const root = higher(20, 1, 12)
  const records = new Map([[20, [block(1, 3), higher(21, 6, 12)]], [21, [block(6, 7), block(10, 12)]]])
  const requested = []
  const ranges = await resolveContinuousContextRanges([root], Array.from({ length: 12 }, (_, i) => i + 1), async id => { requested.push(id); return records.get(id) })
  assert.deepEqual(requested, [20, 21], 'message-backed blocks never fetch their raw expansion')
  const originals = Array.from({ length: 12 }, (_, i) => raw(i + 1))
  assert.deepEqual(projectContinuousHistory(originals, [root], new Map([[20, ranges]])).map(message => message.__meta.seq), [1, 2, 3, 6, 7, 10, 11, 12])
  assert.deepEqual(projectContinuousHistory(originals, [root]), [], 'unresolved higher-level envelopes cannot fill gaps')
})
