import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from 'react'
import { ChevronDown, ChevronRight, ExternalLink, ListFilter, Search, X } from 'lucide-react'
import { webUiRealtime } from '../realtime'
import {
  ACTIVITY_KINDS, ACTIVITY_ORIGINS, ACTIVITY_OUTCOMES, activityApprovalLabel, activityApproverLabel,
  activityErrorLabel, activityInitiatorKindLabel, activityInitiatorLabel, activityOutcomeLabel, activityRuleLabel, activitySourceLabel, activityToolLabel, loadActivity, mergeActivity,
  type ActivityFilters, type ActivityItem, type ActivityPage,
} from '../activity'
import { openSessionAtSeq } from '../chatViewportState'
import Select from './Select'
import SegmentedControl from './SegmentedControl'
import { formatDateTime, t } from '../i18n'
import { useI18n } from '../i18n/react'

type ActivityPeriod = 'recent' | 'day' | 'week' | 'month' | 'all'

const PERIODS: ReadonlyArray<{ id: ActivityPeriod; label: 'systemActivity.period.recent' | 'systemActivity.period.day' | 'systemActivity.period.week' | 'systemActivity.period.month' | 'systemActivity.period.all'; ms?: number }> = [
  { id: 'recent', label: 'systemActivity.period.recent', ms: 15 * 60_000 },
  { id: 'day', label: 'systemActivity.period.day', ms: 86_400_000 },
  { id: 'week', label: 'systemActivity.period.week', ms: 7 * 86_400_000 },
  { id: 'month', label: 'systemActivity.period.month', ms: 30 * 86_400_000 },
  { id: 'all', label: 'systemActivity.period.all' },
]

/** Filters that narrow the list to one subject; shown as removable chips. */
type Scope = Pick<ActivityFilters, 'sessionId' | 'tree' | 'agent' | 'executionAgent' | 'node' | 'tool' | 'initiator'>

const SCOPE_LABELS: Array<{ key: keyof Scope; label: (value: string, scope: Scope) => string }> = [
  { key: 'sessionId', label: (value, scope) => scope.tree ? t('systemActivity.scope.tree', { session: value }) : t('systemActivity.scope.session', { session: value }) },
  { key: 'agent', label: value => t('systemActivity.scope.agent', { agent: value }) },
  { key: 'executionAgent', label: value => t('systemActivity.scope.executionAgent', { agent: value }) },
  { key: 'node', label: value => t('systemActivity.scope.node', { node: value }) },
  { key: 'tool', label: value => t('systemActivity.scope.tool', { tool: value }) },
  { key: 'initiator', label: value => t('systemActivity.scope.initiator', { initiator: activityInitiatorKindLabel(value) || value }) },
]

// Requests from elsewhere apply once, not again when the section remounts.
let appliedRequest: SystemActivityProps['request'] = null

// Below this list width the columns no longer fit; each call becomes a stacked entry.
const STACKED_BELOW = 960

