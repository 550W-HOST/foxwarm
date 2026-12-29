import test from 'node:test'
import assert from 'node:assert/strict'
import { afterPost, canEditPending, needsCheck, PendingBatch, pendingSend, replacePending, retention } from '../src/pendingSends.ts'

const draft = text => ({ version: 1, segments: [{ type: 'text', text }] })
const append = (batch, rows, text) => {
  const row = pendingSend(draft(text), 'no-wake')
  batch.release(row)
  rows.push(row)
  return row
}

test('reconnect uses time since Send in this page, with the old head still ahead of a recent row', () => {
  const batch = new PendingBatch(), rows = []
  const a = append(batch, rows, 'A'), b = append(batch, rows, 'B')
  assert.equal(batch.permits(a, a.createdAt + 119999), true)
  assert.equal(batch.permits(a, a.createdAt + 120000), false)
  assert.equal(batch.claim(rows, b), undefined)
  const reloaded = new PendingBatch()
  assert.equal(reloaded.claim(rows, a), undefined)
  reloaded.release(a, a.createdAt + 180000)
  assert.ok(reloaded.permits(a, a.createdAt + 180000))
  const c = append(reloaded, rows, 'C')
  assert.ok(reloaded.permits(c), 'a new click has its own release, even during a manual batch')
})

test('claim, close and retry keep the logical ID and delivery but exclude stale writes and other tabs', () => {
  const first = new PendingBatch(), second = new PendingBatch(), rows = []
  const original = append(first, rows, 'first')
  second.release(original)
  const posting = first.claim(rows, original)
  assert.equal(posting.attempt, 1)
  assert.equal(original.clientMessageId, `${original.createdAt}-${original.id}`)
  assert.equal(posting.clientMessageId, original.clientMessageId)
  assert.equal(canEditPending(posting), false)
  assert.equal(second.claim(rows, original), undefined)
  assert.equal(second.claim(rows, posting), undefined)
  assert.equal(replacePending(rows, original, null), false)
  assert.equal(replacePending(rows, posting, { state: 'uncertain' }), true)
  assert.ok(needsCheck(rows[0]))
  assert.equal(first.claim(rows, rows[0]), undefined)
  replacePending(rows, rows[0], { state: 'failed' })
  replacePending(rows, rows[0], { draft: draft('edited'), edit: 1 })
  assert.equal(first.claim(rows, rows[0]), undefined)
  second.release(rows[0])
  const retry = second.claim(rows, rows[0], 5000)
  assert.equal(retry.attempt, 2)
  assert.equal(retry.clientMessageId, posting.clientMessageId)
  assert.equal(retry.delivery, 'no-wake')
  assert.equal(replacePending(rows, posting, null), false, 'late completion cannot erase newer work')
  assert.equal(retry.draft.segments[0].text, 'edited')
})

test('server and local deadlines use the same click, even for a queued row first sent days later', () => {
  const offset = -600000
  const row = pendingSend(draft('waiting'), 'now', offset)
  const stored = structuredClone(row)
  const serverDeadline = Number(row.clientMessageId.slice(0, 13)) + retention
  assert.equal(serverDeadline - offset, row.createdAt + 7 * 86400000)
  const batch = new PendingBatch()
  batch.release(stored, row.createdAt + 6 * 86400000)
  assert.equal(batch.claim([stored], stored, 0).clientMessageId, row.clientMessageId)
})

test('a refused head holds up the next input only until it is removed', () => {
  const batch = new PendingBatch(), rows = []
  const first = append(batch, rows, 'first')
  batch.done(first)
  const second = append(batch, rows, 'second')
  assert.equal(batch.claim(rows, second), undefined)
  replacePending(rows, first, null)
  assert.ok(batch.claim(rows, second))
})

test('a failed upload cannot have submitted the message; a lost reply or server write error needs a check', () => {
  const fail = failure => afterPost({ accepted: false, failure })
  assert.equal(fail({ kind: 'upload', fileName: 'note.txt' }), 'failed')
  assert.equal(fail({ kind: 'network' }), 'failed')
  assert.equal(fail({ kind: 'network', clientMessageId: 'posted' }), 'uncertain')
  assert.equal(fail({ kind: 'rejected', status: 500 }), 'uncertain')
  assert.equal(fail({ kind: 'rejected', status: 409 }), 'failed')
})
