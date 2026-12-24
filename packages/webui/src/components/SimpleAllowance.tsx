import { useI18n } from '../i18n/react'
import { formattingLocale } from '../i18n/format'
import { allowanceUsedShare, type PlatformUsage } from '../platformUsage'
import { formatPeriodTime } from './PlatformBudget'

/**
 * Simple mode's menu row for this week's free allowance on platform models: the share used, a bar,
 * when it renews and what happens once it is used up. Amounts stay in Model settings, which the
 * row opens.
 */
export default function SimpleAllowance({ usage, onOpen }: { usage: PlatformUsage; onOpen: () => void }) {
  const { t } = useI18n()
  const off = usage.budgetUsd <= 0
  const exhausted = !off && usage.spentUsd >= usage.budgetUsd
  const share = allowanceUsedShare(usage)
  const percent = new Intl.NumberFormat(formattingLocale(), { style: 'percent', maximumFractionDigits: 0 }).format(share)
  return (
    <button type="button" data-simple-allowance={off ? 'off' : exhausted ? 'exhausted' : 'available'} onClick={onOpen}
      className="block w-full border-b border-fw-border px-4 py-3 text-left hover:bg-fw-hover">
      <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-xs font-medium text-fw-text-muted">
          {t('simple.allowance.title')}
          {!off && <> · <span data-simple-allowance-used className={`tabular-nums ${exhausted ? 'text-fw-warning' : 'text-fw-text-strong'}`}>{exhausted ? t('simple.allowance.usedUp') : t('simple.allowance.used', { percent })}</span></>}
        </span>
        {!off && <span data-simple-allowance-renews className="text-xs text-fw-text-muted">{t('simple.allowance.renews', { time: formatPeriodTime(usage.periodEnd) })}</span>}
      </span>
      {off ? (
        <span className="mt-1 block text-sm text-fw-text">{t('platformModels.off')}</span>
      ) : (
        <>
          <span aria-hidden="true" className="mt-2 block h-1.5 overflow-hidden rounded-full bg-fw-surface-sunken">
            <span className={`block h-full rounded-full ${share > 0 ? 'min-w-1.5' : ''} ${exhausted ? 'bg-fw-warning' : 'bg-fw-accent'}`} style={{ width: `${share * 100}%` }} />
          </span>
          <span className="mt-1.5 block text-xs text-fw-text-muted">{t(exhausted ? 'simple.allowance.paused' : 'simple.allowance.consequence')}</span>
        </>
      )}
    </button>
  )
}
