import { API_BASE_PATH } from './config'
import { isUsageRedaction, type UsageRedaction } from './textRedaction'
import { formatDateTime, t, type MessageKey } from './i18n'

type PurposeKey = Extract<MessageKey, `systemUsage.purpose.${string}`>

/** Installation usage from GET /api/usage: recorded estimates only, never repriced. */
export type UsageTotals = {
  requests: number
  cachedTokens: number
  inputTokens: number
  outputTokens: number
  /** Requests whose model had no price when they ran; their tokens still count. */
  unpricedRequests: number
  /** Present only when at least one included request was priced. */
  cost?: number
  /** Text redaction statistics, on totals and group rows that used it. */
  redaction?: UsageRedaction
}

export type UsageGrouping = 'agent' | 'tree' | 'session' | 'model' | 'provider' | 'purpose'
export type UsageGroupKind = 'agent' | 'unknown' | 'none' | 'tree' | 'session' | 'deleted' | 'model' | 'provider' | 'purpose'

export type UsageGroup = {
  key: string | null
  kind: UsageGroupKind
  label?: string
  agent?: string
  usage: UsageTotals
  /** Per-bucket totals, sent for the largest groups only. */
  buckets?: UsageTotals[]
}

export type UsageReport = {
  boundaries: number[]
  groupBy: UsageGrouping | null
  agent: string | null
  total: UsageTotals
  buckets: UsageTotals[]
  groups?: UsageGroup[]
  groupCount?: number
  coverage: { earliest: number | null; complete: boolean }
}

export type UsagePeriod = 'today' | 'week' | 'month' | 'custom'
export type UsageRange = { boundaries: number[]; unit: 'hour' | 'day' }

export const USAGE_PERIODS = [
  { id: 'today', label: 'systemUsage.period.today' },
  { id: 'week', label: 'systemUsage.period.week' },
  { id: 'month', label: 'systemUsage.period.month' },
  { id: 'custom', label: 'systemUsage.period.custom' },
] as const satisfies ReadonlyArray<{ id: UsagePeriod; label: MessageKey }>

export const USAGE_GROUPINGS = [
  { id: 'agent', label: 'systemUsage.grouping.agent', lower: 'systemUsage.grouping.agentLower' },
  { id: 'tree', label: 'systemUsage.grouping.tree', lower: 'systemUsage.grouping.treeLower' },
  { id: 'session', label: 'systemUsage.grouping.session', lower: 'systemUsage.grouping.sessionLower' },
  { id: 'model', label: 'systemUsage.grouping.model', lower: 'systemUsage.grouping.modelLower' },
  { id: 'provider', label: 'systemUsage.grouping.provider', lower: 'systemUsage.grouping.providerLower' },
  { id: 'purpose', label: 'systemUsage.grouping.purpose', lower: 'systemUsage.grouping.purposeLower' },
] as const satisfies ReadonlyArray<{ id: UsageGrouping; label: MessageKey; lower: MessageKey }>

const USAGE_PURPOSE_LABELS: Readonly<Record<string, PurposeKey>> = {
  'normal-turn': 'systemUsage.purpose.normalTurn',
  normal: 'systemUsage.purpose.normal',
  'compact-plan': 'systemUsage.purpose.compactPlan',
  'compact-prewarm': 'systemUsage.purpose.compactPrewarm',
  btw: 'systemUsage.purpose.btw',
  live: 'systemUsage.purpose.live',
  'toolscript-one-shot': 'systemUsage.purpose.toolscript',
  'toolscript-request': 'systemUsage.purpose.toolscriptRequest',
  background: 'systemUsage.purpose.background',
  'setup-test': 'systemUsage.purpose.setupTest',
  cli: 'systemUsage.purpose.cli',
  'low-level': 'systemUsage.purpose.lowLevel',
}

/** Matches the server's bucket limit. */
export const MAX_USAGE_DAYS = 400

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate())

/** Strictly increasing local-time boundaries; DST repeats or gaps collapse to one boundary. */
function increasing(dates: Date[]): number[] {
  const result: number[] = []
  for (const date of dates) {
    const time = date.getTime()
    if (!result.length || time > result[result.length - 1]) result.push(time)
  }
  return result
}

function days(start: Date, count: number): number[] {
  return increasing(Array.from({ length: count + 1 }, (_, index) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + index)))
}

export const parseDateInput = (value: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return date.getDate() === Number(match[3]) ? date : null
}

export const toDateInput = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

