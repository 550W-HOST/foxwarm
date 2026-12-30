import { API_BASE_PATH } from './config'
import { notifiedSessions, serializeComposerDraft } from './composerDraft'
import { referenceName } from './messageReference'
import { returnToComposer, type SubmittedContent } from './composerSubmissions'
import type { SendResult } from './sendFailure'
import type { SendDelivery } from './sendDelivery'
import { afterPost, canEditPending, needsCheck, PendingBatch, pendingSend, replacePending, retention, type PendingSend } from './pendingSends'
import { loginCurrent, pendingTransaction, watchLoginChange, watchPending } from './pendingStore'
import { webUiRealtime } from './realtime'
import { BEFORE_UPDATE_RELOAD } from './updateReload'

export interface ComposerMessage {
  text: string
  attachments: Array<{ ref: string; file: File }>
  delivery?: SendDelivery
  clientMessageId?: string
  sendScope?: string
  attempt?: number
  /** Sessions this message also goes to. */
  notifySessions?: string[]
}

type Submit = (message: ComposerMessage) => Promise<SendResult>
type Change = (rows: PendingSend[]) => boolean
type View = { rows: PendingSend[]; checking: boolean; offline: boolean; denied: boolean }
const queues = new Map<string, PendingQueue>()

export function pendingQueue(sessionId: string) {
  let queue = queues.get(sessionId)
  if (!queue) queues.set(sessionId, queue = new PendingQueue(sessionId))
  return queue
}

watchPending(scope => { for (const queue of queues.values()) queue.refresh(scope) })
watchLoginChange(() => { if (loginCurrent()) for (const queue of queues.values()) queue.connect(navigator.onLine) })
if (typeof window !== 'undefined') {
  webUiRealtime.onConnected = () => {
    for (const queue of queues.values()) if (queue.snapshot().rows.length) queue.connect(true)
  }
  for (const event of ['online', 'offline', 'pageshow']) window.addEventListener(event, () => {
    for (const queue of queues.values()) queue.connect(navigator.onLine)
  })
  window.addEventListener(BEFORE_UPDATE_RELOAD, event => {
    for (const queue of queues.values()) if (queue.protectReload()) event.preventDefault()
  })
}

// The page owns delivery. IndexedDB mirrors the queue for recovery and other tabs;
// a new message in an empty queue never waits for storage or a WebSocket.
class PendingQueue {
  private view: View = { rows: [], checking: false, offline: !navigator.onLine, denied: false }
  private listeners = new Set<() => void>()
  private files = new Map<string, Pick<PendingSend, 'edit'> & Pick<SubmittedContent, 'files'>>()
  private batch = new PendingBatch()
  private scope = ''
  private clockOffset = 0
  private opening = false
  private scopeDelay = 5000
  private scopeTimer?: number
  private paused?: string
  private submit?: Submit
  private mounted = false
  private running = false
  private postingId?: string
  private generation = 0
  private memoryOnly = false
  private retryTimer?: number
  private failures = 0
  private readonly url: string

  constructor(readonly sessionId: string) {
    this.url = `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/message`
  }

  protectReload() { return this.files.size > 0 || this.running && !!this.view.rows.length }
  snapshot = () => this.view
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(change: Partial<View>) {
    this.view = { ...this.view, ...change }
    if (change.rows) {
      for (const [id, held] of this.files) if (!change.rows.some(row => row.id === id && row.edit === held.edit)) this.files.delete(id)
      if (!change.rows.length && !this.mounted) this.submit = undefined
    }
    for (const listener of this.listeners) listener()
  }

  // IDB serializes its read/write transactions. Ignore an older snapshot while a later
  // local write is pending. Editing a shared row must compare its revision in storage.
  private async sync(change?: Change) {
    if (!this.scope || this.memoryOnly) return false
    const generation = ++this.generation
    let timer: number | undefined
    try {
      const rows = await Promise.race([pendingTransaction(this.sessionId, this.scope, change),
        new Promise<never>((_, reject) => { timer = window.setTimeout(reject, 2000) })])
      if (generation === this.generation && !this.memoryOnly) this.publish({ rows })
      return true
    } catch { this.memoryOnly = true; return false }
    finally { window.clearTimeout(timer) }
  }

  refresh(scope: string) {
    if (scope !== this.scope) return
    void this.sync().then(() => {
      // A peer may still be sending. Only wake our own queued input when it reaches the front.
      const head = this.view.rows[0]
      if (head?.state === 'queued' && this.batch.permits(head)) this.run()
    })
  }

  private bind(scope: string) {
    if (this.scope || !scope || this.view.denied) return
    this.scope = scope
    const local = this.view.rows
    void this.sync(rows => { rows.push(...local); return !!local.length }).then(() => this.run(true))
  }

