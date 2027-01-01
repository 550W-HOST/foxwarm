// The phone's Session panel is a layer of the browser's history, as is a Task or file opened in it,
// so the system's Back closes one at a time, and Back from a child Session finds the panel open.
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import type { NodeFileRef } from './nodeFiles'

const STATE = 'foxwarmPanel'
const CHANGE_EVENT = 'foxwarm-phone-panel-change'

export interface PhonePanelLayer { session: string; task?: string; file?: NodeFileRef }

const subscribe = (notify: () => void) => {
  window.addEventListener('popstate', notify)
  window.addEventListener('hashchange', notify)
  window.addEventListener(CHANGE_EVENT, notify)
  return () => {
    window.removeEventListener('popstate', notify)
    window.removeEventListener('hashchange', notify)
    window.removeEventListener(CHANGE_EVENT, notify)
  }
}
const read = (): string => JSON.stringify(window.history.state?.[STATE] ?? null)

/** The panel of `sessionId` as the current history entry has it; null while it is closed. */
export function usePhoneSessionPanel(sessionId: string, enabled: boolean) {
  const state = useSyncExternalStore(subscribe, read, () => 'null')
  const layer = useMemo<PhonePanelLayer | null>(() => {
    const value = enabled ? JSON.parse(state) as PhonePanelLayer | null : null
    return value?.session === sessionId ? value : null
  }, [enabled, sessionId, state])
  const open = useCallback((inside: Omit<PhonePanelLayer, 'session'> = {}) => {
    window.history.pushState({ ...window.history.state, [STATE]: { session: sessionId, ...inside } }, '')
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }, [sessionId])
  // One step back per layer, however often its button is pressed before the browser has gone there.
  const leaving = useRef('')
  const close = useCallback(() => {
    const now = read()
    if (now === 'null' || leaving.current === now) return
    leaving.current = now
    window.addEventListener('popstate', () => { leaving.current = '' }, { once: true })
    window.history.back()
  }, [])
  return { layer, open, close }
}
