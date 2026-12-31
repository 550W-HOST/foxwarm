// Simple mode's sidebar Background work: what runs or waits under any listed topic, with Stop.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { coalescedRead, type CoalescedRead } from './coalescedRead'
import { API_BASE_PATH } from './config'
import { webUiRealtime } from './realtime'
import { fetchTopicSubtree, progressState, type SubtreeSession, type TopicSubtree } from './simpleTopic'
import type { TopicActivityRow } from './topicActivity'

export interface BackgroundItem {
  session: SubtreeSession
  state: 'running' | 'waiting'
  topicId: string
  topicName: string | null
}

/** The running and waiting descendants of one topic's subtree. */
export function backgroundItems(subtree: { sessions: readonly SubtreeSession[] } | null | undefined, topicId: string, topicName: string | null): BackgroundItem[] {
  const items: BackgroundItem[] = []
  for (const session of subtree?.sessions ?? []) {
    const state = progressState(session)
    if (state === 'running' || state === 'waiting') items.push({ session, state, topicId, topicName })
  }
  return items
}

/** Work waiting for the user first, then the longest-running. */
export function orderBackgroundItems(items: readonly BackgroundItem[]): BackgroundItem[] {
  const started = (item: BackgroundItem) => item.session.busyStartedAt ?? item.session.lastMessageTime ?? 0
  return [...items].sort((a, b) => (a.state === 'waiting' ? 0 : 1) - (b.state === 'waiting' ? 0 : 1) || started(a) - started(b))
}

/** Whether the listed descendants account for all the busy and waiting work the topic's activity counts. */
export function workMissing(sessions: readonly SubtreeSession[], busy: number, waiting: number): boolean {
  const found = { busy: 0, waiting: 0 }
  for (const session of sessions) {
    if (session.busy) found.busy++
    if (progressState(session) === 'waiting') found.waiting++
  }
  return found.busy < busy || found.waiting < waiting
}

/** Subtree pages read at most for one topic's background work (the first and four more). */
export const WORK_PAGES = 5

/**
 * A topic's descendants as far as its background work goes: the first subtree page (given or
 * read), then, while the activity counts work that isn't listed yet, the next pages, up to
 * `WORK_PAGES` in all.
 */
export async function readTopicWork(topicId: string, busy: number, waiting: number, signal?: AbortSignal, first?: TopicSubtree): Promise<SubtreeSession[]> {
  let page = first ?? await fetchTopicSubtree(topicId, signal)
  const sessions = [...page.sessions]
  for (let pages = 1; pages < WORK_PAGES && sessions.length < page.total && workMissing(sessions, busy, waiting); pages++) {
    page = await fetchTopicSubtree(topicId, signal, sessions.length)
    if (!page.sessions.length) break
    sessions.push(...page.sessions)
  }
  return sessions
}

/**
 * Reads other topics' work one topic after another, each result applied as it arrives, so this
 * reader has one subtree request in flight and a failed topic keeps what it had without holding
 * up the rest. `first` is read before the others: the topic the page has just left.
 */
export function topicWorkReader(topics: () => readonly TopicActivityRow[], apply: (topicId: string, sessions: SubtreeSession[]) => void, first: string | null) {
  return coalescedRead(async signal => {
    const rows = [...topics()].sort((a, b) => Number(b.id === first) - Number(a.id === first))
    for (const topic of rows) {
      if (signal.aborted) return
      try {
        const sessions = await readTopicWork(topic.id, topic.backgroundBusy ?? 0, topic.backgroundWaiting ?? 0, signal)
        if (!signal.aborted) apply(topic.id, sessions)
      } catch { /* A failed read keeps what the last one found. */ }
    }
  }, () => {}, () => {}, 0)
}

/** Fired after a Stop, so the page reads the work's state again at once. */
export const WORK_CHANGED_EVENT = 'foxwarm:simple-work-changed'

