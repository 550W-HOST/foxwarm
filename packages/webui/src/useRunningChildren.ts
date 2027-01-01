import { useEffect, useState } from 'react'
import { coalescedRead } from './coalescedRead'
import { API_BASE_PATH } from './config'
import { isMember } from './memberAccess'
import { webUiRealtime } from './realtime'

/**
 * How many Sessions below this one are at work, for a Chat without a Session list beside it (a
 * popup or an embedded Chat); the workbench has the number with its list. It is read again on the
 * list stream's notices, which any Session's change sends, and when the page becomes visible.
 */
export function useRunningChildren(sessionId: string | null): number {
  const [count, setCount] = useState<{ sessionId: string; running: number } | null>(null)
  useEffect(() => {
    if (!sessionId || isMember()) return
    const reader = coalescedRead(async signal => {
      const response = await fetch(`${API_BASE_PATH}/session-list/descendant-activity`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [sessionId] }), signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return Number((await response.json()).results?.[0]?.running || 0)
    }, running => setCount({ sessionId, running }), error => console.warn('Failed to count running child sessions', error), 400)
    reader.start()
    const visible = () => { if (document.visibilityState === 'visible') reader.request() }
    document.addEventListener('visibilitychange', visible)
    const unsubscribe = webUiRealtime.subscribeSessionList([sessionId], {
      onMessage: message => { if (message.type === 'session-list-delta' || message.type === 'session-list-invalidated') reader.request() },
      onOpen: () => reader.request(),
    })
    return () => { reader.stop(); unsubscribe(); document.removeEventListener('visibilitychange', visible) }
  }, [sessionId])
  return count?.sessionId === sessionId ? count!.running : 0
}
