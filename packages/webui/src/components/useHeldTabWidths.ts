import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'

interface HeldTabs { ids: string[]; widths: Record<string, number>; gap: number; /** Row length closed tabs took up. */ spare: number }

/** How long after a tap a second one can follow; a finger has no hover to wait for. */
const TOUCH_HOLD_MS = 1000

/**
 * Keeps the tabs in place under the pointer from a press until it leaves the strip: the current tab
 * is wider than the others, so selecting or closing one would otherwise put another tab, or its
 * Close, where the next click lands. The tab after a closed one takes its place and width.
 */
export function useHeldTabWidths(row: RefObject<HTMLElement>, tabIds: string[]) {
  const [held, setHeld] = useState<HeldTabs | null>(null)
  const outside = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const release = useCallback(() => { window.clearTimeout(timer.current); setHeld(null) }, [])

  let current = held
  if (held && held.ids.join('\n') !== tabIds.join('\n')) {
    const widths = { ...held.widths }
    let { spare } = held
    held.ids.forEach((id, index) => {
      if (tabIds.includes(id)) return
      const next = held.ids.slice(index + 1).find(item => tabIds.includes(item))
      const width = widths[id] ?? 0
      delete widths[id]
      if (next && width) { spare += widths[next] ?? 0; widths[next] = width } else spare += width
      spare += held.gap
    })
    current = { ...held, ids: tabIds, widths, spare }
    setHeld(current)
  }

  const holding = !!current
  useEffect(() => {
    if (!holding) return
    const pointerUp = (event: globalThis.PointerEvent) => {
      // A drag that ends elsewhere has left; until then its tabs must not change size.
      if (outside.current) release()
      else if (event.pointerType !== 'mouse') {
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(release, TOUCH_HOLD_MS)
      }
    }
    window.addEventListener('pointerup', pointerUp)
    window.addEventListener('pointercancel', pointerUp)
    window.addEventListener('keydown', release, true)
    window.addEventListener('resize', release)
    return () => {
      window.removeEventListener('pointerup', pointerUp)
      window.removeEventListener('pointercancel', pointerUp)
      window.removeEventListener('keydown', release, true)
      window.removeEventListener('resize', release)
    }
  }, [holding, release])
  useEffect(() => () => window.clearTimeout(timer.current), [])

  return {
    held: current,
    hold: () => {
      const element = row.current
      if (!element) return
      window.clearTimeout(timer.current)
      outside.current = false
      const widths: Record<string, number> = {}
      for (const tab of element.querySelectorAll<HTMLElement>('[data-tab-id]')) widths[tab.dataset.tabId!] = tab.getBoundingClientRect().width
      setHeld({ ids: tabIds, widths, gap: parseFloat(getComputedStyle(element).columnGap) || 0, spare: current?.spare ?? 0 })
    },
    onPointerEnter: () => { outside.current = false },
    onPointerLeave: (event: PointerEvent) => {
      // A finger "leaves" when it lifts.
      if (event.pointerType !== 'mouse') return
      if (event.buttons) outside.current = true
      else release()
    },
  }
}
