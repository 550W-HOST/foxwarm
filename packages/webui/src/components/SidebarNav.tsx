import { useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type Ref } from 'react'
import { navLabelsFit } from '../nodeLaunch'
import { useI18n } from '../i18n/react'

export interface SidebarNavEntry {
  key: string
  icon: ComponentType<{ className?: string }>
  label: string
  title: string
  active?: boolean
  onClick: () => void
  /** Shown after the icon (and label), such as a count. */
  trailing?: ReactNode
  /** Overlaid on the icon, such as an attention dot. */
  decoration?: ReactNode
  buttonRef?: Ref<HTMLButtonElement>
  /** For a button that opens a popover. */
  popup?: { open: boolean }
}

const GAP = 4
const buttonClass = 'flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium whitespace-nowrap'

/**
 * The Sidebar's navigation: one row of icon buttons with tooltips. When the row is wide enough for
 * every label it shows them all beside their icons; otherwise none, so a label is never cut. The
 * row measures its own width, so it follows Sidebar resizing rather than the viewport.
 */
export function SidebarNavRow({ entries }: { entries: SidebarNavEntry[] }) {
  const { t } = useI18n()
  const rowRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const [labels, setLabels] = useState(false)
  useLayoutEffect(() => {
    const row = rowRef.current
    const measure = measureRef.current
    if (!row || !measure) return
    const update = () => {
      const widths = [...measure.children].map(child => child.getBoundingClientRect().width)
      setLabels(navLabelsFit(row.clientWidth, widths, GAP))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(row)
    observer.observe(measure)
    return () => observer.disconnect()
  }, [entries.length])

  const content = (entry: SidebarNavEntry, withLabel: boolean) => {
    const Icon = entry.icon
    return (
      <>
        <span className="relative inline-flex shrink-0">
          <Icon className="h-4 w-4" />
          {entry.decoration}
        </span>
        {withLabel ? <span>{entry.label}</span> : null}
        {entry.trailing}
      </>
    )
  }

  return (
    <nav ref={rowRef} className="relative flex items-center" style={{ gap: GAP }} aria-label={t('sidebar.nav.label')} data-sidebar-nav-list data-sidebar-nav-labels={labels || undefined}>
      {entries.map(entry => (
        <button
          key={entry.key}
          ref={entry.buttonRef}
          type="button"
          data-sidebar-nav={entry.key}
          data-active={entry.active || undefined}
          onClick={entry.onClick}
          title={entry.title}
          aria-label={labels ? undefined : entry.label}
          aria-current={entry.active && !entry.popup ? 'page' : undefined}
          aria-haspopup={entry.popup ? 'dialog' : undefined}
          aria-expanded={entry.popup ? entry.popup.open : undefined}
          // With labels each button keeps its natural width and shares the rest; icons share equally.
          className={`${buttonClass} ${labels ? 'flex-auto' : 'flex-1'} transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${entry.active || entry.popup?.open
            ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40'
            : 'text-fw-text hover:bg-fw-hover dark:text-fw-text-strong'}`}
        >
          {content(entry, labels)}
        </button>
      ))}
      {/* Natural widths with labels, for the all-or-nothing switch. */}
      <div ref={measureRef} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex h-0 w-max overflow-hidden" style={{ gap: GAP }}>
        {entries.map(entry => <span key={entry.key} className={`${buttonClass} shrink-0`}>{content({ ...entry, decoration: null }, true)}</span>)}
      </div>
    </nav>
  )
}
