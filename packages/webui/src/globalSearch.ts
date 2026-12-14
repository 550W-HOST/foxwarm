// Global search (D-webui-global-search): the data side of the quick search palette. Session
// search and message search are separate administrator routes, composed here; exact message
// references are parsed in the browser. Recent Sessions and recent message searches are
// browser-local. A request to open a Session at a message reaches its Chat through
// `requestMessageReveal`, also when the Chat mounts after the request.
import { useEffect, useRef } from 'react'
import { API_BASE_PATH } from './config'
import type { Session } from './components/SessionListCore'

/** A message reference typed or pasted into the search box. */
export interface MessageReference {
  /** The Session part, or null for the current Session. */
  sessionId: string | null
  start: number
  end: number | null
}

const RANGE = /^msg#([1-9]\d{0,15})(?:-([1-9]\d{0,15}))?$/i
const COPIED_SESSION = /^sessionId=/i

/**
 * `msg#N` or `msg#N-M`, alone (the current Session) or after a Session ID: `<id> msg#N` and the
 * form a message's Copy reference produces, `sessionId=<id> msg#N`.
 */
export function parseMessageReference(input: string): MessageReference | null {
  const parts = input.trim().split(/\s+/)
  if (parts.length > 2 || !parts[0]) return null
  const match = RANGE.exec(parts[parts.length - 1])
  if (!match) return null
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : null
  if (!Number.isSafeInteger(start) || end !== null && (!Number.isSafeInteger(end) || end < start)) return null
  if (parts.length === 1) return { sessionId: null, start, end }
  const sessionId = parts[0].replace(COPIED_SESSION, '')
  if (!sessionId || sessionId.includes('=')) return null
  return { sessionId, start, end: end === start ? null : end }
}

export const formatReferenceRange = (reference: Pick<MessageReference, 'start' | 'end'>) =>
  reference.end === null ? String(reference.start) : `${reference.start}-${reference.end}`

/** The text split into runs, marking each occurrence of a query term (case-insensitive). */
export function markTerms(text: string, query: string): Array<{ text: string; mark: boolean }> {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))]
  if (!text || !terms.length) return [{ text, mark: false }]
  const lower = text.toLowerCase()
  const marked = new Array<boolean>(text.length).fill(false)
  for (const term of terms) {
    // Lowercasing can change lengths outside ASCII; marks then only cover exact-length matches.
    for (let index = lower.indexOf(term); index >= 0; index = lower.indexOf(term, index + 1)) {
      if (lower.length === text.length) marked.fill(true, index, index + term.length)
    }
  }
  const runs: Array<{ text: string; mark: boolean }> = []
  for (let index = 0; index < text.length; index++) {
    const last = runs[runs.length - 1]
    if (last && last.mark === marked[index]) last.text += text[index]
    else runs.push({ text: text[index], mark: marked[index] })
  }
  return runs
}

// --- Browser-local recents -------------------------------------------------------------------

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

const RECENT_SESSIONS_KEY = 'foxwarm_recent_sessions_v1'
const RECENT_SEARCHES_KEY = 'foxwarm_recent_searches_v1'
const RECENT_SESSIONS_KEPT = 12
const RECENT_SEARCHES_KEPT = 3

const defaultStorage = (): StorageLike | null => {
  try { return globalThis.localStorage ?? null } catch { return null }
}

function readList(key: string, storage: StorageLike | null): string[] {
  try {
    const value = JSON.parse(storage?.getItem(key) || '[]')
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
  } catch {
    return []
  }
}

function writeList(key: string, list: string[], storage: StorageLike | null) {
  try { storage?.setItem(key, JSON.stringify(list)) } catch { /* A full or blocked storage keeps the old list. */ }
}

function pushFront(key: string, value: string, kept: number, storage: StorageLike | null) {
  const list = readList(key, storage)
  if (list[0] === value) return
  writeList(key, [value, ...list.filter(item => item !== value)].slice(0, kept), storage)
}

/** Session IDs, most recently opened first. */
export const readRecentSessions = (storage = defaultStorage()) => readList(RECENT_SESSIONS_KEY, storage)
export const recordRecentSession = (sessionId: string, storage = defaultStorage()) => pushFront(RECENT_SESSIONS_KEY, sessionId, RECENT_SESSIONS_KEPT, storage)
/** Drops Sessions that no longer exist. */
export function forgetRecentSessions(sessionIds: readonly string[], storage = defaultStorage()) {
  if (!sessionIds.length) return
  const gone = new Set(sessionIds)
  const list = readList(RECENT_SESSIONS_KEY, storage)
  if (list.some(id => gone.has(id))) writeList(RECENT_SESSIONS_KEY, list.filter(id => !gone.has(id)), storage)
}
/** Message search queries, most recent first. */
export const readRecentSearches = (storage = defaultStorage()) => readList(RECENT_SEARCHES_KEY, storage)
export const recordRecentSearch = (query: string, storage = defaultStorage()) => {
  const value = query.trim()
  if (value) pushFront(RECENT_SEARCHES_KEY, value, RECENT_SEARCHES_KEPT, storage)
}

// --- Routes ----------------------------------------------------------------------------------

export type SessionMatchField = 'name' | 'id' | 'alias' | 'agent' | 'node' | 'cwd' | 'model' | 'childModel'

export interface SessionSearchPage {
  sessions: Session[]
  total: number
  hasMore: boolean
  matches: Record<string, { field: SessionMatchField; value: string }>
  parentNames: Record<string, string | null>
}

