import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { webUiRealtime } from './realtime'
import { fetchTopicSubtree, type TopicSubtree } from './simpleTopic'

// Coalesces list notices into one read; a background poll covers anything without a notice.
const REFRESH_DELAY_MS = 400
const POLL_MS = 15_000

/**
 * A Session's subtree: its descendants and the open requests of the whole subtree, for simple
 * mode's progress cards and dock and for the Session panel. It reads again when the realtime list
 * stream reports a change to the Session or any listed descendant, or any catalog change (a new
 * child), and every so often while the page is visible.
 */
export function useSessionSubtree(sessionId: string | null): { subtree: TopicSubtree | null; reload: () => void } {
  const [subtree, setSubtree] = useState<TopicSubtree | null>(null)
  const [nonce, setNonce] = useState(0)
  const timerRef = useRef<number | null>(null)
  const reload = useCallback(() => {
    if (timerRef.current !== null) return
    timerRef.current = window.setTimeout(() => { timerRef.current = null; setNonce(value => value + 1) }, REFRESH_DELAY_MS)
  }, [])
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])

  useEffect(() => {
    setSubtree(current => current?.sessionId === sessionId ? current : null)
    if (!sessionId) return
    const controller = new AbortController()
    fetchTopicSubtree(sessionId, controller.signal)
      .then(next => { if (!controller.signal.aborted) setSubtree(next) })
      .catch(error => { if (!controller.signal.aborted) console.warn('Failed to load background work', error) })
    return () => controller.abort()
  }, [sessionId, nonce])

  const watched = useMemo(() => sessionId ? [sessionId, ...(subtree?.sessions.map(session => session.id) ?? [])] : [], [sessionId, subtree])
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
    if (!sessionId) return
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') reload() }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [sessionId, reload])

  return { subtree: subtree?.sessionId === sessionId ? subtree : null, reload }
}
