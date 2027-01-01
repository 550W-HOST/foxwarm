import { workAgents, personalKey } from './memberAccess'
import { API_BASE_PATH } from './config'
import { countsAsWaiting, getSessionRuntimeStateName, type SessionRuntimeState } from './sessionRuntimeState'
import type { SessionQuestionsProjection, QuestionRecord } from './sessionQuestions'
import type { ToolApprovalRecord } from './sessionApprovals'

/**
 * Simple mode: a topic is a top-level Session of the default Agent. Its descendants are the
 * background work shown as progress cards, and their open questions and approvals share the
 * topic's dock.
 */
export type ProgressState = 'running' | 'waiting' | 'done' | 'failed' | 'stopped'

export interface SubtreeTask { taskId: string; title: string; status: 'open' | 'active' | 'completed' | 'cancelled' | string }

export interface SubtreeSession {
  agent?: string
  id: string
  parentSessionId?: string | null
  displayName?: string | null
  lastMessageTime?: number
  messageCount?: number
  busy?: boolean
  busyStartedAt?: number | null
  queueLength?: number
  runtimeState?: SessionRuntimeState
  /** The Session presentation's last reply excerpt and Node, which the Session panel shows. */
  lastReplyExcerpt?: string | null
  currentNode?: string
  cwd?: string | null
  brief?: import('./sessionBrief').BriefStamp
  questions?: SessionQuestionsProjection
  task?: SubtreeTask
}

export interface SubtreeRequests {
  sessionId: string
  displayName?: string | null
  parentSessionId?: string | null
  waitingQuestionIds?: string[]
  questions: QuestionRecord[]
  approvals: ToolApprovalRecord[]
}

export interface TopicSubtree {
  sessionId: string
  root: SubtreeSession | null
  /** The newest descendants, then the older ones that are at work, wait for the user or failed. */
  sessions: SubtreeSession[]
  /** How many of `sessions` are the server's first page, where the next page begins. */
  listed: number
  total: number
  /** All descendants that are at work, wait for the user or failed. */
  activeTotal: number
  truncated: boolean
  requests: SubtreeRequests[]
}

export interface TopicSummary {
  agent?: string
  id: string
  displayName?: string | null
  lastMessageTime?: number
  messageCount?: number
  latestMessageSeq?: number
  busy?: boolean
  queueLength?: number
  runtime?: string
}

/**
 * A topic New topic can open instead of starting another: a Foxwarm-runtime Session that has
 * never had a message and has nothing on the way, so it is the same as a new one. (A cleared
 * Session keeps its sequence; an external-runtime one would hand the next message to that
 * runtime.) Hiding empty topics from the menu is the server's `empty=hide` filter.
 */
export const isReusableTopic = (topic: TopicSummary) =>
  topic.runtime !== 'acp' && topic.latestMessageSeq === 0 && !topic.busy && !(topic.queueLength ?? 0)

/** The newest reusable topic among the empty ones. */
export const reusableTopic = (topics: readonly TopicSummary[]): string | null => topics.find(isReusableTopic)?.id ?? null

/**
 * A background Session's card state. Failures come first, then anything that waits on the user,
 * then any activity. An idle Session is done when it has no Task or its Task completed; an idle
 * Session whose Task was cancelled or never completed has stopped. A wait too old to count
 * (`countsAsWaiting`) leaves the Session idle. The server counts the running
 * ones by the same rule (`SessionRuntimeState.InProgress`); mainHostDescendantActivity.e2e.mjs
 * compares the two.
 */
export function progressState(session: SubtreeSession): ProgressState {
  const runtime = session.runtimeState
  const state = getSessionRuntimeStateName(session)
  if (state === 'llm-failed' || runtime?.retry?.final) return 'failed'
  const waits = state === 'waiting' && countsAsWaiting(session)
  if ((session.questions?.open ?? 0) > 0 || runtime?.awaitingApproval || (waits && runtime?.waiting?.waitingFor === 'question')) return 'waiting'
  if (waits || (state !== 'idle' && state !== 'waiting') || session.busy || (runtime?.queueLength ?? session.queueLength ?? 0) > 0 || runtime?.processing || runtime?.compaction) return 'running'
  if (!session.task) return 'done'
  return session.task.status === 'completed' ? 'done' : 'stopped'
}