/**
 * Local-time buckets for a period: hours for today, days otherwise. Weeks start on Monday.
 * Custom ranges include both dates and return null when invalid or longer than the limit.
 */
export function usageRange(period: UsagePeriod, now: Date = new Date(), custom?: { from: string; to: string }): UsageRange | null {
  const today = startOfDay(now)
  if (period === 'today') {
    return { unit: 'hour', boundaries: increasing(Array.from({ length: 25 }, (_, hour) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour))) }
  }
  if (period === 'week') {
    const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7))
    return { unit: 'day', boundaries: days(monday, 7) }
  }
  if (period === 'month') {
    const first = new Date(today.getFullYear(), today.getMonth(), 1)
    return { unit: 'day', boundaries: days(first, new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate()) }
  }
  const from = custom ? parseDateInput(custom.from) : null
  const to = custom ? parseDateInput(custom.to) : null
  if (!from || !to || to < from) return null
  const count = Math.round((startOfDay(to).getTime() - from.getTime()) / 86_400_000) + 1
  if (count > MAX_USAGE_DAYS) return null
  return { unit: 'day', boundaries: days(from, count) }
}

/**
 * This week on a hosted tenant with platform models: the budget week, from its start to its reset,
 * in daily buckets cut at local midnight, so the first and last days are partial. Usage's This week
 * and the budget then cover the same time.
 */
export function budgetWeekRange(periodStart: string, periodEnd: string): UsageRange | null {
  const start = Date.parse(periodStart), end = Date.parse(periodEnd)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  const midnights: Date[] = []
  const first = new Date(start)
  for (let day = 1; ; day++) {
    const midnight = new Date(first.getFullYear(), first.getMonth(), first.getDate() + day)
    if (midnight.getTime() >= end) break
    midnights.push(midnight)
  }
  return { unit: 'day', boundaries: increasing([first, ...midnights, new Date(end)]) }
}

/**
 * Notes when recorded usage starts after the period's first day, so empty earlier days are not
 * read as idle. Records that begin within the first day need no note.
 */
export function usageRecordsBegin(range: UsageRange, earliest: number | null): number | null {
  if (earliest === null) return null
  return startOfDay(new Date(earliest)).getTime() > range.boundaries[0] ? earliest : null
}

/** Milliseconds until the next local midnight, when today's and this period's buckets move. */
export const msUntilNextDay = (now: Date = new Date()) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime()

export function usageQuery(range: UsageRange, options: { groupBy?: UsageGrouping | null; agent?: string | null; limit?: number } = {}): string {
  const params = new URLSearchParams({ boundaries: range.boundaries.join(',') })
  if (options.groupBy) params.set('groupBy', options.groupBy)
  if (options.agent) params.set('agent', options.agent)
  if (options.limit) params.set('limit', String(options.limit))
  return `${API_BASE_PATH}/usage?${params}`
}

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function isUsageTotals(value: unknown): value is UsageTotals {
  return record(value) && count(value.requests) && count(value.cachedTokens) && count(value.inputTokens) && count(value.outputTokens) && count(value.unpricedRequests)
    && (value.cost === undefined || (typeof value.cost === 'number' && Number.isFinite(value.cost) && value.cost >= 0))
    && (value.redaction === undefined || isUsageRedaction(value.redaction))
}

const optionalText = (value: unknown) => value === undefined || typeof value === 'string'

/** Whether a response body is a complete usage report; anything else is treated as unavailable. */
export function isUsageReport(value: unknown): value is UsageReport {
  if (!record(value) || !Array.isArray(value.boundaries) || value.boundaries.length < 2 || !value.boundaries.every(item => typeof item === 'number' && Number.isFinite(item))) return false
  if (!isUsageTotals(value.total) || !Array.isArray(value.buckets) || value.buckets.length !== value.boundaries.length - 1 || !value.buckets.every(isUsageTotals)) return false
  if (!record(value.coverage) || typeof value.coverage.complete !== 'boolean' || !(value.coverage.earliest === null || value.coverage.earliest === undefined || typeof value.coverage.earliest === 'number')) return false
  if (value.groups === undefined) return true
  return Array.isArray(value.groups) && value.groups.every(group => record(group) && (group.key === null || typeof group.key === 'string') && typeof group.kind === 'string'
    && optionalText(group.label) && optionalText(group.agent) && isUsageTotals(group.usage)
    && (group.buckets === undefined || (Array.isArray(group.buckets) && group.buckets.every(isUsageTotals))))
}

