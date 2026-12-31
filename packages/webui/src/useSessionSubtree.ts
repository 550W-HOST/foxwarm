import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { coalescedRead, type CoalescedRead } from './coalescedRead'
import { webUiRealtime } from './realtime'
import { unsettled, useRequestSubmissions } from './requestSubmissions'
import { fetchTopicSubtree, subtreeWatchKey, type TopicSubtree } from './simpleTopic'

// Coalesces list notices into one read; a background poll covers anything without a notice.
const REFRESH_DELAY_MS = 400
const POLL_MS = 15_000

/**
 * A Session's subtree: its descendants and the open requests of the whole subtree, for simple
 * mode's progress cards and dock and for the Session panel. It reads again when the realtime list
 * stream reports a change to the Session or any listed descendant, and every so often while the
 * page is visible, which also finds new children. Only one read is in flight at a time; another
 * Session aborts it at once. With `memory` it starts from the subtree there,
 * and keeps the latest one in it. Requests this page has already answered or decided are left out.
 */
export function useSessionSubtree(sessionId: string | null, memory?: { subtree?: TopicSubtree }): { subtree: TopicSubtree | null; reload: () => void } {
  const [subtree, setSubtree] = useState<TopicSubtree | null>(memory?.subtree ?? null)
  useEffect(() => { if (memory && subtree?.sessionId === sessionId) memory.subtree = subtree! }, [memory, sessionId, subtree])
  const readerRef = useRef<CoalescedRead | null>(null)
  const reload = useCallback(() => readerRef.current?.request(), [])

  useEffect(() => {
    setSubtree(current => current?.sessionId === sessionId ? current : null)
    if (!sessionId) return
    const reader = readerRef.current = coalescedRead(signal => fetchTopicSubtree(sessionId, signal), setSubtree,
      error => console.warn('Failed to load background work', error), REFRESH_DELAY_MS)
    reader.start()
    return () => { reader.stop(); readerRef.current = null }
  }, [sessionId])

  const watchedKey = subtreeWatchKey(sessionId, subtree)
  useEffect(() => {
    if (!watchedKey) return
    return webUiRealtime.subscribeSessionList(watchedKey.split('\n'), {
      onMessage: message => {
        if (message.type === 'session-list-delta') reload()
      },
      onOpen: () => reload(),
    })
  }, [watchedKey, reload])

  useEffect(() => {
    if (!sessionId) return
    // A read already in flight also finds what the poll would.
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible' && !readerRef.current?.busy()) reload() }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [sessionId, reload])

  const submissions = useRequestSubmissions()
  const shown = useMemo(() => subtree && {
    ...subtree,
    requests: subtree.requests.map(group => ({ ...group, questions: unsettled(group.sessionId, group.questions, submissions), approvals: unsettled(group.sessionId, group.approvals, submissions) })),
  }, [subtree, submissions])
  return { subtree: shown?.sessionId === sessionId ? shown : null, reload }
}
