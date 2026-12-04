export type ContextScrollbarSettings = {
  showScrollbar: boolean
  showMinimap: boolean
}

export const CONTEXT_SCROLLBAR_SETTINGS_EVENT = 'foxwarm-context-scrollbar-settings'
const SHOW_SCROLLBAR_STORAGE_KEY = 'foxwarm.contextScrollbar.showScrollbar'
const SHOW_MINIMAP_STORAGE_KEY = 'foxwarm.contextScrollbar.showMinimap'

export const normalizeContextScrollbarSettings = (settings: ContextScrollbarSettings): ContextScrollbarSettings => (
  settings.showScrollbar || settings.showMinimap ? settings : { showScrollbar: false, showMinimap: true }
)

export const readContextScrollbarSettings = (): ContextScrollbarSettings => {
  const settings = normalizeContextScrollbarSettings({
    showScrollbar: localStorage.getItem(SHOW_SCROLLBAR_STORAGE_KEY) === 'true',
    showMinimap: localStorage.getItem(SHOW_MINIMAP_STORAGE_KEY) !== 'false',
  })
  localStorage.setItem(SHOW_SCROLLBAR_STORAGE_KEY, settings.showScrollbar ? 'true' : 'false')
  localStorage.setItem(SHOW_MINIMAP_STORAGE_KEY, settings.showMinimap ? 'true' : 'false')
  return settings
}

export const writeContextScrollbarSettings = (next: ContextScrollbarSettings) => {
  const settings = normalizeContextScrollbarSettings(next)
  localStorage.setItem(SHOW_SCROLLBAR_STORAGE_KEY, settings.showScrollbar ? 'true' : 'false')
  localStorage.setItem(SHOW_MINIMAP_STORAGE_KEY, settings.showMinimap ? 'true' : 'false')
  window.dispatchEvent(new Event(CONTEXT_SCROLLBAR_SETTINGS_EVENT))
  return settings
}

// Conversation's turn scrollbar has its own browser-local choice, independent of the
// Detailed/Grouped minimap and native-scrollbar preferences above.
export const TURN_RAIL_SETTINGS_EVENT = 'foxwarm-turn-rail-settings'
const SHOW_TURN_RAIL_STORAGE_KEY = 'foxwarm.turnRail.show'

export const readShowTurnRail = (): boolean => localStorage.getItem(SHOW_TURN_RAIL_STORAGE_KEY) !== 'false'

export const writeShowTurnRail = (show: boolean) => {
  localStorage.setItem(SHOW_TURN_RAIL_STORAGE_KEY, show ? 'true' : 'false')
  window.dispatchEvent(new Event(TURN_RAIL_SETTINGS_EVENT))
}

// The turn scrollbar covers the turns near the reading position by default; `all` spreads
// every turn of the Session over the rail.
export type TurnRailRange = 'nearby' | 'all'
const TURN_RAIL_RANGE_STORAGE_KEY = 'foxwarm.turnRail.range'

export const readTurnRailRange = (): TurnRailRange => localStorage.getItem(TURN_RAIL_RANGE_STORAGE_KEY) === 'all' ? 'all' : 'nearby'

export const writeTurnRailRange = (range: TurnRailRange) => {
  localStorage.setItem(TURN_RAIL_RANGE_STORAGE_KEY, range)
  window.dispatchEvent(new Event(TURN_RAIL_SETTINGS_EVENT))
}
