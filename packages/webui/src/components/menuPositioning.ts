import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { listenForUserNavigation } from '../appNavigation'

/** A retained surface can leave the document while its overlays still portal to the body. */
export const OverlayOwnerVisible = createContext(true)

export type HorizontalViewportBounds = {
  left: number
  right: number
}

export type HorizontalMenuPlacement = {
  left: number
  offset: number
  maxWidth: number
}

export const MENU_VIEWPORT_GUTTER = 8

export function clampAnchoredMenuHorizontally({
  anchorLeft,
  anchorRight,
  menuWidth,
  viewport,
  align,
  gutter = MENU_VIEWPORT_GUTTER,
}: {
  anchorLeft: number
  anchorRight: number
  menuWidth: number
  viewport: HorizontalViewportBounds
  align: 'start' | 'end'
  gutter?: number
}): HorizontalMenuPlacement {
  const maxWidth = Math.max(0, viewport.right - viewport.left - gutter * 2)
  const width = Math.min(Math.max(0, menuWidth), maxWidth)
  const preferredLeft = align === 'start' ? anchorLeft : anchorRight - width
  const minimumLeft = viewport.left + gutter
  const maximumLeft = Math.max(minimumLeft, viewport.right - gutter - width)
  const left = Math.min(Math.max(preferredLeft, minimumLeft), maximumLeft)

  return {
    left,
    offset: left - preferredLeft,
    maxWidth,
  }
}

export function readHorizontalViewportBounds(): HorizontalViewportBounds {
  const visualViewport = window.visualViewport
  const layoutRight = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth)
  const bodyRect = document.body?.getBoundingClientRect()
  const bodyLeft = bodyRect ? Math.max(0, bodyRect.left) : 0
  const bodyRight = bodyRect ? Math.min(layoutRight, bodyRect.right) : layoutRight
  const visualLeft = visualViewport?.offsetLeft ?? 0
  const visualRight = visualLeft + (visualViewport?.width ?? layoutRight)
  const left = Math.max(bodyLeft, visualLeft)
  const right = Math.min(bodyRight, visualRight)

  return right > left ? { left, right } : { left: 0, right: layoutRight }
}

export const MENU_ANCHOR_GAP = 6

export type VerticalMenuPlacement = {
  top: number
  side: 'below' | 'above'
  /** Set only when `shrinkToFit` had to limit the menu to the larger side. */
  maxHeight?: number
}

/**
 * Places a menu below its anchor (or above with `prefer: 'above'`), flips it to
 * the other side when only that side has room, and otherwise either clamps it
 * into the viewport (fixed-height menus) or, with `shrinkToFit`, limits it to
 * the larger side so its own content scrolls.
 */
export function placeAnchoredMenuVertically({
  anchorTop,
  anchorBottom,
  menuHeight,
  viewportHeight,
  shrinkToFit = false,
  prefer = 'below',
  gap = MENU_ANCHOR_GAP,
  gutter = MENU_VIEWPORT_GUTTER,
}: {
  anchorTop: number
  anchorBottom: number
  menuHeight: number
  viewportHeight: number
  shrinkToFit?: boolean
  prefer?: 'below' | 'above'
  gap?: number
  gutter?: number
}): VerticalMenuPlacement {
  // Scrolling or rows loading above a trigger can move it beyond the viewport.
  const belowTop = Math.max(gutter, anchorBottom + gap)
  const aboveBottom = Math.min(viewportHeight - gutter, anchorTop - gap)
  const below = viewportHeight - gutter - belowTop
  const above = aboveBottom - gutter
  if (menuHeight <= above && (prefer === 'above' || menuHeight > below)) return { top: aboveBottom - menuHeight, side: 'above' }
  if (menuHeight <= below) return { top: belowTop, side: 'below' }
  if (shrinkToFit) {
    return below >= above
      ? { top: belowTop, side: 'below', maxHeight: Math.max(0, below) }
      : { top: gutter, side: 'above', maxHeight: Math.max(0, above) }
  }
  const top = Math.min(belowTop, Math.max(gutter, viewportHeight - menuHeight - gutter))
  return { top, side: 'below' }
}

/**
 * Menus render in a portal so scrolling containers cannot clip them. A modal
 * `<dialog>` is in the top layer and makes the rest of the document inert, so a
 * menu opened from inside one renders into that dialog instead of the body.
 */
export function menuPortalContainer(anchor: Element | null | undefined): HTMLElement {
  const dialog = anchor?.closest('dialog')
  return dialog instanceof HTMLDialogElement && dialog.open ? dialog : document.body
}

/**
 * Calls `onDismiss` when focus moves into an iframe of this page, such as the
 * embedded Code workbench. Presses and keys inside a frame never reach this
 * document, so outside-press and Escape listeners can't see them; the frame
 * taking focus stands in for both. When the whole window loses focus (another
 * application or browser tab), the document no longer has focus and nothing is
 * dismissed. Returns the unsubscribe function.
 */