  private async open() {
    if (this.scope || this.opening || this.view.denied || !navigator.onLine || !loginCurrent()) return
    this.opening = true
    window.clearTimeout(this.scopeTimer)
    try {
      const response = await fetch(this.url + '-scope', { method: 'POST', signal: AbortSignal.timeout(15_000) })
      if (this.denied(response.status)) return
      const { sendScope, serverTime } = await response.json()
      if (response.ok && loginCurrent() && sendScope && Number.isFinite(serverTime)) {
        this.clockOffset = serverTime - Date.now()
        this.bind(sendScope)
      }
    } catch { /* The first POST can supply the scope too. */ }
    finally {
      this.opening = false
      if (!this.scope && !this.view.denied && (this.mounted || this.view.rows.length)) {
        this.scopeTimer = window.setTimeout(() => this.open(), this.scopeDelay)
        this.scopeDelay = Math.min(60000, this.scopeDelay * 2)
      }
    }
  }

  private denied(status: number, code?: string) {
    const forbidden = status === 403 && (!code || code === 'WEBUI_SESSION_NOT_ALLOWED')
    if (status !== 401 && !forbidden && status !== 404 && code !== 'send_scope_changed') return false
    this.generation++
    this.scope = ''
    this.batch = new PendingBatch()
    this.publish({ denied: true, rows: [] })
    return true
  }

  connect(connected: boolean) {
    this.publish({ offline: !navigator.onLine })
    if (connected && (this.mounted || this.view.rows.length)) {
      this.failures = 0
      void this.open()
      this.run(true)
    }
  }

