import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import { webUiRealtime } from './realtime'
import { progressState, type SubtreeSession } from './simpleTopic'

/**
 * Simple mode's view of the other topics: which are working, which wait for the user and which
 * have something new since the user last looked. "Seen" is kept in this browser, per topic, as
 * the topic's latest message sequence number while the user had it open, so a reply that arrived
 * while the page was closed, or while another topic was open, still counts as new. Unlike the
 * topic's last activity time, which only input moves, the sequence number moves with every
 * reply. A topic first met here counts as seen up to that moment. Tabs share the record: each
 * topic's position only moves forward.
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

export function loadSeen(): Record<string, number> {
  try {
    const value = JSON.parse(localStorage.getItem(SIMPLE_SEEN_STORAGE_KEY) || '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([, at]) => typeof at === 'number')) as Record<string, number>
  } catch { return {} }
}

function storeSeen(seen: Record<string, number>) {
  try { localStorage.setItem(SIMPLE_SEEN_STORAGE_KEY, JSON.stringify(Object.fromEntries(Object.entries(seen).slice(-MAX_SEEN)))) } catch { /* storage unavailable */ }
}

/** `base` with every position `other` has further on; `base` itself when `other` adds nothing. */
export function mergeSeen(base: Record<string, number>, other: Record<string, number>): Record<string, number> {
  let next = base
  for (const [id, seq] of Object.entries(other)) {
    if (base[id] !== undefined && base[id] >= seq) continue
    if (next === base) next = { ...base }
    next[id] = seq
  }
  return next
}

/** A topic's mark: waiting for the user first (itself or its background work), then working, then new. */
export function topicMark(topic: TopicActivityRow, seenSeq: number | undefined): TopicMark | null {
  const state = progressState(topic)
  if (state === 'waiting' || (topic.backgroundWaiting ?? 0) > 0) return 'waiting'
  if (state === 'running' || (topic.backgroundBusy ?? 0) > 0) return 'running'
  if (seenSeq !== undefined && (topic.latestMessageSeq ?? 0) > seenSeq) return 'new'
  return null
}

/**
 * The seen record after a read: the open topic is seen up to its latest message while the page is
 * visible, and a topic met for the first time is seen up to its latest message. Returns the same
 * object when nothing changed.
 */
export function updateSeen(seen: Record<string, number>, topics: readonly TopicActivityRow[], openTopicId: string | null, visible: boolean): Record<string, number> {
  let next = seen
  for (const topic of topics) {
    const last = topic.latestMessageSeq ?? 0
    const current = seen[topic.id]
    const open = topic.id === openTopicId && visible
    if (current === undefined || (open && last > current)) {
      if (next === seen) next = { ...seen }
      delete next[topic.id]
      next[topic.id] = open || current === undefined ? last : current
    }
  }
  return next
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

async function fetchTopicActivity(signal: AbortSignal): Promise<TopicActivityRow[]> {
  const response = await fetch(`${API_BASE_PATH}/session-list/topics?limit=20`, { signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json().catch(() => ({}))
  const topics: TopicActivityRow[] = Array.isArray(data?.sessions) ? data.sessions.filter((row: unknown): row is TopicActivityRow => !!row && typeof (row as TopicActivityRow).id === 'string') : []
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
  const [seen, setSeen] = useState<Record<string, number>>(loadSeen)
  const seenRef = useRef(seen)
  const adoptSeen = useCallback((next: Record<string, number>) => {
    if (next === seenRef.current) return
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
    fetchTopicActivity(controller.signal).then(setTopics).catch(() => { /* Keep the last read. */ })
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

  // The open topic is seen while the page is visible. Other tabs share the record: positions
  // only move forward, and storage is written only when this tab moves one.
  useEffect(() => {
    const stored = loadSeen()
    const next = updateSeen(mergeSeen(seenRef.current, stored), topics, openTopicId, document.visibilityState === 'visible')
    const merged = mergeSeen(stored, next)
    if (merged !== stored) storeSeen(merged)
    adoptSeen(next)
  }, [topics, openTopicId, adoptSeen])
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === SIMPLE_SEEN_STORAGE_KEY) adoptSeen(mergeSeen(seenRef.current, loadSeen())) }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [adoptSeen])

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
  return { topicMarks, attention, notice, dismissNotice }
}
