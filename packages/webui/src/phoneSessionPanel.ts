// The phone's Session panel is a layer of the browser's history, as is a Task or file opened in it,
// so the system's Back closes one at a time, and Back from a child Session finds the panel open.
// What opens over a file shown in it, such as the viewer's More actions, is one more layer each.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { NodeFileRef } from './nodeFiles'

const STATE = 'foxwarmPanel'
/** The IDs of the layers open over the panel's file, lowest first. */
const OVER_STATE = 'foxwarmPanelOver'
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
const readOver = (): string[] => window.history.state?.[OVER_STATE] ?? []

const openOver = new Set<string>()
/** What this module goes back for, until the browser has gone there. */
let leaving: 'panel' | 'over' | null = null
const leave = (what: 'panel' | 'over', steps: number) => { leaving = what; window.history.go(-steps) }
/** Gives back the entries of layers that closed by other means than Back, or with the page. */
function settle() {
  const entries = readOver()
  let closed = 0
  while (closed < entries.length && !openOver.has(entries[entries.length - 1 - closed])) closed++
  if (closed && !leaving) leave('over', closed)
}
if (typeof window !== 'undefined') window.addEventListener('popstate', () => { leaving = null; setTimeout(settle) })

/** Set around the panel's file viewer: `file` for the viewer, which has its entry, `over` for what it opens. */
export const PhoneFileLayers = createContext<'file' | 'over' | null>(null)

/** Gives a mounted surface an entry of its own while it is `over` the panel's file; Back calls `onClose`. */
export function usePhoneLayer(onClose: () => void, sheet = false) {
  const where = useContext(PhoneFileLayers)
  const enabled = where === 'over' || sheet && where === 'file'
  const latest = useRef(onClose)
  latest.current = onClose
  useLayoutEffect(() => {
    if (!enabled) return
    const id = String(Math.random())
    let entered = false
    openOver.add(id)
    const enter = () => {
      const entries = readOver()
      // One that closes as this opens leaves its entry to it.
      const spare = entries.length > 0 && !openOver.has(entries[entries.length - 1])
      window.history[spare ? 'replaceState' : 'pushState']({ ...window.history.state, [OVER_STATE]: [...(spare ? entries.slice(0, -1) : entries), id] }, '')
      entered = true
    }
    if (!leaving) enter()
    const popped = () => { if (!entered) enter(); else if (!readOver().includes(id)) latest.current() }
    window.addEventListener('popstate', popped)
    return () => {
      window.removeEventListener('popstate', popped)
      openOver.delete(id)
      setTimeout(settle)
    }
  }, [enabled])
}

/**
 * Runs `open`, which leads away from the panel's file, once what is open over the file has closed and
 * given its entries back. Back then finds the file in one step, and never an entry without its layer.
 */
export function leavingPhoneFile(open: () => void) {
  const over = readOver().length
  if (!leaving && !over) { open(); return }
  window.addEventListener('popstate', () => leavingPhoneFile(open), { once: true })
  if (!leaving) leave('over', over)
}

/** Shows the conversation itself while its panel is open, in an entry marked `mark`: Back finds the panel again. */
export function coverPhonePanel(mark: string) {
  const { [STATE]: panel, [OVER_STATE]: _, ...state } = window.history.state ?? {}
  if (!panel) return
  window.history.pushState({ ...state, [mark]: true }, '')
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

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
  const close = useCallback(() => {
    if (read() === 'null' || leaving === 'panel') return
    if (leaving) window.addEventListener('popstate', () => close(), { once: true })
    else leave('panel', 1 + readOver().length)
  }, [])
  // A reload leaves the entries of layers that are gone.
  useEffect(() => { if (enabled) settle() }, [enabled])
  return { layer, open, close }
}