/** Loads a report; failed, unreachable or malformed responses reject with a short message. */
export async function loadUsage(url: string, signal?: AbortSignal): Promise<UsageReport> {
  const response = await fetch(url, { signal })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new Error(record(payload) && typeof payload.error === 'string' && payload.error ? payload.error : t('systemUsage.error.request', { status: response.status }))
  if (!isUsageReport(payload)) throw new Error(t('systemUsage.error.unavailable'))
  return payload
}

export const usageTokens = (usage: UsageTotals) => usage.cachedTokens + usage.inputTokens + usage.outputTokens

export function usageGroupLabel(group: UsageGroup): string {
  switch (group.kind) {
    case 'none': return t('systemUsage.group.none')
    case 'unknown': return t('systemUsage.group.unattributed')
    case 'deleted': return t('systemUsage.group.deleted')
    case 'purpose': return USAGE_PURPOSE_LABELS[group.key || ''] ? t(USAGE_PURPOSE_LABELS[group.key || '']) : group.key || t('systemUsage.group.unknown')
    case 'tree':
    case 'session': return group.label?.trim() || group.key || t('systemUsage.group.unknown')
    default: return group.key || t('systemUsage.group.unknown')
  }
}

/** Secondary text: the technical key behind a friendly label, or the owning Agent. */
export function usageGroupDetail(group: UsageGroup): string | undefined {
  if (group.kind === 'tree' || group.kind === 'session') return group.label?.trim() ? group.key || undefined : group.agent
  if (group.kind === 'deleted') return group.agent || undefined
  if (group.kind === 'purpose' && USAGE_PURPOSE_LABELS[group.key || '']) return group.key || undefined
  return undefined
}

export type UsageMetric = 'cost' | 'tokens'
export const usageMetricValue = (usage: UsageTotals, metric: UsageMetric) => metric === 'cost' ? usage.cost ?? 0 : usageTokens(usage)

export type UsageSeries = { id: string; label: string; values: number[] }

export const usageSeriesId = (group: Pick<UsageGroup, 'kind' | 'key'>) => `${group.kind}:${group.key ?? ''}`

/** Chart series: the groups that carry buckets, plus the remainder of each bucket as Other. */
export function usageSeries(report: UsageReport, metric: UsageMetric): UsageSeries[] {
  const totals = report.buckets.map(bucket => usageMetricValue(bucket, metric))
  if (!report.groups?.length) return [{ id: 'total', label: t('systemUsage.series.total'), values: totals }]
  // Groups with nothing to draw for this measure (an unpriced group on the cost chart) stay out of the legend.
  const series = report.groups.filter(group => group.buckets).map(group => ({
    id: usageSeriesId(group),
    label: usageGroupLabel(group),
    values: group.buckets!.map(bucket => usageMetricValue(bucket, metric)),
  })).filter(item => item.values.some(value => value > 0))
  const other = totals.map((total, index) => Math.max(0, total - series.reduce((sum, item) => sum + item.values[index], 0)))
  // Floating-point remainders of summed costs are not a real Other share.
  const threshold = metric === 'cost' ? 1e-9 : 0
  if (other.some(value => value > threshold)) series.push({ id: 'other', label: t('systemUsage.series.other'), values: other.map(value => value > threshold ? value : 0) })
  return series
}

/** One color per chart series: eight hues around the theme accent's hue, plus the muted Other series. */
export const USAGE_SERIES_COLOR_COUNT = 9
const USAGE_SERIES_LIGHTNESS = { light: '0.57', dark: '0.76' } as const
const USAGE_SERIES_CHROMA = '0.13'
// Step through all eight slots in jumps of three so neighbours differ by 135°.
const USAGE_SERIES_HUE_STEP = 135

export function usageSeriesColors(mode: 'light' | 'dark'): string[] {
  const series = Array.from({ length: USAGE_SERIES_COLOR_COUNT - 1 }, (_, index) =>
    `oklch(from var(--foxwarm-color-accent) ${USAGE_SERIES_LIGHTNESS[mode]} ${USAGE_SERIES_CHROMA} calc(h + ${index * USAGE_SERIES_HUE_STEP}))`)
  return [...series, 'var(--foxwarm-color-text-subtle)']
}

export function usageBucketLabel(start: number, unit: UsageRange['unit']): string {
  const date = new Date(start)
  return unit === 'hour'
    ? formatDateTime(date, { hour: '2-digit', minute: '2-digit' })
    : formatDateTime(date, { month: 'short', day: 'numeric' })
}
