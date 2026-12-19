import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from './i18n'
import { getSessionRuntimeStateName, isSessionRuntimeActive, isRuntimeStateInactiveName, type RuntimeStateSessionLike } from './sessionRuntimeState'
import { sessionDisplayTitle } from './sessionTitle'
import { readSessionIdleUnread, SESSION_IDLE_SESSION_DELETED_EVENT, SESSION_IDLE_UNREAD_EVENT, SESSION_IDLE_UNREAD_STORAGE_KEY, shouldMarkSessionIdleUnread, updateStoredSessionIdleUnread, type SessionIdleUnread } from './sessionIdleAttention'

export type SessionIdleNotificationMode = 'once' | 'always'

export interface SessionIdleNotificationSession extends RuntimeStateSessionLike {
  id: string
  displayName?: string
  aliases?: string[]
  queueLength?: number
  questions?: { open?: number; approvals?: number; revision?: number } | null
}

export interface SessionIdleNotificationHandle {
  onclick: ((event: Event) => unknown) | null
  onclose: ((event: Event) => unknown) | null
  close(): void
}

type OpenSessionFromNotification = (sessionId: string) => void | Promise<void>

type SessionIdleNotificationModes = Record<string, SessionIdleNotificationMode>

type SessionIdleNotificationBaseline = {
  state: string
  sawBusy: boolean
}

export const SESSION_IDLE_NOTIFICATIONS_STORAGE_KEY = 'foxwarm_session_idle_notifications_v1'

/** Which Sessions raise a notification when they ask the user a question (browser-local). */
export type QuestionNotificationMode = 'all' | 'watched' | 'off'
export const QUESTION_NOTIFICATIONS_STORAGE_KEY = 'foxwarm_question_notifications_v1'
export const QUESTION_NOTIFICATIONS_CHANGED_EVENT = 'foxwarm-question-notifications-changed'

export function readQuestionNotificationMode(storage: Pick<Storage, 'getItem'>): QuestionNotificationMode {
  try {
    const value = storage.getItem(QUESTION_NOTIFICATIONS_STORAGE_KEY)
    return value === 'watched' || value === 'off' ? value : 'all'
  } catch {
    return 'all'
  }
}

export function writeQuestionNotificationMode(storage: Pick<Storage, 'setItem' | 'removeItem'>, mode: QuestionNotificationMode): void {
  try {
    if (mode === 'all') storage.removeItem(QUESTION_NOTIFICATIONS_STORAGE_KEY)
    else storage.setItem(QUESTION_NOTIFICATIONS_STORAGE_KEY, mode)
  } catch {
    // Browser storage can be unavailable. Keep the in-memory setting for this page.
  }
}

/** Browser-local question notification preference, shared by Setup and the notification hook. */
export function useQuestionNotificationMode(): [QuestionNotificationMode, (mode: QuestionNotificationMode) => void] {
  const [mode, setModeState] = useState<QuestionNotificationMode>(() => typeof localStorage === 'undefined' ? 'all' : readQuestionNotificationMode(localStorage))
  useEffect(() => {
    const sync = () => { if (typeof localStorage !== 'undefined') setModeState(readQuestionNotificationMode(localStorage)) }
    const handleStorage = (event: StorageEvent) => { if (!event.key || event.key === QUESTION_NOTIFICATIONS_STORAGE_KEY) sync() }
    window.addEventListener('storage', handleStorage)
    window.addEventListener(QUESTION_NOTIFICATIONS_CHANGED_EVENT, sync)
    return () => { window.removeEventListener('storage', handleStorage); window.removeEventListener(QUESTION_NOTIFICATIONS_CHANGED_EVENT, sync) }
  }, [])
  const setMode = useCallback((next: QuestionNotificationMode) => {
    setModeState(next)
    if (typeof localStorage === 'undefined') return
    writeQuestionNotificationMode(localStorage, next)
    window.dispatchEvent(new Event(QUESTION_NOTIFICATIONS_CHANGED_EVENT))
  }, [])
  return [mode, setMode]
}

