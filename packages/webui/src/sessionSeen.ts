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

const isUnseen = (session: ResultSessionLike, results: SeenResults) =>
  typeof session.lastResultAt === 'number' && session.lastResultAt > Math.max(results.since, results.seen[session.id] ?? 0)

/**
 * Whether the list marks a Session's result as new. A row carries one mark: a question or approval,
 * a failure, and work or a wait come first, and the result shows once they are over.
 */
export const hasNewResult = (session: ResultSessionLike, results: SeenResults | null): boolean =>
  !!results && !session.archived && isUnseen(session, results) && getSessionRuntimeStateName(session) === 'idle' && !(session.questions?.open ?? 0)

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
  const [results, setResults] = useState<SeenResults | null>(null)
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible')
  const onSeenRef = useRef(options.onSeen); onSeenRef.current = options.onSeen
  const visibleKey = [...options.visibleSessionIds].join('\0')

  const load = useCallback(async () => {
    const response = await fetch(`${API_BASE_PATH}/session-list/seen`).catch(() => null)
    if (!response?.ok) return
    const loaded = await response.json() as SeenResults
    // A result seen here while the answer was on its way stays seen.
    setResults(current => mergeSeen(loaded, current?.seen ?? {}))
  }, [])

  useEffect(() => webUiRealtime.subscribeSessionList([], {
    onOpen: () => { void load() },
    onMessage: message => {
      if (message.type !== 'session-seen') return
      const seen = message.seen as Record<string, number>
      setResults(current => current && mergeSeen(current, seen))
      Object.keys(seen).forEach(id => onSeenRef.current(id))
    },
  }), [load])

  useEffect(() => {
    const update = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  useEffect(() => {
    if (!results || !pageVisible || !visibleKey) return
    const visible = new Set(visibleKey.split('\0'))
    const seen = sessions.filter(session => (visible.has(session.id) || session.aliases?.some(alias => visible.has(alias))) && isUnseen(session, results))
    if (!seen.length) return
    // Taken as seen at once, so each result is reported once.
    setResults(mergeSeen(results, Object.fromEntries(seen.map(session => [session.id, session.lastResultAt!]))))
    for (const session of seen) void fetch(`${API_BASE_PATH}/session-list/seen`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, resultAt: session.lastResultAt }),
    }).catch(() => { /* Marked again on another device until it is seen there. */ })
  }, [sessions, results, pageVisible, visibleKey])

  return useMemo(() => new Set(sessions.filter(session => hasNewResult(session, results)).map(session => session.id)), [sessions, results])
}
