import type { ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { useBelowTabStrip } from './WorkbenchPaneContext'

interface ContentHeaderProps {
  icon: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  onBack?: () => void
  /** On a phone: how many other Sessions wait for the user. */
  backCount?: number
  sticky?: boolean
  compact?: boolean
  below?: ReactNode
}

/** The number on a phone header's button: Sessions that wait for the user. The button's name says it. */
export function HeaderCount({ count }: { count: number }) {
  return count > 0 ? <span aria-hidden="true" data-header-count={count} className="mobile-header-count">{count > 99 ? '99+' : count}</span> : null
}

export default function ContentHeader({ icon, title, subtitle, actions, onBack, backCount = 0, sticky = false, compact = false, below }: ContentHeaderProps) {
  const { t } = useI18n()
  const belowTabStrip = useBelowTabStrip()
  if (compact) return (
    <div data-mobile-chat-header className="mobile-chat-floating-header mobile-top-fade pointer-events-none absolute inset-x-0 top-0 z-40">
      <div className="grid min-w-0 grid-cols-[84px_minmax(0,1fr)_84px] items-center gap-1 px-3 py-2">
        {onBack && <button type="button" onClick={onBack} data-tooltip={t('chat.header.back')} aria-label={backCount ? t('chat.header.backWaiting', { count: backCount }) : t('chat.header.back')} className="mobile-glass-surface mobile-header-back pointer-events-auto relative inline-flex h-11 w-11 shrink-0 items-center justify-center text-fw-text-strong"><ArrowLeft size={20} /><HeaderCount count={backCount} /></button>}
        {!onBack && <span aria-hidden="true" />}
        <div className="flex min-w-0 flex-col items-center">
          <h1 className={`w-full min-w-0 truncate text-center text-sm font-semibold text-fw-text-strong ${subtitle ? 'leading-5' : ''}`}>{title}</h1>
          {subtitle && <div data-mobile-header-subtitle className="pointer-events-auto flex min-w-0 max-w-full text-fw-small leading-4 text-fw-text-muted">{subtitle}</div>}
        </div>
        {actions ? <div className="mobile-glass-surface mobile-header-capsule pointer-events-auto justify-self-end flex h-11 shrink-0 items-center gap-0 px-0.5">
          {actions && <div className="mobile-header-actions flex shrink-0 items-center">{actions}</div>}
        </div> : <span aria-hidden="true" />}
      </div>
      {below && <div className="pointer-events-auto px-3 pb-3">{below}</div>}
    </div>
  )
  // The tab above names the content, so the row holds only its details and actions.
  if (belowTabStrip) return (
    <div data-content-header data-tooltip-side="bottom" className={`${sticky ? 'sticky top-0 z-40 ' : ''}border-b border-fw-border bg-fw-workbench-header-surface`}>
      <div className="flex h-10 items-center gap-3 pl-3.5 pr-2">
        <div className="min-w-0 flex-1 truncate text-sm text-fw-text-muted">{subtitle}</div>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {below && <div className="px-3 pb-3">{below}</div>}
    </div>
  )
  return (
    <div data-content-header data-tooltip-side="bottom" className={`${sticky ? 'sticky top-0 z-40 ' : ''}border-b border-fw-border bg-fw-workbench-header-surface`}>
      <div className="flex h-16 items-center justify-between gap-3 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {onBack && (
            <button
              onClick={onBack}
              className="p-2 rounded-lg text-fw-text hover:bg-fw-hover dark:text-fw-text dark:hover:bg-fw-hover"
              aria-label={t('chat.header.back')} data-tooltip
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-fw-neutral-surface text-fw-text dark:bg-fw-surface-raised/70 dark:text-fw-text-strong">
            {icon}
          </div>
          <div className="min-w-0">
            <div data-content-header-title className="truncate text-lg font-semibold text-fw-text-strong">{title}</div>
            {subtitle && (
              <div className="truncate text-sm text-fw-text-muted">
                {subtitle}
              </div>
            )}
          </div>
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>

      {below && (
        <div className="px-3 pb-3">
          {below}
        </div>
      )}
    </div>
  )
}