function isSessionIdleNotificationMode(value: unknown): value is SessionIdleNotificationMode {
  return value === 'once' || value === 'always'
}

export function readSessionIdleNotificationModes(storage: Pick<Storage, 'getItem'>): SessionIdleNotificationModes {
  try {
    const raw = storage.getItem(SESSION_IDLE_NOTIFICATIONS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    return Object.entries(parsed).reduce<SessionIdleNotificationModes>((modes, [sessionId, mode]) => {
      if (sessionId && isSessionIdleNotificationMode(mode)) {
        modes[sessionId] = mode
      }
      return modes
    }, {})
  } catch {
    return {}
  }
}

export function writeSessionIdleNotificationModes(storage: Pick<Storage, 'setItem' | 'removeItem'>, modes: SessionIdleNotificationModes): void {
  try {
    if (Object.keys(modes).length === 0) {
      storage.removeItem(SESSION_IDLE_NOTIFICATIONS_STORAGE_KEY)
      return
    }
    storage.setItem(SESSION_IDLE_NOTIFICATIONS_STORAGE_KEY, JSON.stringify(modes))
  } catch {
    // Browser storage can be unavailable or full. Keep the in-memory setting for this page.
  }
}

export function requestSessionIdleNotificationPermission(): Promise<boolean> {
  if (typeof Notification === 'undefined') {
    return Promise.resolve(false)
  }
  if (Notification.permission === 'granted') {
    return Promise.resolve(true)
  }

  return Notification.requestPermission()
    .then(permission => permission === 'granted')
    .catch(() => false)
}

export function showSessionIdleNotification(session: SessionIdleNotificationSession): SessionIdleNotificationHandle | null {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return null
  }

  try {
    return new Notification(getSessionRuntimeStateName(session) === 'llm-failed' ? t('notifications.browser.failed') : t('notifications.browser.idle'), {
      body: sessionDisplayTitle(session),
    })
  } catch {
    return null
  }
}

export function showSessionQuestionNotification(session: SessionIdleNotificationSession): SessionIdleNotificationHandle | null {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return null
  try {
    return new Notification((session.questions?.approvals ?? 0) > 0 ? t('notifications.browser.approval') : t('notifications.browser.question'), { body: sessionDisplayTitle(session) })
  } catch {
    return null
  }
}

/** Owns only the page-created Notification handles registered by one live WebUI root. */
export class SessionIdleNotificationRegistry {
  private notifications = new Map<string, SessionIdleNotificationHandle>()

  constructor(private readonly focusPage: () => void = () => {
    window.focus()
    if (window.parent !== window) window.parent.focus()
  }) {}

  retain(sessionId: string, notification: SessionIdleNotificationHandle, openSession: OpenSessionFromNotification): void {
    const previous = this.notifications.get(sessionId)
    this.notifications.set(sessionId, notification)

    notification.onclick = () => {
      this.remove(sessionId, notification)
      try { notification.close() } catch { /* Best-effort browser/OS cleanup. */ }
      try { this.focusPage() } catch { /* The browser may reject focus. */ }
      try {
        Promise.resolve(openSession(sessionId)).catch(() => undefined)
      } catch {
        // Navigation failures do not restore a notification that the user already clicked.
      }
    }
    notification.onclose = () => this.remove(sessionId, notification)

    if (previous && previous !== notification) {
      try { previous.onclick = null } catch { /* Ignore host-object assignment failures. */ }
      try { previous.onclose = null } catch { /* Ignore host-object assignment failures. */ }
      try { previous.close() } catch { /* Best-effort browser/OS cleanup. */ }
    }
  }

  closeSession(sessionId: string): void {
    const notification = this.notifications.get(sessionId)
    if (!notification) return
    this.remove(sessionId, notification)
    try { notification.close() } catch { /* Best-effort browser/OS cleanup. */ }
  }

