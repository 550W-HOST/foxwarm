import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { MANAGEMENT_DETAIL_BACK_EVENT, MANAGEMENT_HEADER_BACK_ATTRIBUTE } from '../management/sectionActions'
import { ArrowLeft } from 'lucide-react'

/** Pane width from which a System section shows its list and details side by side. */
export const SYSTEM_SPLIT_MIN_WIDTH = 760

/**
 * List/detail state of one System section. The layout follows the width of the section's own
 * pane, not the viewport: side by side when there is room, otherwise (and on phones) the list
 * alone, with a selection opening the details as a page with Back.
 */
export function useSystemSplit(phone: boolean) {
  const [width, setWidth] = useState(0)
  const [detailOpen, setDetailOpen] = useState(false)
  const element = useRef<HTMLDivElement | null>(null)
  const observer = useRef<ResizeObserver | null>(null)
  const listScroll = useRef(0)
  const ref = useCallback((next: HTMLDivElement | null) => {
    observer.current?.disconnect(); observer.current = null
    element.current = next
    if (!next) return
    // A retained section can be off-document between hosts; keep its last real width then.
    const measure = (value: number) => { if (value > 0) setWidth(value) }
    measure(next.getBoundingClientRect().width)
    observer.current = new ResizeObserver(entries => measure(entries[0].contentRect.width))
    observer.current.observe(next)
  }, [])
  useEffect(() => () => observer.current?.disconnect(), [])
  const narrow = phone || (width > 0 && width < SYSTEM_SPLIT_MIN_WIDTH)
  // A narrow layout scrolls as one page: a detail page starts at its top, and Back returns to
  // where the list was.
  const scroller = () => element.current?.closest<HTMLElement>('[data-system-scroll]') || null
  const open = () => {
    if (!narrow) return
    if (!detailOpen) listScroll.current = scroller()?.scrollTop || 0
    setDetailOpen(true)
    requestAnimationFrame(() => scroller()?.scrollTo({ top: 0 }))
  }
  const close = () => {
    setDetailOpen(false)
    requestAnimationFrame(() => scroller()?.scrollTo({ top: listScroll.current }))
  }
  const shown = narrow && detailOpen
  // Inside a phone Management page the header's Back returns from the details: it finds the
  // split showing `detail` and sends it this event. The content then draws no Back of its own.
  const closeRef = useRef(close)
  closeRef.current = close
  const [headerBack, setHeaderBack] = useState(false)
  useLayoutEffect(() => {
    const host = element.current
    if (!phone || !host) return
    setHeaderBack(!!host.closest(`[${MANAGEMENT_HEADER_BACK_ATTRIBUTE}]`))
    const back = () => closeRef.current()
    host.addEventListener(MANAGEMENT_DETAIL_BACK_EVENT, back)
    return () => host.removeEventListener(MANAGEMENT_DETAIL_BACK_EVENT, back)
  }, [phone, shown])
  return { ref, narrow, detailOpen: shown, open, close, headerBack: shown && headerBack }
}

export type SystemSplitState = ReturnType<typeof useSystemSplit>

/**
 * A System section with an optional toolbar, a list and a detail pane. When wide, the toolbar
 * stays put and the list and the details scroll independently inside the section's height.
 * Without `detail` (an empty section) the list takes the whole width.
 */
export function SystemSplit({ split, name, toolbar, list, detail, backLabel, detailWidth = 'minmax(360px,440px)' }: {
  split: SystemSplitState
  name: string
  toolbar?: ReactNode
  list: ReactNode
  detail: ReactNode
  backLabel: string
  detailWidth?: string
}) {
  // One element tree across width changes keeps the Agent settings and rule drafts intact.
  const { narrow, detailOpen } = split
  const hasDetail = detail != null && detail !== false
  const columns = hasDetail ? `minmax(0,1fr) ${detailWidth}` : 'minmax(0,1fr)'
  // Details that went away (the last timer deleted, the row filtered out) return to the list.
  useEffect(() => { if (detailOpen && !hasDetail) split.close() }, [detailOpen, hasDetail])
  return (
    <div ref={split.ref} className={narrow ? 'pb-4' : 'flex h-full min-h-0 flex-col'} data-system-split={name} data-system-split-layout={narrow ? detailOpen ? 'detail' : 'list' : 'split'}>
      {detailOpen && !split.headerBack && <button type="button" onClick={split.close} data-system-split-back className="mb-3 inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-medium text-fw-accent hover:bg-fw-accent-surface">
        <ArrowLeft className="h-4 w-4" />{backLabel}
      </button>}
      {!detailOpen && toolbar && <div className="mb-3 shrink-0">{toolbar}</div>}
      <div className={narrow ? '' : 'grid min-h-0 flex-1 gap-4'} style={narrow ? undefined : { gridTemplateColumns: columns }}>
        {!detailOpen && <div className={narrow ? '' : 'min-h-0 overflow-y-auto pr-1'} data-system-split-list data-system-pane-scroll={narrow ? undefined : 'list'}>{list}</div>}
        {(!narrow || detailOpen || name === 'agents') && hasDetail && <div hidden={narrow && !detailOpen} className={narrow ? '' : 'min-h-0 overflow-y-auto'} data-system-split-detail data-system-pane-scroll={narrow ? undefined : 'detail'}>{detail}</div>}
      </div>
    </div>
  )
}

export function SystemEmptyDetail({ icon, title }: { icon: ReactNode; title: string }) {
  return (
    <div className="flex min-h-[200px] flex-col items-center justify-center rounded-xl border border-dashed border-fw-border-strong p-6 text-center text-sm text-fw-text-muted">
      <span className="mb-2 text-fw-text">{icon}</span>{title}
    </div>
  )
}
