import type { TimelineViewProps } from './SessionTimeline'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowRight, ChevronRight, CircleX, ShieldAlert, Layers, RefreshCw, ZoomIn, ZoomOut } from 'lucide-react'
import { openSessionAtStep } from '../globalSearch'
import { connectedSequenceSessions, sessionLabel } from '../sessionSequence'
import {
  WATERFALL_FOLD_PX, buildTimeScale, buildWaterfallModel, busyIntervals, fittingSpan, intervalsMs, isWork, timeTicks, waterfallItems, waterfallRows, waterfallTotals,
  type TimeScale, type WaterfallCall, type WaterfallRow, type WaterfallTotals,
} from '../sessionWaterfall'
import { formatUsdCostCompact } from '../usageCost'
import { formatCompactCount, formatCount, formatDateTime, formatDuration, t } from '../i18n'
import { useI18n } from '../i18n/react'
import { getToolIcon } from './chatShared'
import { ModelFamilyMark } from './BrandMarks'
import { modelKeyDisplayName } from './modelFilter'
import RuntimeBusySpinner from './RuntimeBusySpinner'
import SegmentedControl from './SegmentedControl'
import { useSequencePaging } from './useSequencePaging'

const HEADER_HEIGHT = 32
const NAME_WIDTH = 320
// Room after the current time for the figures beside running bars.
const END_ROOM = 150
// Room for the current time's label, which starts at its line.
const PHONE_END_ROOM = 48
// A tick's label with the space before it, in the widest theme font.
const TICK_LABEL = 42
const TICK_LABEL_SECONDS = 62
const PHONE_BELOW = 640
// Session rows linger just outside the window to avoid flicker at the edge.
const SESSION_MARGIN = 0.12
const EMPTY_PAGE_LIMIT = 5

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const SPANS = [MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 30 * MINUTE, HOUR, 3 * HOUR, 12 * HOUR]
const DEFAULT_SPAN = 5 * MINUTE
// Connected to a Session, the view picks one of these itself until the user zooms.
const AUTO_SPANS = SPANS.filter(span => span <= HOUR)
const SPAN_KEY = 'foxwarm.timeline.waterfallSpan'

const readSpan = () => {
  const stored = Number(localStorage.getItem(SPAN_KEY))
  return SPANS.includes(stored) ? stored : DEFAULT_SPAN
}

const formatSpanDuration = (ms: number) => {
  if (ms < SECOND) return t('format.duration.milliseconds', { milliseconds: Math.round(ms) })
  if (ms < 10 * SECOND) return t('format.duration.seconds', { seconds: Math.round(ms / 100) / 10 })
  return formatDuration(ms)
}

const clock = (time: number, seconds: boolean) => formatDateTime(time, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(seconds ? { second: '2-digit' } : {}) })
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()

/** A sum that lacks some parts is marked with "+"; one with no recorded part is blank. */
const partialSum = (text: string, recorded: number, missing: number) => recorded ? `${text}${missing ? '+' : ''}` : ''
const costText = (totals: WaterfallTotals) => partialSum(formatUsdCostCompact(totals.cost), totals.withCost, totals.withoutCost)

function Stat({ label, value, note, tone, divided, wrap }: { label: string; value: string; note?: string; tone?: 'danger'; divided: boolean; wrap?: readonly string[] }) {
  return (
    <div className={`min-w-0 border-fw-border-muted px-3 py-2 ${divided ? 'border-l first:border-l-0' : ''}`} data-waterfall-stat>
      <div className="truncate text-fw-small text-fw-text-muted">{label}</div>
      <div className={`${wrap ? '' : 'truncate'} text-fw-title font-semibold tabular-nums ${tone === 'danger' ? 'text-fw-danger' : 'text-fw-text-strong'}`} title={value}>{wrap ? wrap.map((part, index) => <span key={index} className="inline-block whitespace-nowrap">{part}</span>) : value}</div>
      <div className={`${divided ? 'min-h-4' : ''} truncate text-fw-caption text-fw-text-muted`} title={note}>{note}</div>
    </div>
  )
}

// A bar that crosses an edge of the window keeps at least this much inside it.
const EDGE_STUB = 7

const BAR_TONES = {
  llm: 'border-fw-special/50 bg-fw-special/20',
  tool: 'border-fw-info/50 bg-fw-info/20',
  failed: 'border-fw-danger/60 bg-fw-danger/25',
  approval: 'border-dashed border-fw-warning/70 bg-fw-warning/10',
}
const barTone = (call: WaterfallCall) => call.failed ? BAR_TONES.failed : BAR_TONES[call.kind]

interface RowContext {
  scale: TimeScale
  left: number
  laneWidth: number
  nameWidth: number
  rowHeight: number
  phone: boolean
  slowest?: string
  now: number
  inView: (call: WaterfallCall) => boolean
  onOpen: (sessionId: string, seq?: number, step?: number) => void
  onToggle: (row: WaterfallRow) => void
}

const isExpandable = (row: WaterfallRow) => row.type !== 'call' || row.call.subs.length > 0