/**
 * The running and waiting background work of the listed topics. The open topic's subtree is the
 * one the page already reads; another topic's is read only while its descendant activity reports
 * busy or waiting work, so a quiet installation makes no extra requests. Those reads follow the
 * topic activity reads (list-stream notices, visibility, the 15-second poll), and a list-stream
 * notice for a listed piece of work reads its topic again, so work that ends leaves at once. A
 * topic whose read failed, or whose counted work isn't listed yet, is read again on every
 * activity read; work beyond a subtree's first page is found through the later pages.
 */
export function useBackgroundWork(topics: readonly TopicActivityRow[], openTopicId: string | null, openSubtree: TopicSubtree | null) {
  const [others, setOthers] = useState<Record<string, SubtreeSession[]>>({})
  const [openMore, setOpenMore] = useState<{ subtree: TopicSubtree; sessions: SubtreeSession[] } | null>(null)
  const [nonce, setNonce] = useState(0)
  const counts = (topic: TopicActivityRow | undefined) => [topic?.backgroundBusy ?? 0, topic?.backgroundWaiting ?? 0] as const
  const active = topics.filter(topic => topic.id !== openTopicId && ((topic.backgroundBusy ?? 0) + (topic.backgroundWaiting ?? 0)) > 0)
  const key = active.map(topic => `${topic.id}:${topic.backgroundBusy}:${topic.backgroundWaiting}:${topic.latestMessageSeq ?? 0}`).join('\n')
  const unresolved = active.some(topic => !others[topic.id] || workMissing(others[topic.id], ...counts(topic)))
  // While a read is unresolved, every activity read (a new `topics`) tries again.
  const retry = unresolved ? topics : null
  // One other topic is read at a time; what changes meanwhile is read once after the round.
  // Another open topic changes which ones are "other": the stale round is aborted.
  const activeRef = useRef(active)
  activeRef.current = active
  const readerRef = useRef<CoalescedRead | null>(null)
  const openRef = useRef(openTopicId)
  useEffect(() => {
    const left = openRef.current === openTopicId ? null : openRef.current
    openRef.current = openTopicId
    const reader = readerRef.current = topicWorkReader(() => activeRef.current, (topicId, sessions) => {
      const listed = new Set(activeRef.current.map(topic => topic.id))
      setOthers(previous => Object.fromEntries(Object.entries({ ...previous, [topicId]: sessions }).filter(([id]) => listed.has(id))))
    }, left)
    reader.request()
    return () => { reader.stop(); readerRef.current = null }
  }, [openTopicId])
  useEffect(() => { readerRef.current?.request() }, [key, nonce, retry])
  // The open topic's work beyond the page the page reads.
  const [openBusy, openWaiting] = counts(topics.find(topic => topic.id === openTopicId))
  const openShort = !!openSubtree && openSubtree.sessions.length < openSubtree.total && workMissing(openSubtree.sessions, openBusy, openWaiting)
  useEffect(() => {
    if (!openShort || !openTopicId || !openSubtree) { setOpenMore(null); return }
    const controller = new AbortController()
    readTopicWork(openTopicId, openBusy, openWaiting, controller.signal, openSubtree)
      .then(sessions => { if (!controller.signal.aborted) setOpenMore({ subtree: openSubtree, sessions: sessions.slice(openSubtree.sessions.length) }) })
      .catch(() => {})
    return () => controller.abort()
  }, [openShort, openTopicId, openSubtree, openBusy, openWaiting])
  const items = useMemo(() => {
    const names = new Map(topics.map(topic => [topic.id, topic.displayName ?? null]))
    const openSessions = openSubtree ? [...openSubtree.sessions, ...(openMore?.subtree.sessionId === openSubtree.sessionId ? openMore.sessions : [])] : []
    const seen = new Set<string>()
    return orderBackgroundItems([
      ...(openTopicId ? backgroundItems({ sessions: openSessions }, openTopicId, openSubtree?.root?.displayName ?? names.get(openTopicId) ?? null) : []),
      ...Object.entries(others).filter(([id]) => id !== openTopicId).flatMap(([id, sessions]) => backgroundItems({ sessions }, id, names.get(id) ?? null)),
    ].filter(item => !seen.has(item.session.id) && !!seen.add(item.session.id)))
  }, [others, openSubtree, openMore, openTopicId, topics])
  const watched = items.filter(item => item.topicId !== openTopicId).map(item => item.session.id).join('\n')
  useEffect(() => {
    if (!watched) return
    let timer: number | null = null
    const unsubscribe = webUiRealtime.subscribeSessionList(watched.split('\n'), {
      onMessage: message => {
        if (message.type !== 'session-list-delta' || timer !== null) return
        timer = window.setTimeout(() => { timer = null; setNonce(value => value + 1) }, 400)
      },
    })
    return () => { if (timer !== null) window.clearTimeout(timer); unsubscribe() }
  }, [watched])
  useEffect(() => {
    const changed = () => setNonce(value => value + 1)
    window.addEventListener(WORK_CHANGED_EVENT, changed)
    return () => window.removeEventListener(WORK_CHANGED_EVENT, changed)
  }, [])
  // A settled Stop is forgotten once its work leaves the list.
  const listed = items.map(item => item.session.id).join('\n')
  useEffect(() => { forgetSettledStops(new Set(listed ? listed.split('\n') : [])) }, [listed])
  return items
}

