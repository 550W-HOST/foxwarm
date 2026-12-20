import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import { webUiRealtime } from './realtime'
import { fetchTopics, progressState, type SubtreeSession } from './simpleTopic'

/**
 * Simple mode's view of the other topics: which are working, which wait for the user and which
 * have something new since the user last looked. "Seen" is kept in this browser, per topic, as
 * the topic's latest message sequence number while the user had it open, so a reply that arrived
 * while the page was closed, or while another topic was open, still counts as new. Unlike the
 * topic's last activity time, which only input moves, the sequence number moves with every
 * reply. A topic first met here counts as seen up to that moment. Tabs share the stored record,
 * which only `nextSeen` advances and bounds.
 */
export type TopicMark = 'running' | 'waiting' | 'new'

export interface TopicActivityRow extends SubtreeSession {
  /** Busy descendants: background work still running under the topic. */
  backgroundBusy?: number
  /** Descendants with an open question or pending approval. */
  backgroundWaiting?: number
  latestMessageSeq?: number
}

export const SIMPLE_SEEN_STORAGE_KEY = 'foxwarm_simple_seen_seq_v1'
const MAX_SEEN = 100
const REFRESH_DELAY_MS = 400
const POLL_MS = 15_000
/** The sidebar lists the newest topics the server returns at most; older ones are found by Search. */
export const SIDEBAR_TOPIC_LIMIT = 50

/** The stored record, or null where this browser keeps no storage. */
export function loadSeen(): Record<string, number> | null {
  try {
    const value = JSON.parse(localStorage.getItem(SIMPLE_SEEN_STORAGE_KEY) || '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([, at]) => typeof at === 'number')) as Record<string, number>
  } catch { return null }
}

function storeSeen(seen: Record<string, number>) {
  try { localStorage.setItem(SIMPLE_SEEN_STORAGE_KEY, JSON.stringify(seen)) } catch { /* storage unavailable */ }
}

function sameSeen(a: Record<string, number>, b: Record<string, number>) {
  const ids = Object.keys(a)
  return ids.length === Object.keys(b).length && ids.every(id => a[id] === b[id])
}

/**
 * The one seen record, kept by this tab and written to storage, after a read. It starts from the
 * stored record, which tabs share, and takes this tab's further positions for the topics still in
 * it. The open topic, while the page is visible, is then seen up to its latest message, and a
 * topic met for the first time up to its current one. A topic whose position moved goes last;
 * past MAX_SEEN the first ones go, never a topic just read. Returns `stored` itself when nothing
 * changed, so nothing is written.
 */
export function nextSeen(stored: Record<string, number>, memory: Record<string, number>, topics: readonly TopicActivityRow[], openTopicId: string | null, visible: boolean): Record<string, number> {
  let next = stored
  const move = (id: string, seq: number) => {
    if (next === stored) next = { ...stored }
    delete next[id]
    next[id] = seq
  }
  for (const [id, seq] of Object.entries(memory)) if (stored[id] !== undefined && seq > stored[id]) move(id, seq)
  for (const topic of topics) {
    const last = topic.latestMessageSeq ?? 0
    const current = next[topic.id]
    if (current === undefined || (topic.id === openTopicId && visible && last > current)) move(topic.id, last)
  }
  const ids = Object.keys(next)
  if (ids.length > MAX_SEEN) {
    const listed = new Set(topics.map(topic => topic.id))
    let excess = ids.length - MAX_SEEN
    if (next === stored) next = { ...stored }
    for (const id of ids) {
      if (excess === 0) break
      if (listed.has(id)) continue
      delete next[id]
      excess--
    }
  }
  return next
}

/**
 * A topic's mark: waiting for the user first (itself or its background work), then working, then
 * new. A topic whose request failed has no reply to show, so it gets no mark.
 */
export function topicMark(topic: TopicActivityRow, seenSeq: number | undefined): TopicMark | null {
  const state = progressState(topic)
  if (state === 'waiting' || (topic.backgroundWaiting ?? 0) > 0) return 'waiting'
  if (state === 'failed') return null
  if (state === 'running' || (topic.backgroundBusy ?? 0) > 0) return 'running'
  if (seenSeq !== undefined && (topic.latestMessageSeq ?? 0) > seenSeq) return 'new'
  return null
}

/** Something to tell the user about another topic: it finished, or it waits for them. */
export interface TopicNotice { topicId: string; name: string | null; kind: 'done' | 'waiting'; at: number }

/** Changes worth a notice between two reads of the other topics. */
export function topicNotices(previous: ReadonlyMap<string, TopicMark | null>, marks: ReadonlyMap<string, TopicMark | null>, topics: readonly TopicActivityRow[], openTopicId: string | null, now = Date.now()): TopicNotice[] {
  const notices: TopicNotice[] = []
  for (const topic of topics) {
    if (topic.id === openTopicId || !previous.has(topic.id)) continue
    const before = previous.get(topic.id), after = marks.get(topic.id)
    if (before === 'running' && after === 'new') notices.push({ topicId: topic.id, name: topic.displayName ?? null, kind: 'done', at: now })
    else if (before !== 'waiting' && after === 'waiting') notices.push({ topicId: topic.id, name: topic.displayName ?? null, kind: 'waiting', at: now })
  }
  return notices
}

// The topics the menu lists: the same read, without empty topics other than the open one.
async function fetchTopicActivity(openTopicId: string | null, signal: AbortSignal): Promise<TopicActivityRow[]> {
  const topics = await fetchTopics(SIDEBAR_TOPIC_LIMIT, signal, { empty: 'hide', current: openTopicId }) as TopicActivityRow[]
  if (!topics.length) return topics
  const busy = await fetch(`${API_BASE_PATH}/session-list/descendant-activity`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: topics.map(topic => topic.id) }), signal,
  }).then(reply => reply.ok ? reply.json() : null).catch(() => null)
  const counts = new Map<string, { busy: number; waiting: number }>()
  for (const item of Array.isArray(busy?.results) ? busy.results : []) if (typeof item?.sessionId === 'string') counts.set(item.sessionId, { busy: Number(item.busy || 0), waiting: Number(item.waiting || 0) })
  return topics.map(topic => ({ ...topic, backgroundBusy: counts.get(topic.id)?.busy ?? 0, backgroundWaiting: counts.get(topic.id)?.waiting ?? 0 }))
}