const formatTime = (time: number) => {
  const date = new Date(time)
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  return sameDay
    ? formatDateTime(date, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : formatDateTime(date, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const formatCallDuration = (ms: number | null) => ms === null ? '' : ms < 1000 ? t('systemActivity.duration.ms', { value: Math.round(ms) }) : t('systemActivity.duration.seconds', { value: (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) })

function OutcomeBadge({ item }: { item: ActivityItem }) {
  useI18n()
  const ok = item.outcome === 'ok'
  const tone = ok ? 'text-fw-success' : item.outcome === 'denied' || item.outcome === 'error' ? 'text-fw-danger' : 'text-fw-warning'
  const approval = item.approval && item.approval !== 'pending' ? activityApprovalLabel(item.approval) : null
  const approver = activityApproverLabel(item.approver)
  return (
    <span className={`inline-flex flex-wrap items-center gap-1 ${tone}`} data-activity-outcome={item.outcome}>
      {activityOutcomeLabel(item.outcome)}
      {approval ? <span className="rounded bg-fw-surface-sunken px-1 text-[10px] text-fw-text-muted" title={approver ? t('systemActivity.approvedBy', { approval, approver }) : undefined}>{approval}</span> : null}
    </span>
  )
}

function Detail({ item, stacked }: { item: ActivityItem; stacked: boolean }) {
  useI18n()
  // [label, value, shown as code]
  const rows: Array<[string, string, boolean]> = []
  if (item.summary) rows.push([t('systemActivity.detail.arguments'), item.summary, true])
  const source = activitySourceLabel(item)
  rows.push([t('systemActivity.detail.tool'), source ? `${item.tool} · ${source}` : item.tool, false])
  rows.push([t('systemActivity.detail.node'), item.node || t('systemActivity.notRecorded'), false])
  if (item.refs?.cwd) rows.push([t('systemActivity.detail.cwd'), item.refs.cwd, true])
  if (item.refs?.paths?.length) rows.push([t('systemActivity.detail.files'), item.refs.paths.join('\n'), true])
  if (item.refs?.execId) rows.push([t('systemActivity.detail.execution'), item.refs.execId, true])
  if (item.refs?.deliveries?.length) rows.push([t('systemActivity.detail.deliveredTo'), item.refs.deliveries.map(delivery => delivery.sessionId).join(', '), false])
  if (item.rules?.length) rows.push([t('systemActivity.detail.rules'), item.rules.map(activityRuleLabel).join('\n'), false])
  if (item.approval) {
    const approver = activityApproverLabel(item.approver)
    rows.push([t('systemActivity.detail.approval'), approver ? t('systemActivity.approvedBy', { approval: activityApprovalLabel(item.approval)!, approver }) : activityApprovalLabel(item.approval)!, false])
  }
  if (item.errorType && item.outcome !== 'ok') rows.push([t('systemActivity.detail.error'), activityErrorLabel(item.errorType)!, false])
  if (item.agent) rows.push([t('systemActivity.detail.agentThen'), item.agent, false])
  if (item.currentAgent && item.currentAgent !== item.agent) rows.push([t('systemActivity.detail.agentNow'), item.currentAgent, false])
  if (item.deleted && item.sessionId) rows.push([t('systemActivity.detail.session'), t('systemActivity.detail.deleted'), false])
  const grant = item.refs?.skillRunGrant
  if (grant) {
    rows.push([t('systemActivity.initiator.grant'), grant.grantId, true])
    const { session, externalId, contextId } = grant.requester
    if (session) rows.push([t('systemActivity.detail.requester'), session, true])
    if (externalId) rows.push([t('systemActivity.detail.requester'), t('systemActivity.initiator.mcpClientNamed', { client: externalId }), false])
    if (contextId) rows.push([t('systemActivity.detail.connection'), contextId, true])
    if (grant.runAs) rows.push([t('systemActivity.detail.runner'), grant.runAs, true])
  }
  if (item.runId) rows.push([t('systemActivity.detail.scriptRun'), item.runId, true])
  rows.push([t('systemActivity.startedBy'), activityInitiatorLabel(item), false])
  if (item.durationMs !== null) rows.push([t('systemActivity.detail.duration'), formatCallDuration(item.durationMs), false])
  return (
    <dl className={`grid gap-x-3 text-[11px] ${stacked ? 'grid-cols-1 gap-y-0.5 px-3 pb-3' : 'grid-cols-[minmax(6rem,10rem)_1fr] gap-y-1 px-4 pb-3 pl-10'}`} data-activity-detail>
      {rows.map(([label, value, code]) => (
        <div key={label} className="contents">
          <dt className={`text-fw-text-muted ${stacked ? 'pt-1.5' : ''}`}>{label}</dt>
          <dd className={`min-w-0 whitespace-pre-wrap break-words text-fw-text ${code ? 'font-mono' : ''}`}>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export interface SystemActivityProps {
  /** Opens the section with these filters; each new object is a new request. */
  request?: { filters: ActivityFilters; period?: ActivityPeriod } | null
  onOpenSession: (sessionId: string) => void
}

export default function SystemActivity({ request, onOpenSession }: SystemActivityProps) {
  useI18n()
  const [period, setPeriod] = useState<ActivityPeriod>('week')
  const [kind, setKind] = useState<NonNullable<ActivityFilters['kind']>>('changes')
  const [outcome, setOutcome] = useState<string>('')
  const [origin, setOrigin] = useState<string>('')
  const [text, setText] = useState('')
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<Scope>({})
  const [list, setList] = useState<{ items: ActivityItem[]; next: ActivityPage['next'] } | null>(null)
  const [coverage, setCoverage] = useState<ActivityPage['coverage'] | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [width, setWidth] = useState(0)
  const generation = useRef(0)
  const listRef = useRef(list)
  listRef.current = list
  const container = useRef<HTMLDivElement | null>(null)

  // Measured before paint so the first frame already uses the layout that fits.
  useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    // A zero width (detached or hidden for a moment) says nothing about the layout to use.
    const update = (value: number) => { if (value > 0) setWidth(value) }
    update(element.clientWidth)
    const observer = new ResizeObserver(entries => update(entries[0]?.contentRect.width ?? element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const stacked = width > 0 && width < STACKED_BELOW

  useEffect(() => {
    if (!request || request === appliedRequest) return
    appliedRequest = request
    const { kind: requestedKind, outcome: requestedOutcome, origin: requestedOrigin, text: requestedText, from: _from, to: _to, ...rest } = request.filters
    setScope(rest)
    setKind(requestedKind || 'changes')
    setOutcome(requestedOutcome || '')
    setOrigin(requestedOrigin || '')
    setText(requestedText || ''); setSearch(requestedText || '')
    setPeriod(request.period ?? 'all')
  }, [request])

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(text.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [text])

  const filters = useMemo<ActivityFilters>(() => {
    const ms = PERIODS.find(item => item.id === period)?.ms
    return {
      ...scope,
      from: ms ? Date.now() - ms : undefined,
      kind,
      outcome: (outcome || undefined) as ActivityFilters['outcome'],
      origin: origin || undefined,
      text: search || undefined,
    }
  }, [period, kind, outcome, origin, search, scope])
  const filtersKey = JSON.stringify({ ...filters, from: period })

  // A filter change starts the list over.
  const reload = useCallback(async () => {
    const current = ++generation.current
    setLoading(true)
    try {
      const next = await loadActivity(filters)
      if (current !== generation.current) return
      setList({ items: next.items, next: next.next }); setCoverage(next.coverage); setError('')
    } catch (cause) {
      if (current === generation.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current === generation.current) setLoading(false)
    }
  }, [filtersKey])

  // New activity goes on top; rows loaded with "Show earlier activity" stay.
  const refresh = useCallback(async () => {
    const current = generation.current
    try {
      const first = await loadActivity(filters)
      if (current !== generation.current) return
      let fresh = { items: first.items, next: first.next }
      for (let pages = 0; pages < 5 && fresh.next && !mergeActivity(listRef.current ?? { items: [], next: null }, fresh); pages++) {
        const more = await loadActivity(filters, fresh.next)
        if (current !== generation.current) return
        fresh = { items: [...fresh.items, ...more.items], next: more.next }
      }
      setList(loaded => mergeActivity(loaded ?? { items: [], next: null }, fresh) ?? fresh)
      setCoverage(first.coverage); setError('')
    } catch (cause) {
      if (current === generation.current) setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [filtersKey])

  useEffect(() => {
    void reload()
    let pending: number | null = null
    const schedule = () => { if (pending === null) pending = window.setTimeout(() => { pending = null; void refresh() }, 1000) }
    const unsubscribe = webUiRealtime.subscribeSessionList([], {
      onOpen: schedule,
      onMessage: message => { if (message.type === 'activity-changed') schedule() },
    })
    return () => { if (pending !== null) window.clearTimeout(pending); unsubscribe(); generation.current++ }
  }, [reload, refresh])

  const cursor = list?.next ?? null
  const loadMore = async () => {
    if (!cursor) return
    const current = generation.current
    setLoading(true)
    try {
      const next = await loadActivity(filters, cursor)
      if (current !== generation.current) return
      setList(loaded => loaded && loaded.next === cursor
        ? { items: [...loaded.items, ...next.items.filter(item => !loaded.items.some(existing => existing.key === item.key))], next: next.next }
        : loaded)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  const items = list?.items ?? []
  // Changes and all calls are the two unfiltered lists; the period is no filter to clear either.
  const filtered = kind !== 'changes' && kind !== 'all' || !!outcome || !!origin || !!search || Object.values(scope).some(Boolean)
  const emptyText = filtered ? kind === 'changes' ? t('systemActivity.noChanges') : t('systemActivity.noActivity')
    : period === 'all' ? kind === 'changes' ? t('systemActivity.none.changes') : t('systemActivity.none.activity')
      : kind === 'changes' ? t('systemActivity.none.periodChanges') : t('systemActivity.none.periodActivity')
  const narrow = (patch: Scope) => setScope(value => ({ ...value, ...patch }))
  const chips = SCOPE_LABELS.filter(entry => typeof scope[entry.key] === 'string' && scope[entry.key])
  const cellLink = 'min-w-0 truncate text-left hover:text-fw-accent hover:underline'

  return (
    <div ref={container} className="min-w-0 space-y-4" data-system-activity data-activity-kind={kind} data-activity-layout={stacked ? 'stacked' : 'table'}>
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <SegmentedControl label={t('systemActivity.periodLabel')} size="toolbar" attribute="data-activity-period" value={period} onChange={setPeriod}
            options={PERIODS.map(item => ({ value: item.id, label: t(item.label) }))} />
          <Select variant="toolbar" aria-label={t('systemActivity.kindLabel')} value={kind} onChange={value => setKind(value as typeof kind)} options={ACTIVITY_KINDS.map(item => ({ value: item.id, label: t(item.label) }))} />
          <Select variant="toolbar" aria-label={t('systemActivity.column.result')} value={outcome} onChange={setOutcome} options={ACTIVITY_OUTCOMES.map(item => ({ value: item.id, label: t(item.label) }))} />
          <Select variant="toolbar" aria-label={t('systemActivity.sourceLabel')} value={origin} onChange={setOrigin} options={ACTIVITY_ORIGINS.map(item => ({ value: item.id, label: t(item.label) }))} />
          <label className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-fw-text-muted" />
            <input type="search" aria-label={t('systemActivity.search')} placeholder={t('systemActivity.searchPlaceholder')} value={text} onChange={event => setText(event.target.value)} className="h-9 w-36 rounded-lg sm:w-44 border border-fw-border bg-fw-surface pl-7 pr-2 text-xs text-fw-text-strong outline-none focus:border-fw-accent-border" />
          </label>
        </div>
        {coverage && !coverage.complete ? <span className="text-xs text-fw-text-muted" data-activity-coverage>{t('systemActivity.coverage')}</span> : null}
      </div>
      {chips.length ? (
        <div className="flex flex-wrap gap-2 px-1">
          {chips.map(entry => (
            <span key={entry.key} className="inline-flex max-w-full items-center gap-1 rounded-full bg-fw-accent-surface px-2.5 py-1 text-xs text-fw-accent" data-activity-filter={entry.key}>
              <ListFilter className="h-3 w-3" /><span className="truncate">{entry.label(scope[entry.key] as string, scope)}</span>
              <button type="button" aria-label={t('systemActivity.removeFilter', { filter: entry.label(scope[entry.key] as string, scope) })} data-tooltip onClick={() => setScope(value => { const next = { ...value }; delete next[entry.key]; if (entry.key === 'sessionId') delete next.tree; return next })} className="rounded-full p-0.5 hover:bg-fw-hover"><X className="h-3 w-3" /></button>
            </span>
          ))}
        </div>
      ) : null}
      {error ? <div className="flex items-center justify-between gap-3 rounded-xl border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger"><span>{error}</span><button type="button" onClick={() => { void reload() }} className="font-medium underline">{t('systemTimers.retry')}</button></div> : null}

      <section className={`overflow-hidden rounded-xl border border-fw-border bg-fw-surface transition-opacity ${loading && !list ? 'opacity-60' : ''}`} data-activity-list>
        {stacked ? (
          <ul>
            {items.map(item => {
              const open = expanded === item.key
              const session = item.currentSessionId || item.sessionId
              return (
                <li key={item.key} className="border-t border-fw-border-muted first:border-0" data-activity-row={item.key} data-activity-row-kind={item.kind}>
                  <div className="flex min-w-0 items-start gap-2 px-3 py-2 text-xs">
                    <button type="button" aria-expanded={open} aria-label={open ? t('systemActivity.hideDetails') : t('systemActivity.showDetails')} data-tooltip onClick={() => setExpanded(open ? null : item.key)} className="mt-0.5 shrink-0 rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text">
                      {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-start justify-between gap-2">
                        <button type="button" onClick={() => narrow({ tool: item.tool })} className={`${cellLink} font-medium text-fw-text-strong`}>{activityToolLabel(item)}{item.sub ? <span className="font-normal text-fw-text-muted"> · {t('systemActivity.inScript')}</span> : null}</button>
                        <span className="shrink-0 text-right"><OutcomeBadge item={item} /></span>
                      </div>
                      {item.summary ? <div className="truncate font-mono text-[11px] text-fw-text-muted" title={item.summary}>{item.summary}</div> : null}
                      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-fw-text-muted">
                        <span className="tabular-nums" title={formatDateTime(item.startedAt)}>{formatTime(item.startedAt)}</span>
                        <span aria-hidden>·</span>
                        {session ? (
                          <span className="flex min-w-0 max-w-full items-center gap-1">
                            <button type="button" onClick={() => narrow({ sessionId: session, tree: false })} title={t('systemActivity.showSession', { session })} className={`${cellLink} text-fw-text`}>{item.title || session}</button>
                            {!item.deleted ? <button type="button" aria-label={t('systemActivity.openAtCall', { session })} data-tooltip={t('systemActivity.openInSession')} onClick={() => openSessionAtSeq(session, item.seq ?? undefined, onOpenSession)} className="shrink-0 rounded p-0.5 hover:bg-fw-hover hover:text-fw-accent" data-activity-open={session}><ExternalLink className="h-3 w-3" /></button> : null}
                          </span>
                        ) : <span>{t('systemUsage.group.none')}</span>}
                        {item.node ? <><span aria-hidden>·</span><button type="button" onClick={() => narrow({ node: item.node! })} className={cellLink} title={t('systemActivity.detail.node')}>{item.node}</button></> : null}
                        <span aria-hidden>·</span>
                        <span className="min-w-0 truncate" title={t('systemActivity.startedBy')}>{activityInitiatorLabel(item)}</span>
                      </div>
                    </div>
                  </div>
                  {open ? <div className="bg-fw-surface-sunken/40 pt-1"><Detail item={item} stacked /></div> : null}
                </li>
              )
            })}
            {list && !items.length ? <li className="px-4 py-8 text-center text-sm text-fw-text-muted">{emptyText}</li> : null}
            {!list && !error ? <li className="px-4 py-8 text-center text-sm text-fw-text-muted">{loading ? t('systemActivity.loading') : ''}</li> : null}
          </ul>
        ) : (
        <table className="w-full table-fixed text-xs">
          <thead className="border-b border-fw-border-muted text-left text-[10px] text-fw-text-muted">
            <tr>
              <th className="w-36 px-4 py-2 font-medium">{t('systemActivity.column.time')}</th>
              <th className="w-44 px-2 py-2 font-medium">{t('systemActivity.detail.session')}</th>
              <th className="w-28 px-2 py-2 font-medium">{t('systemActivity.detail.node')}</th>
              <th className="px-2 py-2 font-medium">{t('systemActivity.column.call')}</th>
              <th className="w-28 px-2 py-2 font-medium">{t('systemActivity.column.result')}</th>
              <th className="w-36 px-4 py-2 font-medium">{t('systemActivity.startedBy')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map(item => {
              const open = expanded === item.key
              const session = item.currentSessionId || item.sessionId
              const seq = item.seq ?? undefined
              return [
                <tr key={item.key} className="border-t border-fw-border-muted align-top first:border-0 hover:bg-fw-hover/40" data-activity-row={item.key} data-activity-row-kind={item.kind}>
                  <td className="whitespace-nowrap px-4 py-2 tabular-nums text-fw-text-muted">
                    <button type="button" aria-expanded={open} aria-label={open ? t('systemActivity.hideDetails') : t('systemActivity.showDetails')} onClick={() => setExpanded(open ? null : item.key)} className="inline-flex items-center gap-1 hover:text-fw-text">
                      {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                      <span title={formatDateTime(item.startedAt)}>{formatTime(item.startedAt)}</span>
                    </button>
                  </td>
                  <td className="px-2 py-2">
                    {session ? (
                      <div className="flex min-w-0 items-center gap-1">
                        <button type="button" onClick={() => narrow({ sessionId: session, tree: false })} title={t('systemActivity.showSession', { session })} className={`${cellLink} font-medium text-fw-text-strong`}>{item.title || session}</button>
                        {!item.deleted ? <button type="button" aria-label={t('systemActivity.openAtCall', { session })} data-tooltip={t('systemActivity.openInSession')} onClick={() => openSessionAtSeq(session, seq, onOpenSession)} className="shrink-0 rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-accent" data-activity-open={session}><ExternalLink className="h-3 w-3" /></button> : null}
                      </div>
                    ) : <span className="text-fw-text-muted">{t('systemUsage.group.none')}</span>}
                    {item.agent || item.currentAgent ? (
                      <button type="button" onClick={() => narrow({ executionAgent: item.agent || undefined })} className={`${cellLink} block max-w-full text-[11px] text-fw-text-muted`} title={t('systemActivity.detail.agentThen')}>
                        {item.agent}{item.currentAgent && item.currentAgent !== item.agent ? ` → ${item.currentAgent}` : ''}{item.deleted ? ` · ${t('systemActivity.deleted')}` : ''}
                      </button>
                    ) : null}
                  </td>
                  <td className="px-2 py-2">
                    {item.node ? <button type="button" onClick={() => narrow({ node: item.node! })} className={`${cellLink} block max-w-full text-fw-text`}>{item.node}</button> : <span className="text-fw-text-muted">—</span>}
                  </td>
                  <td className="px-2 py-2">
                    <button type="button" onClick={() => narrow({ tool: item.tool })} className={`${cellLink} block max-w-full font-medium text-fw-text-strong`}>{activityToolLabel(item)}{item.sub ? <span className="font-normal text-fw-text-muted"> · {t('systemActivity.inScript')}</span> : null}</button>
                    {item.summary ? <div className="truncate font-mono text-[11px] text-fw-text-muted" title={item.summary}>{item.summary}</div> : null}
                  </td>
                  <td className="px-2 py-2"><OutcomeBadge item={item} /></td>
                  <td className="truncate px-4 py-2 text-fw-text-muted" title={activityInitiatorLabel(item)}>{activityInitiatorLabel(item)}</td>
                </tr>,
                open ? <tr key={`${item.key}:detail`} className="bg-fw-surface-sunken/40"><td colSpan={6}><Detail item={item} stacked={false} /></td></tr> : null,
              ]
            })}
            {list && !items.length ? <tr><td colSpan={6} className="px-4 py-8 text-center text-sm text-fw-text-muted">{emptyText}</td></tr> : null}
            {!list && !error ? <tr><td colSpan={6} className="px-4 py-8 text-center text-sm text-fw-text-muted">{loading ? t('systemActivity.loading') : ''}</td></tr> : null}
          </tbody>
        </table>
        )}
        {cursor ? (
          <div className="border-t border-fw-border-muted px-4 py-2">
            <button type="button" disabled={loading} onClick={() => { void loadMore() }} className="text-xs font-medium text-fw-accent hover:underline disabled:opacity-60" data-activity-more>{loading ? t('common.loading') : t('systemActivity.more')}</button>
          </div>
        ) : null}
      </section>
    </div>
  )
}
