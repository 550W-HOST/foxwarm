import { useEffect, useMemo, useRef } from 'react'

export const shouldEnableSessionListDrag = (requested: boolean, primaryPointerCoarse: boolean): boolean => {
  return requested && !primaryPointerCoarse
}

export const shouldActivateSessionListDrag = (enabled: boolean, pointerType: string): boolean => {
  return enabled && pointerType === 'mouse'
}

const LIST = '[data-session-list-scroll-container]'
/** How far the pointer has to move toward an edge of the list before the list scrolls, about a row. */
const SCROLL_TRAVEL_PX = 24

/** Whether a point is over the visible part of the Session list; rows scrolled out keep their boxes outside it. */
export function isOverSessionList(point: { x: number; y: number } | null): boolean {
  const list = document.querySelector(LIST)?.getBoundingClientRect()
  return !!point && !!list && point.x >= list.left && point.x <= list.right && point.y >= list.top && point.y <= list.bottom
}

/** Whether a Session's row can be seen in the list. */
export function isSessionRowInView(sessionId: string): boolean {
  const list = document.querySelector(LIST)
  const row = list?.querySelector(`[data-session-id="${CSS.escape(sessionId)}"]`)?.getBoundingClientRect()
  const view = list?.getBoundingClientRect()
  return !!row && !!view && row.bottom > view.top && row.top < view.bottom
}

/**
 * dnd-kit's auto-scroll options for the workbench. dnd-kit scrolls the list by the pointer's
 * height alone and after the slightest movement toward an edge, so a row dragged sideways to a
 * pane moved the list. It now scrolls only while the pointer is within the list's width and has
 * moved toward that edge.
 */
export function useSessionListAutoScroll(dragging: boolean) {
  const travel = useRef<{ x: number; y: number; top: number; bottom: number } | null>(null)
  useEffect(() => {
    if (!dragging) return
    const move = ({ clientX: x, clientY: y }: PointerEvent) => {
      const last = travel.current
      travel.current = { x, y, top: Math.min(y, last?.top ?? y), bottom: Math.max(y, last?.bottom ?? y) }
    }
    document.addEventListener('pointermove', move, true)
    return () => { document.removeEventListener('pointermove', move, true); travel.current = null }
  }, [dragging])
  return useMemo(() => ({
    canScroll: (element: Element) => {
      if (!element.matches(LIST)) return true
      const at = travel.current
      const list = element.getBoundingClientRect()
      if (!at || at.x < list.left || at.x > list.right) return false
      return (at.y < list.top + list.height / 2 ? at.bottom - at.y : at.y - at.top) >= SCROLL_TRAVEL_PX
    },
  }), [])
}
