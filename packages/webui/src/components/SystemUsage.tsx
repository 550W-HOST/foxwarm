import { useEffect, useMemo, useRef, useState } from 'react'
import { ExternalLink, ListFilter, X } from 'lucide-react'
import { useLocalDay, useUsageReport } from '../useUsageReport'
import { useMobileChatViewport } from '../chatPreferences'
import { useTheme } from '../theme/useTheme'
import { formatUsdCost } from '../usageCost'
import TokenUsageDetails from './TokenUsageDetails'
import SystemUsageRedaction from './SystemUsageRedaction'
import PlatformBudget from './PlatformBudget'
import { usePlatformBudget } from '../platformUsage'
import Select from './Select'
import { USAGE_TABLE_FIRST_COLUMN as STICKY_FIRST } from './SystemShared'
import {
  MAX_USAGE_DAYS, USAGE_GROUPINGS, USAGE_PERIODS, USAGE_SERIES_COLOR_COUNT, budgetWeekRange, toDateInput, usageBucketLabel,
  usageGroupDetail, usageGroupLabel, usageMetricValue, usageQuery, usageRange, usageRecordsBegin, usageSeries,
  usageSeriesColors, usageSeriesId, usageTokens,
  type UsageGroup, type UsageGrouping, type UsageMetric, type UsagePeriod, type UsageReport, type UsageSeries,
} from '../usageOverview'
import { formatCompactCount, formatCount, formatDateTime } from '../i18n'
import { useI18n } from '../i18n/react'
import SegmentedControl from './SegmentedControl'

const PERIOD_KEY = 'foxwarm.systemUsage.period'
const OTHER_SERIES = USAGE_SERIES_COLOR_COUNT - 1

// Requests from elsewhere (the status bar) apply once, not again when the section remounts.
let appliedRequest = 0

const storedPeriod = (): UsagePeriod => {
  try {
    const value = window.localStorage.getItem(PERIOD_KEY)
    return USAGE_PERIODS.some(item => item.id === value) ? value as UsagePeriod : 'month'
  } catch { return 'month' }
}

const formatDay = (time: number) => formatDateTime(time, { year: 'numeric', month: 'short', day: 'numeric' })
const seriesColor = (palette: string[], id: string, index: number) => id === 'other' ? palette[OTHER_SERIES] : palette[Math.min(index, OTHER_SERIES - 1)]