const ORDER: Record<ProgressState, number> = { waiting: 0, failed: 1, running: 2, stopped: 3, done: 4 }

/** Cards needing attention first, then running ones, then finished ones; newest first within each. */
export function orderProgressCards(sessions: readonly SubtreeSession[]): Array<{ session: SubtreeSession; state: ProgressState }> {
  return sessions
    .map(session => ({ session, state: progressState(session) }))
    .sort((a, b) => ORDER[a.state] - ORDER[b.state] || (b.session.lastMessageTime ?? 0) - (a.session.lastMessageTime ?? 0) || a.session.id.localeCompare(b.session.id))
}

/**
 * What the user has already seen of a topic's background work, kept in this browser: the time
 * of their latest message in the topic and the failed or stopped cards they opened (with the
 * card's last activity at that moment, so a later failure shows again).
 */
export interface CardMemory { since: number; opened: Record<string, number> }

export const SIMPLE_CARDS_STORAGE_KEY = 'foxwarm_simple_cards_v1'
const MAX_REMEMBERED_TOPICS = 50

function readCardStore(): Record<string, CardMemory> {
  try {
    const value = JSON.parse(localStorage.getItem(SIMPLE_CARDS_STORAGE_KEY) || '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

export function loadCardMemory(topicId: string): CardMemory {
  const raw = readCardStore()[topicId]
  const since = typeof raw?.since === 'number' ? raw.since : 0
  const opened = raw?.opened && typeof raw.opened === 'object' ? Object.fromEntries(Object.entries(raw.opened).filter(([, at]) => typeof at === 'number')) as Record<string, number> : {}
  return { since, opened }
}

export function storeCardMemory(topicId: string, memory: CardMemory) {
  try {
    const store = readCardStore()
    delete store[topicId]
    const entries = [...Object.entries(store), [topicId, memory] as const].slice(-MAX_REMEMBERED_TOPICS)
    localStorage.setItem(SIMPLE_CARDS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch { /* storage unavailable */ }
}

/**
 * Splits the cards into the strip and the collapsed finished list. Running and waiting work is
 * always shown. Done work is shown when it finished after the user's latest message. Failed or
 * stopped work is shown until the user opened that card once or wrote again after it ended.
 * The card whose view is open stays where it is.
 */
export function partitionProgressCards(sessions: readonly SubtreeSession[], memory: CardMemory, selectedId?: string | null) {
  const shown: Array<{ session: SubtreeSession; state: ProgressState }> = []
  const finished: Array<{ session: SubtreeSession; state: ProgressState }> = []
  for (const card of orderProgressCards(sessions)) {
    const { session, state } = card
    // Without any known user message everything is recent.
    const recent = memory.since === 0 || (session.lastMessageTime ?? 0) > memory.since
    const keep = state === 'running' || state === 'waiting' || session.id === selectedId
      || (state === 'done' && recent)
      || ((state === 'failed' || state === 'stopped') && recent && !(memory.opened[session.id] !== undefined && memory.opened[session.id] >= (session.lastMessageTime ?? 0)))
    ;(keep ? shown : finished).push(card)
  }
  return { shown, finished }
}

export function parseTopicSubtree(value: unknown): TopicSubtree {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const rows = (value: unknown) => Array.isArray(value) ? value.filter((row): row is SubtreeSession => !!row && typeof row === 'object' && typeof (row as SubtreeSession).id === 'string') : []
  const sessions = rows(raw.sessions), listed = new Set(sessions.map(session => session.id))
  const requests = Array.isArray(raw.requests) ? raw.requests.filter((group): group is SubtreeRequests => !!group && typeof group === 'object' && typeof (group as SubtreeRequests).sessionId === 'string').map(group => ({
    ...group,
    questions: Array.isArray(group.questions) ? group.questions : [],
    approvals: Array.isArray(group.approvals) ? group.approvals : [],
  })) : []
  return {
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    root: raw.root && typeof raw.root === 'object' ? raw.root as SubtreeSession : null,
    sessions: [...sessions, ...rows(raw.active).filter(session => !listed.has(session.id))],
    listed: sessions.length,
    total: typeof raw.total === 'number' ? raw.total : sessions.length,
    activeTotal: typeof raw.activeTotal === 'number' ? raw.activeTotal : 0,
    truncated: raw.truncated === true,
    requests,
  }
}

/**
 * The Sessions whose list notices concern a subtree, one ID per line. The descendants are sorted:
 * their order follows their activity, and only membership changes the key.
 */
export function subtreeWatchKey(sessionId: string | null, subtree: Pick<TopicSubtree, 'sessionId' | 'sessions'> | null): string {
  if (!sessionId) return ''
  return [sessionId, ...(subtree?.sessionId === sessionId ? subtree.sessions.map(session => session.id).sort() : [])].join('\n')
}

/** A Session's subtree: its newest descendants and every active one, or with `offset` the page after that many. */
export async function fetchTopicSubtree(sessionId: string, signal?: AbortSignal, offset = 0): Promise<TopicSubtree> {
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/subtree${offset > 0 ? `?offset=${offset}` : ''}`, { signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return parseTopicSubtree(await response.json())
}

/**
 * Topics, most recent first. `hide` leaves out empty topics (no messages, not busy, nothing
 * queued) before the limit applies, keeping `current`; `only` returns just the empty ones.
 */
export type TopicFilter = { empty: 'hide'; current?: string | null } | { empty: 'only' }

export async function fetchTopics(limit = 20, signal?: AbortSignal, filter?: TopicFilter): Promise<TopicSummary[]> {
  const query = new URLSearchParams({ limit: String(limit) })
  if (filter) query.set('empty', filter.empty)
  if (filter?.empty === 'hide' && filter.current) query.set('current', filter.current)
  const response = await fetch(`${API_BASE_PATH}/session-list/topics?${query}`, { signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json().catch(() => ({}))
  return Array.isArray(data?.sessions) ? data.sessions.filter((row: unknown): row is TopicSummary => !!row && typeof (row as TopicSummary).id === 'string') : []
}

/** A new topic: a new top-level Session of the default Agent. */
export async function createTopic(): Promise<string> {
  const response = await fetch(`${API_BASE_PATH}/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: workAgents()[0] }) })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || typeof data?.sessionId !== 'string') throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
  return data.sessionId
}

