import { makeWebSocketUrl } from './config'

const logConnection = (level: 'info' | 'warn', message: string) => globalThis.window?.foxwarmLog?.record(level, 'connection', message)

export type WebUiRealtimeMessage = {
  type: string
  sessionId?: string
  revision?: number
  sessionListResolutions?: Record<string, string>
  sessionResolutions?: Record<string, string>
  [key: string]: any
}

export type WebUiRealtimeStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'

export type WebUiRealtimeHandlers = {
  onMessage: (message: WebUiRealtimeMessage) => void
  onOpen?: (socketGeneration: number) => void
  onStatus?: (status: WebUiRealtimeStatus, retryInSeconds?: number) => void
}

type WebSocketLike = {
  readyState: number
  send: (data: string) => void
  close: (code?: number, reason?: string) => void
  onopen: ((event?: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event?: unknown) => void) | null
  onerror: ((event?: unknown) => void) | null
}

type RealtimeOptions = {
  createSocket?: () => WebSocketLike
  setTimer?: (callback: () => void, delayMs: number) => unknown
  clearTimer?: (timer: unknown) => void
  random?: () => number
}

type ListSubscription = { ids: Set<string>; handlers: WebUiRealtimeHandlers; registeredGeneration: number }
export type WebUiLogCursor = { fileId: string; offset: number }
type LogsSubscription = { handlers: WebUiRealtimeHandlers; registeredGeneration: number }
type OverviewSubscription = { handlers: WebUiRealtimeHandlers; registeredGeneration: number }
type View = { projection: string; expanded: boolean }
type SessionSubscription = { sessionId: string; view?: View; handlers: WebUiRealtimeHandlers; registeredGeneration: number }

const SOCKET_OPEN = 1
export const SESSION_STATE_UNAVAILABLE = 'SESSION_STATE_UNAVAILABLE'
const INITIAL_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 30_000

/**
 * Page-scoped owner for WebUI realtime I/O. Components own logical
 * subscriptions only; this class guarantees that a page owns at most one
 * physical WebSocket regardless of sidebar, architecture, or split Chat count.
 */
export class WebUiRealtimeTransport {
  onConnected?: () => void
  private readonly createSocket: () => WebSocketLike
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown
  private readonly clearTimer: (timer: unknown) => void
  private readonly random: () => number
  private readonly listSubscriptions = new Map<number, ListSubscription>()
  private checkLogin?: () => void
  private accountAccess?: (role: 'admin' | 'guest' | 'webui' | 'member', sessionIds: string[], agents: string[]) => void
  private readonly sessionSubscriptions = new Map<number, SessionSubscription>()
  private readonly logsSubscriptions = new Map<number, LogsSubscription>()
  private logsId = ''
  private logsCursor: WebUiLogCursor | undefined
  private readonly overviewSubscriptions = new Map<number, OverviewSubscription>()
  private overviewId = ''
  private socket: WebSocketLike | null = null
  private reconnectTimer: unknown = null
  private nextSubscriptionId = 1
  private subscriptionRevision = 0
  private socketGeneration = 0
  private reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS
  private status: WebUiRealtimeStatus = 'disconnected'
  private suspended = false
  private sessionListResolutions = new Map<string, string>()
  private sessionResolutions = new Map<string, string>()

