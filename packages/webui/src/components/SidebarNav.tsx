import { useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type Ref } from 'react'
import { navLabelsFit } from '../nodeLaunch'
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'

export interface SidebarNavEntry {
  key: string
  icon: ComponentType<{ className?: string }>
  label: string
  active?: boolean
  onClick: () => void
  /** Shown after the icon (and label), such as a count. */
  trailing?: ReactNode
  /** What `trailing` says, for the tooltip. */
  detail?: string
  /** Overlaid on the icon, such as an attention dot. */
  decoration?: ReactNode
  buttonRef?: Ref<HTMLButtonElement>
  /** For a button that opens a popover. */
  popup?: { open: boolean }
}

const GAP = 4
const buttonClass = 'flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-md text-sm font-medium whitespace-nowrap'
// Least padding; a row with room spreads the rest over its buttons.
const padding = (mode: NavLabelMode) => mode === 'labels' ? 'px-1' : 'px-1.5'

type NavLabelMode = 'full' | 'labels' | 'icons'

/**
 * The Sidebar's navigation: one row of buttons with tooltips. When the row is wide enough it shows
 * every label beside its icon; when only the labels fit (English at the default width), the labels
 * alone; otherwise icons alone. All buttons switch together, so a label is never cut. The row
 * measures its own width, so it follows Sidebar resizing rather than the viewport.
 */
export function SidebarNavRow({ entries }: { entries: SidebarNavEntry[] }) {
  const { t } = useI18n()
  const rowRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<NavLabelMode>('icons')
  const labels = mode !== 'icons'
  useLayoutEffect(() => {
    const row = rowRef.current
    const measure = measureRef.current
    if (!row || !measure) return
    const update = () => {
      const widths = [...measure.children].map(child => child.getBoundingClientRect().width)
      const full = widths.slice(0, entries.length), bare = widths.slice(entries.length)
      setMode(navLabelsFit(row.clientWidth, full, GAP) ? 'full' : navLabelsFit(row.clientWidth, bare, GAP) ? 'labels' : 'icons')
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(row)
    observer.observe(measure)
    return () => observer.disconnect()
  }, [entries.length])

  // The decoration (an attention dot) sits on the icon, or on the label when it stands alone.
  const content = (entry: SidebarNavEntry, shown: NavLabelMode) => {
    const Icon = entry.icon
    return (
      <>
        {shown !== 'labels' && <span className="relative inline-flex shrink-0">
          <Icon className="h-4 w-4" />
          {entry.decoration}
        </span>}
        {shown !== 'icons' ? <span className={shown === 'labels' ? 'relative' : undefined}>{entry.label}{shown === 'labels' ? entry.decoration : null}</span> : null}
        {entry.trailing}
      </>
    )
  }

  return (
    <nav ref={rowRef} className="relative flex items-center" style={{ gap: GAP }} aria-label={t('sidebar.nav.label')} data-sidebar-nav-list data-sidebar-nav-labels={labels ? mode : undefined}>
      {entries.map(entry => (
        <button
          key={entry.key}
          ref={entry.buttonRef}
          type="button"
          data-sidebar-nav={entry.key}
          data-active={entry.active || undefined}
          onClick={entry.onClick}
          aria-label={labels ? undefined : entry.label}
          // Beside a label, `trailing` is already part of the button's name.
          {...(labels ? { 'data-tooltip': entry.detail ? true : undefined, 'data-tooltip-detail': entry.detail } : tooltip({ name: entry.label, detail: entry.detail }))}
          aria-current={entry.active && !entry.popup ? 'page' : undefined}
          aria-haspopup={entry.popup ? 'dialog' : undefined}
          aria-expanded={entry.popup ? entry.popup.open : undefined}
          // Each button keeps its natural width and shares the rest.
          className={`${buttonClass} ${padding(mode)} flex-auto transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${entry.active || entry.popup?.open
            ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40'
            : 'text-fw-text hover:bg-fw-hover dark:text-fw-text-strong'}`}
        >
          {content(entry, mode)}
        </button>
      ))}
      {/* Natural widths with icons and labels, then with labels alone, for the row-wide switch. */}
      <div ref={measureRef} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex h-0 w-max overflow-hidden" style={{ gap: GAP }}>
        {(['full', 'labels'] as const).flatMap(shown => entries.map(entry => <span key={`${shown}:${entry.key}`} className={`${buttonClass} ${padding(shown)} shrink-0`}>{content({ ...entry, decoration: null }, shown)}</span>))}
      </div>
    </nav>
  )
}
