import { useEffect, useRef } from 'react'

const LONG_PRESS_MS = 500
const LONG_PRESS_SLOP = 10

/**
 * The tap that ends a long press isn't a click, neither on what was pressed nor on a menu that
 * opened under the finger.
 */
function swallowEndingClick() {
  const swallow = (event: Event) => { event.preventDefault(); event.stopPropagation() }
  const stop = () => {
    document.removeEventListener('click', swallow, true)
    document.removeEventListener('pointerdown', stop, true)
    document.removeEventListener('pointerup', release, true)
    document.removeEventListener('pointercancel', release, true)
  }
  // The click follows the release; the next press is its own.
  const release = () => { window.setTimeout(stop, 100) }
  document.addEventListener('click', swallow, true)
  document.addEventListener('pointerdown', stop, true)
  document.addEventListener('pointerup', release, true)
  document.addEventListener('pointercancel', release, true)
}

/**
 * Handlers for a touch long press on a row or button. A mouse, a scroll or a press on another
 * button inside never counts.
 */
export function useLongPress(onLongPress: ((id: string) => void) | undefined, enabled: boolean) {
  const press = useRef<{ timer: number; x: number; y: number } | null>(null)
  const touch = useRef(false)
  const cancel = () => { if (press.current) window.clearTimeout(press.current.timer); press.current = null }
  useEffect(() => cancel, [])
  return (id: string) => onLongPress ? {
    onPointerDown: (event: React.PointerEvent) => {
      cancel()
      touch.current = event.pointerType === 'touch'
      const button = (event.target as Element).closest('button')
      if (!enabled || !touch.current || button && button !== event.currentTarget) return
      press.current = { x: event.clientX, y: event.clientY, timer: window.setTimeout(() => { press.current = null; swallowEndingClick(); onLongPress(id) }, LONG_PRESS_MS) }
    },
    onPointerMove: (event: React.PointerEvent) => {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > LONG_PRESS_SLOP) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (event: React.MouseEvent) => { if (touch.current) event.preventDefault() },
  } : {}
}
