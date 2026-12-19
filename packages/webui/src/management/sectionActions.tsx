import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** The header element that shows the current section's actions; provided by ManagementRuntime. */
export const HeaderActions = createContext<HTMLElement | null>(null)

/**
 * Renders a section's header controls (view switch, Refresh, its primary action) into the
 * Management header of the tab or phone page that shows the section; nothing outside Management.
 */
export function ManagementSectionActions({ children }: { children: ReactNode }) {
  const element = useContext(HeaderActions)
  return element ? createPortal(children, element) : null
}