export function listenForFocusIntoFrame(onDismiss: () => void): () => void {
  let timer: number | undefined
  const handleBlur = () => {
    window.clearTimeout(timer)
    // Check after the browser has finished moving focus.
    timer = window.setTimeout(() => {
      if (document.hasFocus() && document.activeElement instanceof HTMLIFrameElement) onDismiss()
    })
  }
  window.addEventListener('blur', handleBlur)
  return () => {
    window.clearTimeout(timer)
    window.removeEventListener('blur', handleBlur)
  }
}

/**
 * Shared dismissal for anchored menus: outside pointer presses, focus moving
 * into an iframe, Escape (unless the owner handles keys itself) and viewport
 * resize. Scrolling never dismisses: a menu anchored to an element follows it
 * (`useAnchorBox`), and a menu opened at a point stays there, so a streaming
 * Chat or a list settling underneath doesn't close it.
 *
 * Presses are seen in the capture phase, so a control that stops its press from
 * propagating (pane toolbar buttons, tab close buttons, another menu's trigger)
 * still closes the menu. A press inside `menuRef` or `insideRefs`, such as on
 * the menu's own trigger, is left to its owner. A surface that doesn't depend on
 * the viewport's size, such as a full-screen sheet, keeps open on resize
 * (`resize: false`), which phones fire when the on-screen keyboard appears.
 * The user's history navigation (Back, Forward, a typed hash) closes the menu; the app's own
 * hash changes, such as activating the tab whose menu opens, don't.
 */
export function useMenuDismissal({
  open,
  menuRef,
  insideRefs = [],
  returnFocusRef,
  onDismiss,
  escape = true,
  resize = true,
}: {
  open: boolean
  menuRef: RefObject<HTMLElement | null>
  insideRefs?: ReadonlyArray<RefObject<Element | null>>
  returnFocusRef?: RefObject<HTMLElement | null>
  onDismiss: () => void
  escape?: boolean
  resize?: boolean
}) {
  // Owners pass a new closure every render; the listeners call the latest one
  // without subscribing again.
  const ownerVisible = useContext(OverlayOwnerVisible)
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss
  useLayoutEffect(() => {
    if (open && !ownerVisible) dismissRef.current()
  }, [open, ownerVisible])
  useEffect(() => {
    if (!open) return
    const dismiss = () => dismissRef.current()
    const inside = (target: EventTarget | null) => target instanceof Node
      && [menuRef, ...insideRefs].some(ref => ref.current?.contains(target))
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      if (inside(event.target)) return
      // Let the pointer target take focus normally after the popup releases its filter.
      // A history navigation must not focus the tab it just left.
      if (menuRef.current?.contains(document.activeElement)) returnFocusRef?.current?.focus({ preventScroll: true })
      dismiss()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!escape || event.key !== 'Escape') return
      if (returnFocusRef?.current) {
        event.preventDefault()
        returnFocusRef.current.focus({ preventScroll: true })
      }
      dismiss()
    }
    document.addEventListener('mousedown', handlePointerDown, true)
    document.addEventListener('touchstart', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown)
    if (resize) window.addEventListener('resize', dismiss)
    // Back, Forward or a typed hash shows another page; the menu belonged to the old one.
    const stopNavigation = listenForUserNavigation(dismiss)
    const stopFrameFocus = listenForFocusIntoFrame(dismiss)
    return () => {
      stopFrameFocus()
      stopNavigation()
      document.removeEventListener('mousedown', handlePointerDown, true)
      document.removeEventListener('touchstart', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', dismiss)
    }
    // insideRefs holds stable ref objects; a new array each render must not re-subscribe.
  }, [open, escape, resize, menuRef, returnFocusRef])
}

export type AnchorBox = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

const sameBox = (a: AnchorBox, b: AnchorBox) => Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5
  && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5

/**
 * The viewport box of `element` while `active`, kept current so an open menu
 * follows its trigger when the trigger moves: any scroll, rows arriving above
 * it, a resize of the trigger itself. It is read once per animation frame,
 * which also covers layout shifts that fire no event. A trigger that has left
 * the document or isn't rendered (`display: none`) keeps its last box, so the
 * menu stays where it was. Null while inactive or without an element.
 */
export function useAnchorBox(element: Element | null | undefined, active: boolean): AnchorBox | null {
  const [box, setBox] = useState<AnchorBox | null>(null)
  useLayoutEffect(() => {
    if (!active || !element) {
      setBox(null)
      return
    }
    let last: AnchorBox | null = null
    const measure = () => {
      if (last && !element.isConnected) return
      const { left, top, right, bottom, width, height } = element.getBoundingClientRect()
      const next = { left, top, right, bottom, width, height }
      if (last && ((width === 0 && height === 0) || sameBox(last, next))) return
      last = next
      setBox(next)
    }
    // Measure before paint so the first placement already uses the trigger.
    measure()
    let frame = requestAnimationFrame(function track() {
      measure()
      frame = requestAnimationFrame(track)
    })
    return () => cancelAnimationFrame(frame)
  }, [active, element])
  return active && element ? box : null
}
