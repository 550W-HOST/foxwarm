import { useI18n } from '../i18n/react'
import { formatDateTime } from '../i18n/format'
import type { PlatformUsage } from '../platformUsage'
import { formatTokenCount } from '../setupModels'
import { ModelFamilyMark } from './BrandMarks'

const usd = (value: number, maximumFractionDigits = 2) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits }).format(value)

/**
 * Management › Models, platform view: this week's budget and the deployment's models for this
 * tenant, read-only, in the same card and table language as the tenant's provider cards.
 */
export default function PlatformModelsSection({ usage }: { usage: PlatformUsage }) {
  const { t } = useI18n()
  const off = usage.budgetUsd <= 0
  const exhausted = !off && usage.spentUsd >= usage.budgetUsd
  const share = off ? 0 : Math.min(1, usage.spentUsd / usage.budgetUsd)
  const reset = formatDateTime(new Date(usage.periodEnd), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  // Prices are per million tokens; show cents, or the fraction a cheap rate needs.
  const price = (value: number | null) => (value === null ? '—' : usd(value, 4))
  const numeric = 'whitespace-nowrap py-2.5 pl-3 text-right tabular-nums text-fw-text'
  return (
    <div data-platform-models className="mt-4 space-y-4">
      <div data-platform-budget className="rounded-xl border border-fw-border bg-fw-surface px-4 py-3">
        {off ? (
          <p className="text-sm text-fw-text">{t('platformModels.off')}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <span className="text-sm font-semibold tabular-nums text-fw-text-strong">{t('platformModels.usage', { spent: usd(usage.spentUsd), budget: usd(usage.budgetUsd) })}</span>
              <span className="text-xs text-fw-text-muted">{t('platformModels.resets', { time: reset })}</span>
            </div>
            <div aria-hidden="true" className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-fw-surface-sunken">
              <div className={`h-full rounded-full ${share > 0 ? 'min-w-1.5' : ''} ${exhausted ? 'bg-fw-warning' : 'bg-fw-accent'}`} style={{ width: `${share * 100}%` }} />
            </div>
            {exhausted && <p role="status" className="mt-2 text-xs font-medium text-fw-warning">{t('platformModels.exhausted')}</p>}
          </>
        )}
      </div>

      {usage.models.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-fw-border px-4 py-3">
            <h3 className="text-sm font-semibold text-fw-text-strong">{t('platformModels.listTitle')}</h3>
            <span data-platform-prices className="text-[11px] text-fw-text-muted">{t('platformModels.prices')}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="whitespace-nowrap">
                <tr className="border-b border-fw-border bg-fw-surface-sunken/70 text-fw-text-muted">
                  <th scope="col" className="py-2 pl-9 pr-3 font-medium">{t('platformModels.model')}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t('platformModels.context')}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t('platformModels.input')}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{t('platformModels.cached')}</th>
                  <th scope="col" className="py-2 pl-3 pr-4 text-right font-medium">{t('platformModels.output')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-fw-border">
                {usage.models.map((model) => (
                  <tr key={model.key} data-platform-model={model.key}>
                    <td className="min-w-[13rem] py-2.5 pl-9 pr-3">
                      {/* Platform connections show no service mark: only the model's family, by its ID. */}
                      <div className="relative font-medium text-fw-text-strong">
                        <ModelFamilyMark modelId={model.key} className="absolute -left-6 top-0" />
                        {model.label}
                      </div>
                      {model.label !== model.key && <div className="mt-0.5 font-mono text-[11px] text-fw-text-muted">{model.key}</div>}
                      {model.longContext && (
                        <div data-platform-long-context className="mt-0.5 text-[11px] text-fw-text-muted">
                          {t('platformModels.longContext', { tokens: formatTokenCount(model.longContext.aboveInputTokens), input: price(model.longContext.input), output: price(model.longContext.output) })}
                        </div>
                      )}
                    </td>
                    <td className={`${numeric} pr-3`}>{formatTokenCount(model.contextLimit)}</td>
                    <td className={`${numeric} pr-3`}>{price(model.pricing.input)}</td>
                    <td className={`${numeric} pr-3`}>{price(model.pricing.cached)}</td>
                    <td className={`${numeric} pr-4`}>{price(model.pricing.output)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
