import { API_BASE_PATH } from './config'
import { serializeComposerDraft } from './composerDraft'
import type { SubmittedContent } from './composerSubmissions'
import type { SendResult } from './sendFailure'
import type { SendDelivery } from './sendDelivery'
import { afterPost, canEditPending, needsCheck, PendingBatch, pendingSend, replacePending, retention, type PendingSend, type SendAttempt } from './pendingSends'
import { pendingTransaction, watchPending } from './pendingStore'
import { BEFORE_UPDATE_RELOAD } from './updateReload'

export interface ComposerMessage {
  text: string
  attachments: Array<{ ref: string; file: File }>
  delivery?: SendDelivery
  clientMessageId?: string
  sendScope?: string
  attempt?: number
  signal?: AbortSignal
}

type Submit = (message: ComposerMessage) => Promise<SendResult>
type View = { rows: PendingSend[]; checking: boolean; error: boolean; offline: boolean; denied: boolean }
const queues = new Map<string, PendingQueue>()

export function pendingQueue(sessionId: string) {
  let queue = queues.get(sessionId)
  if (!queue) queues.set(sessionId, queue = new PendingQueue(sessionId))
  return queue
}

watchPending(scope => {
  for (const queue of queues.values()) queue.refresh(scope)
})

if (typeof window !== 'undefined') {
  window.addEventListener(BEFORE_UPDATE_RELOAD, event => {
    for (const queue of queues.values()) if (queue.protectReload()) event.preventDefault()
  })
}

// The mounted chat supplies the actual upload/send path. Content and permission to continue
// belong to the page, so unmounting the editor cannot put an old message into a new draft.
class PendingQueue {
  private view: View = { rows: [], checking: false, error: false, offline: false, denied: false }
  private listeners = new Set<() => void>()
  private files = new Map<string, Pick<PendingSend, 'edit'> & Pick<SubmittedContent, 'files'>>()
  private batch = new PendingBatch()
  private scope = ''
  private clockOffset = 0
  private opening?: Promise<void>
  private submit?: Submit
  private running = false
  private requested = false
  private reconnect = false
  private connected = false
  private saving = false
  private readonly url: string

  constructor(readonly sessionId: string) {
    this.url = `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/message`
  }

  protectReload() { return this.saving || this.files.size > 0 || this.running && !!this.view.rows.length }

  refresh(scope: string) {
    if (scope !== this.scope) return
    this.batch.pause()
    void this.transaction().catch(this.failed)
  }

  snapshot = () => this.view
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(change: Partial<View>) {
    this.view = { ...this.view, ...change }
    for (const listener of this.listeners) listener()
  }

  private async transaction(change?: (rows: PendingSend[]) => boolean) {
    const scope = this.scope
    if (!scope) throw new Error('Missing message scope')
    const rows = await pendingTransaction(this.sessionId, scope, change)
    if (scope !== this.scope) return
    for (const [id, held] of this.files) {
      if (!rows.some(row => row.id === id && row.edit === held.edit)) this.files.delete(id)
    }
    this.publish({ rows, error: false })
  }

  private ensureScope() {
    if (this.opening) return this.opening
    if (this.scope) return Promise.resolve()
    this.opening = (async () => {
      const response = await fetch(this.url + '-scope', { method: 'POST', signal: AbortSignal.timeout(15_000) })
      if (!response.ok) {
        this.denied(response.status)
        throw new Error('Message scope unavailable')
      }
      const { sendScope, serverTime } = await response.json()
      if (!sendScope || !Number.isFinite(serverTime)) throw new Error('Invalid message scope')
      this.scope = sendScope
      this.publish({ denied: false })
      this.clockOffset = serverTime - Date.now()
      await this.transaction()
    })().finally(() => { this.opening = undefined })
    return this.opening
  }

  private failed = () => { this.batch.pause(); this.publish({ error: true, checking: false }) }

  private denied(status: number, code?: string) {
    // A refused action (for example a disabled delivery mode) can leave read access intact.
    const forbidden = status === 403 && (!code || code === 'WEBUI_SESSION_NOT_ALLOWED')
    if (status !== 401 && !forbidden && status !== 404 && code !== 'send_scope_changed') return false
    this.batch.pause()
    this.scope = ''
    this.files.clear()
    this.publish({ denied: true, rows: [] })
    return true
  }

  private active() {
    return this.submit && this.connected && !document.hidden && navigator.onLine
  }

  private interrupted = () => {
    this.batch.interrupted()
    this.publish({ offline: !navigator.onLine || !this.connected })
  }

  private restored = () => {
    this.interrupted()
    if (this.active()) this.run(true)
  }

  connect(connected: boolean) {
    if (connected === this.connected) return
    this.connected = connected
    this.restored()
  }

  attach(submit: Submit) {
    this.submit = submit
    this.interrupted()
    window.addEventListener('online', this.restored)
    window.addEventListener('offline', this.interrupted)
    window.addEventListener('pageshow', this.restored)
    document.addEventListener('visibilitychange', this.restored)
    void this.ensureScope().then(() => this.run(true), () => { /* A send or reconnect will try again. */ })
    return () => {
      window.removeEventListener('online', this.restored)
      window.removeEventListener('offline', this.interrupted)
      window.removeEventListener('pageshow', this.restored)
      document.removeEventListener('visibilitychange', this.restored)
      if (this.submit === submit) {
        this.submit = undefined
        this.connected = false
        this.batch.interrupted()
      }
    }
  }

  attachments(row: PendingSend) {
    const held = this.files.get(row.id)
    return held?.edit === row.edit ? held.files : []
  }

