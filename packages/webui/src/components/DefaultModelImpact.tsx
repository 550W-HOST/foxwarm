import { useI18n } from '../i18n/react'

interface ImpactModel {
  key: string
  label: string
  /** USD per million tokens; absent when the model has no price data. */
  pricing?: { input: number; cached: number; output: number }
}

/** `POST /setup/models/default-impact`: what saving a models YAML draft does to the default model. */
export type DefaultModelImpact =
  | { changed: false }
  | { changed: true; from: ImpactModel; to: ImpactModel; sessions: number; timers: number }

const usd = (value: number) => `$${Number(value.toFixed(4))}`

/** The body of the confirmation before a save that moves Sessions or timers to a new default model. */
export default function DefaultModelImpactDetails({ impact }: { impact: Extract<DefaultModelImpact, { changed: true }> }) {
  const { t } = useI18n()
  const sessions = t('setup.models.impact.sessions', { count: impact.sessions })
  const timers = t('setup.models.impact.timers', { count: impact.timers })
  const priced = impact.from.pricing || impact.to.pricing
  return (
    <div data-default-model-impact className="space-y-3">
      <p>{t('common.sentences', {
        first: impact.sessions && impact.timers
          ? t('setup.models.impact.both', { sessions, timers })
          : t('setup.models.impact.one', { items: impact.sessions ? sessions : timers }),
        second: t('setup.models.impact.who'),
      })}</p>
      <dl className="divide-y divide-fw-border rounded-fw-md border border-fw-border">
        {([['current', impact.from], ['new', impact.to]] as const).map(([side, model]) => (
          <div key={side} data-impact-model={side} className="flex gap-3 px-3 py-2">
            <dt className="w-14 shrink-0 text-fw-small text-fw-text-muted">{t(side === 'current' ? 'setup.models.impact.current' : 'setup.models.impact.new')}</dt>
            <dd className="min-w-0 flex-1">
              <div className="break-words font-medium text-fw-text-strong">{model.label}</div>
              {model.key !== model.label && <div className="break-all font-mono text-fw-small text-fw-text-muted">{model.key}</div>}
              {model.pricing && <div data-impact-price className="mt-0.5 text-fw-small tabular-nums text-fw-text">{t('setup.models.impact.price', {
                input: usd(model.pricing.input), cached: usd(model.pricing.cached), output: usd(model.pricing.output),
              })}</div>}
            </dd>
          </div>
        ))}
      </dl>
      {priced && <p className="text-fw-small text-fw-text-muted">{t('platformModels.prices')}</p>}
    </div>
  )
}
