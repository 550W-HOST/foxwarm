import test from 'node:test'
import assert from 'node:assert/strict'
import { afterPost, canEditPending, needsCheck, PendingBatch, pendingSend, replacePending } from '../src/pendingSends.ts'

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
  assert.equal(batch.claim(rows, b, Date.now()), undefined)
  const reloaded = new PendingBatch()
  assert.equal(reloaded.claim(rows, a, Date.now()), undefined)
  reloaded.release(a, a.createdAt + 180000)
  assert.ok(reloaded.permits(a, a.createdAt + 180000))
  const c = append(reloaded, rows, 'C')
  assert.ok(reloaded.permits(c), 'a new click has its own release, even during a manual batch')
})

test('claim, close and retry keep the logical ID and delivery but exclude stale writes and other tabs', () => {
  const first = new PendingBatch(), second = new PendingBatch(), rows = []
  const original = append(first, rows, 'first')
  second.release(original)
  const now = Date.now()
  const posting = first.claim(rows, original, now)
  assert.equal(posting.attempt, 1)
  assert.equal(posting.clientMessageId, `${now}-${original.id}`)
  assert.equal(canEditPending(posting), false)
  assert.equal(second.claim(rows, original, now), undefined)
  assert.equal(second.claim(rows, posting, now), undefined)
  assert.equal(replacePending(rows, original, null), false)
  assert.equal(replacePending(rows, posting, { state: 'uncertain' }), true)
  assert.ok(needsCheck(rows[0]))
  assert.equal(first.claim(rows, rows[0], now), undefined)
  replacePending(rows, rows[0], { state: 'failed' })
  replacePending(rows, rows[0], { draft: draft('edited'), edit: 1 })
  assert.equal(first.claim(rows, rows[0], now), undefined)
  second.release(rows[0])
  const retry = second.claim(rows, rows[0], now + 5000)
  assert.equal(retry.attempt, 2)
  assert.equal(retry.clientMessageId, posting.clientMessageId)
  assert.equal(retry.delivery, 'no-wake')
  assert.equal(replacePending(rows, posting, null), false, 'late completion cannot erase newer work')
  assert.equal(retry.draft.segments[0].text, 'edited')
})

test('a refused head holds up the next input only until it is removed', () => {
  const batch = new PendingBatch(), rows = []
  const first = append(batch, rows, 'first')
  batch.done(first)
  const second = append(batch, rows, 'second')
  assert.equal(batch.claim(rows, second, Date.now()), undefined)
  replacePending(rows, first, null)
  assert.ok(batch.claim(rows, second, Date.now()))
})

test('a failed upload cannot have submitted the message; a lost reply or server write error needs a check', () => {
  const fail = failure => afterPost({ accepted: false, failure })
  assert.equal(fail({ kind: 'upload', fileName: 'note.txt' }), 'failed')
  assert.equal(fail({ kind: 'network' }), 'failed')
  assert.equal(fail({ kind: 'network', clientMessageId: 'posted' }), 'uncertain')
  assert.equal(fail({ kind: 'rejected', status: 500 }), 'uncertain')
  assert.equal(fail({ kind: 'rejected', status: 409 }), 'failed')
})