  closeSessions(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) this.closeSession(sessionId)
  }

  closeMissingUnread(unreadSessionIds: ReadonlySet<string>): void {
    for (const sessionId of [...this.notifications.keys()]) {
      if (!unreadSessionIds.has(sessionId)) this.closeSession(sessionId)
    }
  }

  closeAll(): void {
    this.closeSessions([...this.notifications.keys()])
  }

  count(sessionId?: string): number {
    if (sessionId) return this.notifications.has(sessionId) ? 1 : 0
    return this.notifications.size
  }

  private remove(sessionId: string, notification: SessionIdleNotificationHandle): void {
    if (this.notifications.get(sessionId) !== notification) return
    this.notifications.delete(sessionId)
    try { notification.onclick = null } catch { /* Ignore host-object assignment failures. */ }
    try { notification.onclose = null } catch { /* Ignore host-object assignment failures. */ }
  }
}

export class SessionIdleNotificationTracker {
  private baselines = new Map<string, SessionIdleNotificationBaseline>()
  private questionBaselines = new Map<string, { open: number; revision: number }>()
  private questionsPopulated = false

  /**
   * Sessions that gained an open question since the previous observation and are eligible
   * under the question notification mode. Baselines are kept for every Session seen, so a
   * row that leaves and re-enters the list does not notify again; a Session first seen after
   * the list was populated notifies when it already has an open question.
   */
  observeQuestions(sessions: SessionIdleNotificationSession[], modes: SessionIdleNotificationModes, mode: QuestionNotificationMode = 'all'): SessionIdleNotificationSession[] {
    const result: SessionIdleNotificationSession[] = []
    const populated = this.questionsPopulated
    if (sessions.length) this.questionsPopulated = true
    for (const session of sessions) {
      const open = Math.max(0, session.questions?.open ?? 0)
      const revision = session.questions?.revision ?? 0
      const previous = this.questionBaselines.get(session.id)
      this.questionBaselines.set(session.id, { open, revision })
      const eligible = mode === 'all' || mode === 'watched' && !!modes[session.id]
      if (!eligible) continue
      const gained = previous ? open > previous.open && revision !== previous.revision : populated && open > 0
      if (gained) result.push(session)
    }
    return result
  }

  arm(session: SessionIdleNotificationSession): void {
    this.baselines.set(session.id, {
      state: getSessionRuntimeStateName(session),
      sawBusy: isSessionRuntimeActive(session),
    })
  }

  disarm(sessionId: string): void {
    this.baselines.delete(sessionId)
  }

  observe(sessions: SessionIdleNotificationSession[], modes: SessionIdleNotificationModes): SessionIdleNotificationSession[] {
    const sessionIds = new Set(sessions.map(session => session.id))
    const notifications: SessionIdleNotificationSession[] = []

    for (const sessionId of this.baselines.keys()) {
      if (!sessionIds.has(sessionId) || !modes[sessionId]) {
        this.baselines.delete(sessionId)
      }
    }

    for (const session of sessions) {
      const mode = modes[session.id]
      if (!mode) continue

      const state = getSessionRuntimeStateName(session)
      const isBusy = isSessionRuntimeActive(session)
      const queueLength = session.runtimeState?.queueLength ?? session.queueLength ?? 0
      const previous = this.baselines.get(session.id)

      if (!previous) {
        this.baselines.set(session.id, { state, sawBusy: isBusy })
        continue
      }

      const sawBusy = previous.sawBusy || isBusy
      if (!isRuntimeStateInactiveName(previous.state) && isRuntimeStateInactiveName(state) && queueLength === 0 && sawBusy) {
        notifications.push(session)
        this.baselines.set(session.id, { state, sawBusy: false })
      } else {
        this.baselines.set(session.id, { state, sawBusy })
      }
    }

    return notifications
  }
}

function loadStoredSessionIdleNotificationModes(): SessionIdleNotificationModes {
  return typeof localStorage === 'undefined' ? {} : readSessionIdleNotificationModes(localStorage)
}