  attach(submit: Submit) {
    this.mounted = true
    this.submit = submit
    this.publish({ denied: false })
    this.connect(true)
    return () => {
      this.mounted = false
      // Keep the Session-bound transport only while the page has work for it.
      if (!this.view.rows.length) this.submit = undefined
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

  sendingHere(row: PendingSend) { return row.state === 'posting' && this.postingId === row.clientMessageId }

  append(content: SubmittedContent, delivery: SendDelivery) {
    if (this.view.denied || !loginCurrent()) return false
    const row = pendingSend(content.draft, delivery, this.clockOffset)
    this.batch.release(row)
    if (content.files.length) this.files.set(row.id, { edit: row.edit, files: content.files })
    const rows = this.view.rows.filter(item => item.createdAt + retention > Date.now())
    rows.push(row)
    const first = this.submit && navigator.onLine && !this.running && rows.length === 1
      ? this.batch.claim(rows, row) : undefined
    if (first && !this.scope) first.unbound = true
    if (first) this.postingId = first.clientMessageId
    this.publish({ rows })
    void this.open()
    void this.sync(saved => { saved.push(first ?? row); return true })
    if (first) this.run(false, first)
    else if (navigator.locks && rows[0].state === 'posting') this.run(true)
    return true
  }

  pause(row?: PendingSend) {
    this.paused = row?.id
    if (!row) this.run()
  }

  async change(row: PendingSend, content: SubmittedContent | null) {
    if (needsCheck(row) || (content && !canEditPending(row))) return false
    let changed = false
    // A stale queued copy may already have a receipt for the original text.
    const edited = content && pendingSend(content.draft, row.delivery, this.clockOffset)
    const apply = (rows: PendingSend[]) => changed = replacePending(rows, row, edited
      ? { ...edited, id: row.id, edit: row.edit + 1, failure: undefined, unbound: undefined } : null)
    if (!await this.sync(apply)) this.local(apply)
    if (changed) {
      const next = this.view.rows.find(item => item.id === row.id)
      if (next && content?.files.length) {
        this.files.set(row.id, { edit: next.edit, files: content.files })
        this.publish({})
      }
      this.batch.done(row)
      if (next) this.batch.release(next, Date.now())
    }
    return changed
  }

  private local(change: Change) {
    const rows = [...this.view.rows]
    if (change(rows)) this.publish({ rows })
  }

  retry() {
    for (const row of this.view.rows) this.batch.release(row, Date.now())
    this.failures = 0
    void this.open()
    this.run(true, undefined, true)
  }

  private run(check = false, first?: PendingSend, manual = false) {
    if (this.running || !this.submit || !navigator.onLine || !this.view.rows.length || !loginCurrent()) return
    this.running = true
    window.clearTimeout(this.retryTimer)
    // A new POST starts immediately. The lock lets another tab wait before checking
    // an outstanding attempt, without putting lock acquisition on the send path.
    const started = first && this.post(first)
    const drain = async () => {
      if (started && !await started) return
      // The previous owner may have completed or closed while we waited for the lock.
      if (!started && navigator.locks && this.view.rows[0]?.state === 'posting') await this.sync()
      while (this.submit && navigator.onLine && this.view.rows.length && loginCurrent()) {
        const head = this.view.rows[0]
        if (needsCheck(head)) {
          if (head.state === 'posting' && !navigator.locks && !manual) return
          if (!check || !this.scope || !await this.check(head)) return
          check = false
          continue
        }
        if (head.id === this.paused || !this.batch.permits(head) || this.missing(head) || !canEditPending(head) || (!this.scope && head.attempt)) return
        let claimed: PendingSend | undefined
        const take = (rows: PendingSend[]) => {
          claimed = this.batch.claim(rows, head, this.clockOffset)
          this.postingId = claimed?.clientMessageId
          return !!claimed
        }
        if (!await this.sync(take)) this.local(take)
        if (!claimed || !await this.post(claimed)) return
      }
    }
    const work = navigator.locks ? navigator.locks.request(`send:${this.scope || this.sessionId}`, drain) : drain()
    void work.finally(() => { this.running = false; this.postingId = undefined })
  }

  private update(row: PendingSend, patch: Partial<PendingSend> | null) {
    const change = (rows: PendingSend[]) => replacePending(rows, row, patch)
    this.local(change)
    void this.sync(change)
    if (!patch) { this.batch.done(row); this.failures = 0 }
  }

  private later(row: PendingSend) {
    const delay = Math.min(5000, 1000 + this.failures++ * 2000)
    if (this.batch.permits(row)) this.retryTimer = window.setTimeout(() => this.run(true), delay)
    return false
  }

  private async post(row: PendingSend) {
    const sendScope = this.scope || undefined
    const result = await this.submit!({ text: serializeComposerDraft(row.draft).trim(), attachments: [...this.attachments(row)],
      delivery: row.delivery, clientMessageId: row.clientMessageId, sendScope, attempt: row.attempt, notifySessions: notifiedSessions(row.draft) })
    if (result.accepted) {
      this.update(row, null)
      if (result.sendScope) this.bind(result.sendScope)
      return true
    }
    // The login changed on the way. Its owner, back here or on a new page, asks whether it arrived.
    if (!loginCurrent()) { this.update(row, { state: 'uncertain', unbound: !sendScope }); return false }
    const { failure } = result
    if (failure?.kind === 'rejected' && this.denied(failure.status, failure.code)) return false
    if (failure?.kind === 'rejected' && failure.notify) {
      // Nothing went anywhere. The user unticks or removes that Session: in the composer when it is
      // empty, otherwise here in the list.
      const { sessionId } = failure.notify
      const chip = row.draft.segments.find(segment => segment.type === 'reference' && segment.reference.kind === 'session' && segment.reference.session === sessionId)
      const content = { draft: row.draft, files: [...this.attachments(row)] }
      const refused = { ...failure, notify: { ...failure.notify, ...(chip?.type === 'reference' ? { name: referenceName(chip.reference) } : {}) } }
      this.batch.done(row)
      this.update(row, { state: 'failed', failure: refused })
      returnToComposer(this.sessionId, content, refused, () => {
        const current = this.view.rows.find(item => item.id === row.id)
        // Edited, being edited, sent again or deleted since: it stays the list's.
        if (!current || current.state !== 'failed' || current.edit !== row.edit || current.attempt !== row.attempt || this.paused === row.id) return false
        this.update(current, null)
        // A composition can delay this until sending has stopped at the refused row.
        queueMicrotask(() => this.run())
        return true
      })
      return !this.view.rows.some(item => item.id === row.id)
    }
    const state = afterPost(result)
    if (state === 'expired' && row.attempt === 1) {
      this.batch.done(row)
      this.update(row, { state: 'failed', clientMessageId: undefined, failure })
      return false
    }
    this.update(row, { state, failure, unbound: !sendScope })
    if (state === 'uncertain') {
      const head = this.view.rows[0]
      if (head?.id === row.id && this.scope && navigator.onLine && !this.failures) return this.check(head)
      return this.later(row)
    }
    if (failure?.kind === 'network') return this.later(row)
    this.batch.done(row)
    return false
  }

  private async check(row: PendingSend) {
    if (row.state === 'posting') {
      this.update(row, { state: 'uncertain' })
      row = this.view.rows[0]
    }
    this.publish({ checking: true })
    try {
      const response = await fetch(this.url + '-close', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sendScope: this.scope, clientMessageId: row.clientMessageId, attempt: row.attempt }), signal: AbortSignal.timeout(20_000) })
      const data = await response.json().catch(() => null)
      if (this.denied(response.status, data?.code)) return false
      if (response.status === 409 && data?.code === 'send_expired') { this.update(row, { state: 'expired' }); return false }
      if (!response.ok || typeof data?.accepted !== 'boolean') return this.later(row)
      this.update(row, data.accepted ? null : { state: 'failed' })
      if (data.accepted) return true
      if (row.unbound) this.batch.done(row)
      // The failed POST was fenced. Retry now, but back off if POST alone keeps failing.
      this.failures = Math.max(1, this.failures)
      return true
    } catch { return this.later(row) }
    finally { this.publish({ checking: false }) }
  }

  expiresAt(row: PendingSend) { return row.createdAt + retention }
}