// One Stop per piece of work, shared by its sidebar row and its view. A request in flight, or
// one that stopped the turn, reads Stopping… until that turn is over; a receipt that stopped
// nothing (the work had already gone idle) is forgotten at once and the state read again.
interface StopRecord { turn: number | null; pending: boolean; failed: boolean }
const stops = new Map<string, StopRecord>()
const stopListeners = new Set<() => void>()
let stopVersion = 0
const stopsChanged = () => { stopVersion++; for (const listener of stopListeners) listener() }
const subscribeStops = (listener: () => void) => { stopListeners.add(listener); return () => { stopListeners.delete(listener) } }

function forgetSettledStops(listed: ReadonlySet<string>) {
  let changed = false
  for (const [id, record] of stops) if (!record.pending && !listed.has(id)) { stops.delete(id); changed = true }
  if (changed) stopsChanged()
}

/** Work can be stopped while it runs, including a step waiting for an approval; work only waiting for an answer can't. */
export const canStop = (session: Pick<SubtreeSession, 'busy'>) => session.busy === true

/** What a piece of work's Stop shows for its current turn (`busyStartedAt`). */
export function stopState(sessionId: string, turn: number | null | undefined): { stopping: boolean; failed: boolean } {
  const record = stops.get(sessionId)
  if (!record || record.turn !== (turn ?? null)) return { stopping: false, failed: false }
  return { stopping: !record.failed, failed: record.failed }
}

/** Stops the work's current turn; its Task tells the topic it was stopped. */
export async function stopWork(sessionId: string, turn: number | null | undefined): Promise<void> {
  const current = turn ?? null
  stops.set(sessionId, { turn: current, pending: true, failed: false })
  stopsChanged()
  try {
    const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const receipt = await response.json().catch(() => null) as { stoppedCurrent?: unknown } | null
    if (receipt?.stoppedCurrent === false) stops.delete(sessionId)
    else stops.set(sessionId, { turn: current, pending: false, failed: false })
  }
  catch { stops.set(sessionId, { turn: current, pending: false, failed: true }) }
  stopsChanged()
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(WORK_CHANGED_EVENT))
}

/** A piece of work's Stop for the sidebar row and the view: offered only while it can be stopped. */
export function useWorkStop(session: Pick<SubtreeSession, 'id' | 'busy' | 'busyStartedAt'> | null) {
  useSyncExternalStore(subscribeStops, () => stopVersion)
  const id = session?.id ?? null
  const turn = session?.busyStartedAt ?? null
  const available = !!session && canStop(session)
  const state = id ? stopState(id, turn) : { stopping: false, failed: false }
  // A settled Stop of a turn that is over, or of an earlier one, goes.
  useEffect(() => {
    const record = id ? stops.get(id) : undefined
    if (id && record && !record.pending && (!available || record.turn !== turn)) { stops.delete(id); stopsChanged() }
  }, [id, available, turn])
  const stop = useCallback(() => { if (id) void stopWork(id, turn) }, [id, turn])
  return { available, stopping: available && state.stopping, failed: available && state.failed, stop }
}
