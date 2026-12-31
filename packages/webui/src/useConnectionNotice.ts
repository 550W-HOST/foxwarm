import { useEffect, useState } from 'react'

/** How long opening a Chat may take to connect before it says so. */
export const CONNECTION_NOTICE_DELAY_MS = 1000

/**
 * Whether a Chat shows its connection banner: at once when the connection is lost or refused, and
 * for a first connection only when it is slow. Once shown, it stays through further attempts
 * until connected.
 */
export function useConnectionNotice(state: 'connected' | 'connecting' | 'disconnected' | 'reconnecting', unavailable: boolean): boolean {
  const [shown, setShown] = useState(false)
  const failed = state === 'disconnected' || state === 'reconnecting' || unavailable
  useEffect(() => {
    if (state === 'connected' || failed) { setShown(state !== 'connected'); return }
    const timer = window.setTimeout(() => setShown(true), CONNECTION_NOTICE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [state, failed])
  return state !== 'connected' && (failed || shown)
}
