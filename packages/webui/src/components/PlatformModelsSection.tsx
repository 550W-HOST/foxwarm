import { useI18n } from '../i18n/react'
import { formatCount, formatDateTime } from '../i18n/format'
import type { PlatformUsage } from '../platformUsage'

const usd = (value: number, maximumFractionDigits = 2) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits }).format(value)

/** Setup › Models: the deployment's models for this tenant, read-only, with this week's budget. */
export default function PlatformModelsSection({ usage }: { usage: PlatformUsage }) {
  const { t } = useI18n()
  const off = usage.budgetUsd <= 0
  const exhausted = !off && usage.spentUsd >= usage.budgetUsd
  const share = off ? 0 : Math.min(1, usage.spentUsd / usage.budgetUsd)
  const reset = formatDateTime(new Date(usage.periodEnd), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  // Prices are per million tokens; show cents, or the fraction a cheap rate needs.
  const price = (value: number | null) => (value === null ? '—' : usd(value, 4))
  return (
    <section data-platform-models aria-labelledby="setup-platform-models-title" className="mb-8 shrink-0">
      <h2 id="setup-platform-models-title" className="text-base font-semibold text-fw-text-strong">{t('platformModels.title')}</h2>
      <p className="mt-1 text-sm text-fw-text">{t('platformModels.subtitle')}</p>

      <div data-platform-budget className="mt-4 max-w-xl">
        {off ? (
          <p className="text-sm text-fw-text">{t('platformModels.off')}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
              <span className="font-medium text-fw-text-strong">{t('platformModels.usage', { spent: usd(usage.spentUsd), budget: usd(usage.budgetUsd) })}</span>
              <span className="text-fw-text-muted">{t('platformModels.resets', { time: reset })}</span>
            </div>
            <div aria-hidden="true" className="mt-2 h-1.5 overflow-hidden rounded-full bg-fw-surface-sunken">
              <div className={`h-full rounded-full ${exhausted ? 'bg-fw-warning' : 'bg-fw-accent'}`} style={{ width: `${share * 100}%` }} />
            </div>
            {exhausted && <p role="status" className="mt-2 text-sm text-fw-warning">{t('platformModels.exhausted')}</p>}
          </>
        )}
      </div>

      {usage.models.length > 0 && (
        <div className="mt-4 overflow-x-auto rounded-lg border border-fw-border-muted">
          <table className="w-full min-w-[32rem] text-left text-sm">
            <thead className="text-xs text-fw-text-muted">
              <tr className="border-b border-fw-border-muted">
                <th scope="col" className="px-3 py-2 font-medium">{t('platformModels.model')}</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">{t('platformModels.context')}</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">{t('platformModels.input')}</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">{t('platformModels.cached')}</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">{t('platformModels.output')}</th>
              </tr>
            </thead>
            <tbody>
              {usage.models.map((model) => (
                <tr key={model.key} data-platform-model={model.key} className="border-t border-fw-border-muted first:border-t-0">
                  <td className="px-3 py-2">
                    <div className="font-medium text-fw-text-strong">{model.label}</div>
                    {model.label !== model.key && <div className="font-mono text-xs text-fw-text-muted">{model.key}</div>}
                    {model.longContext && (
                      <div data-platform-long-context className="mt-0.5 text-xs text-fw-text-muted">
                        {t('platformModels.longContext', { tokens: formatCount(model.longContext.aboveInputTokens, { notation: 'compact', maximumFractionDigits: 1 }), input: price(model.longContext.input), output: price(model.longContext.output) })}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{model.contextLimit === null ? '—' : formatCount(model.contextLimit, { notation: 'compact', maximumFractionDigits: 1 })}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{price(model.pricing.input)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{price(model.pricing.cached)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{price(model.pricing.output)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {usage.models.length > 0 && <p className="mt-2 text-xs text-fw-text-muted">{t('platformModels.prices')}</p>}
    </section>
  )
}