/**
 * The marks of the topics, the number that need the user (new or waiting, other than the open
 * topic) and the latest notice. Reads on list notices for the topics, when the page becomes
 * visible and every so often while it is visible.
 */
export function useTopicActivity(openTopicId: string | null) {
  const [topics, setTopics] = useState<TopicActivityRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [seen, setSeen] = useState<Record<string, number>>(() => loadSeen() ?? {})
  const seenRef = useRef(seen)
  // The one path for the record: this tab keeps what `nextSeen` returns and writes it only when
  // it differs from what storage holds.
  const settleSeen = useCallback((topics: readonly TopicActivityRow[], openTopicId: string | null, visible: boolean) => {
    const stored = loadSeen()
    const next = nextSeen(stored ?? seenRef.current, seenRef.current, topics, openTopicId, visible)
    if (stored && next !== stored) storeSeen(next)
    if (sameSeen(next, seenRef.current)) return
    seenRef.current = next
    setSeen(next)
  }, [])
  const [notice, setNotice] = useState<TopicNotice | null>(null)
  const [nonce, setNonce] = useState(0)
  const timerRef = useRef<number | null>(null)
  const marksRef = useRef<Map<string, TopicMark | null> | null>(null)
  const reload = useCallback(() => {
    if (timerRef.current !== null) return
    timerRef.current = window.setTimeout(() => { timerRef.current = null; setNonce(value => value + 1) }, REFRESH_DELAY_MS)
  }, [])
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])

  useEffect(() => {
    const controller = new AbortController()
    fetchTopicActivity(openTopicId, controller.signal).then(rows => { setTopics(rows); setLoaded(true) }).catch(() => { /* Keep the last read. */ })
    return () => controller.abort()
  }, [nonce, openTopicId])

  const ids = topics.map(topic => topic.id).join('\n')
  useEffect(() => {
    const watched = ids ? ids.split('\n') : []
    if (!watched.length) return
    return webUiRealtime.subscribeSessionList(watched, {
      onMessage: message => { if (message.type === 'session-list-delta') reload() },
      onOpen: () => reload(),
    })
  }, [ids, reload])

  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') reload() }, POLL_MS)
    const visible = () => { if (document.visibilityState === 'visible') reload() }
    document.addEventListener('visibilitychange', visible)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [reload])

  // The open topic is seen while the page is visible; another tab's write is taken up as it comes.
  useEffect(() => { settleSeen(topics, openTopicId, document.visibilityState === 'visible') }, [topics, openTopicId, settleSeen])
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === SIMPLE_SEEN_STORAGE_KEY) settleSeen([], null, false) }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [settleSeen])

  const marks = useMemo(() => new Map(topics.map(topic => [topic.id, topic.id === openTopicId ? null : topicMark(topic, seen[topic.id])])), [topics, seen, openTopicId])
  useEffect(() => {
    const previous = marksRef.current
    marksRef.current = marks
    if (!previous) return
    const latest = topicNotices(previous, marks, topics, openTopicId).at(-1)
    if (latest) setNotice(latest)
  }, [marks, topics, openTopicId])

  const attention = [...marks.values()].filter(mark => mark === 'new' || mark === 'waiting').length
  const dismissNotice = useCallback(() => setNotice(null), [])
  const topicMarks = useMemo(() => Object.fromEntries([...marks].filter(([, mark]) => mark)) as Record<string, TopicMark>, [marks])
  return { topics, loaded, topicMarks, attention, notice, dismissNotice, reload }
}