  constructor(options: RealtimeOptions = {}) {
    this.createSocket = options.createSocket || (() => new WebSocket(makeWebSocketUrl('/webui/stream')) as unknown as WebSocketLike)
    this.setTimer = options.setTimer || ((callback, delayMs) => window.setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer || (timer => window.clearTimeout(timer as number))
    this.random = options.random || Math.random
  }

  /** Keep the principal's one socket even when no shared Session currently resolves. */
  watchAccountAccess(listener: (role: 'admin' | 'guest' | 'webui' | 'member', sessionIds: string[], agents: string[]) => void, checkLogin: () => void): () => void {
    this.accountAccess = listener
    this.checkLogin = checkLogin
    if (!this.subscriptionRevision) this.subscriptionRevision = 1
    this.ensureConnected()
    return () => {
      this.accountAccess = undefined
      this.checkLogin = undefined
      if (!this.hasSubscriptions()) this.subscriptionChanged()
    }
  }

  subscribeSessionList(ids: string[], handlers: WebUiRealtimeHandlers): () => void {
    const subscriptionId = this.nextSubscriptionId++
    this.listSubscriptions.set(subscriptionId, { ids: new Set(ids), handlers, registeredGeneration: 0 })
    this.subscriptionChanged()
    handlers.onStatus?.(this.status)
    return () => {
      if (!this.listSubscriptions.delete(subscriptionId)) return
      this.subscriptionChanged()
    }
  }

  subscribeSession(sessionId: string, handlers: WebUiRealtimeHandlers, view?: View) {
    const subscriptionId = this.nextSubscriptionId++
    this.sessionSubscriptions.set(subscriptionId, { sessionId, view, handlers, registeredGeneration: 0 })
    this.subscriptionChanged()
    handlers.onStatus?.(this.status)
    const unsubscribe = () => {
      if (!this.sessionSubscriptions.delete(subscriptionId)) return
      this.subscriptionChanged()
    }
    return Object.assign(unsubscribe, {
      setExpanded: (expanded: boolean) => {
        const current = this.sessionSubscriptions.get(subscriptionId)?.view
        if (!current || current.expanded === expanded) return
        current.expanded = expanded
        this.subscriptionChanged()
      },
    })
  }

  subscribeLogs(handlers: WebUiRealtimeHandlers): () => void {
    const subscriptionId = this.nextSubscriptionId++
    if (!this.logsSubscriptions.size) { this.logsId = `logs:${subscriptionId}`; this.logsCursor = undefined }
    this.logsSubscriptions.set(subscriptionId, { handlers, registeredGeneration: 0 })
    this.subscriptionChanged()
    handlers.onStatus?.(this.status)
    return () => {
      if (!this.logsSubscriptions.delete(subscriptionId)) return
      if (!this.logsSubscriptions.size) { this.logsId = ''; this.logsCursor = undefined }
      this.subscriptionChanged()
    }
  }

  /**
   * System › Overview's feed. Subscribers share one logical topic; a new subscriber renews its
   * ID so that everyone, the newcomer included, starts again from a fresh snapshot.
   */
  subscribeOverview(handlers: WebUiRealtimeHandlers): () => void {
    const subscriptionId = this.nextSubscriptionId++
    this.overviewId = `overview:${subscriptionId}`
    this.overviewSubscriptions.set(subscriptionId, { handlers, registeredGeneration: 0 })
    this.subscriptionChanged()
    handlers.onStatus?.(this.status)
    return () => {
      if (!this.overviewSubscriptions.delete(subscriptionId)) return
      if (!this.overviewSubscriptions.size) this.overviewId = ''
      this.subscriptionChanged()
    }
  }

  suspend(): void {
    if (this.suspended) return
    this.suspended = true
    this.cancelReconnect()
    this.closeSocket(1000, 'Page suspended')
    this.setStatus('disconnected')
  }

  resume(): void {
    if (!this.suspended) return
    this.suspended = false
    this.ensureConnected()
  }

  dispose(): void {
    this.suspended = true
    this.accountAccess = undefined
    this.listSubscriptions.clear()
    this.sessionSubscriptions.clear()
    this.logsSubscriptions.clear()
    this.logsId = ''
    this.logsCursor = undefined
    this.overviewSubscriptions.clear()
    this.overviewId = ''
    this.cancelReconnect()
    this.closeSocket(1000, 'Realtime transport disposed')
    this.setStatus('disconnected')
  }

  getUnderlyingConnectionCount(): number {
    return this.socket ? 1 : 0
  }

  private subscriptionChanged(): void {
    this.subscriptionRevision += 1
    if (!this.hasSubscriptions()) {
      this.cancelReconnect()
      this.closeSocket(1000, 'No realtime subscribers')
      this.setStatus('disconnected')
      return
    }
    this.ensureConnected()
    this.sendSubscriptions()
  }

  private hasSubscriptions(): boolean {
    return !!this.accountAccess || this.listSubscriptions.size > 0 || this.sessionSubscriptions.size > 0 || this.logsSubscriptions.size > 0 || this.overviewSubscriptions.size > 0
  }

  private ensureConnected(): void {
    if (this.suspended || !this.hasSubscriptions() || this.socket || this.reconnectTimer !== null) return
    const socket = this.createSocket()
    const generation = ++this.socketGeneration
    this.socket = socket
    this.sessionListResolutions.clear()
    this.sessionResolutions.clear()
    this.setStatus('connecting')

    socket.onmessage = event => {
      if (!this.isCurrentSocket(socket, generation)) return
      this.handleMessage(event.data, generation)
    }
    socket.onerror = () => {
      if (!this.isCurrentSocket(socket, generation)) return
      try {
        socket.close()
      } catch {
        this.socket = null
        this.scheduleReconnect()
      }
    }
    socket.onclose = event => {
      if (!this.isCurrentSocket(socket, generation)) return
      this.socket = null
      logConnection('warn', `Live connection closed (code ${(event as { code?: number } | undefined)?.code ?? 'unknown'})`)
      this.scheduleReconnect()
    }
  }

  private handleMessage(raw: unknown, generation: number): void {
    let message: WebUiRealtimeMessage
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : String(raw))
    } catch {
      return
    }

