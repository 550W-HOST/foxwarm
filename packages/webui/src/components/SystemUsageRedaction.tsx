import { ShieldCheck } from 'lucide-react'
import { USAGE_TABLE_FIRST_COLUMN as STICKY_FIRST } from './SystemShared'
import { formatUsageNumber } from './TokenUsageDetails'
import { usageGroupLabel, type UsageGroup, type UsageReport } from '../usageOverview'
import {
  formatRedactionFailure, formatRedactionLabel, redactionFailureCount, type UsageRedaction,
} from '../textRedaction'
import { formatCount, formatDuration, t } from '../i18n'
import { useI18n } from '../i18n/react'

// Average detection time, in the units of the usage details.
const formatDetection = (milliseconds: number) =>
  milliseconds < 1000 ? t('systemUsage.redaction.ms', { value: Math.round(milliseconds) })
    : milliseconds < 10_000 ? t('systemUsage.redaction.seconds', { value: (milliseconds / 1000).toFixed(1) })
      : formatDuration(milliseconds)

const entries = (values: Record<string, number>) => Object.entries(values).filter(([, value]) => value > 0).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))

function Counts({ values, format, tone = 'normal', label }: { values: Record<string, number>; format: (key: string) => string; tone?: 'normal' | 'warning'; label: string }) {
  const items = entries(values)
  if (!items.length) return null
  return (
    <ul aria-label={label} className="flex flex-wrap gap-1.5">
      {items.map(([key, value]) => (
        <li key={key} className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] ${tone === 'warning' ? 'bg-fw-warning-surface text-fw-warning' : 'bg-fw-surface-sunken text-fw-text'}`} data-redaction-count={key}>
          <span>{format(key)}</span>
          <span className="font-medium tabular-nums">{formatCount(value)}</span>
        </li>
      ))}
    </ul>
  )
}

const averageDetection = (redaction: UsageRedaction) => redaction.attempts ? redaction.detectionMs / redaction.attempts : 0
const cacheShare = (redaction: UsageRedaction) => redaction.slots ? `${Math.round(redaction.cachedSlots / redaction.slots * 100)}%` : '—'

function Stat({ label, value, detail, data }: { label: string; value: string; detail?: string; data: string }) {
  return (
    <div className="min-w-0" data-redaction-stat={data}>
      <div className="text-[10px] text-fw-text-muted">{label}</div>
      <strong className="mt-1 block text-lg font-semibold tabular-nums leading-none text-fw-text-strong">{value}</strong>
      {detail ? <div className="mt-1 truncate text-[11px] text-fw-text-muted">{detail}</div> : null}
    </div>
  )
}

/** System › Usage: what text redaction replaced and how detection performed, by the current grouping. */
export default function SystemUsageRedaction({ report, groupingLabel }: { report: UsageReport; groupingLabel: string }) {
  const { t } = useI18n()
  const redaction = report.total.redaction
  if (!redaction) return null
  const failures = redactionFailureCount(redaction)
  const groups = (report.groups || []).filter((group): group is UsageGroup & { usage: { redaction: UsageRedaction } } => !!group.usage.redaction)
  return (
    <section className="rounded-xl border border-fw-border bg-fw-surface" data-usage-redaction>
      <div className="space-y-4 p-4">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-fw-text-strong"><ShieldCheck className="h-3.5 w-3.5 text-fw-text-muted" aria-hidden="true" />{t('systemUsage.redaction.title')}</h2>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <Stat data="requests" label={t('systemUsage.redaction.requests')} value={formatCount(redaction.attempts)} />
          <Stat data="replacements" label={t('systemUsage.redaction.replacements')} value={formatCount(redaction.replacements)}
            detail={redaction.literal ? t('systemUsage.redaction.known', { count: formatCount(redaction.literal) }) : undefined} />
          <Stat data="detection" label={t('systemUsage.redaction.detectionTime')} value={redaction.attempts ? formatDetection(averageDetection(redaction)) : '—'}
            detail={redaction.attempts ? t('systemUsage.redaction.perRequestCached', { share: cacheShare(redaction) }) : undefined} />
          <Stat data="failures" label={t('systemUsage.redaction.failures')} value={formatCount(failures)}
            detail={failures ? t('systemUsage.redaction.notSent') : undefined} />
        </div>
        <Counts label={t('systemUsage.redaction.byType')} values={redaction.labels} format={formatRedactionLabel} />
        <Counts label={t('systemUsage.redaction.byReason')} values={redaction.failures} format={formatRedactionFailure} tone="warning" />
      </div>
      {groups.length ? (
        <div className="overflow-x-auto rounded-b-xl border-t border-fw-border-muted" data-usage-table-scroll>
        <table className="w-full min-w-[20rem] text-xs md:table-fixed" data-usage-redaction-groups>
          <thead className="border-b border-fw-border-muted text-left text-[10px] text-fw-text-muted">
            <tr>
              <th className={`${STICKY_FIRST} px-4 py-2 font-medium`}>{groupingLabel}</th>
              <th className="whitespace-nowrap px-2 py-2 text-right font-medium md:w-24">{t('systemUsage.column.requests')}</th>
              <th className="whitespace-nowrap px-2 py-2 text-right font-medium md:w-28">{t('systemUsage.redaction.replacements')}</th>
              <th className="hidden whitespace-nowrap px-2 py-2 text-right font-medium sm:table-cell md:w-28">{t('systemUsage.redaction.detection')}</th>
              <th className="whitespace-nowrap py-2 pl-2 pr-4 text-right font-medium md:w-24 md:pl-4">{t('systemUsage.redaction.failuresColumn')}</th>
            </tr>
          </thead>
          <tbody>
            {groups.map(group => {
              const item = group.usage.redaction
              const groupFailures = redactionFailureCount(item)
              const failureTitle = entries(item.failures).map(([kind, value]) => `${formatRedactionFailure(kind)} ${value}`).join(', ')
              const labelTitle = entries(item.labels).map(([label, value]) => `${formatRedactionLabel(label)} ${value}`).join(', ')
              return (
                <tr key={`${group.kind}:${group.key ?? ''}`} className="border-b border-fw-border-muted last:border-0" data-usage-redaction-row={group.key ?? ''}>
                  <td className={`${STICKY_FIRST} truncate px-4 py-2 font-medium text-fw-text-strong`} title={group.key ?? undefined}>{usageGroupLabel(group)}</td>
                  <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-fw-text">{formatCount(item.attempts)}</td>
                  <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-fw-text" title={labelTitle || undefined}>{formatUsageNumber(item.replacements)}</td>
                  <td className="hidden whitespace-nowrap px-2 py-2 text-right tabular-nums text-fw-text sm:table-cell" title={t('systemUsage.redaction.perRequest')}>{item.attempts ? formatDetection(averageDetection(item)) : '—'}</td>
                  <td className={`whitespace-nowrap py-2 pl-2 pr-4 text-right tabular-nums md:pl-4 ${groupFailures ? 'text-fw-warning' : 'text-fw-text-muted'}`} title={failureTitle || undefined}>{formatCount(groupFailures)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
        </div>
      ) : null}
    </section>
  )
}
