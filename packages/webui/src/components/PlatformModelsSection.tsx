import { RotateCcw } from 'lucide-react'
import { useId } from 'react'
import { formatCount } from '../i18n/format'
import { useI18n } from '../i18n/react'
import type { PlatformModel, PlatformUsage } from '../platformUsage'
import { modelInlineFieldClass, WebSearchBadge } from './modelUiHelpers'
import { formatTokenCount } from '../setupModels'
import { ModelFamilyMark } from './BrandMarks'
import PlatformBudget, { formatPlatformUsd as usd } from './PlatformBudget'

type ContextEditor = {
  limits: ReadonlyMap<string, number> | null
  onLimitChange: (key: string, limit: number | null) => void
}

function ContextSize({ model, limits, onLimitChange }: ContextEditor & { model: PlatformModel }) {
  const { t } = useI18n()
  const hintId = useId()
  const { key, defaultContextLimit, maxContextLimit } = model
  if (!limits || defaultContextLimit === null || maxContextLimit === null || model.contextLimit === null) {
    return formatTokenCount(model.contextLimit)
  }
  const value = limits.get(key)
  const invalid = value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > maxContextLimit)
  return (
    <>
      <div className="flex items-center justify-end gap-1">
        {value !== undefined && (
          <button
            type="button"
            data-context-reset
            aria-label={t('platformModels.resetContext', { model: key })}
            title={t('platformModels.resetContext', { model: key })}
            onClick={() => onLimitChange(key, null)}
            className="rounded-md p-2 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        )}
        <input
          inputMode="numeric"
          aria-label={t('platformModels.contextLabel', { model: key })}
          aria-describedby={hintId}
          aria-invalid={invalid}
          className={`${modelInlineFieldClass} w-28 text-right tabular-nums placeholder:text-fw-text-muted aria-invalid:border-fw-danger-border`}
          placeholder={String(defaultContextLimit)}
          value={value ?? ''}
          onChange={({ target }) => {
            if (!target.value) onLimitChange(key, null)
            else if (/^\d+$/.test(target.value) && Number.isSafeInteger(Number(target.value))) onLimitChange(key, Number(target.value))
          }}
        />
      </div>
      <div id={hintId} className="mt-1 text-[11px] text-fw-text-muted">
        {defaultContextLimit === maxContextLimit
          ? t('platformModels.contextMax', { max: formatCount(maxContextLimit) })
          : t('platformModels.contextRange', { standard: formatCount(defaultContextLimit), max: formatCount(maxContextLimit) })}
        {invalid && (
          <div role="alert" className="ml-auto mt-1 max-w-48 whitespace-normal text-fw-danger">
            {t('platformModels.contextInvalid', { max: formatCount(maxContextLimit), current: formatCount(model.contextLimit) })}
          </div>
        )}
      </div>
    </>
  )
}

/** Management › Models: platform offerings, this week's budget and tenant context settings. */
export default function PlatformModelsSection({ usage, limits, onLimitChange, onOpenYaml }: ContextEditor & {
  usage: PlatformUsage
  onOpenYaml: () => void
}) {
  const { t } = useI18n()
  // Prices are per million tokens; show cents, or the fraction a cheap rate needs.
  const price = (value: number | null) => (value === null ? '—' : usd(value, 4))
  const numeric = 'whitespace-nowrap py-2.5 pl-3 text-right tabular-nums text-fw-text'
  return (
    <div data-platform-models className="mt-4 space-y-4">
      <PlatformBudget usage={usage} />

      {usage.models.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-fw-border px-4 py-3">
            <h3 className="text-sm font-semibold text-fw-text-strong">{t('platformModels.listTitle')}</h3>
            <span data-platform-prices className="text-[11px] text-fw-text-muted">{t('platformModels.prices')}</span>
            <p className="w-full text-xs text-fw-text-muted">
              {t('platformModels.contextHint')}
              {!limits && <button type="button" onClick={onOpenYaml} className="ml-2 text-fw-accent hover:underline">{t('setup.models.openYaml')}</button>}
            </p>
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
                    <td className="min-w-[10rem] py-2.5 pl-9 pr-3 sm:min-w-[13rem]">
                      {/* Platform connections show no service mark: only the model's family, by its ID. */}
                      <div className="relative flex flex-wrap items-center gap-1.5 font-medium text-fw-text-strong">
                        <ModelFamilyMark modelId={model.key} className="absolute -left-6 top-0" />
                        <span>{model.label}</span>
                        {model.webSearch && <WebSearchBadge />}
                      </div>
                      {model.label !== model.key && <div className="mt-0.5 font-mono text-[11px] text-fw-text-muted">{model.key}</div>}
                      {model.longContext && (
                        <div data-platform-long-context className="mt-0.5 text-[11px] text-fw-text-muted">
                          {t('platformModels.longContext', { tokens: formatTokenCount(model.longContext.aboveInputTokens), input: price(model.longContext.input), output: price(model.longContext.output) })}
                        </div>
                      )}
                    </td>
                    <td className={`${numeric} pr-3`}>
                      <ContextSize model={model} limits={limits} onLimitChange={onLimitChange} />
                    </td>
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