function Bars({ row, context }: { row: WaterfallRow; context: RowContext }) {
  const { scale, left, laneWidth } = context
  const visible = (x: number, width: number) => x + width >= left - 40 && x <= left + laneWidth + 40
  const bar = (key: string, start: number, end: number, min: number, className: string, live = false) => {
    let x = scale.x(start)
    let width = Math.max(min, scale.x(end) - x)
    const right = left + laneWidth
    if (x < left && x + width >= left) width = Math.max(width, left + EDGE_STUB - x)
    else if (x <= right && x + width > right && right - x < EDGE_STUB) { width += x - right + EDGE_STUB; x = right - EDGE_STUB }
    return visible(x, width) ? <span key={key} className={`absolute top-1/2 -translate-y-1/2 ${className} ${live ? 'foxwarm-waterfall-live' : ''}`} style={{ left: x, width }} /> : null
  }
  if (row.type === 'session') {
    if (!row.calls.length) return null
    const from = scale.time(left - 40)
    const to = scale.time(left + laneWidth + 40)
    const intervals = busyIntervals(row.calls, from, to)
    const joined: Array<[number, number]> = []
    for (const [start, end] of intervals) {
      const last = joined.at(-1)
      if (last && scale.x(start) - scale.x(last[1]) < 3) last[1] = end
      else joined.push([start, end])
    }
    const live = row.calls.some(call => call.live && isWork(call))
    return <>
      {joined.length > 1 ? bar('track', joined[0][0], joined.at(-1)![1], 2, 'h-px bg-fw-border-strong') : null}
      {joined.map(([start, end], index) => bar(`busy${index}`, start, end, 3, 'h-4 rounded-[min(4px,var(--foxwarm-radius-small-px))] bg-fw-neutral/40', live && index === joined.length - 1))}
    </>
  }
  if (row.type !== 'call') return <>{row.calls.filter(context.inView).map(call => bar(call.key, call.start, call.end, 2, `h-2.5 rounded-[2px] border ${barTone(call)}`))}</>
  return bar('bar', row.call.start, row.call.end, 3, `h-4 rounded-[min(4px,var(--foxwarm-radius-small-px))] border ${barTone(row.call)} ${row.call.canceled ? 'border-dashed opacity-70' : ''}`, row.call.live && isWork(row.call))
}

