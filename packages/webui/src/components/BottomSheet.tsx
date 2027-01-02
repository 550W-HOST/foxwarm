import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { isPrimaryPointerCoarse } from '../pointerQueries'
import { usePhoneLayer } from '../phoneSessionPanel'

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * The phone layout's menu surface: a modal panel rising from the bottom edge over a dimmed
 * backdrop, with a grab handle and an optional heading. A tap on the backdrop closes it, and the
 * tap doesn't reach what lies under it. Opening moves focus into the panel (unless the owner
 * already did) and closing gives it back to where it was, unless the owner moved it elsewhere.
 * Owners keep their own Escape handling.
 */
export default function BottomSheet({ onClose, panelRef, backdropRef, heading, focusPanel = false, container, children, className = '', 'aria-label': label, ...panel }: {
  onClose: () => void
  panelRef?: Ref<HTMLDivElement>
  backdropRef?: Ref<HTMLDivElement>
  /** Shown above the content, under the handle, such as what the menu acts on. */
  heading?: ReactNode
  /** Focuses the panel instead of its first control, such as a text field that would raise the keyboard. */
  focusPanel?: boolean
  /** Where it is mounted, for a sheet over a native modal dialog. */
  container?: Element
  children: ReactNode
} & HTMLAttributes<HTMLDivElement>) {
  usePhoneLayer(onClose, true)
  const rootRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (root && !root.contains(document.activeElement)) {
      const first = focusPanel ? null : root.querySelector<HTMLElement>(`[data-bottom-sheet-panel] ${FOCUSABLE.split(', ').join(', [data-bottom-sheet-panel] ')}`)
      ;(first ?? root.querySelector<HTMLElement>('[data-bottom-sheet-panel]'))?.focus({ preventScroll: true })
    }
    return () => {
      const active = document.activeElement
      // Focus in a text field would raise a phone's keyboard again.
      if (previous?.isConnected && !(isPrimaryPointerCoarse() && previous.matches('input, textarea, [contenteditable]')) && (!active || active === document.body || root?.contains(active))) previous.focus({ preventScroll: true })
    }
  }, [])
  return createPortal(
    <div ref={rootRef} className="fixed inset-0 z-[80]" data-bottom-sheet="" role="dialog" aria-modal="true" aria-label={label}>
      <div ref={backdropRef} aria-hidden="true" data-bottom-sheet-backdrop="" className="foxwarm-menu-sheet-backdrop absolute inset-0 bg-fw-overlay/40" onClick={onClose} />
      <div
        ref={panelRef}
        tabIndex={-1}
        {...panel}
        aria-label={label}
        data-bottom-sheet-panel=""
        className={`foxwarm-menu-sheet absolute inset-x-0 bottom-0 flex max-h-[85dvh] flex-col overflow-hidden rounded-t-fw-lg border-t border-[var(--foxwarm-popover-border)] bg-[var(--foxwarm-popover-surface)] text-fw-text-strong shadow-fw-float focus:outline-none ${className}`}
      >
        <div aria-hidden="true" className="flex shrink-0 justify-center pb-1 pt-2"><span className="h-1 w-9 rounded-full bg-fw-border-strong" /></div>
        {heading}
        <div data-bottom-sheet-content="" className="min-h-0 overflow-y-auto overscroll-contain">{children}</div>
      </div>
    </div>,
    container ?? document.body,
  )
}