export function useSessionIdleNotifications(sessions: SessionIdleNotificationSession[], options: {
  visibleSessionIds?: Iterable<string>
  onOpenSession?: OpenSessionFromNotification
} = {}) {
  const [modes, setModes] = useState<SessionIdleNotificationModes>(loadStoredSessionIdleNotificationModes)
  const [questionMode] = useQuestionNotificationMode()
  const questionModeRef = useRef(questionMode)
  questionModeRef.current = questionMode
  const [unread, setUnread] = useState<SessionIdleUnread>(() => typeof localStorage === 'undefined' ? {} : readSessionIdleUnread(localStorage))
  const modesRef = useRef(modes)
  const sessionsRef = useRef(sessions)
  const trackerRef = useRef(new SessionIdleNotificationTracker())
  const notificationRegistryRef = useRef<SessionIdleNotificationRegistry | null>(null)
  const openSessionRef = useRef(options.onOpenSession)

  if (!notificationRegistryRef.current) notificationRegistryRef.current = new SessionIdleNotificationRegistry()

  modesRef.current = modes
  sessionsRef.current = sessions
  openSessionRef.current = options.onOpenSession
  const visibleSessionIds = new Set(options.visibleSessionIds || [])
  const canonicalVisibleSessionIds = new Set([...visibleSessionIds].map(sessionId => (
    sessions.find(session => session.id === sessionId || session.aliases?.includes(sessionId))?.id || sessionId
  )))

  const updateModes = useCallback((update: (current: SessionIdleNotificationModes) => SessionIdleNotificationModes) => {
    setModes(current => {
      const next = update(current)
      modesRef.current = next
      if (typeof localStorage !== 'undefined') {
        writeSessionIdleNotificationModes(localStorage, next)
        window.dispatchEvent(new Event('foxwarm-idle-watch-changed'))
      }
      return next
    })
  }, [])

  useEffect(() => {
    for (const session of trackerRef.current.observe(sessions, modesRef.current)) {
      if (shouldMarkSessionIdleUnread(session.id, canonicalVisibleSessionIds, document.visibilityState) && typeof localStorage !== 'undefined') {
        const next = updateStoredSessionIdleUnread(localStorage, current => ({ ...current, [session.id]: Date.now() }))
        setUnread(next)
        window.dispatchEvent(new Event(SESSION_IDLE_UNREAD_EVENT))
      }
      const notification = showSessionIdleNotification(session)
      if (notification) {
        notificationRegistryRef.current?.retain(session.id, notification, canonicalSessionId => {
          return openSessionRef.current?.(canonicalSessionId)
        })
        if (!shouldMarkSessionIdleUnread(session.id, canonicalVisibleSessionIds, document.visibilityState)) {
          notificationRegistryRef.current?.closeSession(session.id)
        }
      }
      if (notification && modesRef.current[session.id] === 'once') {
        updateModes(current => {
          const { [session.id]: _removed, ...remaining } = current
          return remaining
        })
      }
    }
    for (const session of trackerRef.current.observeQuestions(sessions, modesRef.current, questionModeRef.current)) {
      if (!shouldMarkSessionIdleUnread(session.id, canonicalVisibleSessionIds, document.visibilityState)) continue
      const notification = showSessionQuestionNotification(session)
      if (notification) notificationRegistryRef.current?.retain(session.id, notification, canonicalSessionId => openSessionRef.current?.(canonicalSessionId))
    }
  }, [sessions, updateModes, [...canonicalVisibleSessionIds].join('\0')])

  const acknowledgeSession = useCallback((sessionId: string) => {
    if (!sessionId || document.visibilityState !== 'visible' || typeof localStorage === 'undefined') return
    const canonicalId = sessionsRef.current.find(session => session.id === sessionId || session.aliases?.includes(sessionId))?.id || sessionId
    notificationRegistryRef.current?.closeSession(canonicalId)
    const next = updateStoredSessionIdleUnread(localStorage, current => {
      if (!(canonicalId in current)) return current
      const { [canonicalId]: _removed, ...remaining } = current
      return remaining
    })
    setUnread(next)
    window.dispatchEvent(new Event(SESSION_IDLE_UNREAD_EVENT))
  }, [])

  const acknowledgeVisibleSessions = useCallback((sessionIds: Iterable<string>) => {
    if (document.visibilityState !== 'visible') return
    for (const sessionId of sessionIds) acknowledgeSession(sessionId)
  }, [acknowledgeSession])

  const clearDeletedSessions = useCallback((sessionIds: Iterable<string>) => {
    const deleted = new Set(sessionIds)
    if (deleted.size === 0) return
    notificationRegistryRef.current?.closeSessions(deleted)
    if (typeof localStorage === 'undefined') return
    const next = updateStoredSessionIdleUnread(localStorage, current => Object.fromEntries(Object.entries(current).filter(([sessionId]) => !deleted.has(sessionId))))
    setUnread(next)
    window.dispatchEvent(new Event(SESSION_IDLE_UNREAD_EVENT))
  }, [])

  useEffect(() => {
    const handleDeleted = (event: Event) => {
      const sessionIds = (event as CustomEvent<{ sessionIds?: unknown }>).detail?.sessionIds
      if (Array.isArray(sessionIds)) clearDeletedSessions(sessionIds.filter((value): value is string => typeof value === 'string'))
    }
    window.addEventListener(SESSION_IDLE_SESSION_DELETED_EVENT, handleDeleted)
    return () => window.removeEventListener(SESSION_IDLE_SESSION_DELETED_EVENT, handleDeleted)
  }, [clearDeletedSessions])

  useEffect(() => {
    const sync = () => {
      if (typeof localStorage === 'undefined') return
      const next = readSessionIdleUnread(localStorage)
      notificationRegistryRef.current?.closeMissingUnread(new Set(Object.keys(next)))
      setUnread(next)
    }
    const handleStorage = (event: StorageEvent) => { if (!event.key || event.key === SESSION_IDLE_UNREAD_STORAGE_KEY) sync() }
    window.addEventListener('storage', handleStorage)
    window.addEventListener(SESSION_IDLE_UNREAD_EVENT, sync)
    return () => { window.removeEventListener('storage', handleStorage); window.removeEventListener(SESSION_IDLE_UNREAD_EVENT, sync) }
  }, [])

  useEffect(() => () => notificationRegistryRef.current?.closeAll(), [])

  useEffect(() => {
    const acknowledgeCurrentVisibility = () => {
      if (document.visibilityState === 'visible') acknowledgeVisibleSessions(canonicalVisibleSessionIds)
    }
    acknowledgeCurrentVisibility()
    document.addEventListener('visibilitychange', acknowledgeCurrentVisibility)
    return () => document.removeEventListener('visibilitychange', acknowledgeCurrentVisibility)
  }, [[...canonicalVisibleSessionIds].join('\0'), acknowledgeVisibleSessions])

  const toggleMode = useCallback(async (sessionId: string, mode: SessionIdleNotificationMode) => {
    const currentMode = modesRef.current[sessionId]
    if (currentMode === mode) {
      trackerRef.current.disarm(sessionId)
      updateModes(current => {
        const { [sessionId]: _removed, ...remaining } = current
        return remaining
      })
      return
    }

    if (currentMode) {
      updateModes(current => ({ ...current, [sessionId]: mode }))
      return
    }

    if (!await requestSessionIdleNotificationPermission()) {
      return
    }

    const currentSession = sessionsRef.current.find(session => session.id === sessionId)
    if (!currentSession) return

    trackerRef.current.arm(currentSession)
    updateModes(current => ({ ...current, [sessionId]: mode }))
  }, [updateModes])

  return { idleNotificationModes: modes, toggleIdleNotificationMode: toggleMode, unreadSessionIds: new Set(Object.keys(unread)), acknowledgeSession, acknowledgeVisibleSessions, clearDeletedSessions }
}
