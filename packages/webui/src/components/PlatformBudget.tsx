import { useI18n } from '../i18n/react'
import { formatDateTime } from '../i18n/format'
import type { PlatformUsage } from '../platformUsage'

export const formatPlatformUsd = (value: number, maximumFractionDigits = 2) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits }).format(value)

export const formatPeriodTime = (time: string) =>
  formatDateTime(new Date(time), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/**
 * This week's platform budget: spend against the budget, what is left, and the week's start and
 * reset in the browser's time zone. Models' platform view and Usage show the same card, so both
 * mean the same week by "this week".
 */
export default function PlatformBudget({ usage, usageView = false }: { usage: PlatformUsage; usageView?: boolean }) {
  const { t } = useI18n()
  const off = usage.budgetUsd <= 0
  const exhausted = !off && usage.spentUsd >= usage.budgetUsd
  const share = off ? 0 : Math.min(1, usage.spentUsd / usage.budgetUsd)
  return (
    <section data-platform-budget className="rounded-xl border border-fw-border bg-fw-surface px-4 py-3">
      {usageView && <h3 data-platform-budget-title className="mb-1 text-[10px] text-fw-text-muted">{t('platformModels.budgetTitle')}</h3>}
      {off ? (
        <p className="text-sm text-fw-text">{t('platformModels.off')}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <span data-platform-budget-used className="text-sm font-semibold tabular-nums text-fw-text-strong">{t('platformModels.usage', { spent: formatPlatformUsd(usage.spentUsd), budget: formatPlatformUsd(usage.budgetUsd) })}</span>
            <span data-platform-budget-reset className="text-xs text-fw-text-muted">{t('platformModels.resets', { time: formatPeriodTime(usage.periodEnd) })}</span>
          </div>
          <div aria-hidden="true" className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-fw-surface-sunken">
            <div className={`h-full rounded-full ${share > 0 ? 'min-w-1.5' : ''} ${exhausted ? 'bg-fw-warning' : 'bg-fw-accent'}`} style={{ width: `${share * 100}%` }} />
          </div>
          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
            {exhausted
              ? <p role="status" className="font-medium text-fw-warning">{t('platformModels.exhausted')}</p>
              : <span data-platform-budget-left className="tabular-nums text-fw-text">{t('platformModels.left', { amount: formatPlatformUsd(usage.budgetUsd - usage.spentUsd) })}</span>}
            <span data-platform-budget-start className="text-fw-text-muted">{t('platformModels.weekStart', { time: formatPeriodTime(usage.periodStart) })}</span>
          </div>
        </>
      )}
      {/* Usage totals also count the tenant's own models; the budget doesn't. */}
      {usageView && !off && <p data-platform-budget-scope className="mt-1 text-xs text-fw-text-muted">{t('platformModels.budgetScope')}</p>}
    </section>
  )
}
