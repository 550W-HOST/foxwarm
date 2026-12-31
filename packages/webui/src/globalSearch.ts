import { isMember } from './memberAccess'
// Global search (D-webui-global-search): the data side of the quick search palette. Session
// search and message search are separate administrator routes, composed here; exact message
// references are parsed in the browser. Recent Sessions and recent message searches are
// browser-local. A request to open a Session at a message reaches its Chat through
// `requestMessageReveal`, also when the Chat mounts after the request.
import { useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import type { TimelineView } from './chatPreferences'
import { t } from './i18n/core'
import type { Session } from './components/SessionListCore'

/**
 * An exact reference typed or pasted into the search box: a message or message range, a
 * CTX-BLOCK, or a Task. A message or block reference's `sessionId` is null for the current
 * Session.
 */
export type SearchReference =
  | { kind: 'message'; sessionId: string | null; start: number; end: number | null }
  | { kind: 'block'; sessionId: string | null; block: number }
  | { kind: 'task'; taskId: string }

const RANGE = /^msg#([1-9]\d{0,15})(?:-([1-9]\d{0,15}))?$/i
const BLOCK = /^B#([1-9]\d{0,15})$/i
const TASK = /^task_[0-9a-f]{12}$/i
const COPIED_SESSION = /^sessionId=/i

/**
 * `msg#N`, `msg#N-M` or `B#N`, alone (the current Session) or after a Session ID: `<id> msg#N`
 * and the form a message's Copy reference produces, `sessionId=<id> msg#N`. A Task ID
 * (`task_` and 12 hex digits) alone.
 */
export function parseSearchReference(input: string): SearchReference | null {
  const parts = input.trim().split(/\s+/)
  if (parts.length > 2 || !parts[0]) return null
  const last = parts[parts.length - 1]
  if (parts.length === 1 && TASK.test(last)) return { kind: 'task', taskId: last.toLowerCase() }
  const sessionId = parts.length === 1 ? null : parts[0].replace(COPIED_SESSION, '')
  if (sessionId !== null && (!sessionId || sessionId.includes('='))) return null
  const block = BLOCK.exec(last)
  if (block) {
    const id = Number(block[1])
    return Number.isSafeInteger(id) ? { kind: 'block', sessionId, block: id } : null
  }
  const match = RANGE.exec(last)
  if (!match) return null
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : null
  if (!Number.isSafeInteger(start) || end !== null && (!Number.isSafeInteger(end) || end < start)) return null
  return { kind: 'message', sessionId, start, end: end === start ? null : end }
}

/** The reference itself, without its Session: `msg#14`, `msg#14-18`, `B#3` or the Task ID. */
export function formatReference(reference: SearchReference): string {
  if (reference.kind === 'task') return reference.taskId
  if (reference.kind === 'block') return `B#${reference.block}`
  return `msg#${reference.end === null ? reference.start : `${reference.start}-${reference.end}`}`
}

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
const RECENT_MENTIONS_KEYS = { nodes: 'foxwarm_recent_mention_nodes_v1', models: 'foxwarm_recent_mention_models_v1' }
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
/** Node IDs and model keys picked from the composer's @ menu, most recent first. */
export const readRecentMentions = (group: 'nodes' | 'models', storage = defaultStorage()) => readList(RECENT_MENTIONS_KEYS[group], storage)
export const recordRecentMention = (group: 'nodes' | 'models', id: string, storage = defaultStorage()) => pushFront(RECENT_MENTIONS_KEYS[group], id, RECENT_SESSIONS_KEPT, storage)
/** Recently used rows first, in that order; the others keep theirs. */
export function recentFirst<T>(rows: readonly T[], id: (row: T) => string, recent: readonly string[]): T[] {
  const rank = (row: T) => { const at = recent.indexOf(id(row)); return at < 0 ? recent.length : at }
  return [...rows].sort((left, right) => rank(left) - rank(right))
}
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
  /** Simple mode (`scope=topics`): the topic the hit belongs to. */
  topicId?: string
  topicName?: string | null
}

/** Narrows a search: one Agent's Sessions, or Simple mode's topics and their background work. */
export interface SearchScope {
  agent?: string
  topics?: boolean
}

export type MessageSearchState = 'ready' | 'starting' | 'unavailable' | 'off' | 'unknown'

/** A failed search response's message: message search being off or down reads as such, not as the server's text. */
export function searchErrorMessage(payload: unknown, status: number): string {
  const body = payload && typeof payload === 'object' ? payload as { code?: unknown; error?: unknown } : {}
  if (body.code === 'VECTOR_DISABLED') return t('historySearch.error.disabled')
  if (body.code === 'VECTOR_UNAVAILABLE') return t('historySearch.error.unavailable')
  return typeof body.error === 'string' ? body.error : `HTTP ${status}`
}

