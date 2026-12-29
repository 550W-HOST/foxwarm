import test from 'node:test'
import assert from 'node:assert/strict'
import { afterPost, canEditPending, needsCheck, PendingBatch, pendingSend, replacePending } from '../src/pendingSends.ts'

const draft = text => ({ version: 1, segments: [{ type: 'text', text }] })
const append = (batch, rows, text) => {
  const row = pendingSend(draft(text), 'no-wake')
  batch.append(rows, row)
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
  reloaded.resume(rows)
  assert.ok(reloaded.permits(a, a.createdAt + 180000))
  const c = append(reloaded, rows, 'C')
  assert.equal(reloaded.permits(c), false, 'manual permission covers only the reviewed batch')
  reloaded.interrupted()
  assert.equal(reloaded.permits(a, a.createdAt + 180000), false)
})

test('claim, close and retry keep the logical ID and delivery but exclude stale writes and other tabs', () => {
  const first = new PendingBatch(), second = new PendingBatch(), rows = []
  const original = append(first, rows, 'first')
  second.resume([...rows])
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
  second.resume(rows)
  const retry = second.claim(rows, rows[0], now + 5000)
  assert.equal(retry.attempt, 2)
  assert.equal(retry.clientMessageId, posting.clientMessageId)
  assert.equal(retry.delivery, 'no-wake')
  assert.equal(replacePending(rows, posting, null), false, 'late completion cannot erase newer work')
  assert.equal(retry.draft.segments[0].text, 'edited')
})

test('a paused head blocks subsequent sends, including after deletion', () => {
  const batch = new PendingBatch(), rows = []
  const first = append(batch, rows, 'first')
  batch.pause()
  const second = append(batch, rows, 'second')
  replacePending(rows, first, null)
  assert.equal(batch.claim(rows, second, Date.now()), undefined)
  batch.resume(rows)
  assert.ok(batch.claim(rows, second, Date.now()))
})

test('a failed upload cannot have submitted the message; a lost reply or server write error needs a check', () => {
  const fail = failure => afterPost({ accepted: false, failure })
  assert.equal(fail({ kind: 'upload', fileName: 'note.txt' }), 'failed')
  assert.equal(fail({ kind: 'network' }), 'failed')
  assert.equal(fail({ kind: 'network', clientMessageId: 'posted' }), 'uncertain')
  assert.equal(fail({ kind: 'rejected', status: 500 }), 'uncertain')
  assert.equal(fail({ kind: 'rejected', status: 409 }), 'failed')
  assert.equal(afterPost({ accepted: true }), 'accepted')
})
