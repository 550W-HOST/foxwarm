import { useEffect, useRef } from 'react'
import type { ManagementFocusTarget } from '../pageCatalog'
import { useManagementNavigator } from './ManagementRuntime'
import type { ManagementSection } from './sections'

/** A request to show a section (and focus a setting there) in an already open place. */
export interface ManagementNavigationRequest { section: ManagementSection; focus?: ManagementFocusTarget; nonce: number }

// Navigates like a navigation row, so the place keeps its drafts: no remount.
export function NavigationRequests({ request, navigate }: { request?: ManagementNavigationRequest | null; navigate: (section: ManagementSection) => void }) {
  const open = useManagementNavigator(navigate)
  // A request made before this place opened was its initial section.
  const handled = useRef(request?.nonce)
  useEffect(() => {
    if (!request || request.nonce === handled.current) return
    handled.current = request.nonce
    open(request)
  }, [request, open])
  return null
}
