import type { ReactNode } from 'react'

/**
 * What a Management view shows without content.
 * - `section`: nothing exists yet. An icon, a title, one sentence and at most one action, near the
 *   top of the content.
 * - `filtered`: the filters hide everything. One line and a Clear filters action.
 * - `detail`: a list has items but none is selected.
 */
export default function EmptyState({ variant = 'section', icon, title, description, action, className = '' }: {
  variant?: 'section' | 'filtered' | 'detail'
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
}) {
  if (variant === 'filtered') {
    return (
      <div data-empty-state="filtered" className={`flex flex-wrap items-center justify-center gap-x-3 gap-y-2 px-4 py-8 text-center text-fw-control text-fw-text-muted ${className}`}>
        <span>{title}</span>{action}
      </div>
    )
  }
  return (
    <div data-empty-state={variant}
      className={`flex flex-col items-center px-6 text-center ${variant === 'detail' ? 'min-h-[200px] justify-center py-8' : 'py-12'} ${className}`}>
      {icon ? <span aria-hidden="true" className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-fw-surface-sunken text-fw-text-muted [&>svg]:h-5 [&>svg]:w-5">{icon}</span> : null}
      <p className={`${variant === 'detail' ? 'text-fw-control font-medium text-fw-text' : 'text-fw-ui font-semibold text-fw-text-strong'}`}>{title}</p>
      {description ? <p className="mt-1 max-w-[420px] text-fw-small text-fw-text-muted">{description}</p> : null}
      {action ? <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  )
}
