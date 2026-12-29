import type { ComposerDraft } from './composerDraft'
import type { SendDelivery } from './sendDelivery'
import type { SendResult } from './sendFailure'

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
  clientMessageId?: string
  attempt: number
}

export interface SendAttempt {
  clientMessageId: string
  sendScope: string
  attempt: number
}

export function newPendingId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function pendingSend(draft: ComposerDraft, delivery: SendDelivery): PendingSend {
  return { id: newPendingId(), createdAt: Date.now(), draft, delivery, revision: 0, edit: 0, state: 'queued', attempt: 0 }
}

export const needsCheck = (row: PendingSend) => row.state === 'posting' || row.state === 'uncertain'
export const canEditPending = (row: PendingSend) => !needsCheck(row) && row.state !== 'expired'

/** Only upload failures and explicit client rejections establish that admission failed.
 * A transport error after posting or a 5xx may hide a committed input. */
export function afterPost(result: SendResult): PendingSend['state'] | 'accepted' {
  if (result.accepted) return 'accepted'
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

/** One page's permission to continue. Neither opening another page nor reloading grants it. */
export class PendingBatch {
  private released = new Map<string, number>()
  private automatic = true

  permits(row: PendingSend, now = Date.now()) {
    return this.released.get(row.id) === row.edit && (!this.automatic || now < row.createdAt + autoResumeWindow)
  }

  append(previous: PendingSend[], row: PendingSend) {
    if (!previous.length) this.pause()
    if (this.automatic && previous.every(item => this.permits(item))) this.released.set(row.id, row.edit)
  }

  resume(visible: PendingSend[]) {
    this.automatic = false
    this.released = new Map(visible.map(row => [row.id, row.edit]))
  }

  pause() {
    this.released.clear()
    this.automatic = true
  }

  /** A manual batch is limited to what the user saw. Reconnection restores the two-minute rule. */
  interrupted() { this.automatic = true }

  done(row: PendingSend) { this.released.delete(row.id) }

  /** Called under the IndexedDB write transaction. Only one page can take the actual head. */
  claim(rows: PendingSend[], expected: PendingSend, serverNow: number): PendingSend | undefined {
    const head = rows[0]
    if (!head || head.id !== expected.id || head.revision !== expected.revision || !this.permits(head) || !canEditPending(head)) return
    const clientMessageId = head.clientMessageId ?? `${serverNow}-${head.id}`
    replacePending(rows, head, { state: 'posting', clientMessageId, attempt: head.attempt + 1 })
    return rows[0]
  }
}