/** A message search hit in the compact view: no message bodies, a snippet of its anchor message. */
export interface MessageHit {
  key: string
  sessionId: string
  kind: 'messages' | 'block' | 'unavailable'
  anchorSeq?: number
  blockId?: number
  anchorTime?: number
  snippet?: { text: string; speaker: 'user' | 'assistant' | 'other' }
  displayName?: string | null
  agent?: string | null
  archived?: boolean
  sourceRange?: { startSeq: number; endSeq: number }
}

export type MessageSearchState = 'ready' | 'starting' | 'unavailable' | 'off' | 'unknown'

async function readJson<T>(path: string, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}${path}`, { ...init, signal })
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const message = payload && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`
    throw new Error(message)
  }
  return payload as T
}

export async function searchSessions(query: string, limit: number, offset: number, signal: AbortSignal): Promise<SessionSearchPage> {
  const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset) })
  const payload = await readJson<Partial<SessionSearchPage>>(`/session-list/search?${params}`, signal)
  return {
    sessions: payload.sessions || [],
    total: payload.total ?? payload.sessions?.length ?? 0,
    hasMore: !!payload.hasMore,
    matches: payload.matches || {},
    parentNames: payload.parentNames || {},
  }
}

export async function searchMessages(query: string, options: { sessionId?: string; limit: number }, signal: AbortSignal): Promise<MessageHit[]> {
  const params = new URLSearchParams({ query, limit: String(options.limit), view: 'compact' })
  if (options.sessionId) params.set('sessionId', options.sessionId)
  const payload = await readJson<{ results?: MessageHit[] }>(`/history/search?${params}`, signal)
  return payload.results || []
}

/** Session records by ID or alias, in request order; null for one that doesn't exist. */
export async function readSessionsById(ids: readonly string[], signal: AbortSignal): Promise<Array<Session | null>> {
  if (!ids.length) return []
  const payload = await readJson<{ results?: Array<{ requestedId?: string; session?: Session | null }> }>('/session-list/by-id', signal, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, includePaths: false }),
  })
  const byId = new Map((payload.results || []).map(item => [item.requestedId, item.session || null]))
  return ids.map(id => byId.get(id) ?? null)
}

/** Whether an exact message exists, through the bounded window route. */
export async function messageExists(sessionId: string, reference: Pick<MessageReference, 'start' | 'end'>, signal: AbortSignal): Promise<boolean> {
  const params = new URLSearchParams({ sessionId, target: `msg#${formatReferenceRange(reference)}` })
  try {
    const payload = await readJson<{ messages?: unknown[] }>(`/history/window?${params}`, signal)
    return !!payload.messages?.length
  } catch (error) {
    if (signal.aborted) throw error
    return false
  }
}

export async function readMessageSearchState(signal: AbortSignal): Promise<MessageSearchState> {
  try {
    const status = await readJson<{ capabilities?: { historySearch?: { available?: boolean; state?: string } } }>('/setup/status', signal)
    const capability = status.capabilities?.historySearch
    if (capability?.state === 'ready' || capability?.state === 'starting' || capability?.state === 'unavailable' || capability?.state === 'off') return capability.state
    if (typeof capability?.available === 'boolean') return capability.available ? 'ready' : 'unavailable'
    return 'unknown'
  } catch (error) {
    if (signal.aborted) throw error
    return 'unknown'
  }
}

// --- Open a Session at a message -------------------------------------------------------------

export interface MessageRevealRequest {
  sessionId: string
  seq: number
  /**
   * Called when the Session's timeline can't show the message: Conversation found no row for it
   * after loading the Archive around it (cleared or deleted history), or an active-context view
   * hasn't loaded it.
   */
  onUnavailable?: () => void
  at: number
}

// A request older than this was for a Chat that never opened; a later visit doesn't jump.
const REVEAL_TTL_MS = 20_000
const pendingReveals = new Map<string, MessageRevealRequest>()
const revealListeners = new Set<(request: MessageRevealRequest) => void>()

export function requestMessageReveal(sessionId: string, seq: number, onUnavailable?: () => void) {
  const request = { sessionId, seq, onUnavailable, at: Date.now() }
  pendingReveals.set(sessionId, request)
  for (const listener of revealListeners) listener(request)
}

/**
 * Takes reveal requests for a Chat once its history is ready, including one made before it
 * mounted. `reveal` calls `settle` once: true when the row is shown, false when it can't be.
 */
export function useMessageRevealRequests(sessionIds: readonly (string | undefined)[], ready: boolean, reveal: (seq: number, settle: (shown: boolean) => void) => void) {
  const callback = useRef(reveal)
  callback.current = reveal
  const key = sessionIds.filter(Boolean).join('\n')
  useEffect(() => {
    if (!ready) return
    const ids = key.split('\n')
    const take = (request: MessageRevealRequest) => {
      if (!ids.includes(request.sessionId) || pendingReveals.get(request.sessionId) !== request) return
      pendingReveals.delete(request.sessionId)
      if (Date.now() - request.at > REVEAL_TTL_MS) return
      let settled = false
      callback.current(request.seq, shown => {
        if (settled) return
        settled = true
        if (!shown) request.onUnavailable?.()
      })
    }
    for (const id of ids) {
      const waiting = pendingReveals.get(id)
      if (waiting) take(waiting)
    }
    revealListeners.add(take)
    return () => { revealListeners.delete(take) }
  }, [key, ready])
}
