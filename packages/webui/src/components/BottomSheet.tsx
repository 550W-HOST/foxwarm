import { type HTMLAttributes, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'

/**
 * The phone layout's menu surface: a panel rising from the bottom edge over a dimmed backdrop,
 * with a grab handle and an optional heading. A tap on the backdrop closes it, and the tap
 * doesn't reach what lies under it. Owners keep their own Escape and focus handling.
 */
export default function BottomSheet({ onClose, panelRef, backdropRef, heading, children, className = '', ...panel }: {
  onClose: () => void
  panelRef?: Ref<HTMLDivElement>
  backdropRef?: Ref<HTMLDivElement>
  /** Shown above the content, under the handle, such as what the menu acts on. */
  heading?: ReactNode
  children: ReactNode
} & HTMLAttributes<HTMLDivElement>) {
  return createPortal(
    <div className="fixed inset-0 z-[80]" data-bottom-sheet="">
      <div ref={backdropRef} aria-hidden="true" data-bottom-sheet-backdrop="" className="foxwarm-menu-sheet-backdrop absolute inset-0 bg-fw-overlay/40" onClick={onClose} />
      <div
        ref={panelRef}
        {...panel}
        className={`foxwarm-menu-sheet absolute inset-x-0 bottom-0 flex max-h-[85dvh] flex-col overflow-hidden rounded-t-fw-lg border-t border-fw-border bg-fw-surface-raised text-fw-text-strong shadow-fw-float ${className}`}
      >
        <div aria-hidden="true" className="flex shrink-0 justify-center pb-1 pt-2"><span className="h-1 w-9 rounded-full bg-fw-border-strong" /></div>
        {heading}
        <div className="min-h-0 overflow-y-auto overscroll-contain">{children}</div>
      </div>
    </div>,
    document.body,
  )
}