function groupSummary(calls: WaterfallCall[]): string {
  const counts = new Map<string, number>()
  for (const call of calls) {
    if (!isWork(call)) continue
    const name = call.kind === 'llm' ? t('waterfall.modelCalls') : call.label || 'tool'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ×${count}`).join(', ')
}

/** Icon, name, muted detail and figures of a row. */
function describe(row: WaterfallRow, context: RowContext): { icon: ReactNode; name: string; detail: string; figures: string; start: number; solidFrom?: number; end: number; live: boolean; failed?: number } {
  if (row.type === 'call') {
    const { call } = row
    if (!isWork(call)) return {
      icon: <ShieldAlert className="h-4 w-4 text-fw-warning" aria-hidden />, name: t('waterfall.approval'), detail: [call.label, call.detail].filter(Boolean).join(' · '),
      figures: formatSpanDuration(call.end - call.start), start: call.start, solidFrom: call.start, end: call.end, live: false,
    }
    const ToolIcon = getToolIcon(call.name || 'tool')
    return {
      icon: call.kind === 'llm' ? <ModelFamilyMark modelId={call.modelId} /> : call.failed ? <CircleX className="h-4 w-4 text-fw-danger" aria-hidden /> : <ToolIcon className="h-4 w-4 text-fw-text-muted" aria-hidden />,
      name: call.kind === 'llm' ? modelKeyDisplayName(call.modelId) || t('waterfall.modelCall') : call.label || 'tool',
      detail: call.failed ? [call.error || t('sequence.failed'), call.detail].filter(Boolean).join(' · ') : call.detail || (call.live && call.kind === 'llm' ? t('sequence.responding') : ''),
      figures: [call.end > call.start ? formatSpanDuration(call.end - call.start) : '', call.cost === undefined ? '' : formatUsdCostCompact(call.cost)].filter(Boolean).join(' · '),
      start: call.start,
      solidFrom: call.start,
      end: call.end,
      live: call.live,
    }
  }
  const calls = row.calls.filter(context.inView)
  const from = context.scale.time(context.left)
  const to = Math.min(context.now, context.scale.time(context.left + context.laneWidth))
  const intervals = busyIntervals(calls, from, to)
  const duration = intervals.length ? formatSpanDuration(intervalsMs(intervals)) : ''
  const totals = waterfallTotals(calls)
  const cost = costText(totals)
  // The calls of a subtree are in tree order; a child may start before its parent.
  const start = calls.length ? Math.min(...calls.map(call => call.start)) : 0
  const end = calls.length ? Math.max(...calls.map(call => call.end)) : 0
  if (row.type !== 'session') {
    const count = totals.modelCalls + totals.toolCalls
    return {
      icon: <Layers className="h-4 w-4 text-fw-text-muted" aria-hidden />,
      name: count ? t(row.type === 'group' ? 'waterfall.shortCalls' : 'waterfall.calls', { count }) : t('waterfall.approval'),
      detail: groupSummary(calls), figures: [duration, cost].filter(Boolean).join(' · '), start, end, live: false, failed: totals.failed,
    }
  }
  const models = [...new Set(row.session.calls.filter(call => call.modelId && context.inView(call)).map(call => call.modelId!))]
  const model = models.at(-1) ?? row.session.calls.findLast(call => call.modelId)?.modelId
  // With child Sessions around, a cost says whether it includes them.
  const labelledCost = cost && row.sessionCount > 1 ? t('waterfall.costInSessions', { cost, count: row.sessionCount }) : cost
  return {
    icon: <ModelFamilyMark modelId={model} />,
    name: row.session.label, failed: row.expanded ? 0 : totals.failed,
    detail: models.length > 1 ? t('waterfall.models', { count: models.length }) : modelKeyDisplayName(model),
    figures: [duration, labelledCost].filter(Boolean).join(' · '), start, solidFrom: intervals.at(-1)?.[0], end, live: row.calls.some(call => call.live && isWork(call)),
  }
}

/** Opens a call's or a Session's message; a group of short calls opens in place. */
function activate(row: WaterfallRow, context: Pick<RowContext, 'inView' | 'onOpen' | 'onToggle'>) {
  if (row.type === 'session') context.onOpen(row.sessionId, row.session.calls.find(context.inView)?.seq)
  else if (row.type === 'call') context.onOpen(row.sessionId, row.call.seq, row.call.step)
  else context.onToggle(row)
}

const WaterfallRowView = memo(function WaterfallRowView({ row, context, top, id, index, active }: { row: WaterfallRow; context: RowContext; top: number; id: string; index: number; active: boolean }) {
  const { scale, left, laneWidth, nameWidth, rowHeight, phone } = context
  const { icon, name, detail, figures, start, solidFrom, end, live, failed } = describe(row, context)
  const failures = failed ? t('waterfall.failures', { count: failed }) : ''
  const expandable = isExpandable(row)
  const session = row.type === 'session'
  const indent = 8 + row.depth * (phone ? 12 : 18)
  const isSlowest = row.type === 'call' && row.call.key === context.slowest
  // Figures follow the bar. Without room there they go before it, then onto it, and when the bar
  // is too broken up to write on, to the end of the name cell. They never cover a bar.
  const startX = Math.max(0, scale.x(start) - left)
  const endX = Math.max(EDGE_STUB, scale.x(end) - left)
  const figuresRef = useRef<HTMLSpanElement>(null)
  const [needed, setNeeded] = useState(Infinity)
  const place = phone ? 'name' : endX + 4 + needed <= laneWidth ? 'after' : startX - 4 >= needed ? 'before'
    : solidFrom !== undefined && Math.min(endX, laneWidth) - Math.max(0, scale.x(solidFrom) - left) >= needed + 4 ? 'on' : 'name'
  // The label can move between the name cell and the lane. Measure its new element before
  // paint and follow font/theme changes, including the translated slowest-call badge.
  useLayoutEffect(() => {
    const label = figuresRef.current
    if (!label || phone) return
    const measure = () => setNeeded(label.getBoundingClientRect().width)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(label)
    return () => observer.disconnect()
  }, [figures, isSlowest, phone, place])
  const figuresStyle: CSSProperties = place === 'after' ? { left: left + endX + 4 } : { left: left + (place === 'before' ? Math.min(startX, laneWidth - EDGE_STUB) : Math.min(endX, laneWidth)) - 4, transform: 'translateX(-100%)' }
  const figuresNode = (
    <span ref={figuresRef} className={`shrink-0 whitespace-nowrap px-1 text-fw-small tabular-nums ${place === 'on' ? 'text-fw-text-strong' : 'text-fw-text-muted'}`} data-waterfall-figures={place}>
      {figures}
      {isSlowest ? <span className="ml-1.5 rounded-fw-tag bg-fw-warning-surface-strong px-1.5 py-px text-fw-caption font-medium text-fw-warning" data-waterfall-slowest>{t('waterfall.slowest')}</span> : null}
    </span>
  )
  return (
    <div role="row" id={id} aria-rowindex={index + 1} aria-level={row.depth + 1} aria-expanded={expandable ? row.expanded : undefined} aria-selected={active}
      aria-label={[name, failures, detail, figures, live ? t('sequence.state.running') : ''].filter(Boolean).join(', ')} data-waterfall-row={row.type} data-waterfall-key={row.key} onClick={() => activate(row, context)}
      className="group absolute left-0 w-full cursor-pointer" style={{ top, height: rowHeight }}>
      <div role="rowheader" className={`sticky left-0 z-10 flex items-center gap-1.5 pr-2 group-hover:bg-fw-hover ${active ? 'ring-2 ring-inset ring-fw-focus-ring' : ''} ${phone ? 'h-7' : 'h-full border-r border-fw-border-muted bg-fw-surface'}`} style={{ width: nameWidth, paddingLeft: indent }}
        title={[name, failures, detail, figures].filter(Boolean).join('\n')}>
        {Array.from({ length: row.depth }, (_, level) => <span key={level} aria-hidden className="absolute inset-y-0 w-px bg-fw-border-muted" style={{ left: 16 + level * (phone ? 12 : 18) }} />)}
        {expandable
          ? <button type="button" tabIndex={-1} aria-label={row.expanded ? t('waterfall.collapse', { name }) : t('waterfall.expand', { name })} data-tooltip onClick={event => { event.stopPropagation(); context.onToggle(row) }}
            className="relative flex h-5 w-4 shrink-0 items-center justify-center rounded-fw-sm bg-fw-surface text-fw-text-muted hover:text-fw-text-strong">
            {phone && <span aria-hidden className="absolute -left-2 -top-1 size-11" />}
            <ChevronRight className={`h-3.5 w-3.5 transition-transform duration-fw ${row.expanded ? 'rotate-90' : ''}`} />
          </button>
          : <span className="w-4 shrink-0" />}
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">{icon}</span>
        <span className={`max-w-[75%] truncate text-fw-control ${session ? 'font-semibold text-fw-text-strong' : row.type === 'call' && row.call.failed ? 'text-fw-danger' : 'text-fw-text'}`}>{name}</span>
        {failures && <span className="shrink-0 text-fw-small font-medium text-fw-danger">{failures}</span>}
        <span className="min-w-0 flex-1 truncate text-fw-small text-fw-text-muted">{detail}</span>
        {live ? <RuntimeBusySpinner className="h-3.5 w-3.5 text-fw-accent" /> : null}
        {figures && place === 'name' ? figuresNode : null}
      </div>
      <div role="gridcell" className={`absolute ${phone ? 'bottom-1 h-4' : 'inset-y-0'}`} style={{ left: phone ? 0 : nameWidth, right: 0 }}>
        <Bars row={row} context={context} />
        {!figures || place === 'name' ? null : <div className="pointer-events-none absolute inset-y-0 flex items-center" style={figuresStyle}>{figuresNode}</div>}
      </div>
    </div>
  )
})

/** Sessions, their model calls and tool calls as nested rows over a scrolling, proportional time axis. */
export default function SessionWaterfallView({ expansion, onExpansionChange, pinned, connectedOnly, setConnectedOnly, onSelectSession, viewSwitch }: TimelineViewProps) {
  const { t } = useI18n()
  const { data, paging, loading, error, loadNewest, loadOlder, trimOlder } = useSequencePaging()
  const [now, setNow] = useState(Date.now())
  // The zoom of All is remembered; one chosen while Connected lasts while the view stays on that Session.
  const [allSpan, setAllSpan] = useState(readSpan)
  const [connectedSpan, setConnectedSpan] = useState<number | null>(null)
  useEffect(() => { setConnectedSpan(null) }, [pinned])
  const autoSpanRef = useRef(DEFAULT_SPAN)
  const [view, setView] = useState({ left: 0, top: 0, width: 0, height: 0 })
  const [following, setFollowing] = useState(true)
  const followRef = useRef(true)
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  // The time kept at a fixed place on screen while the axis changes under it.
  const anchorRef = useRef<{ time: number; px: number } | null>(null)
  const shownRef = useRef<ReadonlySet<string>>(new Set())
  const laidOutRef = useRef<WaterfallRow[]>([])
  const padRef = useRef(0)
  const hoverRef = useRef<string | null>(null)
  // The row the keyboard is on, shown while the tree has keyboard focus.
  const treeId = useId()
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const activeRef = useRef(activeKey); activeRef.current = activeKey

  const busy = !!data?.sessions.some(session => session.runtimeState?.busy ?? session.busy)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), busy ? 1000 : 30_000)
    return () => window.clearInterval(timer)
  }, [busy])

  const phone = view.width > 0 && view.width < PHONE_BELOW
  const nameWidth = phone ? view.width : NAME_WIDTH
  const laneWidth = Math.max(0, phone ? view.width : view.width - NAME_WIDTH)
  const endRoom = phone ? PHONE_END_ROOM : END_ROOM
  const rowHeight = phone ? 48 : 30
  const windowWidth = Math.max(120, laneWidth - endRoom)

  const connected = useMemo(() => pinned && connectedOnly && data ? connectedSequenceSessions(data, pinned) : null, [pinned, connectedOnly, data])
  const model = useMemo(() => data ? buildWaterfallModel(data, now, connected) : null, [data, now, connected])
  // Only while following: moving back through time never changes the zoom.
  const autoSpan = useMemo(() => {
    if (connected && model && laneWidth && following && connectedSpan === null) autoSpanRef.current = fittingSpan(model, now, windowWidth, AUTO_SPANS) ?? DEFAULT_SPAN
    return autoSpanRef.current
  }, [connected, model, laneWidth, following, connectedSpan, now, windowWidth])
  const span = connected ? connectedSpan ?? autoSpan : allSpan
  const pxPerMs = windowWidth / span
  // With no history when the view opened, the axis begins with the first activity that arrives.
  const from = useMemo(() => {
    if (paging.loadedFrom !== null || !model) return paging.loadedFrom
    const first = Math.min(...[...model.sessions.values()].flatMap(session => session.calls.slice(0, 1).map(call => call.start)))
    return Number.isFinite(first) ? Math.floor(first / MINUTE) * MINUTE : null
  }, [paging.loadedFrom, model])
  const scale = useMemo(() => model && from !== null && laneWidth ? buildTimeScale(model, from, Math.max(from + 1, now), pxPerMs) : null, [model, from, laneWidth, now, pxPerMs])
  const items = useMemo(() => new Map(model && scale ? [...model.sessions.values()].map(session => [session.id, waterfallItems(session.calls, scale)]) : []), [model, scale])
  const laneContent = scale ? Math.max(laneWidth, Math.ceil(scale.width) + endRoom) : laneWidth
  // Project the horizontal anchor before deriving rows. On a zoom the old scrollLeft
  // belongs to a different scale and would briefly evict the vertical anchor.
  const anchor = anchorRef.current
  const maxLeft = laneContent - laneWidth
  const left = following ? maxLeft : Math.min(maxLeft, scale && anchor
    ? Math.max(0, Math.round(scale.x(anchor.time) - anchor.px)) : view.left)

  const inView = useCallback((call: WaterfallCall) => !!scale && scale.x(call.end) >= left && scale.x(call.start) <= left + laneWidth, [scale, left, laneWidth])
  const rows = useMemo(() => {
    if (!model || !scale) return []
    const margin = laneWidth * SESSION_MARGIN
    return waterfallRows(model, items, inView, session => shownRef.current.has(`session|${session.id}`) &&
      session.calls.some(call => scale.x(call.end) >= left - margin && scale.x(call.start) <= left + laneWidth + margin), expansion ?? new Map())
  }, [model, scale, items, inView, left, laneWidth, expansion])
  const viewCalls = useMemo(() => model ? [...model.sessions.values()].flatMap(session => session.calls.filter(inView)) : [], [model, inView])
  const totals = useMemo(() => waterfallTotals(viewCalls), [viewCalls])
  // All the shown Sessions ever used, so the time in view reads as a part of it.
  const lifetime = useMemo(() => {
    if (!connected || !data) return null
    const used = data.sessions.flatMap(session => connected.has(session.id) && session.tokenUsage ? [session.tokenUsage] : [])
    if (!used.length) return null
    const priced = used.filter(usage => usage.cost !== undefined)
    return {
      sessions: used.length,
      cost: partialSum(formatUsdCostCompact(priced.reduce((sum, usage) => sum + usage.cost!, 0)), priced.length, used.length - priced.length),
      tokens: used.reduce((sum, usage) => sum + (usage.cachedTokens ?? 0) + (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0), 0),
    }
  }, [connected, data])
  const slowest = useMemo(() => {
    const work = viewCalls.filter(isWork)
    return work.length < 3 ? undefined : work.reduce((a, b) => b.end - b.start > a.end - a.start ? b : a).key
  }, [viewCalls])

  const measure = useCallback(() => {
    const element = scrollRef.current
    if (element) setView(previous => previous.left === element.scrollLeft && previous.top === element.scrollTop && previous.width === element.clientWidth && previous.height === element.clientHeight ? previous
      : { left: element.scrollLeft, top: element.scrollTop, width: element.clientWidth, height: element.clientHeight })
  }, [])

  // The waterfall fills the rest of the page (or split pane) instead of scrolling with it.
  const [fitHeight, setFitHeight] = useState<number | null>(null)
  useEffect(() => {
    const element = scrollRef.current
    const page = element?.closest<HTMLElement>('[data-system-section]')
    if (!element || !page) return
    const fit = () => {
      const top = element.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop
      const bottom = Math.max(24, parseFloat(getComputedStyle(page).paddingBottom))
      setFitHeight(Math.max(240, Math.floor(page.clientHeight - top - bottom)))
    }
    fit()
    const observer = new ResizeObserver(() => { fit(); measure() })
    observer.observe(page)
    observer.observe(element)
    return () => observer.disconnect()
  }, [measure])

  // Horizontal place: the newest activity while following, otherwise the anchored time.
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element || !scale) return
    if (Math.abs(element.scrollLeft - left) >= 1) element.scrollLeft = left
    measure()
  }, [scale, left, measure])

  // Vertical place: rows coming and going don't move the row under the pointer, or else the
  // first row in view. Rows leaving above the very top leave room that the next ones reuse.
  useLayoutEffect(() => {
    const element = scrollRef.current
    const layer = rowsRef.current
    const content = contentRef.current
    if (!element || !layer || !content) return
    const before = laidOutRef.current
    const indexes = new Map(rows.map((row, index) => [row.key, index]))
    shownRef.current = new Set(indexes.keys())
    laidOutRef.current = rows
    let top = element.scrollTop
    // At rest at the top of the newest activity, the tree simply starts at the top.
    const resting = followRef.current && top === 0 && padRef.current === 0 && !hoverRef.current && !activeRef.current
    if (before.length && before !== rows && !resting) {
      const first = Math.max(0, Math.ceil((top - padRef.current) / rowHeight))
      // Only a row that was in view can hold the place.
      const last = Math.ceil((top - padRef.current + element.clientHeight - HEADER_HEIGHT) / rowHeight)
      const holds = (row: WaterfallRow, index: number) => index >= first && index < last && indexes.has(row.key)
      const hovered = before.findIndex((row, index) => row.key === (hoverRef.current ?? activeRef.current) && holds(row, index))
      const kept = hovered >= 0 ? hovered : before.findIndex(holds)
      if (kept >= 0) {
        const wanted = indexes.get(before[kept].key)! * rowHeight - (kept * rowHeight + padRef.current - top)
        padRef.current = Math.max(0, -wanted)
        top = Math.max(0, wanted)
      } else {
        padRef.current = 0
        top = Math.min(top, Math.max(0, HEADER_HEIGHT + rows.length * rowHeight + 8 - element.clientHeight))
      }
    }
    layer.style.top = `${padRef.current}px`
    content.style.height = `${Math.max(HEADER_HEIGHT + padRef.current + rows.length * rowHeight + 8, top + element.clientHeight)}px`
    if (Math.abs(element.scrollTop - top) >= 1) element.scrollTop = top
    measure()
  }, [rows, rowHeight, measure])

  const onScroll = () => {
    const element = scrollRef.current
    if (!element || !scale) return
    if (Math.abs(element.scrollLeft - view.left) >= 1) {
      const follow = laneContent - laneWidth - element.scrollLeft <= 4
      followRef.current = follow
      setFollowing(follow)
      anchorRef.current = follow ? null : { time: scale.time(element.scrollLeft + laneWidth / 2), px: scale.x(scale.time(element.scrollLeft + laneWidth / 2)) - element.scrollLeft }
    }
    measure()
  }

  // Zooming keeps the time under the pointer, or in the middle of the window, in place.
  const zoom = useCallback((direction: 1 | -1, px?: number) => {
    const element = scrollRef.current
    if (!element || !scale) return
    const next = SPANS[SPANS.indexOf(span) + direction]
    if (!next) return
    if (!followRef.current) {
      const at = px ?? laneWidth / 2
      anchorRef.current = { time: scale.time(element.scrollLeft + at), px: at }
    }
    if (connected) setConnectedSpan(next)
    else {
      localStorage.setItem(SPAN_KEY, String(next))
      setAllSpan(next)
    }
  }, [scale, span, laneWidth, connected])
  const zoomRef = useRef(zoom); zoomRef.current = zoom

  // Ctrl or pinch with the wheel zooms; dragging with a mouse moves through time.
  const draggedRef = useRef(false)
  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    let pinch = 0
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      pinch += event.deltaY
      if (Math.abs(pinch) < 40) return
      zoomRef.current(pinch > 0 ? 1 : -1, Math.max(0, event.clientX - element.getBoundingClientRect().left - (element.clientWidth < PHONE_BELOW ? 0 : NAME_WIDTH)))
      pinch = 0
    }
    let start: { x: number; y: number; left: number; top: number } | null = null
    const down = (event: PointerEvent) => {
      draggedRef.current = false
      if (event.pointerType === 'mouse' && event.button === 0 && !(event.target as HTMLElement).closest('[role="rowheader"], button')) start = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop }
    }
    const move = (event: PointerEvent) => {
      if (!start || !draggedRef.current && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return
      draggedRef.current = true
      element.scrollTo(start.left - event.clientX + start.x, start.top - event.clientY + start.y)
    }
    const up = () => { start = null }
    const click = (event: MouseEvent) => { if (draggedRef.current) { event.stopPropagation(); draggedRef.current = false } }
    element.addEventListener('wheel', wheel, { passive: false })
    element.addEventListener('pointerdown', down)
    element.addEventListener('click', click, true)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      element.removeEventListener('wheel', wheel)
      element.removeEventListener('pointerdown', down)
      element.removeEventListener('click', click, true)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
  }, [])

  // Older pages load as the start of the axis comes near; pages that add nothing to show stop it.
  const emptyPagesRef = useRef(0)
  const widthRef = useRef(0)
  const [autoOlder, setAutoOlder] = useState(true)
  useEffect(() => { emptyPagesRef.current = 0; setAutoOlder(true) }, [connectedOnly, span])
  useEffect(() => {
    if (!scale || loading || !paging.hasMore || !autoOlder || left > laneWidth) return
    emptyPagesRef.current = scale.width - widthRef.current < 8 ? emptyPagesRef.current + 1 : 0
    widthRef.current = scale.width
    if (emptyPagesRef.current > EMPTY_PAGE_LIMIT) setAutoOlder(false)
    else void loadOlder()
  }, [scale, loading, paging.hasMore, autoOlder, left, laneWidth, loadOlder])
  // Pages that stay reach well past the point where older ones load, so trimming never causes a load.
  useEffect(() => { if (scale && following && left > laneWidth * 2) trimOlder(from => left - scale.x(from) > laneWidth * 1.5) }, [scale, following, left, laneWidth, paging.pages.length, trimOlder])
  const olderStopped = paging.hasMore && !autoOlder
  const continueOlder = () => { emptyPagesRef.current = 0; setAutoOlder(true) }

  const jumpToNewest = () => {
    followRef.current = true
    anchorRef.current = null
    setFollowing(true)
    const element = scrollRef.current
    if (element) element.scrollLeft = laneContent - laneWidth
  }

  const onOpen = useCallback((sessionId: string, seq?: number, step?: number) => openSessionAtStep(sessionId, seq, step, onSelectSession), [onSelectSession])
  const onToggle = useCallback((row: WaterfallRow) => {
    const next = new Map(expansion)
    // An earlier page can extend a short group at the front.
    if (row.type === 'group' && row.expanded) {
      for (const call of row.calls) next.delete(`group|${call.key}`)
    } else {
      // A leaf's arrow controls its calls; a parent's arrow controls only its subtree.
      const key = row.type === 'session' && row.sessionCount === 1 ? `summary|${row.sessionId}` : row.key
      next.set(key, !row.expanded)
    }
    onExpansionChange(next)
  }, [expansion, onExpansionChange])

  const context = useMemo<RowContext | null>(() => scale ? { scale, left, laneWidth, nameWidth, rowHeight, phone, slowest, now, inView, onOpen, onToggle } : null, [scale, left, laneWidth, nameWidth, rowHeight, phone, slowest, now, inView, onOpen, onToggle])
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const element = scrollRef.current
    if (!element || !context || event.target !== element || event.ctrlKey || event.metaKey || event.altKey) return
    const index = rows.findIndex(row => row.key === activeKey)
    const row = rows[index] as WaterfallRow | undefined
    const page = Math.max(1, Math.floor((element.clientHeight - HEADER_HEIGHT) / rowHeight) - 1)
    const visible = Math.min(rows.length - 1, Math.ceil(Math.max(0, element.scrollTop - padRef.current) / rowHeight))
    const go = (next: number) => {
      const target = Math.max(0, Math.min(rows.length - 1, next))
      if (!rows[target]) return
      setActiveKey(rows[target].key)
      const top = padRef.current + target * rowHeight
      if (top < element.scrollTop) element.scrollTop = top
      else if (top + rowHeight + HEADER_HEIGHT > element.scrollTop + element.clientHeight) element.scrollTop = top + rowHeight + HEADER_HEIGHT - element.clientHeight
    }
    const keys: Record<string, () => void> = {
      ArrowDown: () => go(row ? index + 1 : visible),
      ArrowUp: () => go(row ? index - 1 : visible),
      PageDown: () => go((row ? index : visible) + page),
      PageUp: () => go((row ? index : visible) - page),
      Home: () => go(0),
      End: () => go(rows.length - 1),
      Enter: () => { if (row) activate(row, context) },
      ' ': () => { if (row && isExpandable(row)) onToggle(row) },
      ArrowRight: () => { if (row && isExpandable(row) && !row.expanded) onToggle(row); else if (row && rows[index + 1]?.depth > row.depth) go(index + 1) },
      ArrowLeft: () => { if (row && isExpandable(row) && row.expanded) onToggle(row); else if (row) go(rows.findLastIndex((other, at) => at < index && other.depth < row.depth)) },
      '+': () => zoom(-1),
      '=': () => zoom(-1),
      '-': () => zoom(1),
    }
    // Shift with the horizontal arrows moves through time.
    const run = event.shiftKey && event.key.startsWith('Arrow')
      ? event.key === 'ArrowLeft' ? () => { element.scrollLeft -= laneWidth / 4 } : event.key === 'ArrowRight' ? () => { element.scrollLeft += laneWidth / 4 } : undefined
      : keys[event.key]
    if (!run) return
    event.preventDefault()
    run()
  }
  const activeIndex = activeKey ? rows.findIndex(row => row.key === activeKey) : -1
  const rowId = (index: number) => `${treeId}-${index}`
  const ticks = useMemo(() => scale ? timeTicks(scale, left - 40, left + laneWidth + 40, phone ? 64 : 76) : null, [scale, left, laneWidth, phone])
  const folds = scale?.segments.filter(segment => segment.idle && segment.x + segment.width >= left && segment.x <= left + laneWidth) ?? []
  const viewFrom = scale ? scale.time(left) : now
  const viewTo = scale ? Math.min(now, scale.time(left + laneWidth)) : now
  const seconds = viewTo - viewFrom < 10 * MINUTE && span <= 2 * MINUTE
  const day = formatDateTime(viewFrom, { month: 'short', day: 'numeric' })
  // Always shown in full: in a narrow column the end moves to its own line.
  const range = [`${sameDay(viewFrom, now) ? '' : `${day} `}${clock(viewFrom, seconds)}–`, `${sameDay(viewFrom, viewTo) ? '' : `${formatDateTime(viewTo, { month: 'short', day: 'numeric' })} `}${clock(viewTo, seconds)}`]
  const activeMs = intervalsMs(busyIntervals(viewCalls, viewFrom, viewTo))
  const missing = (key: 'waterfall.withoutCost' | 'waterfall.withoutTokens', count: number) => count ? t(key, { count }) : totals.running ? t('waterfall.soFar') : undefined
  const firstRow = Math.max(0, Math.floor((view.top - padRef.current) / rowHeight) - 6)
  const lastRow = Math.min(rows.length, Math.ceil((view.top - padRef.current + view.height) / rowHeight) + 6)
  const nowX = scale ? scale.width : 0
  const pinnedSession = pinned ? data?.sessions.find(session => session.id === pinned) : null
  const pinnedLabel = pinnedSession ? sessionLabel(pinnedSession) : pinned?.split('/').pop() || ''
  const spanLabel = span >= HOUR ? t('format.duration.hours', { hours: span / HOUR }) : t('format.duration.minutes', { minutes: span / MINUTE })
  const laneStyle: CSSProperties = { left: phone ? 0 : nameWidth, right: 0 }
  const status = loading === 'older' ? t('sequence.loadingEarlier') : !paging.hasMore && left <= 0 ? t('sequence.startOfHistory') : null

  return (
    <div className="flex min-w-0 flex-col gap-3" data-session-waterfall data-following={following || undefined}>
      <div className="flex flex-wrap items-center gap-2 px-1">
        {viewSwitch}
        <div className={phone ? 'contents' : 'ml-auto flex flex-wrap items-center gap-2'}>
          {pinned ? (
            <SegmentedControl label={t('sequence.shown')} className={phone ? 'order-last' : ''} size="compact" attribute="data-sequence-shown" value={connectedOnly ? 'connected' : 'all'} onChange={value => setConnectedOnly(value === 'connected')}
              options={[{ value: 'all', label: t('sequence.all') }, { value: 'connected', label: t('sequence.connected', { session: pinnedLabel }), title: t('sequence.connectedTitle', { session: pinnedLabel }) }]} />
          ) : null}
          <div role="group" aria-label={t('waterfall.zoom')} className="ml-auto flex items-center gap-0.5">
            <button type="button" aria-label={t('waterfall.zoomOut')} data-tooltip disabled={span === SPANS.at(-1)} onClick={() => zoom(1)} className="fw-button fw-button-ghost fw-button-compact fw-button-icon"><ZoomOut className="h-4 w-4" /></button>
            <span className="min-w-12 text-center text-fw-small tabular-nums text-fw-text-muted" title={t('waterfall.spanTitle')} data-waterfall-span>{spanLabel}</span>
            <button type="button" aria-label={t('waterfall.zoomIn')} data-tooltip disabled={span === SPANS[0]} onClick={() => zoom(-1)} className="fw-button fw-button-ghost fw-button-compact fw-button-icon"><ZoomIn className="h-4 w-4" /></button>
          </div>
          <button type="button" aria-label={t('sequence.reload')} data-tooltip onClick={() => { jumpToNewest(); emptyPagesRef.current = 0; void loadNewest() }} className="fw-button fw-button-compact fw-button-icon"><RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /></button>
        </div>
      </div>
      {error ? <div role="alert" className="rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-small text-fw-danger">{error}</div> : null}
      <div className="relative overflow-hidden rounded-fw-md border border-fw-border bg-fw-surface">
        <div className={`grid border-b border-fw-border-muted ${phone ? 'grid-cols-3' : lifetime ? 'grid-cols-[minmax(min-content,2.5fr)_repeat(5,minmax(0,1fr))_minmax(0,1.2fr)]' : 'grid-cols-[minmax(min-content,2.5fr)_repeat(5,minmax(0,1fr))]'}`} aria-label={t('waterfall.totals')} role="group" data-waterfall-totals>
          <div className={phone ? 'col-span-3 border-b border-fw-border-muted' : 'min-w-0'}>
            <Stat divided={false} label={t('waterfall.inView')} value={range.join('')} wrap={range} note={t('waterfall.active', { duration: formatSpanDuration(activeMs) })} />
          </div>
          <Stat divided={!phone} label={t('waterfall.cost')} value={costText(totals) || '—'} note={missing('waterfall.withoutCost', totals.withoutCost)} />
          <Stat divided={!phone} label={t('waterfall.tokens')} value={partialSum(formatCompactCount(totals.tokens), totals.withTokens, totals.withoutTokens) || '—'} note={totals.withoutTokens ? missing('waterfall.withoutTokens', totals.withoutTokens) : totals.cachedTokens ? t('waterfall.cached', { tokens: formatCompactCount(totals.cachedTokens) }) : undefined} />
          <Stat divided={!phone} label={t('waterfall.modelCallsTotal')} value={formatCount(totals.modelCalls)} />
          <Stat divided={!phone} label={t('waterfall.toolCallsTotal')} value={formatCount(totals.toolCalls)} />
          <Stat divided={!phone} label={t('waterfall.errors')} value={formatCount(totals.failed)} tone={totals.failed ? 'danger' : undefined} />
          {lifetime ? (
            <div className={phone ? 'min-w-0 bg-fw-surface-muted' : 'min-w-0 border-l border-fw-border-muted bg-fw-surface-muted'} title={t('waterfall.sessionTotalTitle')} data-waterfall-lifetime>
              <Stat divided={false} label={lifetime.sessions > 1 ? t('waterfall.sessionsTotal', { count: lifetime.sessions }) : t('waterfall.sessionTotal')}
                value={lifetime.cost || t('waterfall.tokenCount', { tokens: formatCompactCount(lifetime.tokens) })} note={lifetime.cost ? t('waterfall.tokenCount', { tokens: formatCompactCount(lifetime.tokens) }) : undefined} />
            </div>
          ) : null}
        </div>
        <div ref={scrollRef} onScroll={onScroll} tabIndex={0} role="treegrid" aria-label={t('waterfall.label')} aria-description={t('waterfall.keys')} aria-rowcount={rows.length} aria-activedescendant={activeIndex >= firstRow && activeIndex < lastRow ? rowId(activeIndex) : undefined} onKeyDown={onKeyDown} onBlur={() => setActiveKey(null)} style={{ overflowAnchor: 'none', height: fitHeight ?? 'calc(100vh - 340px)' }}
          className="relative overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring" data-waterfall-scroll
          onPointerMove={event => { hoverRef.current = event.pointerType === 'mouse' ? (event.target as HTMLElement).closest('[data-waterfall-key]')?.getAttribute('data-waterfall-key') ?? null : null }}
          onPointerLeave={() => { hoverRef.current = null }}>
          <div ref={contentRef} className="relative" style={{ width: (phone ? 0 : nameWidth) + laneContent }}>
            {scale && ticks ? <>
              <div aria-hidden className="pointer-events-none absolute inset-y-0" style={laneStyle}>
                {ticks.ticks.map(tick => <span key={tick.time} className="absolute inset-y-0 w-px bg-fw-border-muted/60" style={{ left: tick.x }} />)}
                {folds.map(fold => <span key={fold.from} className="foxwarm-waterfall-fold absolute inset-y-0" style={{ left: fold.x, width: fold.width }} />)}
                <span className="absolute inset-y-0 w-px bg-fw-accent" style={{ left: nowX }} />
              </div>
              <div className="sticky top-0 z-20 border-b border-fw-border-muted bg-fw-surface" style={{ height: HEADER_HEIGHT }}>
                <div className="absolute inset-y-0 overflow-hidden" style={laneStyle} data-waterfall-axis>
                  {ticks.ticks.map(tick => {
                    // A label never sits under a fold's or the current time's.
                    const width = ticks.step < MINUTE ? TICK_LABEL_SECONDS : TICK_LABEL
                    const fold = scale.segments.find(segment => segment.idle && segment.x > tick.x - 1 && segment.x - tick.x < width)
                    return fold || tick.x < left || nowX - tick.x < width ? null : <span key={tick.time} className="absolute top-1/2 -translate-y-1/2 pl-1 text-fw-small tabular-nums text-fw-text-muted" style={{ left: tick.x }}>{clock(tick.time, ticks.step < MINUTE)}</span>
                  })}
                  {folds.map(fold => (
                    <span key={fold.from} className="absolute inset-y-0 flex flex-col items-center justify-center text-center text-fw-caption leading-tight tabular-nums text-fw-text-subtle" style={{ left: fold.x, width: WATERFALL_FOLD_PX }} data-waterfall-fold
                      title={t('waterfall.idleTitle', { from: clock(fold.from, false), to: clock(fold.to, false) })}>
                      <span>{t('waterfall.idle')}</span><span>{formatDuration(fold.to - fold.from)}</span>
                    </span>
                  ))}
                  <span className="absolute top-1/2 -translate-y-1/2 whitespace-nowrap rounded-full bg-fw-accent px-1.5 text-fw-caption font-medium text-fw-accent-text" style={{ left: nowX }} data-waterfall-now>{t('waterfall.now')}</span>
                </div>
                {phone ? null : <div className="sticky left-0 z-10 flex h-full items-center border-r border-fw-border-muted bg-fw-surface px-4 text-fw-small text-fw-text-muted" style={{ width: nameWidth }}>
                  {status ?? (olderStopped ? <button type="button" onClick={continueOlder} className="fw-button fw-button-ghost fw-button-compact" data-waterfall-load-earlier>{t('sequence.loadEarlier')}</button> : t('waterfall.rows'))}
                </div>}
              </div>
              <div ref={rowsRef} className="absolute inset-x-0" style={{ marginTop: HEADER_HEIGHT }}>
                {context ? rows.slice(firstRow, lastRow).map((row, index) => <WaterfallRowView key={row.key} row={row} context={context} top={(firstRow + index) * rowHeight} id={rowId(firstRow + index)} index={firstRow + index} active={row.key === activeKey} />) : null}
              </div>
            </> : null}
          </div>
          {data && rows.length ? null : <div className="pointer-events-none absolute inset-x-0 top-24 text-center text-fw-ui text-fw-text-muted">{loading ? t('common.loading') : data?.sessions.length ? t('waterfall.quiet') : t('sequence.empty')}</div>}
        </div>
        {phone && olderStopped && left <= laneWidth ? (
          <button type="button" onClick={continueOlder} className="fw-popover absolute bottom-4 left-4 z-20 inline-flex h-11 items-center px-4 text-fw-small text-fw-text" data-waterfall-load-earlier>{t('sequence.loadEarlier')}</button>
        ) : null}
        {!following && data ? (
          <button type="button" onClick={jumpToNewest} className="fw-popover absolute bottom-4 right-6 z-20 inline-flex h-fw-control-compact items-center gap-1 px-3 text-fw-small text-fw-text" data-waterfall-jump-newest>
            {t('sequence.newest')}<ArrowRight className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  )
}
