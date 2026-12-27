import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import { getLatestCommittedMessageSeq } from './chatHistoryState'
import type { Message } from './components/chatShared'
import { getConversationTurn, mergeTurnPages, type ConversationTurn, type TurnIndexPage } from './conversationTurns'

type TurnIndex = TurnIndexPage & { sessionId: string; failedAt?: number }

/** The largest page the server returns (`WebUiTurnIndex.MaxLimit`), used to load every earlier turn. */
export const TURN_PAGE_MAX = 2000

/** `page` loads one more page of earlier turns; `all` loads every remaining one. */
export type EarlierTurnsRequest = 'page' | 'all'

/**
 * The server's tail page of turns once per Session, extended locally from committed rows
 * after its `latestSeq`, so new turns appear without another request. The tail page is read
 * again every 100 messages, before the rows of those turns can leave memory. Earlier pages load
 * on request; `hasEarlier` says turns before the first loaded one exist.
 */
export type ConversationTurnsState = {
  turns: ConversationTurn[] | null
  failed: boolean
  hasEarlier: boolean
  loadEarlier: (request: EarlierTurnsRequest) => void
}

const RETRY_MS = 5000

const turnsUrl = (sessionId: string, query = '') => `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/turns${query}`

const readTurns = (data: { turns?: unknown }): ConversationTurn[] => Array.isArray(data.turns) ? data.turns : []
const readTailPage = (data: { turns?: unknown; latestSeq?: unknown; hasEarlier?: unknown }): TurnIndexPage =>
  ({ turns: readTurns(data), latestSeq: Number(data.latestSeq) || 0, hasEarlier: data.hasEarlier === true })

export function useConversationTurns(sessionId: string, enabled: boolean, messages: Message[], windowVersion: number | undefined, unloadedThrough: number): ConversationTurnsState {
  const [index, setIndex] = useState<TurnIndex | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  // The earlier-page load in flight for the current index, the strongest request it serves
  // and when a failed load may be retried.
  const earlierRef = useRef<{ sessionId: string; controller: AbortController; request: EarlierTurnsRequest } | null>(null)
  const retryAtRef = useRef(0)
  const indexRef = useRef(index)
  indexRef.current = index
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setFailed(null)
    retryAtRef.current = 0
    fetch(turnsUrl(sessionId), { signal: controller.signal })
      .then(response => response.ok ? response.json() : Promise.reject(new Error(String(response.status))))
      .then(data => setIndex({ sessionId, ...readTailPage(data) }))
      .catch(() => { if (!controller.signal.aborted) setFailed(sessionId) })
    return () => {
      controller.abort()
      earlierRef.current?.controller.abort()
      earlierRef.current = null
    }
  }, [enabled, sessionId, windowVersion])

  // An append can cross the refresh threshold before its display page arrives.
  // The gap on that page belongs to the same read. After a failed read, wait
  // for the next hundred messages, even if the page keeps moving.
  const latest = Math.max(getLatestCommittedMessageSeq(messages), unloadedThrough)
  const behind = enabled && index?.sessionId === sessionId ? Math.max(0, Math.floor((latest - (index.failedAt ?? index.latestSeq)) / 100)) : 0
  // A detached page omits the live end. A burst can also outrun a whole
  // display page before the next index read. Fill either gap on the rail.
  const gap = !behind && enabled && index?.sessionId === sessionId && index.failedAt === undefined && index.latestSeq < unloadedThrough ? unloadedThrough : 0
  useEffect(() => {
    if (!behind && !gap) return
    const controller = new AbortController()
    fetch(turnsUrl(sessionId), { signal: controller.signal })
      .then(response => response.ok ? response.json() : Promise.reject(new Error(String(response.status))))
      .then(data => setIndex(previous => ({ sessionId, ...(previous?.sessionId === sessionId ? mergeTurnPages(previous, readTailPage(data)) : readTailPage(data)) })))
      .catch(() => {
        if (!controller.signal.aborted) setIndex(current => current?.sessionId === sessionId ? { ...current, failedAt: latest } : current)
      })
    return () => controller.abort()
  }, [behind, gap, sessionId])

  const loadEarlier = useCallback((request: EarlierTurnsRequest) => {
    const current = indexRef.current
    if (!current || current.sessionId !== sessionId || !current.hasEarlier || current.turns.length === 0) return
    const pending = earlierRef.current
    if (pending?.sessionId === sessionId) {
      if (request === 'all') pending.request = 'all'
      return
    }
    if (performance.now() < retryAtRef.current) return
    const controller = new AbortController()
    const load = { sessionId, controller, request }
    earlierRef.current = load
    const next = (before: number) => {
      const limit = load.request === 'all' ? `&limit=${TURN_PAGE_MAX}` : ''
      fetch(turnsUrl(sessionId, `?beforeSeq=${before}${limit}`), { signal: controller.signal })
        .then(response => response.ok ? response.json() : Promise.reject(new Error(String(response.status))))
        .then(data => {
          const earlier = readTurns(data).filter(turn => turn.seq < before)
          const hasEarlier = data.hasEarlier === true && earlier.length > 0
          setIndex(previous => previous && previous.sessionId === sessionId && previous.turns[0]?.seq === before
            ? { ...previous, turns: [...earlier, ...previous.turns], hasEarlier }
            : previous)
          if (hasEarlier && load.request === 'all') next(earlier[0].seq)
          else if (earlierRef.current === load) earlierRef.current = null
        })
        .catch(() => {
          if (controller.signal.aborted) return
          if (earlierRef.current === load) earlierRef.current = null
          retryAtRef.current = performance.now() + RETRY_MS
        })
    }
    next(current.turns[0].seq)
  }, [sessionId])

  const turns = useMemo(() => {
    if (!enabled || !index || index.sessionId !== sessionId) return null
    const live = messages.flatMap(message => {
      const seq = message.__meta?.seq
      if (typeof seq !== 'number' || seq <= index.latestSeq) return []
      const turn = getConversationTurn(message)
      return turn ? [turn] : []
    })
    if (live.length === 0) return index.turns
    const seen = new Set(index.turns.map(turn => turn.seq))
    return [...index.turns, ...live.filter(turn => !seen.has(turn.seq) && seen.add(turn.seq)).sort((a, b) => a.seq - b.seq)]
  }, [enabled, index, messages, sessionId])
  const current = !!index && index.sessionId === sessionId
  return { turns, failed: failed === sessionId, hasEarlier: current && enabled && index.hasEarlier, loadEarlier }
}