async function readJson<T>(path: string, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}${path}`, { ...init, signal })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw new Error(searchErrorMessage(payload, response.status))
  return payload as T
}

export async function searchSessions(query: string, limit: number, offset: number, signal: AbortSignal, scope: SearchScope = {}): Promise<SessionSearchPage> {
  const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset) })
  if (scope.agent) params.set('agent', scope.agent)
  if (scope.topics) params.set('scope', 'topics')
  const payload = await readJson<Partial<SessionSearchPage>>(`/session-list/search?${params}`, signal)
  return {
    sessions: payload.sessions || [],
    total: payload.total ?? payload.sessions?.length ?? 0,
    hasMore: !!payload.hasMore,
    matches: payload.matches || {},
    parentNames: payload.parentNames || {},
  }
}

export async function searchMessages(query: string, options: { sessionId?: string; limit: number } & SearchScope, signal: AbortSignal): Promise<MessageHit[]> {
  const params = new URLSearchParams({ query, limit: String(options.limit), view: 'compact' })
  if (options.sessionId) params.set('sessionId', options.sessionId)
  else if (options.topics) params.set('scope', 'topics')
  else if (options.agent) params.set('agentName', options.agent)
  const payload = await readJson<{ results?: MessageHit[] }>(`/history/search?${params}`, signal)
  return payload.results || []
}

let latestJump = 0
/**
 * Starts a jump the user asked for. The returned check turns false once a later one starts, so a
 * jump that had to look something up first doesn't override what the user did meanwhile.
 */
export function beginJump(): () => boolean {
  const jump = ++latestJump
  return () => jump === latestJump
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

export interface TaskSummary { id: string; title: string; status: string }

/** What a reference points at, once checked. */
export type ReferenceTarget =
  | { kind: 'message' | 'block'; session: Session; seq: number; reference: string }
  | { kind: 'task'; task: TaskSummary }

export type ReferenceCheck =
  | { status: 'found'; target: ReferenceTarget }
  | { status: 'missing' | 'no-session' | 'needs-session' }

/**
 * Resolves a reference: a message or block reference's Session by ID or alias (`fallbackSessionId`
 * for a bare one) and the message or block through the bounded window route, or a Task by ID.
 * A block opens at its first original message.
 */
export async function checkReference(reference: SearchReference, fallbackSessionId: string | null | undefined, signal: AbortSignal): Promise<ReferenceCheck> {
  try {
    if (reference.kind === 'task') {
      const payload = await readJson<{ task?: Partial<TaskSummary> }>(`/tasks/${encodeURIComponent(reference.taskId)}`, signal)
      const task = payload.task
      return task?.id ? { status: 'found', target: { kind: 'task', task: { id: task.id, title: task.title || task.id, status: task.status || '' } } } : { status: 'missing' }
    }
    const sessionId = reference.sessionId ?? fallbackSessionId
    if (!sessionId) return { status: 'needs-session' }
    const [session] = await readSessionsById([sessionId], signal)
    if (!session) return { status: 'no-session' }
    const params = new URLSearchParams({ sessionId: session.id, target: formatReference(reference) })
    const payload = await readJson<{ messages?: unknown[]; block?: { rawStartSeq?: number } }>(`/history/window?${params}`, signal)
    const seq = reference.kind === 'block' ? payload.block?.rawStartSeq : reference.start
    return payload.messages?.length && seq ? { status: 'found', target: { kind: reference.kind, session, seq, reference: formatReference(reference) } } : { status: 'missing' }
  } catch (error) {
    if (signal.aborted) throw error
    return { status: 'missing' }
  }
}

// --- Shared search state (the palette, the Search tab and the mobile Search page) --------------

export const SEARCH_DEBOUNCE_MS = 120

export interface SessionsState {
  page: SessionSearchPage | null
  error: string
  /** The rows answer the current text and scope. */
  current: boolean
  /** The rows shown were read with this limit; a larger requested limit is still loading. */
  limit: number
}

/**
 * Ranked Sessions for `query` (trimmed), read as one page of `limit` rows from the top: a larger
 * limit reads again and replaces the rows, so pages never mix rankings or queries. Typing is
 * debounced and the latest request wins; a larger limit than `firstPage` reads at once. A failed
 * read keeps the rows already shown for the same text. Without `enabled` (a hidden Search tab)
 * nothing is read and the rows stay; enabling reads again.
 */
export function useSessionSearch(query: string, limit: number, firstPage: number, scope: SearchScope = {}, enabled = true): SessionsState {
  const key = `${scope.agent || ''}\n${scope.topics ? 'topics' : ''}\n${query}`
  const [state, setState] = useState<{ key: string; limit: number; page: SessionSearchPage | null; error: string }>({ key: '', limit: 0, page: null, error: '' })
  useEffect(() => {
    if (!query) { setState({ key: '', limit: 0, page: null, error: '' }); return }
    if (!enabled) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void searchSessions(query, limit, 0, controller.signal, scope).then(
        page => { if (!controller.signal.aborted) setState({ key, limit, page, error: '' }) },
        cause => {
          if (!controller.signal.aborted) setState(current => ({ key, limit, page: current.key === key ? current.page : null, error: cause instanceof Error ? cause.message : String(cause) }))
        },
      )
    }, limit > firstPage ? 0 : SEARCH_DEBOUNCE_MS)
    return () => { window.clearTimeout(timer); controller.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, limit, firstPage, enabled])
  const current = !!query && state.key === key
  return { page: current ? state.page : null, error: current ? state.error : '', current, limit: current ? state.limit : 0 }
}

/**
 * Recent Sessions for an empty box: browser-local IDs resolved by ID, one row per canonical
 * Session, without `currentId`; IDs that no longer exist are forgotten.
 */
export function useRecentSessions(currentId: string | undefined, shown: number, enabled = true): { status: 'loading' | 'ready'; sessions: Session[] } {
  const [recent, setRecent] = useState<{ status: 'loading' | 'ready'; sessions: Session[] }>({ status: enabled ? 'loading' : 'ready', sessions: [] })
  useEffect(() => {
    if (!enabled) return
    const ids = readRecentSessions().filter(id => id !== currentId).slice(0, shown + 3)
    if (!ids.length) { setRecent({ status: 'ready', sessions: [] }); return }
    setRecent(current => ({ ...current, status: 'loading' }))
    const controller = new AbortController()
    void readSessionsById(ids, controller.signal).then(found => {
      forgetRecentSessions(ids.filter((_, index) => !found[index]))
      const seen = new Set<string>()
      const sessions = found.filter((session): session is Session => {
        if (!session || session.id === currentId || seen.has(session.id)) return false
        seen.add(session.id)
        return true
      })
      setRecent({ status: 'ready', sessions: sessions.slice(0, shown) })
    }, () => { if (!controller.signal.aborted) setRecent({ status: 'ready', sessions: [] }) })
    return () => controller.abort()
  }, [currentId, enabled, shown])
  return recent
}

export type ReferenceState = { status: 'checking' } | ReferenceCheck

/**
 * The check of a parsed reference, after the same short delay as Session search; `checking`
 * until the answer for this reference (and fallback Session) arrives. Null without a reference.
 */
export function useReferenceCheck(reference: SearchReference | null, fallbackSessionId: string | null | undefined, enabled = true): ReferenceState | null {
  const key = reference
    ? `${reference.kind === 'task' ? '' : reference.sessionId ?? `\n${fallbackSessionId || ''}`} ${formatReference(reference)}`
    : ''
  const [state, setState] = useState<{ key: string; check: ReferenceState }>({ key: '', check: { status: 'checking' } })
  const referenceRef = useRef(reference)
  referenceRef.current = reference
  useEffect(() => {
    const target = referenceRef.current
    if (!target || !enabled) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void checkReference(target, fallbackSessionId, controller.signal).then(
        check => { if (!controller.signal.aborted) setState({ key, check }) },
        () => { if (!controller.signal.aborted) setState({ key, check: { status: 'missing' } }) },
      )
    }, SEARCH_DEBOUNCE_MS)
    return () => { window.clearTimeout(timer); controller.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled])
  if (!reference) return null
  return state.key === key ? state.check : { status: 'checking' }
}

type SetupStatusAnswer = { capabilities?: { historySearch?: { available?: boolean; state?: string }; managedChannels?: boolean } }

function messageSearchState(status: SetupStatusAnswer): MessageSearchState {
  const capability = status.capabilities?.historySearch
  if (capability?.state === 'ready' || capability?.state === 'starting' || capability?.state === 'unavailable' || capability?.state === 'off') return capability.state
  if (typeof capability?.available === 'boolean') return capability.available ? 'ready' : 'unavailable'
  return 'unknown'
}

/** Message search's readiness, and the status answer it came from (null when unreadable). */
export async function readSearchStatus(signal: AbortSignal): Promise<{ state: MessageSearchState; status: SetupStatusAnswer | null }> {
  try {
    const status = await readJson<SetupStatusAnswer>(isMember() ? '/history/status' : '/setup/status', signal)
    return { state: messageSearchState(status), status }
  } catch (error) {
    if (signal.aborted) throw error
    return { state: 'unknown', status: null }
  }
}

export async function readMessageSearchState(signal: AbortSignal): Promise<MessageSearchState> {
  return (await readSearchStatus(signal)).state
}

// --- Open a Session at a message -------------------------------------------------------------

export interface MessageRevealRequest {
  sessionId: string
  seq: number
  /**
   * Whether this is still where the user last asked to go. Checked each time before the timeline
   * moves: a history that loads late or after a failure doesn't bring back a jump given up.
   */
  current: () => boolean
  /**
   * Called when the Session's timeline can't show the message: Conversation found no row for it
   * after loading the Archive around it (cleared or deleted history), or an active-context view
   * hasn't loaded it.
   */
  onUnavailable?: () => void
  /**
   * Lets Conversation, which reads the Archive too, show a message the view in use can't
   * (compacted out of the current context).
   */
  switchView?: boolean
  /** A tool call of the message, from 1: shown inside its opened Activity. */
  step?: number
  /** Set once the request waits for Conversation: the view to go back to if that fails too. */
  returnTo?: TimelineView
}

let latestReveal: MessageRevealRequest | null = null
const pendingReveals = new Map<string, MessageRevealRequest>()
const revealListeners = new Set<(request: MessageRevealRequest) => void>()

export function requestMessageReveal(sessionId: string, seq: number, options: Pick<MessageRevealRequest, 'current' | 'onUnavailable' | 'switchView' | 'step'>) {
  const request = { sessionId, seq, ...options }
  latestReveal = request
  pendingReveals.set(sessionId, request)
  for (const listener of revealListeners) listener(request)
}

/**
 * Tells which Sessions the user now has in front of them. Going anywhere but to the Session of the
 * latest reveal gives that jump up, also when they come back to it later.
 */
export function noteRevealPlace(sessionIds: readonly (string | null | undefined)[]) {
  if (!latestReveal || sessionIds.includes(latestReveal.sessionId)) return
  latestReveal = null
  beginJump()
}

/** Opens a Session at one of its messages, from a timeline; a tool call is shown and highlighted. */
export function openSessionAtStep(sessionId: string, seq: number | undefined, step: number | undefined, open: (sessionId: string) => void) {
  let latest = () => true
  if (seq !== undefined) requestMessageReveal(sessionId, seq, { step, switchView: true, current: () => latest() })
  open(sessionId)
  // After `open`, which starts a jump of its own.
  latest = beginJump()
}

/**
 * Takes reveal requests for a Chat once the history of its view is ready, including one made
 * before it mounted. `reveal` calls `settle` once: true when the row is shown, false when it
 * can't be. A request that then moves to Conversation is taken again when that view is ready.
 */
export function useMessageRevealRequests(sessionIds: readonly (string | undefined)[], ready: boolean, view: TimelineView, setView: ((view: TimelineView) => void) | undefined, reveal: (seq: number, settle: (shown: boolean) => void, current: () => boolean, step?: number) => void) {
  const callback = useRef(reveal)
  callback.current = reveal
  const changeView = useRef(setView)
  changeView.current = setView
  const key = sessionIds.filter(Boolean).join('\n')
  // Choosing another view gives a waiting jump up; the switch to Conversation made for it doesn't.
  const lastView = useRef(view)
  useEffect(() => {
    if (lastView.current === view) return
    lastView.current = view
    for (const id of key.split('\n')) {
      const waiting = pendingReveals.get(id)
      if (waiting && !(waiting.returnTo && view === 'conversation')) pendingReveals.delete(id)
    }
  }, [key, view])
  useEffect(() => {
    if (!ready) return
    const ids = key.split('\n')
    const take = (request: MessageRevealRequest) => {
      if (!ids.includes(request.sessionId) || pendingReveals.get(request.sessionId) !== request) return
      if (request.returnTo && view !== 'conversation') return
      pendingReveals.delete(request.sessionId)
      if (!request.current()) return
      let settled = false
      callback.current(request.seq, shown => {
        if (settled) return
        settled = true
        if (shown || !request.current()) return
        if (request.returnTo) {
          changeView.current?.(request.returnTo)
        } else if (view !== 'conversation' && changeView.current && request.switchView) {
          pendingReveals.set(request.sessionId, { ...request, returnTo: view })
          changeView.current('conversation')
          return
        }
        request.onUnavailable?.()
      }, request.current, request.step)
    }
    for (const id of ids) {
      const waiting = pendingReveals.get(id)
      if (waiting) take(waiting)
    }
    revealListeners.add(take)
    return () => { revealListeners.delete(take) }
  }, [key, ready, view])
}
