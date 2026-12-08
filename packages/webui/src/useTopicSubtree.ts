import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { webUiRealtime } from './realtime'
import { fetchTopicSubtree, type TopicSubtree } from './simpleTopic'

// Coalesces list notices into one read; a background poll covers anything without a notice.
const REFRESH_DELAY_MS = 400
const POLL_MS = 15_000

/**
 * The current topic's subtree (progress cards and the dock's other requests). It reads again
 * when the realtime list stream reports a change to the topic or any listed descendant, or any
 * catalog change (a new child), and every so often while the page is visible.
 */
export function useTopicSubtree(topicId: string | null): { subtree: TopicSubtree | null; reload: () => void } {
  const [subtree, setSubtree] = useState<TopicSubtree | null>(null)
  const [nonce, setNonce] = useState(0)
  const timerRef = useRef<number | null>(null)
  const reload = useCallback(() => {
    if (timerRef.current !== null) return
    timerRef.current = window.setTimeout(() => { timerRef.current = null; setNonce(value => value + 1) }, REFRESH_DELAY_MS)
  }, [])
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])

  useEffect(() => {
    setSubtree(current => current?.sessionId === topicId ? current : null)
    if (!topicId) return
    const controller = new AbortController()
    fetchTopicSubtree(topicId, controller.signal)
      .then(next => { if (!controller.signal.aborted) setSubtree(next) })
      .catch(error => { if (!controller.signal.aborted) console.warn('Failed to load background work', error) })
    return () => controller.abort()
  }, [topicId, nonce])

  const watched = useMemo(() => topicId ? [topicId, ...(subtree?.sessions.map(session => session.id) ?? [])] : [], [topicId, subtree])
  const watchedKey = watched.join('\n')
  useEffect(() => {
    if (!watched.length) return
    return webUiRealtime.subscribeSessionList(watched, {
      onMessage: message => {
        if (message.type === 'session-list-delta' || message.type === 'sessions-updated') reload()
      },
      onOpen: () => reload(),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchedKey, reload])

  useEffect(() => {
    if (!topicId) return
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') reload() }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [topicId, reload])

  return { subtree: subtree?.sessionId === topicId ? subtree : null, reload }
}
