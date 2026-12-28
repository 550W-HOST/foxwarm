import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { modelReplyId } from '../chatViewportState'
import { conversationOpening, takePreparedConversation } from '../preparedChatHistory'
import type { useChatConversationSync } from './useChatConversationSync'
import { getClientMessageId } from '../chatHistoryState'
import type { Following, ReaderRange } from '../continuousHistory'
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
  following: { readonly current: Following }, sync: ReturnType<typeof useChatConversationSync>, runtimeKey: string,
  readerSeq: { readonly current: () => number | undefined }, connected: boolean) {
  const { messages: active, acceptConversation, historyStateEventVersionRef, conversationRevision, sessionRecord, sessionMissing } = sync
  const version = sessionRecord?.historyVersion
  const [tail, setTail] = useState<ConversationPage['tail']>()
  const owner = useMemo(() => ({ page: empty, request: null as AbortController | null, around: undefined as number | undefined,
    revision: conversationRevision, runtime: runtimeKey, query, failedAt: 0, lastAttempt: 0, connected }), [sessionId, query === null, sessionMissing])
  const [published, setPublished] = useState({ owner, page: empty, status: idle })
  const { page, status } = published.owner === owner ? published : { page: empty, status: idle }
  const initial = useRef(initialSeq)
  initial.current = initialSeq
  const latest = sessionRecord?.latestMessageSeq ?? 0
  const latestRef = useRef(latest)
  latestRef.current = latest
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
    if (direction === 'around') owner.around = aroundSeq ?? owner.around
    const readerAnchor = () => following.current ? undefined : readerSeq.current()
    const reproject = previous !== empty && (owner.query !== query || versionRef.current !== undefined && versionRef.current > previous.version)
    let anchor = direction === 'initial' && previous === empty ? initial.current : direction === 'around' ? owner.around : reproject ? readerAnchor() : undefined
    const started = historyStateEventVersionRef.current
    if (reproject && (direction === 'earlier' || direction === 'later')) direction = 'initial'
    const params = direction === 'earlier' || direction === 'later' ? new URLSearchParams(query) : conversationOpening(sessionId, query, anchor)
    if (direction === 'latest' && !beforePublish && !following.current) {
      // A burst may have added more than a page. Leave room for overlap while
      // staying within one bounded read; never bridge a gap by guessing.
      const gap = latestRef.current - previous.latestSeq
      if (gap >= CONVERSATION_PAGE) params.set('limit', String(Math.min(100, gap + CONVERSATION_PAGE)))
    }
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
      if (data.tail) {
        setTail(data.tail)
        acceptConversation(data, prepared ? 0 : started)
      }
      const rows = displayMessages(data, query, anchor)
      const current = direction === 'latest' && !following.current ? readerSeq.current() : undefined
      const reader = direction === 'initial' ? null : beforePublish?.(rows) ?? (current && { start: current, end: current })
      if (reader === false) { publish(previous, false); return [] }
      const next = { rows, version: data.historyVersion, latestSeq: data.latestSeq, hasEarlier: data.hasEarlier, hasLater: data.hasLater }
      owner.query = query
      owner.failedAt = 0
      if (!reproject && direction === 'latest' && !beforePublish && previous.hasLater && previous.version === next.version) publish({ ...previous, latestSeq: next.latestSeq }, false)
      else publish(reproject || direction === 'latest' && beforePublish ? next : combine(previous, next, direction, reader || null, following.current), false)
      return rows
    } catch {
      if (!controller.signal.aborted) {
        owner.failedAt = Date.now()
        publish(previous, false, direction !== 'around' || beforePublish?.([]) !== false)
      }
      return []
    } finally {
      if (owner.request === controller) owner.request = null
    }
  }, [owner, query, sessionId, following, readerSeq, acceptConversation, historyStateEventVersionRef, sessionMissing])

  useEffect(() => {
    if (query === null || sessionMissing) setTail(undefined)
    if (query !== null) void loadArchivePage()
    return () => { owner.request?.abort(); owner.request = null }
  }, [loadArchivePage, owner, query, sessionMissing])

  useEffect(() => {
    const reconnected = connected && !owner.connected
    owner.connected = connected
    if (query === null || sessionMissing || status.loading || owner.request) return
    const retry = status.error && (status.direction === 'latest' || status.direction === 'initial') && owner.failedAt > 0
    const rewritten = version !== undefined && version > page.version
    if (!retry && (!status.loaded || !rewritten && owner.revision === conversationRevision && (page.hasLater || latest <= page.latestSeq && owner.runtime === runtimeKey))) return
    const delay = retry && !reconnected && latest <= owner.lastAttempt ? 1000 : 40
    const timer = setTimeout(() => {
      // Reader paging may have started before its loading render reached this effect.
      if (owner.request) return
      owner.revision = conversationRevision
      owner.runtime = runtimeKey
      owner.lastAttempt = latest
      void loadArchivePage(rewritten || retry && status.direction === 'initial' ? 'initial' : 'latest')
    }, delay)
    return () => clearTimeout(timer)
  }, [connected, latest, loadArchivePage, owner, page, query, runtimeKey, status, version, conversationRevision])

  const continuousMessages = useMemo(() => {
    const ids = new Set(page.rows.map(getClientMessageId).filter(Boolean))
    // An append can acknowledge the optimistic send or trim the streaming draft
    // before the display page arrives. Keep its visible parts in that same slot.
    const pending = active.filter(message => {
      const meta = message.__meta
      if (ids.has(getClientMessageId(message))) return false
      if (meta?.temporary) return true
      if (page === empty || page.hasLater || !meta?.seq || meta.seq <= page.latestSeq) return false
      // A reconnect can deliver a whole missed window. It has no individual
      // optimistic row to hand off; let the contiguous display page own it.
      if (latest - page.latestSeq > CONVERSATION_PAGE) return false
      return message.role === 'user' || !!modelReplyId(message) && !meta.noticeType
    })
    return pending.length ? [...page.rows, ...pending] : page.rows
  }, [page, active, latest])
  const covered = active.findLast(message => message.__meta?.seq)?.__meta?.seq ?? 0
  return { tail, latestSeq: Math.max(page.latestSeq, covered), continuousMessages, continuousHistoryReady: status.loaded || status.error, loadArchivePage,
    archivePage: { ...status, hasEarlier: page.hasEarlier, hasLater: page.hasLater || status.loading && status.direction === 'around' } }
}
