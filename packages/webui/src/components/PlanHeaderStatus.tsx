import { ChevronDown, ListChecks } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { planProgress, type SessionPlan } from '../sessionPlan'

const PLAN_STATUS_KEYS = {
  running: 'plan.planStatus.running', waiting: 'plan.planStatus.waiting', done: 'plan.planStatus.done',
  cancelled: 'plan.planStatus.cancelled', failed: 'plan.planStatus.failed',
} as const

/**
 * A Session plan's status in the Session header: the status badge (with the summary in its
 * tooltip and accessible name), the step progress and the strip's collapse toggle. On a phone
 * width it shows only the compact badge.
 */
export default function PlanHeaderStatus({ sessionId, plan, expanded, onToggle, isMobile }: {
  sessionId: string
  plan: SessionPlan
  expanded: boolean
  onToggle: () => void
  isMobile: boolean
}) {
  const { t } = useI18n()
  const statusLabel = t(PLAN_STATUS_KEYS[plan.status])
  const summary = plan.summary
  const badgeTitle = summary ? `${statusLabel} · ${summary}` : statusLabel
  const badgeAria = summary ? `${statusLabel}: ${summary}` : statusLabel
  const tone = plan.status === 'waiting' ? 'bg-fw-warning-surface text-fw-warning'
    : plan.status === 'failed' ? 'bg-fw-danger-surface text-fw-danger'
      : plan.status === 'done' ? 'bg-fw-success-surface text-fw-success'
        : 'bg-fw-accent-surface/60 text-fw-accent'
  return (
    <div data-plan-header={sessionId} className="flex min-w-0 shrink-0 items-center gap-2">
      {!isMobile && <ListChecks aria-hidden="true" className="h-4 w-4 shrink-0 text-fw-text-muted" />}
      <span data-plan-status={plan.status} role="status" aria-label={badgeAria} title={badgeTitle}
        className={`shrink-0 rounded-full px-2 py-0.5 font-medium ${isMobile ? 'text-[11px]' : 'text-xs'} ${tone}`}>
        {statusLabel}
      </span>
      {!isMobile && (
        <>
          <span data-plan-progress className="shrink-0 text-xs text-fw-text-muted tabular-nums">{t('plan.progress', planProgress(plan))}</span>
          <button type="button" data-plan-toggle aria-expanded={expanded} onClick={onToggle}
            aria-label={expanded ? t('plan.collapse') : t('plan.expand')} title={expanded ? t('plan.collapse') : t('plan.expand')}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fw-text-muted hover:bg-fw-hover">
            <ChevronDown aria-hidden="true" className={`h-4 w-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </button>
        </>
      )}
    </div>
  )
}