    if (message.type === 'subscriptions-accepted' && message.revision === this.subscriptionRevision) {
      this.sessionListResolutions = new Map(Object.entries(message.sessionListResolutions || {}))
      this.sessionResolutions = new Map(Object.entries(message.sessionResolutions || {}))
      // Only an accepted subscription proves the server can serve this union; a socket that opens
      // and then fails initialization keeps backing off.
      this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS
      if (this.status !== 'connected') {
        logConnection('info', 'Live connection established')
        this.onConnected?.()
      }
      this.setStatus('connected')
      for (const subscription of this.listSubscriptions.values()) {
        if (subscription.registeredGeneration === generation) continue
        subscription.registeredGeneration = generation
        subscription.handlers.onOpen?.(generation)
      }
      for (const subscription of this.sessionSubscriptions.values()) {
        if (subscription.registeredGeneration === generation) continue
        subscription.registeredGeneration = generation
        subscription.handlers.onOpen?.(generation)
      }
      for (const subscription of [...this.logsSubscriptions.values(), ...this.overviewSubscriptions.values()]) {
        if (subscription.registeredGeneration === generation) continue
        subscription.registeredGeneration = generation
        subscription.handlers.onOpen?.(generation)
      }
      return
    }
    if (message.type === 'subscriptions-applied') {
      return
    }
    if (message.type === 'protocol-error') {
      console.error('WebUI realtime protocol error:', message.message || 'Unknown protocol error')
      try { this.socket?.close(1008, 'Realtime protocol error') } catch {}
      return
    }
    if (message.type === 'connected') {
      if (message.role === 'admin' || ((message.role === 'guest' || message.role === 'webui') && Array.isArray(message.sessionIds))) {
        this.accountAccess?.(message.role, message.sessionIds || [], [])
      } else if (message.role === 'member' && Array.isArray(message.agents) && Array.isArray(message.sessions)) {
        this.accountAccess?.('member', message.sessions, message.agents)
      }
      this.sendSubscriptions()
      return
    }

    if (message.type === 'session-list-delta') {
      for (const subscription of this.listSubscriptions.values()) {
        const canonicalIds = new Set([...subscription.ids].map(id => this.sessionListResolutions.get(id) || id))
        const sessions = Array.isArray(message.sessions) ? message.sessions.filter((session: any) => canonicalIds.has(session?.id)) : []
        const deletedIds = Array.isArray(message.deletedIds) ? message.deletedIds.filter((id: unknown) => typeof id === 'string' && (subscription.ids.has(id) || canonicalIds.has(id))) : []
        if (sessions.length || deletedIds.length || (!message.sessions?.length && !message.deletedIds?.length)) {
          subscription.handlers.onMessage({ ...message, sessions, deletedIds })
        }
      }
      return
    }
    if (message.type === 'sessions-updated' || message.type === 'session-list-invalidated' || message.type === 'timers-changed' || message.type === 'webhooks-changed' || message.type === 'channels-changed' || message.type === 'usage-changed' || message.type === 'activity-changed' || message.type === 'proposals-changed' || message.type === 'nodes-changed' || message.type === 'session-seen') {
      for (const subscription of this.listSubscriptions.values()) subscription.handlers.onMessage(message)
      return
    }

    if (message.type.startsWith('logs-')) {
      if (message.logsId !== this.logsId || !this.logsSubscriptions.size) return
      const window = message.window
      if (window?.fileId && (message.type === 'logs-snapshot' || message.type === 'logs-delta')) {
        this.logsCursor = { fileId: window.fileId, offset: window.endOffset }
      }
      for (const subscription of this.logsSubscriptions.values()) subscription.handlers.onMessage(message)
      return
    }

