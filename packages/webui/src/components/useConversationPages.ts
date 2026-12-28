import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { conversationOpening, takePreparedConversation } from '../preparedChatHistory'
import type { useChatConversationSync } from './useChatConversationSync'
import { getClientMessageId } from '../chatHistoryState'
import type { Following, ReaderRange } from '../continuousHistory'
import type { ConversationTurn } from '../conversationTurns'
import type { Message } from './chatShared'
import { displayMessages, type ConversationPage } from './conversationActivity'

export const CONVERSATION_PAGE = 40
export const CONVERSATION_WINDOW = CONVERSATION_PAGE * 2
const budget = CONVERSATION_WINDOW + 2 * CONVERSATION_PAGE

type Direction = 'initial' | 'earlier' | 'later' | 'latest' | 'around'
type Window = { rows: Message[]; hasEarlier: boolean; hasLater: boolean; latestSeq: number; version: number }
const empty: Window = { rows: [], hasEarlier: false, hasLater: false, latestSeq: 0, version: 0 }
const idle = { loaded: false, loading: false, error: false, direction: 'initial' as Direction }

function trimmed(page: Window, keep: 'first' | 'last', reader?: ReaderRange | null): Window {
  const { rows } = page
  if (rows.length <= budget) return page
  if (keep === 'first') {
    let end = budget
    if (reader) while (end < rows.length && rows[end].conversation!.seq <= reader.end) end++
    return { ...page, rows: rows.slice(0, end), hasLater: end < rows.length || page.hasLater }
  }
  let start = rows.length - budget
  if (reader) while (start > 0 && rows[start - 1].conversation!.lastSeq >= reader.start) start--
  return { ...page, rows: rows.slice(start), hasEarlier: start > 0 || page.hasEarlier }
}

function combine(old: Window, page: Window, direction: Direction, reader: ReaderRange | null, following: Following): Window {
  if (old.version !== page.version || !old.rows.length) return page
  if (direction === 'earlier') return trimmed({ ...old, rows: [...page.rows, ...old.rows], hasEarlier: page.hasEarlier }, 'first', reader)
  if (direction === 'later') return trimmed({ ...page, rows: [...old.rows, ...page.rows], hasEarlier: old.hasEarlier }, 'last', reader)
  if (direction !== 'latest' || !page.hasEarlier) return page
  // A refreshed suffix may replace the last activity, a temporary retry, or the whole tail.
  const start = old.rows.findIndex(row => row.conversation!.key === page.rows[0]?.conversation?.key)
  if (start < 0) return following ? page : { ...old, hasLater: true }
  const rows = [...old.rows.slice(0, start), ...page.rows]
  const canFollow = following || reader && rows[Math.max(0, rows.length - budget)].conversation!.seq < reader.start
  return trimmed({ ...page, hasEarlier: old.hasEarlier, rows }, canFollow ? 'last' : 'first')
}

export function conversationUrl(sessionId: string, query: string, details = false) {
  return `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/conversation${details ? '/details' : ''}?${query}`
}

