import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { conversationOpening, takePreparedConversation } from '../preparedChatHistory'
import type { useChatConversationSync } from './useChatConversationSync'
import { getClientMessageId } from '../chatHistoryState'
import type { Following, ReaderRange } from '../continuousHistory'
import type { ConversationTurn } from '../conversationTurns'
import type { Message } from './chatShared'
import { displayMessages, type ConversationPage } from './conversationActivity'

import { empty, extendSuffix, mergeWindow, type Direction, type Suffix, type Window } from './conversationWindow'
export { CONVERSATION_PAGE, CONVERSATION_WINDOW } from './conversationWindow'

const idle = { loaded: false, loading: false, error: false, direction: 'initial' as Direction }
type Read = { controller: AbortController; suffix?: Suffix; tail?: ConversationPage; idleSeq?: number }

// A registration can see a clock stop after HTTP took its snapshot without
// another commit. A detached edge can likewise outlive its entire tail page.
const runningEdge = (page: Window) => page.rows.findIndex(row => row.conversation?.activity?.dynamic || row.conversation?.kind === 'live')
const staleEdge = (page: Window, idleSeq?: number) => (page.hasLater || idleSeq === page.latestSeq) && runningEdge(page) >= 0

export function conversationUrl(sessionId: string, query: string, details = false) {
  return `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/conversation${details ? '/details' : ''}?${query}`
}