    if (message.type.startsWith('overview-')) {
      if (message.overviewId !== this.overviewId || !this.overviewSubscriptions.size) return
      for (const subscription of this.overviewSubscriptions.values()) subscription.handlers.onMessage(message)
      return
    }

    if (message.type === 'error' && message.code === SESSION_STATE_UNAVAILABLE && !message.sessionId) {
      // The whole subscription union closes after this frame, so every Session view is affected.
      for (const subscription of this.sessionSubscriptions.values()) subscription.handlers.onMessage(message)
      return
    }

    if (!message.sessionId) return
    for (const subscription of this.sessionSubscriptions.values()) {
      const canonical = this.sessionResolutions.get(subscription.sessionId) || subscription.sessionId
      if (canonical === message.sessionId || subscription.sessionId === message.sessionId) {
        if (message.projection !== undefined) {
          if (subscription.view?.projection !== message.projection) continue
        } else if (subscription.view && (message.type === 'history-append' || message.type === 'session-state'
          || message.type === 'message' && !message.message?.__meta?.temporary
          || message.type === 'model-stream-snapshot' || message.type === 'session-event'
            && ['model-stream-reset', 'model-stream-update', 'toolscript-progress'].includes(message.event?.type))) continue
        subscription.handlers.onMessage(message)
      }
    }
  }

  private sendSubscriptions(): void {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN || !this.hasSubscriptions()) return
    const sessionListIds = new Set<string>()
    for (const subscription of this.listSubscriptions.values()) {
      for (const id of subscription.ids) sessionListIds.add(id)
    }
    const sessionIds = new Set<string>()
    const conversations = new Map<string, View & { sessionId: string }>()
    for (const { sessionId, view } of this.sessionSubscriptions.values()) {
      if (!view) { sessionIds.add(sessionId); continue }
      const key = `${sessionId}\n${view.projection}`
      if (!conversations.has(key) || view.expanded) conversations.set(key, { sessionId, ...view })
    }
    this.socket.send(JSON.stringify({
      type: 'set-subscriptions',
      revision: this.subscriptionRevision,
      sessionListActive: this.listSubscriptions.size > 0,
      sessionListIds: [...sessionListIds],
      sessionIds: [...sessionIds],
      ...(conversations.size ? { conversations: [...conversations.values()] } : {}),
      ...(this.logsSubscriptions.size ? { logs: { id: this.logsId, ...(this.logsCursor ? { cursor: this.logsCursor } : {}) } } : {}),
      ...(this.overviewSubscriptions.size ? { overview: { id: this.overviewId } } : {}),
    }))
  }

  private scheduleReconnect(): void {
    if (this.suspended || !this.hasSubscriptions() || this.reconnectTimer !== null) {
      if (!this.hasSubscriptions()) this.setStatus('disconnected')
      return
    }
    this.checkLogin?.()
    const baseDelay = this.reconnectDelayMs
    const delayMs = Math.max(1, Math.round(baseDelay * (0.8 + this.random() * 0.4)))
    this.reconnectDelayMs = Math.min(baseDelay * 2, MAX_RECONNECT_DELAY_MS)
    this.setStatus('reconnecting', Math.ceil(delayMs / 1000))
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null
      this.ensureConnected()
    }, delayMs)
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer === null) return
    this.clearTimer(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private closeSocket(code: number, reason: string): void {
    const socket = this.socket
    if (!socket) return
    this.socket = null
    this.socketGeneration += 1
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    socket.close(code, reason)
  }

  private isCurrentSocket(socket: WebSocketLike, generation: number): boolean {
    return this.socket === socket && this.socketGeneration === generation
  }

  private setStatus(status: WebUiRealtimeStatus, retryInSeconds?: number): void {
    this.status = status
    this.forEachHandler(handlers => handlers.onStatus?.(status, retryInSeconds))
  }

  private forEachHandler(callback: (handlers: WebUiRealtimeHandlers) => void): void {
    for (const subscription of this.listSubscriptions.values()) callback(subscription.handlers)
    for (const subscription of this.sessionSubscriptions.values()) callback(subscription.handlers)
    for (const subscription of this.logsSubscriptions.values()) callback(subscription.handlers)
    for (const subscription of this.overviewSubscriptions.values()) callback(subscription.handlers)
  }
}

export const webUiRealtime = new WebUiRealtimeTransport()

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => webUiRealtime.suspend())
  window.addEventListener('pageshow', () => webUiRealtime.resume())
}