export function useConversationPages(sessionId: string, query: string | null, initialSeq: number | undefined,
  following: { readonly current: Following }, sync: ReturnType<typeof useChatConversationSync>,
  readerSeq: { readonly current: () => number | undefined }) {
  const { messages: active, acceptConversation, historyStateEventVersionRef, conversationFrame, sessionRecord, sessionMissing } = sync
  const [turns, setTurns] = useState<ConversationTurn[]>([])
  const [turnGap, setTurnGap] = useState(0)
  const [recover, setRecover] = useState(false)
  const version = sessionRecord?.historyVersion
  const [tail, setTail] = useState<ConversationPage['tail']>()
  const owner = useMemo(() => ({ page: empty, request: null as AbortController | null, around: undefined as number | undefined,
    query, failedAt: 0, frontier: 0, version: 0, missed: 0 }), [sessionId, query === null, sessionMissing])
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
      owner.request.abort()
    }
    const controller = owner.request = new AbortController()
    const previous = owner.page
    const missed = owner.missed
    if (direction === 'around') owner.around = aroundSeq ?? owner.around
    const readerAnchor = () => following.current ? undefined : readerSeq.current()
    const reproject = previous !== empty && (owner.query !== query || versionRef.current !== undefined && versionRef.current > previous.version)
    let anchor = direction === 'initial' && previous === empty ? initial.current : direction === 'around' ? owner.around : reproject ? readerAnchor() : undefined
    const started = historyStateEventVersionRef.current
    if (reproject && (direction === 'earlier' || direction === 'later')) direction = 'initial'
    const params = direction === 'earlier' || direction === 'later' ? new URLSearchParams(query) : conversationOpening(sessionId, query, anchor)
    const cursor = direction === 'earlier' ? previous.rows[0] : direction === 'later' ? previous.rows.at(-1) : undefined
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
      if (data.historyVersion < owner.version || missed !== owner.missed && data.latestSeq <= owner.frontier) {
        // An in-place edit, queue update or clock transition can have the same
        // seq as the old response. Do not retire a pending repair on that basis.
        publish(currentPage, false)
        setRecover(true)
        return []
      }
      if (data.tail && data.latestSeq >= owner.frontier) {
        setTail(data.tail)
        acceptConversation(data, prepared ? 0 : started)
        setRecover(false)
      } else if (data.tail && (direction === 'latest' || direction === 'initial')) {
        // HTTP started before the subscription barrier, or a newer patch has already landed.
        if (currentPage !== empty && currentPage !== previous) {
          publish(currentPage, false)
          if (currentPage.hasLater && beforePublish && following.current) setRecover(true)
          return []
        }
        setRecover(true)
      }
      const rows = displayMessages(data, query, anchor)
      const current = direction === 'latest' && !following.current ? readerSeq.current() : undefined
      const reader = direction === 'initial' ? null : beforePublish?.(rows) ?? (current && { start: current, end: current })
      if (reader === false) { publish(currentPage, false); return [] }
      const next = { rows, version: data.historyVersion, latestSeq: data.latestSeq, hasEarlier: data.hasEarlier, hasLater: data.hasLater }
      // The last older-page read can be overtaken by a commit. Keep the
      // exclusive later cursor until we have actually bridged that gap.
      if (direction === 'later' && next.latestSeq < currentPage.latestSeq) {
        next.hasLater = true
        next.latestSeq = currentPage.latestSeq
      }
      owner.query = query
      owner.failedAt = 0
      if (next.version !== currentPage.version) { setTurns([]); setTurnGap(0) }
      else if (currentPage !== empty && data.tail && data.latestSeq > currentPage.latestSeq) setTurnGap(data.latestSeq)
      if (direction === 'latest' && !beforePublish && currentPage.hasLater && !following.current && next.version === currentPage.version)
        publish({ ...currentPage, latestSeq: next.latestSeq }, false)
      else publish(reproject || direction === 'latest' && (beforePublish || currentPage.hasLater) ? next : combine(currentPage, next, direction, reader || null, following.current), false)
      return rows
    } catch {
      if (!controller.signal.aborted) {
        owner.failedAt = Date.now()
        publish(owner.page, false, direction !== 'around' || beforePublish?.([]) !== false)
      }
      return []
    } finally {
      if (owner.request === controller) owner.request = null
    }
  }, [owner, query, sessionId, following, readerSeq, acceptConversation, historyStateEventVersionRef, sessionMissing])

  useEffect(() => {
    if (query === null || sessionMissing) { setTail(undefined); setTurns([]) }
    if (query !== null) void loadArchivePage()
    return () => { owner.request?.abort(); owner.request = null }
  }, [loadArchivePage, owner, query, sessionMissing])

  conversationFrame.current = frame => {
    if (query === null || frame.projection !== query) return
    const previous = owner.page
    owner.frontier = frame.latestSeq
    owner.version = frame.historyVersion
    if (frame.type === 'conversation-start') {
      // Mount and prefetch can race the registration barrier. Reconnect also
      // covers queue edits with an unchanged history high-water mark.
      if (frame.reconnect || previous !== empty && (previous.latestSeq < frame.latestSeq || previous.version !== frame.historyVersion)) setRecover(true)
      return
    }
    if (frame.turns?.length) setTurns(current => [...current, ...frame.turns].slice(-500))
    const data: ConversationPage = { ...frame, rows: frame.rows ?? [], historyVersion: frame.historyVersion,
      latestSeq: frame.latestSeq, hasEarlier: !!frame.hasEarlier, hasLater: false,
      tail: frame.tail && { ...frame.tail, session: frame.state } }
    if (previous === empty || owner.query !== query || previous.version !== data.historyVersion) {
      if (owner.request && (frame.rows || frame.tail)) owner.missed++
      if (previous !== empty || !owner.request) setRecover(true)
      return
    }
    if (data.latestSeq < previous.latestSeq) return
    if (frame.rows && data.latestSeq > previous.latestSeq && frame.after && frame.baseSeq !== previous.latestSeq) { setRecover(true); return }
    if (frame.rows && frame.after && !previous.hasLater && !previous.rows.some(row => row.conversation!.key === frame.after)) {
      setRecover(true)
      return
    }
    if (data.tail) {
      setTail(data.tail)
      acceptConversation(data, historyStateEventVersionRef.current)
    }
    if (!frame.rows) return
    let next: Window
    if (previous.hasLater) {
      // A detached page is not adjacent to a suffix. Keep its reader and its
      // exclusive cursor; traversal will read the gap from the same authority.
      next = { ...previous, latestSeq: data.latestSeq }
    } else if (frame.after) {
      const index = previous.rows.findIndex(row => row.conversation!.key === frame.after)
      const rows = [...previous.rows.slice(0, index + 1), ...displayMessages(data, query)]
      const seq = following.current ? undefined : readerSeq.current()
      next = trimmed({ ...previous, rows, latestSeq: data.latestSeq }, seq && rows[Math.max(0, rows.length - budget)].conversation!.seq >= seq ? 'first' : 'last')
    } else {
      const rows = displayMessages(data, query)
      next = combine(previous, { rows, version: data.historyVersion, latestSeq: data.latestSeq, hasEarlier: data.hasEarlier, hasLater: false },
        'latest', null, following.current)
    }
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
