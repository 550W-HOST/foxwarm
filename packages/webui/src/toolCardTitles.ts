import { useSyncExternalStore } from 'react'

/**
 * What the one-line header of a Detailed or Grouped tool card shows when its call states a
 * summary: that summary (default), or the command, script or arguments. A browser-local view
 * choice; Conversation headers don't follow it.
 */
export type ToolCardTitleMode = 'summary' | 'command'

const STORAGE_KEY = 'foxwarm_tool_card_titles_v1'
const EVENT = 'foxwarm-tool-card-titles'

export const readToolCardTitleMode = (): ToolCardTitleMode => {
  try { return localStorage.getItem(STORAGE_KEY) === 'command' ? 'command' : 'summary' } catch { return 'summary' }
}

export const writeToolCardTitleMode = (mode: ToolCardTitleMode) => {
  localStorage.setItem(STORAGE_KEY, mode)
  window.dispatchEvent(new Event(EVENT))
}

const subscribe = (notify: () => void) => {
  const storage = (event: StorageEvent) => { if (event.key === null || event.key === STORAGE_KEY) notify() }
  window.addEventListener(EVENT, notify)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener(EVENT, notify)
    window.removeEventListener('storage', storage)
  }
}

/** The current choice, kept in step across the cards, menus and windows of this browser. */
export const useToolCardTitleMode = (): ToolCardTitleMode => useSyncExternalStore(subscribe, readToolCardTitleMode, () => 'summary')
