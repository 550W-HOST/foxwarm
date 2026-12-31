import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import { webUiRealtime } from './realtime'
import { getSessionRuntimeStateName, type RuntimeStateSessionLike } from './sessionRuntimeState'

/** Results this viewer has seen: everything up to `since`, and the latest one seen of each Session. */
export interface SeenResults { since: number; seen: Record<string, number> }

export interface ResultSessionLike extends RuntimeStateSessionLike {
  id: string
  aliases?: string[]
  archived?: boolean
  /** When the latest turn that left the user a new reply ended. */
  lastResultAt?: number
  questions?: { open?: number } | null
}

// A Session renamed while the page is open is still known by its former ID.
const isUnseen = (session: ResultSessionLike, results: SeenResults) =>
  typeof session.lastResultAt === 'number' && session.lastResultAt > Math.max(results.since, ...[session.id, ...session.aliases ?? []].map(id => results.seen[id] ?? 0))

/**
 * Whether the list marks a Session's result as new. A row carries one mark: a question or approval,
 * a failure, and work or a wait come first, and the result shows once they are over.
 */
export const hasNewResult = (session: ResultSessionLike, results: SeenResults | null): boolean =>
  !!results && !session.archived && isUnseen(session, results) && getSessionRuntimeStateName(session) === 'idle' && !(session.questions?.open ?? 0)

const REPORT_RETRY_MS = 15_000

/** Adds seen results; a mark only moves forward. */
export function mergeSeen(results: SeenResults, seen: Record<string, number>): SeenResults {
  const entries = Object.entries(seen).filter(([id, at]) => at > (results.seen[id] ?? 0))
  return entries.length ? { ...results, seen: { ...results.seen, ...Object.fromEntries(entries) } } : results
}

/**
 * The Sessions with a result this viewer hasn't seen, kept by the server for all their devices.
 * A result is seen once its conversation is on screen in a visible page. `onSeen` tells of one
 * seen on another device or tab.
 */
export function useNewResults(sessions: readonly ResultSessionLike[], options: { visibleSessionIds: Iterable<string>; onSeen: (sessionId: string) => void }): ReadonlySet<string> {
  const [confirmed, setConfirmed] = useState<SeenResults | null>(null)
  // Seen here but not yet accepted by the server; reported again after a failure.
  const [pending, setPending] = useState<Record<string, number>>({})
  const pendingRef = useRef(pending); pendingRef.current = pending
  const retryRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  // The latest result reported of each Session. A render can still lack `pending` when the effect
  // below runs again, so that can't tell what was already reported.
  const reportedRef = useRef<Record<string, number>>({})
  const results = useMemo(() => confirmed && mergeSeen(confirmed, pending), [confirmed, pending])
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible')
  const onSeenRef = useRef(options.onSeen); onSeenRef.current = options.onSeen
  const visibleKey = [...options.visibleSessionIds].join('\0')

  const load = useCallback(async () => {
    const response = await fetch(`${API_BASE_PATH}/session-list/seen`).catch(() => null)
    if (!response?.ok) return
    const loaded = await response.json() as SeenResults
    // A result confirmed while the answer was on its way stays seen.
    setConfirmed(current => mergeSeen(loaded, current?.seen ?? {}))
  }, [])

  const report = useCallback((seen: Record<string, number>) => {
    for (const [sessionId, resultAt] of Object.entries(seen)) void fetch(`${API_BASE_PATH}/session-list/seen`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, resultAt }),
    }).then(response => {
      // A Session that is gone or out of reach will never accept it.
      if (!response.ok && response.status !== 403 && response.status !== 404) throw new Error(`Request failed (${response.status})`)
      setConfirmed(current => current && mergeSeen(current, { [sessionId]: resultAt }))
      setPending(current => current[sessionId] === resultAt ? Object.fromEntries(Object.entries(current).filter(([id]) => id !== sessionId)) : current)
    }).catch(() => {
      clearTimeout(retryRef.current)
      retryRef.current = setTimeout(() => report(pendingRef.current), REPORT_RETRY_MS)
    })
  }, [])
  useEffect(() => () => clearTimeout(retryRef.current), [])

  useEffect(() => webUiRealtime.subscribeSessionList([], {
    onOpen: () => { void load(); report(pendingRef.current) },
    onMessage: message => {
      if (message.type !== 'session-seen') return
      const seen = message.seen as Record<string, number>
      setConfirmed(current => current && mergeSeen(current, seen))
      Object.keys(seen).forEach(id => onSeenRef.current(id))
    },
  }), [load, report])

  useEffect(() => {
    const update = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  useEffect(() => {
    if (!results || !pageVisible || !visibleKey) return
    const visible = new Set(visibleKey.split('\0'))
    const shown = sessions.filter(session => (visible.has(session.id) || session.aliases?.some(alias => visible.has(alias)))
      && isUnseen(session, results) && reportedRef.current[session.id] !== session.lastResultAt)
    if (!shown.length) return
    // Taken as seen at once, so each result is reported once.
    const seen = Object.fromEntries(shown.map(session => [session.id, session.lastResultAt!]))
    Object.assign(reportedRef.current, seen)
    setPending(current => ({ ...current, ...seen }))
    report(seen)
  }, [sessions, results, pageVisible, visibleKey, report])

  return useMemo(() => new Set(sessions.filter(session => hasNewResult(session, results)).map(session => session.id)), [sessions, results])
}
