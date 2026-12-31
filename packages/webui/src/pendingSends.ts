import type { ComposerDraft } from './composerDraft'
import type { SendDelivery } from './sendDelivery'
import type { SendFailure, SendResult } from './sendFailure'

export const retention = 7 * 24 * 60 * 60 * 1000
const autoResumeWindow = 2 * 60 * 1000

export interface PendingSend {
  /** Local identity, allocated even when the first attempt is still days away. */
  id: string
  createdAt: number
  draft: ComposerDraft
  delivery: SendDelivery
  revision: number
  /** A new edit invalidates both permission to send and Files held by other pages. */
  edit: number
  state: 'queued' | 'posting' | 'uncertain' | 'failed' | 'expired'
  failure?: SendFailure
  unbound?: boolean
  clientMessageId?: string
  attempt: number
}

export function newPendingId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function pendingSend(draft: ComposerDraft, delivery: SendDelivery, clockOffset = 0): PendingSend {
  const id = newPendingId(), createdAt = Date.now()
  return { id, createdAt, clientMessageId: `${createdAt + clockOffset}-${id}`, draft, delivery, revision: 0, edit: 0, state: 'queued', attempt: 0 }
}

export const needsCheck = (row: PendingSend) => row.state === 'posting' || row.state === 'uncertain'
export const canEditPending = (row: PendingSend) => !needsCheck(row) && row.state !== 'expired'

/** Only upload failures and explicit client rejections establish that admission failed.
 * A transport error after posting or a 5xx may hide a committed input. */
export function afterPost(result: Extract<SendResult, { accepted: false }>): PendingSend['state'] {
  const failure = result.failure
  if (failure?.kind === 'network' && failure.clientMessageId) return 'uncertain'
  if (failure?.kind === 'rejected') {
    if (failure.code === 'send_expired') return 'expired'
    if (failure.status >= 500 || failure.status === 408 || failure.code === 'attempt_closed') return 'uncertain'
  }
  return 'failed'
}

/** Compare the version the user saw (or that a request took) in the same transaction as the write. */
export function replacePending(rows: PendingSend[], expected: PendingSend, patch: Partial<PendingSend> | null): boolean {
  const index = rows.findIndex(row => row.id === expected.id && row.revision === expected.revision)
  if (index < 0) return false
  if (patch) rows[index] = { ...rows[index], ...patch, revision: expected.revision + 1 }
  else rows.splice(index, 1)
  return true
}

/** A release is local to one page and one edit. Fresh input always has its own window. */
export class PendingBatch {
  private released = new Map<string, { edit: number; until: number }>()

  release(row: PendingSend, from = row.createdAt) {
    this.released.set(row.id, { edit: row.edit, until: from + autoResumeWindow })
  }

  permits(row: PendingSend, now = Date.now()) {
    const permission = this.released.get(row.id)
    return permission?.edit === row.edit && now < permission.until
  }

  done(row: PendingSend) { this.released.delete(row.id) }

  claim(rows: PendingSend[], expected: PendingSend, clockOffset = 0) {
    const head = rows[0]
    if (!head || head.id !== expected.id || head.revision !== expected.revision || !this.permits(head) || !canEditPending(head)) return
    // Only an explicitly expired first POST discards its ID. Earlier queued rows had no ID yet.
    const clientMessageId = head.clientMessageId ?? `${(head.attempt ? Date.now() : head.createdAt) + clockOffset}-${head.id}`
    const attempt = head.clientMessageId ? head.attempt + 1 : 1
    replacePending(rows, head, { state: 'posting', failure: undefined, clientMessageId, attempt })
    return rows[0]
  }
}
