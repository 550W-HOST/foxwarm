import type { ReactNode } from 'react'

/**
 * A region title in Management: sentence case, semibold, never uppercase. `page` titles a region of
 * a section page; `inspector` titles a sub-section of a detail pane, one step smaller because it
 * sits beside compact controls. There is no third level.
 */
export default function SectionHeading({ title, description, action, level = 'page', id, className = '' }: {
  title: ReactNode
  description?: ReactNode
  /** Controls at the trailing edge, such as a compact Add button or a link. */
  action?: ReactNode
  level?: 'page' | 'inspector'
  id?: string
  className?: string
}) {
  const Heading = level === 'page' ? 'h2' : 'h3'
  return (
    <div className={`flex min-w-0 items-start justify-between gap-3 ${className}`} data-section-heading={level}>
      <div className="min-w-0">
        <Heading id={id} className={`${level === 'page' ? 'text-fw-ui' : 'text-fw-control'} font-semibold text-fw-text-strong`}>{title}</Heading>
        {description ? <p className="mt-0.5 text-fw-small text-fw-text-muted">{description}</p> : null}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  )
}
