import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * A phone Management page marks its body slot with this attribute: its header's Back returns from
 * a section's details page, so the section draws no second Back. The header finds the visible
 * `[data-system-split-layout="detail"]` in the slot and sends it `MANAGEMENT_DETAIL_BACK_EVENT`.
 */
export const MANAGEMENT_HEADER_BACK_ATTRIBUTE = 'data-management-header-back'
export const MANAGEMENT_DETAIL_BACK_EVENT = 'foxwarm:management-detail-back'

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
