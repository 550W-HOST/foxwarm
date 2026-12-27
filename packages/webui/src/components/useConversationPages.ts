import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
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
  return trimmed({ ...page, hasEarlier: old.hasEarlier, rows: [...old.rows.slice(0, start), ...page.rows] }, following ? 'last' : 'first')
}

export function conversationUrl(sessionId: string, query: string, details = false) {
  return `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/conversation${details ? '/details' : ''}?${query}`
}

export function useConversationPages(sessionId: string, query: string | null, initialSeq: number | undefined,
  following: { readonly current: Following }, active: Message[], version: number | undefined, runtimeKey: string) {
  const owner = useMemo(() => ({ page: empty, request: null as AbortController | null, around: undefined as number | undefined,
    runtime: runtimeKey }), [sessionId, query])
  const [published, setPublished] = useState({ owner, page: empty, status: idle })
  const { page, status } = published.owner === owner ? published : { page: empty, status: idle }
  const initial = useRef(initialSeq)
  initial.current = initialSeq
  const loadArchivePage = useCallback(async (direction: Direction = 'initial', beforePublish?: (rows: Message[]) => ReaderRange | null | false | void, aroundSeq?: number): Promise<Message[]> => {
    if (query === null) return []
    if (owner.request) {
      if (direction !== 'around' && direction !== 'latest') return []
      owner.request.abort()
    }
    const controller = owner.request = new AbortController()
    const previous = owner.page
    if (direction === 'around') owner.around = aroundSeq ?? owner.around
    let anchor = direction === 'initial' ? initial.current : direction === 'around' ? owner.around : undefined
    const params = new URLSearchParams(query)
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
      let response = await read(params)
      if (response.status === 409 && cursor) {
        anchor = cursor.conversation!.seq
        direction = 'around'
        response = await read(new URLSearchParams(`${query}&aroundSeq=${anchor}`))
      }
      if (!response.ok) {
        if (response.status === 403 || response.status === 404) { if (!controller.signal.aborted) publish(empty, false, true); return [] }
        throw new Error('Conversation unavailable')
      }
      const data: ConversationPage = await response.json()
      if (controller.signal.aborted) return []
      const rows = displayMessages(data, query, anchor)
      const reader = beforePublish?.(rows)
      if (reader === false) { publish(previous, false); return [] }
      const next = { rows, version: data.historyVersion, latestSeq: data.latestSeq, hasEarlier: data.hasEarlier, hasLater: data.hasLater }
      publish(direction === 'latest' && beforePublish ? next : combine(previous, next, direction, reader || null, following.current), false)
      return rows
    } catch {
      if (!controller.signal.aborted) publish(previous, false, direction !== 'around' || beforePublish?.([]) !== false)
      return []
    } finally {
      if (owner.request === controller) owner.request = null
    }
  }, [owner, query, sessionId, following])

  useEffect(() => {
    if (query !== null) void loadArchivePage()
    return () => owner.request?.abort()
  }, [loadArchivePage, owner, query])

  const latest = active.findLast(message => message.__meta?.seq)?.__meta?.seq ?? 0
  useEffect(() => {
    if (query === null || status.loading || !status.loaded || status.error) return
    const rewritten = version !== undefined && version > page.version
    if (!rewritten && (page.hasLater || latest <= page.latestSeq && owner.runtime === runtimeKey)) return
    const timer = setTimeout(() => {
      owner.runtime = runtimeKey
      if (rewritten && !following.current) void loadArchivePage('around', undefined, page.rows[0]?.conversation?.seq)
      else void loadArchivePage('latest')
    }, 40)
    return () => clearTimeout(timer)
  }, [following, latest, loadArchivePage, owner, page, query, runtimeKey, status, version])

  const continuousMessages = useMemo(() => {
    const ids = new Set(page.rows.map(getClientMessageId).filter(Boolean))
    const pending = active.filter(message => message.__meta?.temporary && !ids.has(getClientMessageId(message)))
    return pending.length ? [...page.rows, ...pending] : page.rows
  }, [page, active])
  return { continuousMessages, continuousHistoryReady: status.loaded || status.error, loadArchivePage,
    archivePage: { ...status, hasEarlier: page.hasEarlier, hasLater: page.hasLater || status.error && latest > page.latestSeq || status.loading && status.direction === 'around' } }
}