  missing(row: PendingSend) {
    const files = this.attachments(row)
    return row.draft.segments.some(seg => seg.type === 'attachment' && !files.some(file => file.ref === seg.ref))
  }

  async append(content: SubmittedContent, delivery: SendDelivery) {
    const row = pendingSend(content.draft, delivery)
    this.saving = true
    try {
      await this.ensureScope()
      await this.transaction(rows => {
        this.batch.append(rows, row)
        rows.push(row)
        return true
      })
      if (content.files.length) {
        this.files.set(row.id, { edit: row.edit, files: content.files })
        this.publish({})
      }
      if (this.view.rows[0]?.id === row.id) this.run()
      return true
    } catch { this.failed(); return false }
    finally { this.saving = false }
  }

  async change(row: PendingSend, content: SubmittedContent | null) {
    if (needsCheck(row) || (content && !canEditPending(row))) return false
    this.batch.pause()
    let changed = false
    try {
      await this.transaction(rows => changed = replacePending(rows, row, content
        ? { draft: content.draft, edit: row.edit + 1, state: 'queued' } : null))
      if (changed && content?.files.length) {
        this.files.set(row.id, { edit: row.edit + 1, files: content.files })
        this.publish({})
      }
      return changed
    } catch { this.failed(); return false }
  }

  pause() { this.batch.pause() }

  retry() {
    if (this.view.rows.length && !needsCheck(this.view.rows[0])) this.batch.resume(this.view.rows)
    else this.batch.pause()
    this.run(true)
  }

  private run(reconnect = false) {
    this.reconnect ||= reconnect
    this.requested = true
    if (this.running || !this.active()) return
    this.running = true
    // A newly opened tab can check a previous page's unfinished POST. Where available,
    // wait for a live sender first. Admission and attempt closure stay safe without locks.
    const drain = async () => {
      await this.transaction()
      while (this.active() && this.view.rows.length) {
        this.requested = false
        const head = this.view.rows[0]
        const checking = needsCheck(head)
        if (checking && !this.reconnect) break
        this.reconnect = false
        if (checking) {
          if (!await this.check(head)) break
        } else if (!this.batch.permits(head) || this.missing(head) || !canEditPending(head) || !await this.post(head)) break
      }
      if (!this.view.rows.length) this.requested = this.reconnect = false
    }
    const work = async () => {
      await this.ensureScope()
      if (navigator.locks) await navigator.locks.request(`send:${this.scope}`, drain)
      else await drain()
    }
    void work().catch(() => {
      if (this.scope || this.view.rows.length) this.failed()
      this.requested = false
    }).finally(() => {
      this.running = false
      if (this.requested && !this.view.error) this.run()
    })
  }

  private async post(head: PendingSend) {
    let claimed: PendingSend | undefined
    await this.transaction(rows => {
      if (!this.active()) return false
      claimed = this.batch.claim(rows, head, Date.now() + this.clockOffset)
      return !!claimed
    })
    if (!claimed) return false
    const row = claimed
    const submit = this.submit
    if (!submit || !this.active()) {
      await this.transaction(rows => replacePending(rows, row, { state: 'queued' }))
      return false
    }
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 60_000)
    let result: SendResult
    try {
      result = await submit({ text: serializeComposerDraft(row.draft).trim(), attachments: [...this.attachments(row)],
        delivery: row.delivery, clientMessageId: row.clientMessageId, sendScope: this.scope, attempt: row.attempt, signal: controller.signal })
    } finally { window.clearTimeout(timeout) }
    if (!result.accepted && result.failure?.kind === 'rejected' && this.denied(result.failure.status, result.failure.code)) return false
    const state = afterPost(result)
    if (state === 'accepted') {
      this.batch.done(row)
      await this.transaction(rows => replacePending(rows, row, null))
      return true
    }
    if (!result.accepted && result.failure?.kind !== 'network') this.batch.pause()
    await this.transaction(rows => replacePending(rows, row, { state }))
    // Never loop on a failed network. A new connection (or a user action) can release it.
    if (state === 'uncertain' && this.active() && !this.reconnect) {
      const current = this.view.rows[0]
      if (current?.id === row.id && current.state === 'uncertain') return await this.check(current, true)
    }
    return false
  }

  private async check(row: PendingSend, stopIfClosed = false) {
    this.publish({ checking: true })
    try {
      if (row.state === 'posting') {
        await this.transaction(rows => replacePending(rows, row, { state: 'uncertain' }))
        const current = this.view.rows[0]
        if (!current || current.id !== row.id || current.state !== 'uncertain') return false
        row = current
      }
      const attempt: SendAttempt = { sendScope: this.scope, clientMessageId: row.clientMessageId!, attempt: row.attempt }
      const response = await fetch(this.url + '-close', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(attempt), signal: AbortSignal.timeout(20_000) })
      const data = await response.json().catch(() => null)
      if (this.denied(response.status, data?.code)) return false
      if (response.status === 409 && data?.code === 'send_expired') {
        await this.transaction(rows => replacePending(rows, row, { state: 'expired' }))
        return false
      }
      if (!response.ok || typeof data?.accepted !== 'boolean') return false
      if (data.accepted) this.batch.done(row)
      await this.transaction(rows => replacePending(rows, row, data.accepted ? null : { state: 'failed' }))
      return data.accepted || !stopIfClosed
    } catch { return false }
    finally { this.publish({ checking: false }) }
  }

  expiresAt(row: PendingSend) { return row.createdAt + retention }
}