function UsageChart({ report, series, unit, metric, palette, phone }: { report: UsageReport; series: UsageSeries[]; unit: 'hour' | 'day'; metric: UsageMetric; palette: string[]; phone: boolean }) {
  const { t } = useI18n()
  const totals = report.buckets.map((_, index) => series.reduce((sum, item) => sum + item.values[index], 0))
  const max = Math.max(0, ...totals)
  const format = (value: number) => metric === 'cost' ? formatUsdCost(value) : t('systemUsage.tokensValue', { tokens: formatCompactCount(value) })
  const labelEvery = Math.max(1, Math.ceil(report.buckets.length / (phone ? 6 : 12)))
  return (
    <div data-usage-chart>
      <div className="flex h-40 items-end gap-px border-b border-fw-border-muted" role="img" aria-label={t(metric === 'cost' ? (unit === 'hour' ? 'systemUsage.chart.costPerHour' : 'systemUsage.chart.costPerDay') : (unit === 'hour' ? 'systemUsage.chart.tokensPerHour' : 'systemUsage.chart.tokensPerDay'))}>
        {report.buckets.map((_, index) => (
          <div key={index} title={`${usageBucketLabel(report.boundaries[index], unit)} · ${format(totals[index])}`} className="flex h-full min-w-0 flex-1 flex-col-reverse hover:bg-fw-hover" data-usage-bucket={index}>
            {max > 0 ? series.map((item, seriesIndex) => item.values[index] > 0 ? (
              <span key={item.id} data-usage-chart-series={item.id} className="block w-full" style={{ height: `${item.values[index] / max * 100}%`, minHeight: 1, background: seriesColor(palette, item.id, seriesIndex) }} />
            ) : null) : null}
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-px overflow-hidden text-[10px] text-fw-text-muted">
        {report.buckets.map((_, index) => (
          // A label runs on over the buckets after it, so one with fewer than a label's share of
          // buckets left would be cut off at the chart's edge.
          <span key={index} className="min-w-0 flex-1 whitespace-nowrap" data-usage-axis-label={index % labelEvery === 0 && report.buckets.length - index >= labelEvery ? '' : undefined}>{index % labelEvery === 0 && report.buckets.length - index >= labelEvery ? usageBucketLabel(report.boundaries[index], unit) : ''}</span>
        ))}
      </div>
      {series[0]?.id !== 'total' ? (
        <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-fw-text-muted">
          {series.map((item, index) => (
            <span key={item.id} data-usage-legend={item.id} className="inline-flex min-w-0 max-w-[16rem] items-center gap-1.5">
              <span aria-hidden="true" data-usage-legend-swatch={item.id} className="h-2 w-2 shrink-0 rounded-sm" style={{ background: seriesColor(palette, item.id, index) }} />
              <span className="truncate">{item.label}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function CostValue({ usage }: { usage: UsageGroup['usage'] }) {
  const { t } = useI18n()
  if (usage.cost === undefined) return <span className="text-fw-text-muted">{t('systemUsage.tokensOnly')}</span>
  return <span title={usage.unpricedRequests ? t('systemUsage.unpricedOf', { unpriced: usage.unpricedRequests, count: usage.requests }) : undefined}>
    {formatUsdCost(usage.cost)}{usage.unpricedRequests ? <span className="text-fw-warning"> *</span> : null}
  </span>
}

export interface SystemUsageProps {
  /** Selects a period when opened from elsewhere; a new nonce repeats the request. */
  request?: { period: UsagePeriod; nonce: number } | null
  onOpenSession: (sessionId: string) => void
}

export default function SystemUsage({ request, onOpenSession }: SystemUsageProps) {
  const { t } = useI18n()
  const phone = useMobileChatViewport()
  const { effectiveMode } = useTheme()
  const palette = useMemo(() => usageSeriesColors(effectiveMode), [effectiveMode])
  const [period, setPeriodState] = useState<UsagePeriod>(storedPeriod)
  const [grouping, setGrouping] = useState<UsageGrouping>('agent')
  const [agent, setAgent] = useState<string | null>(null)
  const [metricChoice, setMetricChoice] = useState<UsageMetric>('cost')
  const day = useLocalDay()
  const [custom, setCustom] = useState(() => {
    const now = new Date()
    return { from: toDateInput(new Date(now.getFullYear(), now.getMonth(), 1)), to: toDateInput(now) }
  })
  const setPeriod = (next: UsagePeriod) => {
    setPeriodState(next)
    try { window.localStorage.setItem(PERIOD_KEY, next) } catch {}
  }
  useEffect(() => {
    if (!request || request.nonce <= appliedRequest) return
    appliedRequest = request.nonce
    setPeriod(request.period)
  }, [request?.nonce])

  // With platform models, This week is the budget week, so Usage and Models mean the same days.
  // The budget reloads with each new report, since a report follows recorded usage.
  const [budgetRevision, setBudgetRevision] = useState<UsageReport | null>(null)
  const platform = usePlatformBudget(budgetRevision)
  const weekPending = period === 'week' && platform === undefined
  const budgetRange = useMemo(() => platform ? budgetWeekRange(platform.periodStart, platform.periodEnd) : null, [platform?.periodStart, platform?.periodEnd])
  const budgetWeek = period === 'week' && !!budgetRange
  const range = useMemo(
    () => weekPending ? null : budgetWeek ? budgetRange : usageRange(period, new Date(), custom),
    [period, custom.from, custom.to, day, weekPending, budgetWeek, budgetRange])
  const url = range ? usageQuery(range, { groupBy: grouping, agent, limit: 100 }) : null
  const { report, error, loading, reload } = useUsageReport(url)
  useEffect(() => { if (report) setBudgetRevision(report) }, [report])
  const current = report && range && report.groupBy === grouping && (report.agent ?? null) === agent && report.boundaries.join() === range.boundaries.join() ? report : null
  // The previous report stays visible, dimmed, until the new selection's report arrives.
  const shownRef = useRef<{ report: UsageReport; unit: 'hour' | 'day' } | null>(null)
  if (current && range) shownRef.current = { report: current, unit: range.unit }
  const shown = shownRef.current
  const stale = !current
  const priced = shown?.report.total.cost !== undefined
  const metric: UsageMetric = priced ? metricChoice : 'tokens'
  const shares = shown?.report.groups?.map(group => usageMetricValue(group.usage, metric)) || []
  const shareTotal = shown ? usageMetricValue(shown.report.total, metric) : 0
  const series = useMemo(() => shown ? usageSeries(shown.report, metric) : [], [shown?.report, metric])
  const seriesColors = useMemo(() => new Map<string, string>(series.filter(item => item.id !== 'other' && item.id !== 'total').map((item, index) => [item.id, palette[index]] as const)), [series, palette])
  const otherColor = palette[OTHER_SERIES]
  const groupingEntry = USAGE_GROUPINGS.find(item => item.id === (shown?.report.groupBy || grouping))!
  const groupingLabel = t(groupingEntry.label)

  const dateInput = 'h-9 rounded-lg border border-fw-border bg-fw-surface px-2 text-xs text-fw-text-strong outline-none focus:border-fw-accent-border'
  const card = 'rounded-xl border border-fw-border bg-fw-surface p-4'
  const coverage = current?.coverage
  const begins = coverage && range ? usageRecordsBegin(range, coverage.earliest) : null
  const coverageNote = !coverage ? '' : !coverage.complete ? t('systemUsage.coverage.adding') : begins !== null ? t('systemUsage.coverage.begins', { date: formatDay(begins) }) : ''
  const unpriced = shown?.report.total.unpricedRequests || 0

  return (
    <div className="space-y-4" data-system-usage data-usage-period={period} data-usage-grouping={grouping} data-usage-week={period === 'week' ? (budgetWeek ? 'budget' : 'calendar') : undefined}>
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <SegmentedControl label={t('systemUsage.period')} size="toolbar" attribute="data-usage-period-option" value={period} onChange={setPeriod}
            options={USAGE_PERIODS.map(item => ({ value: item.id, label: t(item.label) }))} />
          {period === 'custom' ? (
            <div className="flex items-center gap-1 text-xs text-fw-text-muted">
              <input type="date" aria-label={t('systemUsage.from')} value={custom.from} max={custom.to} onChange={event => setCustom(value => ({ ...value, from: event.target.value }))} className={dateInput} />
              <span>–</span>
              <input type="date" aria-label={t('systemUsage.to')} value={custom.to} min={custom.from} onChange={event => setCustom(value => ({ ...value, to: event.target.value }))} className={dateInput} />
            </div>
          ) : null}
          <label className="flex items-center gap-1 text-xs text-fw-text-muted">
            <span>{t('systemUsage.groupBy')}</span>
            <Select variant="toolbar" aria-label={t('systemUsage.groupByLabel')} value={grouping} onChange={value => setGrouping(value as UsageGrouping)} options={USAGE_GROUPINGS.map(item => ({ value: item.id, label: t(item.label) }))} />
          </label>
          {agent ? (
            <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-fw-accent-surface px-2.5 py-1 text-xs text-fw-accent" data-usage-agent-filter={agent}>
              <ListFilter className="h-3 w-3" /><span className="truncate">{t('systemUsage.agentFilter', { agent })}</span>
              <button type="button" aria-label={t('systemUsage.clearAgent')} data-tooltip onClick={() => setAgent(null)} className="rounded-full p-0.5 hover:bg-fw-hover"><X className="h-3 w-3" /></button>
            </span>
          ) : null}
        </div>
        {coverageNote ? <span className="text-xs text-fw-text-muted" data-usage-coverage>{coverageNote}</span> : null}
      </div>
      {platform ? <PlatformBudget usage={platform} usageView /> : null}
      {!range && !weekPending ? <div className="rounded-xl border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-xs text-fw-warning">{t('systemUsage.rangeLimit', { count: MAX_USAGE_DAYS })}</div> : null}
      {error ? <div className="flex items-center justify-between gap-3 rounded-xl border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger"><span>{error}</span><button type="button" onClick={() => { void reload() }} className="font-medium underline">{t('systemTimers.retry')}</button></div> : null}

      {shown ? <div className={`space-y-4 transition-opacity ${stale ? 'opacity-60' : ''}`} aria-busy={stale} data-usage-stale={stale || undefined}>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <section className={card} data-usage-summary="cost">
            <div className="text-[10px] text-fw-text-muted">{t('systemUsage.cost')}</div>
            <strong className="mt-1 block text-2xl font-semibold tabular-nums text-fw-text-strong" data-usage-total-cost>{shown.report.total.cost !== undefined ? formatUsdCost(shown.report.total.cost) : '—'}</strong>
            <p className="mt-1 text-xs text-fw-text-muted" data-usage-unpriced={unpriced}>
              {unpriced > 0
                ? t('systemUsage.unpriced', { count: unpriced, formatted: formatCount(unpriced) })
                : shown.report.total.requests > 0 ? t('systemUsage.allPriced') : t('systemUsage.noRequests')}
            </p>
          </section>
          <section className={card} data-usage-summary="tokens">
            <TokenUsageDetails usage={{ cachedTokens: shown.report.total.cachedTokens, inputTokens: shown.report.total.inputTokens, outputTokens: shown.report.total.outputTokens }} detailed />
          </section>
          <section className={card} data-usage-summary="requests">
            <div className="text-[10px] text-fw-text-muted">{t('systemUsage.requests')}</div>
            <strong className="mt-1 block text-2xl font-semibold tabular-nums text-fw-text-strong" data-usage-total-requests>{formatCount(shown.report.total.requests)}</strong>
            <p className="mt-1 text-xs text-fw-text-muted">{t('systemUsage.requestsHint')}</p>
          </section>
        </div>

        <section className={card}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t(metric === 'cost' ? 'systemUsage.costBy' : 'systemUsage.tokensBy', { grouping: t(groupingEntry.lower) })}</h2>
            {priced ? (
              <SegmentedControl label={t('systemUsage.chartMeasure')} size="compact" attribute="data-usage-metric" value={metric} onChange={setMetricChoice}
                options={[{ value: 'cost', label: t('systemUsage.column.costShort') }, { value: 'tokens', label: t('systemUsage.column.tokens') }]} />
            ) : null}
          </div>
          <UsageChart report={shown.report} series={series} unit={shown.unit} metric={metric} palette={palette} phone={phone} />
        </section>

        <section className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface" data-usage-groups>
          <div className="overflow-x-auto" data-usage-table-scroll>
          <table className="w-full min-w-[20rem] text-xs md:table-fixed">
            <thead className="border-b border-fw-border-muted text-left text-[10px] text-fw-text-muted">
              <tr>
                <th className={`${STICKY_FIRST} px-4 py-2 font-medium`}>{groupingLabel}</th>
                <th className="whitespace-nowrap px-2 py-2 text-right font-medium md:w-24">{t('systemUsage.column.requests')}</th>
                <th className="whitespace-nowrap px-2 py-2 text-right font-medium md:w-24">{t('systemUsage.column.tokens')}</th>
                <th className="whitespace-nowrap px-2 py-2 text-right font-medium md:w-32"><span className="md:hidden">{t('systemUsage.column.costShort')}</span><span className="hidden md:inline">{t('systemUsage.cost')}</span></th>
                <th className="hidden w-40 px-4 py-2 font-medium md:table-cell"><span className="sr-only">{t('systemUsage.column.share')}</span></th>
              </tr>
            </thead>
            <tbody>
              {(shown.report.groups || []).map((group, index) => {
                const label = usageGroupLabel(group)
                const detail = usageGroupDetail(group)
                const openable = (group.kind === 'session' || group.kind === 'tree') && group.key
                const drill = group.kind === 'agent' && group.key
                return (
                  <tr key={`${group.kind}:${group.key ?? ''}`} className="border-b border-fw-border-muted last:border-0" data-usage-row={group.key ?? ''} data-usage-row-kind={group.kind}>
                    <td className={`${STICKY_FIRST} px-4 py-2`}>
                      <div className="flex min-w-0 items-center gap-1.5">
                        {drill ? (
                          <button type="button" onClick={() => { setAgent(group.key); setGrouping('tree') }} title={t('systemUsage.showTrees', { agent: group.key! })} className="min-w-0 truncate text-left font-medium text-fw-accent hover:underline">{label}</button>
                        ) : <span className="min-w-0 truncate font-medium text-fw-text-strong" title={group.key ?? undefined}>{label}</span>}
                        {openable ? <button type="button" aria-label={t('system.sessions.openNamed', { session: label })} data-tooltip={t('system.sessions.open')} onClick={() => onOpenSession(group.key!)} className="shrink-0 rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-accent"><ExternalLink className="h-3 w-3" /></button> : null}
                      </div>
                      {detail ? <div className="truncate text-[11px] text-fw-text-muted" title={detail}>{detail}</div> : null}
                    </td>
                    <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-fw-text">{formatCount(group.usage.requests)}</td>
                    <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-fw-text" title={t('systemUsage.tokensValue', { tokens: formatCount(usageTokens(group.usage)) })}>{formatCompactCount(usageTokens(group.usage))}</td>
                    <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-fw-text-strong"><CostValue usage={group.usage} /></td>
                    <td className="hidden px-4 py-2 md:table-cell" data-usage-share>
                      <div className="flex items-center gap-2">
                        <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-fw-border-muted">
                          <div className="h-full rounded-full" style={{ width: `${shareTotal > 0 ? Math.min(1, shares[index] / shareTotal) * 100 : 0}%`, background: group.buckets ? seriesColors.get(usageSeriesId(group)) ?? otherColor : otherColor }} />
                        </div>
                        <span className="w-9 shrink-0 text-right tabular-nums text-fw-text-muted">{formatCount(shareTotal > 0 ? shares[index] / shareTotal : 0, { style: 'percent', maximumFractionDigits: 0 })}</span>
                      </div>
                    </td>
                  </tr>
                )
              })}
              {!shown.report.groups?.length ? <tr><td colSpan={5} className="px-4 py-8 text-center text-sm text-fw-text-muted">{t('systemUsage.noRequests')}</td></tr> : null}
            </tbody>
          </table>
          </div>
          {shown.report.groupCount !== undefined && shown.report.groups && shown.report.groupCount > shown.report.groups.length ? (
            <div className="border-t border-fw-border-muted px-4 py-2 text-xs text-fw-text-muted">{t('systemUsage.topOf', { shown: shown.report.groups.length, total: shown.report.groupCount })}</div>
          ) : null}
          {unpriced > 0 && shown.report.groups?.some(group => group.usage.cost !== undefined && group.usage.unpricedRequests) ? (
            <div className="border-t border-fw-border-muted px-4 py-2 text-xs text-fw-text-muted"><span className="text-fw-warning">*</span> {t('systemUsage.includesUnpriced')}</div>
          ) : null}
        </section>
        <SystemUsageRedaction report={shown.report} groupingLabel={groupingLabel} />
      </div> : !error && range ? <div className="p-6 text-sm text-fw-text-muted">{loading ? t('systemUsage.loading') : ''}</div> : null}
    </div>
  )
}