export const SIMPLE_TOPIC_STORAGE_KEY = personalKey('foxwarm_simple_topic_v1')

export function loadStoredTopic(): string | null {
  try { return localStorage.getItem(SIMPLE_TOPIC_STORAGE_KEY) } catch { return null }
}

export function storeTopic(sessionId: string) {
  try { localStorage.setItem(SIMPLE_TOPIC_STORAGE_KEY, sessionId) } catch { /* storage unavailable */ }
}

/** The topic to open: the remembered one while it is still a topic, otherwise the newest. */
export function chooseTopic(topics: readonly TopicSummary[], remembered: string | null): string | null {
  if (remembered && topics.some(topic => topic.id === remembered)) return remembered
  return topics[0]?.id ?? null
}

export type TopicDayGroup = 'today' | 'yesterday' | 'earlier'

/**
 * The sidebar's topics by the local calendar day of their last activity: today, yesterday and
 * earlier, each kept in the given (newest first) order. The open topic counts as today's while
 * it has no activity yet.
 */
export function groupTopics<T extends { id: string; lastMessageTime?: number }>(topics: readonly T[], now = Date.now(), openTopicId: string | null = null): Array<{ group: TopicDayGroup; topics: T[] }> {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const today = start.getTime()
  start.setDate(start.getDate() - 1)
  const yesterday = start.getTime()
  const groups: Record<TopicDayGroup, T[]> = { today: [], yesterday: [], earlier: [] }
  for (const topic of topics) {
    const at = topic.lastMessageTime ?? (topic.id === openTopicId ? now : 0)
    groups[at >= today ? 'today' : at >= yesterday ? 'yesterday' : 'earlier'].push(topic)
  }
  return (['today', 'yesterday', 'earlier'] as const).filter(group => groups[group].length).map(group => ({ group, topics: groups[group] }))
}
