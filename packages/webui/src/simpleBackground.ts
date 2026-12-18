// Simple mode's sidebar Background work: what runs or waits under any listed topic, with Stop.
import { useEffect, useMemo, useState } from 'react'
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
export function backgroundItems(subtree: TopicSubtree | null | undefined, topicId: string, topicName: string | null): BackgroundItem[] {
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

/**
 * The running and waiting background work of the listed topics. The open topic's subtree is the
 * one the page already reads; another topic's is read only while its descendant activity reports
 * busy or waiting work, so a quiet installation makes no extra requests. Those reads follow the
 * topic activity reads (list-stream notices, visibility, the 15-second poll), and a list-stream
 * notice for a listed piece of work reads its topic again, so work that ends leaves at once.
 */
export function useBackgroundWork(topics: readonly TopicActivityRow[], openTopicId: string | null, openSubtree: TopicSubtree | null) {
  const [others, setOthers] = useState<Record<string, TopicSubtree>>({})
  const [nonce, setNonce] = useState(0)
  const active = topics.filter(topic => topic.id !== openTopicId && ((topic.backgroundBusy ?? 0) + (topic.backgroundWaiting ?? 0)) > 0)
  const key = active.map(topic => `${topic.id}:${topic.backgroundBusy}:${topic.backgroundWaiting}:${topic.latestMessageSeq ?? 0}`).join('\n')
  useEffect(() => {
    const controller = new AbortController()
    const ids = key ? key.split('\n').map(entry => entry.slice(0, entry.indexOf(':'))) : []
    Promise.all(ids.map(id => fetchTopicSubtree(id, controller.signal).then(subtree => [id, subtree] as const).catch(() => null)))
      .then(results => { if (!controller.signal.aborted) setOthers(Object.fromEntries(results.filter(result => !!result))) })
    return () => controller.abort()
  }, [key, nonce])
  const items = useMemo(() => {
    const names = new Map(topics.map(topic => [topic.id, topic.displayName ?? null]))
    return orderBackgroundItems([
      ...(openTopicId ? backgroundItems(openSubtree, openTopicId, openSubtree?.root?.displayName ?? names.get(openTopicId) ?? null) : []),
      ...Object.entries(others).filter(([id]) => id !== openTopicId).flatMap(([id, subtree]) => backgroundItems(subtree, id, names.get(id) ?? null)),
    ])
  }, [others, openSubtree, openTopicId, topics])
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
  return items
}

/** Stops the work's current turn; its Task tells the topic it was stopped. */
export async function stopBackgroundWork(sessionId: string) {
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
}