export function useConversationPages(sessionId: string, query: string | null, initialSeq: number | undefined,
  following: { readonly current: Following }, sync: ReturnType<typeof useChatConversationSync>,
  readerSeq: { readonly current: () => number | undefined }, pendingPrepend: { readonly current: () => ReaderRange | null }) {
  const { messages: active, acceptConversation, historyStateEventVersionRef, conversationFrame, sessionRecord, sessionMissing } = sync
  const [turns, setTurns] = useState<ConversationTurn[]>([])
  const [turnGap, setTurnGap] = useState(0)
  const [recover, setRecover] = useState(false)
  const version = sessionRecord?.historyVersion
  const [tail, setTail] = useState<ConversationPage['tail']>()
  const owner = useMemo(() => ({ page: empty, request: null as Read | null, around: undefined as number | undefined,
    query, failedAt: 0, frontier: 0, version: 0 }), [sessionId, query === null, sessionMissing])
  const [published, setPublished] = useState({ owner, page: empty, status: idle })
  const { page, status } = published.owner === owner ? published : { page: empty, status: idle }
  const initial = useRef(initialSeq)
  initial.current = initialSeq
  const versionRef = useRef(version)
  versionRef.current = version
  const loadArchivePage = useCallback(async (direction: Direction = 'initial', beforePublish?: (rows: Message[]) => ReaderRange | null | false | void, aroundSeq?: number): Promise<Message[]> => {
    if (query === null || sessionMissing) return []
    if (owner.request) {
      if (direction === 'earlier' || direction === 'later') return []
      owner.request.controller.abort()
    }
    const controller = new AbortController()
    const pending: Read = { controller }
    owner.request = pending
    const previous = owner.page
    if (direction === 'around') owner.around = aroundSeq ?? owner.around
    const readerAnchor = () => following.current ? undefined : readerSeq.current()
    const reproject = previous !== empty && (owner.query !== query || versionRef.current !== undefined && versionRef.current > previous.version)
    let anchor = direction === 'initial' && previous === empty ? initial.current : direction === 'around' ? owner.around : reproject ? readerAnchor() : undefined
    const started = historyStateEventVersionRef.current
    if (reproject && (direction === 'earlier' || direction === 'later')) direction = 'initial'
    const params = direction === 'earlier' || direction === 'later' ? new URLSearchParams(query) : conversationOpening(sessionId, query, anchor)
    // Resume immediately before a running edge, not after it: the old clock
    // may have disappeared or become a completed activity far behind the tail.
    const edge = direction === 'latest' && !beforePublish && !reproject && !following.current ? runningEdge(previous) : -1
    if (edge === 0) anchor = previous.rows[0].conversation!.seq
    const cursor = direction === 'earlier' ? previous.rows[0] : direction === 'later' ? previous.rows.at(-1)
      : edge > 0 ? previous.rows[edge - 1] : undefined
    if (cursor) {
      params.set(direction === 'earlier' ? 'before' : 'after', cursor.conversation!.key)
      params.set('version', String(previous.version))
    }
    if (anchor) params.set('aroundSeq', String(anchor))
    const publish = (page: Window, loading: boolean, error = false) => {
      owner.page = page
      setPublished({ owner, page, status: { direction, loading, error, loaded: page !== empty } })
    }
    publish(previous, true)
    try {
      const read = (params: URLSearchParams) => fetch(conversationUrl(sessionId, params.toString()), { signal: controller.signal })
      let data = direction === 'initial' ? takePreparedConversation(sessionId, params.toString()) : undefined
      const prepared = !!data
      if (!data) {
        let response = await read(params)
        if (response.status === 409) {
          if (cursor) {
            anchor = readerAnchor()
            direction = 'initial'
          }
          response = await read(conversationOpening(sessionId, query, anchor))
        }
        if (!response.ok) {
          if (response.status === 403 || response.status === 404) {
            if (!controller.signal.aborted) { publish(empty, false, true); acceptConversation(null, started) }
            return []
          }
          throw new Error('Conversation unavailable')
        }
        data = await response.json() as ConversationPage
      }
      if (controller.signal.aborted) return []
      const currentPage = owner.page
      if (data.historyVersion < owner.version) {
        publish(currentPage, false)
        setRecover(true)
        return []
      }
      const rows = displayMessages(data, query, anchor)
      const current = direction === 'latest' && !following.current ? readerSeq.current() : undefined
      const reader = direction === 'initial' ? null : beforePublish?.(rows)
        ?? (direction === 'latest' && !following.current ? pendingPrepend.current() : null)
        ?? (current && { start: current, end: current })
      if (reader === false) { publish(currentPage, false); return [] }
      const range = { rows, version: data.historyVersion, latestSeq: data.latestSeq, hasEarlier: data.hasEarlier, hasLater: data.hasLater }
      const repair = edge >= 0 && direction === 'latest'
      const base = reproject || direction === 'latest' && beforePublish ? empty
        : repair ? { ...previous, rows: previous.rows.slice(0, edge) } : previous
      const join = repair ? 'later' : direction
      const merged = mergeWindow(base, range, join, pending.suffix, reader || null, following.current)
      // A registration may cover a gap before the first HTTP snapshot. Show
      // that range immediately and repair only a genuine missing edge.
      const next = merged ?? mergeWindow(base, range, join, undefined, reader || null, following.current)!
      const newest = pending.tail && pending.tail.historyVersion === data.historyVersion && pending.tail.latestSeq >= data.latestSeq ? pending.tail : data
      if (newest.tail) {
        setTail(newest.tail)
        acceptConversation(newest, prepared ? 0 : started)
      }
      const gap = !merged || !next.hasLater && next.latestSeq < owner.frontier || staleEdge(next, pending.idleSeq)
      if (data.tail || gap) setRecover(gap)
      owner.query = query
      owner.failedAt = 0
      if (next.version !== currentPage.version) { setTurns([]); setTurnGap(0) }
      else if (currentPage !== empty && data.tail && data.latestSeq > currentPage.latestSeq) setTurnGap(data.latestSeq)
      publish(next, false)
      return rows
    } catch {
      if (!controller.signal.aborted) {
        owner.failedAt = Date.now()
        publish(owner.page, false, direction !== 'around' || beforePublish?.([]) !== false)
      }
      return []
    } finally {
      if (owner.request === pending) owner.request = null
    }
  }, [owner, query, sessionId, following, readerSeq, pendingPrepend, acceptConversation, historyStateEventVersionRef, sessionMissing])

  useEffect(() => {
    if (query === null || sessionMissing) { setTail(undefined); setTurns([]) }
    if (query !== null) void loadArchivePage()
    return () => { owner.request?.controller.abort(); owner.request = null }
  }, [loadArchivePage, owner, query, sessionMissing])

  conversationFrame.current = frame => {
    if (query === null || frame.projection !== query) return
    const previous = owner.page
    owner.frontier = frame.latestSeq
    owner.version = frame.historyVersion
    if (frame.turns?.length) setTurns(current => [...current, ...frame.turns].slice(-500))
    const data: ConversationPage = { ...frame, rows: frame.rows ?? [], historyVersion: frame.historyVersion,
      latestSeq: frame.latestSeq, hasEarlier: !!frame.hasEarlier, hasLater: false,
      tail: frame.tail && { ...frame.tail, session: frame.state } }
    const live: Suffix | undefined = frame.rows && { rows: displayMessages(data, query), version: frame.historyVersion,
      latestSeq: frame.latestSeq, hasEarlier: !!frame.hasEarlier, hasLater: false, baseSeq: frame.baseSeq, after: frame.after }
    const idleSeq = frame.state.busy === false && frame.state.runtimeState?.state !== 'waiting'
      ? frame.latestSeq : undefined
    if (owner.request) {
      owner.request.idleSeq = idleSeq
      if (live) owner.request.suffix = extendSuffix(owner.request.suffix, live)
      if (data.tail) owner.request.tail = data
    }
    if (previous === empty || owner.query !== query) {
      if (!owner.request) setRecover(true)
      return
    }
    if (previous.version !== data.historyVersion || frame.reconnect || !live && previous.latestSeq < data.latestSeq) {
      setRecover(true)
      return
    }
    if (data.latestSeq < previous.latestSeq) return
    if (data.tail) {
      setTail(data.tail)
      acceptConversation(data, historyStateEventVersionRef.current)
    }
    if (!live) {
      if (staleEdge(previous, idleSeq)) setRecover(true)
      return
    }
    const seq = following.current ? undefined : readerSeq.current()
    const reader = pendingPrepend.current() ?? (seq ? { start: seq, end: seq } : null)
    const next = mergeWindow(previous, undefined, 'latest', live, reader, following.current)
    if (!next) { setRecover(true); return }
    if (staleEdge(next, idleSeq)) setRecover(true)
    owner.page = next
    setPublished(old => old.owner === owner ? { ...old, page: next } : old)
  }

  useEffect(() => {
    if (query === null || sessionMissing || status.loading || owner.request) return
    const retry = status.error && (status.direction === 'latest' || status.direction === 'initial') && owner.failedAt > 0
    if (!retry && !recover) return
    const timer = setTimeout(() => {
      // Reader paging may have started before its loading render reached this effect.
      if (owner.request) return
      setRecover(false)
      void loadArchivePage(page === empty || owner.version !== page.version ? 'initial' : 'latest')
    }, retry && !recover ? 1000 : 0)
    return () => clearTimeout(timer)
  }, [loadArchivePage, owner, page, query, recover, sessionMissing, status])

  const continuousMessages = useMemo(() => {
    const ids = new Set(page.rows.map(getClientMessageId).filter(Boolean))
    const pending = active.filter(message => message.__meta?.temporary && (!page.hasLater || !message.__meta.optimistic) && !ids.has(getClientMessageId(message)))
    return pending.length ? [...page.rows, ...pending] : page.rows
  }, [page, active])
  return { turns, turnGap, latestSeq: page.latestSeq, tail, continuousMessages, continuousHistoryReady: status.loaded || status.error, loadArchivePage,
    archivePage: { ...status, hasEarlier: page.hasEarlier, hasLater: page.hasLater || status.loading && status.direction === 'around' } }
}
