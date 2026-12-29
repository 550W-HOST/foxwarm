// The optional Session panel inside a Session's Chat tab. Whether it is open beside the
// conversation, its width and its collapsed sections are one browser-local preference for every Chat.
import { useCallback, useSyncExternalStore } from 'react'
import { orderProgressCards, type ProgressState, type SubtreeSession } from './simpleTopic'

export const SESSION_PANEL_STORAGE_KEY = 'foxwarm_session_panel_v1'
const CHANGE_EVENT = 'foxwarm-session-panel-change'

export const SESSION_PANEL_DEFAULT_WIDTH = 340
export const SESSION_PANEL_MIN_WIDTH = 280
export const SESSION_PANEL_MAX_WIDTH = 480
/** The width a docked panel leaves the conversation; its own width gives way first. */
export const SESSION_PANEL_MIN_CONVERSATION_WIDTH = 640
/** The strip of the conversation a floating panel leaves uncovered. */
export const SESSION_PANEL_PEEK = 48

export type SessionPanelSection = 'requests' | 'brief' | 'children' | 'tasks' | 'files' | 'previews'
const SECTIONS: readonly SessionPanelSection[] = ['requests', 'brief', 'children', 'tasks', 'files', 'previews']
/** Collapsed until the user expands it: most Sessions serve no pages. */
const CLOSED_AT_FIRST: SessionPanelSection = 'previews'

export interface SessionPanelPreference {
  open: boolean
  width: number
  /** Sections the user collapsed, and `false` for the expanded one that starts collapsed. */
  collapsed: Partial<Record<SessionPanelSection, boolean>>
  /** The Child sessions section lists finished work too. */
  showFinished: boolean
  /** The Files section includes the files of child Sessions. */
  filesTree: boolean
  briefExpanded: boolean
}

export const isSectionCollapsed = (preference: SessionPanelPreference, id: SessionPanelSection) => preference.collapsed[id] ?? id === CLOSED_AT_FIRST

const DEFAULT: SessionPanelPreference = { open: false, width: SESSION_PANEL_DEFAULT_WIDTH, collapsed: {}, showFinished: false, filesTree: false, briefExpanded: false }

export const clampSessionPanelWidth = (width: number) =>
  Math.round(Math.min(SESSION_PANEL_MAX_WIDTH, Math.max(SESSION_PANEL_MIN_WIDTH, Number.isFinite(width) ? width : SESSION_PANEL_DEFAULT_WIDTH)))

export function parseSessionPanelPreference(raw: string | null): SessionPanelPreference {
  try {
    const value = raw ? JSON.parse(raw) : null
    if (!value || typeof value !== 'object' || Array.isArray(value)) return DEFAULT
    const collapsed: SessionPanelPreference['collapsed'] = {}
    for (const key of SECTIONS) if (value.collapsed?.[key] === (key !== CLOSED_AT_FIRST)) collapsed[key] = key !== CLOSED_AT_FIRST
    return {
      open: value.open === true,
      width: typeof value.width === 'number' ? clampSessionPanelWidth(value.width) : SESSION_PANEL_DEFAULT_WIDTH,
      collapsed,
      showFinished: value.showFinished === true,
      filesTree: value.filesTree === true,
      briefExpanded: value.briefExpanded === true,
    }
  } catch { return DEFAULT }
}

let cachedRaw: string | null | undefined
let cached = DEFAULT
function read(): SessionPanelPreference {
  let raw: string | null = null
  try { raw = localStorage.getItem(SESSION_PANEL_STORAGE_KEY) } catch { /* storage unavailable */ }
  if (raw !== cachedRaw) { cachedRaw = raw; cached = parseSessionPanelPreference(raw) }
  return cached
}

export function updateSessionPanelPreference(change: Partial<SessionPanelPreference> | ((current: SessionPanelPreference) => Partial<SessionPanelPreference>)) {
  const current = read()
  const next = { ...current, ...(typeof change === 'function' ? change(current) : change) }
  next.width = clampSessionPanelWidth(next.width)
  try { localStorage.setItem(SESSION_PANEL_STORAGE_KEY, JSON.stringify(next)) } catch { /* storage unavailable */ }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === SESSION_PANEL_STORAGE_KEY) notify() }
  window.addEventListener(CHANGE_EVENT, notify)
  window.addEventListener('storage', onStorage)
  return () => { window.removeEventListener(CHANGE_EVENT, notify); window.removeEventListener('storage', onStorage) }
}

/** The preference, synchronized across this page's roots and other tabs. */
export function useSessionPanelPreference(): [SessionPanelPreference, typeof updateSessionPanelPreference] {
  const value = useSyncExternalStore(subscribe, read, () => DEFAULT)
  return [value, useCallback(updateSessionPanelPreference, [])]
}

/** Whether the panel is open beside the conversation, for a Chat wide enough to dock it. */
export const useSessionPanelOpen = () => useSyncExternalStore(subscribe, () => read().open, () => false)

/** Whether a Chat this wide has room for the panel beside the conversation, at the panel's narrowest. */
export const sessionPanelDocks = (chatWidth: number) => chatWidth >= SESSION_PANEL_MIN_CONVERSATION_WIDTH + SESSION_PANEL_MIN_WIDTH

/** Items a list in the panel shows until its control reveals more. */
export const SESSION_PANEL_SHOWN = 5
/** How many more items each "Show more" adds. */
export const SESSION_PANEL_STEP = 20

export interface SessionPanelChildRow { session: SubtreeSession; state: ProgressState; depth: number }

/** Work that is still going on or needs a look; done and stopped children are finished. */
export const isActiveChild = (state: ProgressState) => state === 'running' || state === 'waiting' || state === 'failed'

/**
 * The Child sessions section from the loaded descendants (the server's newest-first windows):
 * the first `limit` active ones (running, waiting or failed) as a tree in progress-card order,
 * with the ancestors that place them, how many active ones there are, and the finished ones
 * (done or stopped) in the server's order, newest first, as a flat list.
 */
export function sessionPanelChildRows(rootId: string, sessions: readonly SubtreeSession[], limit: number): { rows: SessionPanelChildRow[]; active: number; finished: Array<{ session: SubtreeSession; state: ProgressState }> } {
  const ordered = orderProgressCards(sessions)
  const byId = new Map(ordered.map(card => [card.session.id, card]))
  const children = new Map<string, typeof ordered>()
  const tops: typeof ordered = []
  for (const card of ordered) {
    const parent = card.session.parentSessionId
    if (parent && parent !== rootId && byId.has(parent)) {
      const list = children.get(parent) ?? []
      list.push(card)
      children.set(parent, list)
    } else tops.push(card)
  }
  const active = ordered.filter(card => isActiveChild(card.state))
  const shown = new Set<string>()
  // Each listed card and the ancestors that place it in the tree.
  for (const card of active.slice(0, limit)) {
    for (let id: string | null | undefined = card.session.id; id && byId.has(id) && !shown.has(id); id = byId.get(id)!.session.parentSessionId) shown.add(id)
  }
  const rows: SessionPanelChildRow[] = []
  const visited = new Set<string>()
  const walk = (cards: typeof ordered, depth: number) => {
    for (const card of cards) {
      if (visited.has(card.session.id) || !shown.has(card.session.id)) continue
      visited.add(card.session.id)
      rows.push({ ...card, depth })
      walk(children.get(card.session.id) ?? [], depth + 1)
    }
  }
  walk(tops, 0)
  const finished = sessions.map(session => byId.get(session.id)!).filter(card => !isActiveChild(card.state))
  return { rows, active: active.length, finished }
}
