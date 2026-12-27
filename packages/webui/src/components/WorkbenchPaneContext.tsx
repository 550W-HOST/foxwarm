import { createContext, useContext } from 'react'

/**
 * True for a tab's content below its pane's tab strip. The tab already shows the title, icon and
 * Close there, so the content's header is one row of details and actions. Popups, Code-embedded
 * leaves and mobile pages have no strip and keep their own titles.
 */
const BelowTabStripContext = createContext(false)
export const BelowTabStripProvider = BelowTabStripContext.Provider
export const useBelowTabStrip = () => useContext(BelowTabStripContext)
