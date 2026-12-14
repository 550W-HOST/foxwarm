import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy } from 'lucide-react'
import { copyTextToClipboard } from './chatShared'
import { clampAnchoredMenuHorizontally, menuPortalContainer, placeAnchoredMenuVertically, readHorizontalViewportBounds, useAnchorBox, useMenuDismissal } from './menuPositioning'
import { useI18n } from '../i18n/react'

const COPIED_FEEDBACK_MS = 1500

/** Copies text and reports `copied` for a moment afterwards, like the message copy buttons. */
export function useCopiedFeedback(label: string) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
  }, [])
  const copy = useCallback(async (text: string) => {
    try {
      await copyTextToClipboard(text)
      setCopied(true)
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        setCopied(false)
        timer.current = null
      }, COPIED_FEEDBACK_MS)
    } catch (error) {
      setCopied(false)
      console.error(`Failed to copy ${label}:`, error)
    }
  }, [label])
  return { copied, copy }
}

/** The `Seq` row's copy action of both usage panels. */
export function UsageReferenceCopyButton({ reference }: { reference: string }) {
  const { t } = useI18n()
  const { copied, copy } = useCopiedFeedback('message reference')
  const label = copied ? t('timeline.usage.copiedReference') : t('timeline.usage.copyReference')
  return (
    <button
      type="button"
      data-usage-seq-copy
      aria-label={label}
      title={label}
      className="shrink-0 cursor-pointer rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fw-focus-ring"
      onClick={() => { void copy(reference) }}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
    </button>
  )
}

/** The nearest ancestor that scrolls vertically, such as the Chat message scroller. */
function scrollingAncestor(element: Element): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) return node
  }
  return null
}

type Placement = { left: number; top: number; maxWidth: number; maxHeight?: number; hidden: boolean }

/**
 * Usage details opened from a timeline usage trigger (a message's usage badge or an
 * Activity's token total). The panel is a portal over the timeline: it takes no layout
 * space and the scroller can't clip it. It follows its trigger while the timeline scrolls
 * or streams and is hidden while the trigger is scrolled out of view. Pressing the trigger
 * again, an outside press, Escape and a viewport resize close it, as for menus.
 */
export function TimelineUsagePopover({ open, triggerRef, onClose, prefer, id, label, focusOnOpen = false, className = '', attributes, children }: {
  open: boolean
  triggerRef: RefObject<HTMLElement | null>
  onClose: () => void
  /** Side of the trigger the panel opens on when it fits there. */
  prefer: 'above' | 'below'
  id: string
  label: string
  /** Moves focus into the panel, for a keyboard opening. */
  focusOnOpen?: boolean
  className?: string
  attributes?: Record<string, string>
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const trigger = open ? triggerRef.current : null
  const box = useAnchorBox(trigger, open)
  const [placement, setPlacement] = useState<Placement | null>(null)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const scrollerRef = useRef<Element | null>(null)

  useMenuDismissal({
    open,
    menuRef: panelRef,
    insideRefs: [triggerRef],
    onDismiss: () => {
      if (panelRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true })
      onClose()
    },
  })

  useLayoutEffect(() => {
    scrollerRef.current = trigger ? scrollingAncestor(trigger) : null
  }, [trigger])

  // Usage can change while the panel is open; re-place it when its content resizes.
  useEffect(() => {
    const panel = panelRef.current
    if (!open || !panel || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setSize(current => {
      const width = panel.scrollWidth
      const height = panel.scrollHeight
      return current && current.width === width && current.height === height ? current : { width, height }
    }))
    observer.observe(panel)
    return () => observer.disconnect()
  }, [open])

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!open || !box || !panel) {
      setPlacement(null)
      return
    }
    const rect = panel.getBoundingClientRect()
    // The natural height, also while an earlier placement limits it.
    const height = panel.scrollHeight + (panel.offsetHeight - panel.clientHeight)
    const horizontal = clampAnchoredMenuHorizontally({ anchorLeft: box.left, anchorRight: box.right, menuWidth: rect.width, viewport: readHorizontalViewportBounds(), align: 'end' })
    const vertical = placeAnchoredMenuVertically({ anchorTop: box.top, anchorBottom: box.bottom, menuHeight: height, viewportHeight: window.innerHeight, shrinkToFit: true, prefer })
    const clip = scrollerRef.current?.getBoundingClientRect()
    const hidden = !!clip && (box.bottom <= clip.top || box.top >= clip.bottom)
    setPlacement(current => current && Math.abs(current.left - horizontal.left) < 0.5 && Math.abs(current.top - vertical.top) < 0.5
      && current.maxWidth === horizontal.maxWidth && current.maxHeight === vertical.maxHeight && current.hidden === hidden
      ? current
      : { left: horizontal.left, top: vertical.top, maxWidth: horizontal.maxWidth, maxHeight: vertical.maxHeight, hidden })
  }, [open, box, prefer, size])

  const placed = placement !== null
  useEffect(() => {
    if (open && placed && focusOnOpen) panelRef.current?.focus({ preventScroll: true })
  }, [open, placed, focusOnOpen])

  if (!open || !trigger) return null
  return createPortal(
    <div
      ref={panelRef}
      id={id}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      {...attributes}
      data-usage-popover
      // Presses inside stay inside: React events from a portal still bubble through the timeline.
      onClick={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      className={`fixed z-[1000] w-max cursor-default overflow-y-auto overscroll-contain rounded-lg border border-fw-border bg-fw-surface/95 shadow-xl backdrop-blur focus:outline-none ${className}`}
      style={placement
        ? { left: placement.left, top: placement.top, maxWidth: placement.maxWidth, maxHeight: placement.maxHeight, visibility: placement.hidden ? 'hidden' : undefined }
        : { left: 0, top: 0, visibility: 'hidden' }}
    >
      {children}
    </div>,
    menuPortalContainer(trigger),
  )
}
