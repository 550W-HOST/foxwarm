import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * On a phone, a section whose details page is open dispatches this event (bubbling, `detail` the
 * function that returns to its list, or null once closed) so the page header's Back returns to the
 * list instead of the section adding a second Back link.
 */
export const MANAGEMENT_DETAIL_EVENT = 'foxwarm:management-detail'

/** The header element that shows the current section's actions; provided by ManagementRuntime. */
export const HeaderActions = createContext<HTMLElement | null>(null)

/**
 * Renders a section's header controls (view switch, Refresh, its primary action) into the
 * Management header of the tab or phone page that shows the section. The controls stay mounted
 * in a box of their own that moves between headers and is detached while no header shows the
 * section (or outside Management), so a dialog opened from them (New agent) keeps its state.
 */
export function ManagementSectionActions({ children }: { children: ReactNode }) {
  const element = useContext(HeaderActions)
  const [box] = useState(() => {
    const created = document.createElement('div')
    created.style.display = 'contents'
    return created
  })
  useLayoutEffect(() => {
    if (!element) return
    element.appendChild(box)
    return () => box.remove()
  }, [element, box])
  return createPortal(children, box)
}
