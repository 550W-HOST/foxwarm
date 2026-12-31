import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { X } from 'lucide-react'
import './SystemOverview.css'
import { webUiRealtime, type WebUiRealtimeStatus } from '../realtime'
import { useI18n } from '../i18n/react'
import WaitReasonText from './WaitReasonText'
import { formatAge, formatCount, formatPhraseDuration } from '../i18n/format'
import { loadActivity, type ActivityFilters } from '../activity'
import {
  OverviewStore, RECENT_LIMIT, inputViews, mcpViews, nodeViews, overviewChoreography, overviewHalos, overviewPulses, overviewRelations, overviewStandingMarks, overviewWires,
  providerViews, recentAt, routeViews, rowActivity, sessionGroups, shortSessionId, toolTargetName, wireRelated,
  type IdleLine, type NodeKind, type OverviewEvent, type OverviewRecent, type RowActivity, type RowView,
} from '../overview'
import { OverviewFlowEngine, layoutWires, measureAnchors, resolveAnchor, type AnchorBox, type OverviewGeometry } from '../overviewFlow'

type Translate = ReturnType<typeof useI18n>['t']
type Mode = 'wide' | 'stacked' | 'list'
/** Rows of the latest list: at least 3 in a pane it fills, a fixed 5 on phones. */
const LATEST_MIN_ROWS = 3
const LATEST_PHONE_ROWS = 5
/** With fewer entries than this the list is this high at most, not a large empty box. */
const LATEST_SPARSE_ROWS = 8

const INPUT_STATUS = {
  running: 'systemOverview.input.status.running',
  stopped: 'systemOverview.input.status.stopped',
  error: 'systemOverview.input.status.error',
  off: 'systemOverview.input.status.off',
} as const
const RULE_ACTIONS = { allow: 'systemOverview.action.allow', ask: 'systemOverview.action.ask', deny: 'systemOverview.action.deny' } as const
const NO_RULES = { allow: 'systemOverview.rules.none', ask: 'systemOverview.rules.noneAsk', deny: 'systemOverview.rules.noneDeny' } as const
const NODE_KINDS: Record<NodeKind, 'systemOverview.node.kind.main' | 'systemOverview.node.kind.provider' | 'systemOverview.node.kind.app' | 'systemOverview.node.kind.cli' | 'systemOverview.node.kind.shell' | 'systemOverview.node.kind.browser' | 'systemOverview.node.kind.android'> = {
  main: 'systemOverview.node.kind.main', provider: 'systemOverview.node.kind.provider', app: 'systemOverview.node.kind.app', cli: 'systemOverview.node.kind.cli',
  shell: 'systemOverview.node.kind.shell', browser: 'systemOverview.node.kind.browser', android: 'systemOverview.node.kind.android',
}

/** The installation rules' summary, or null while it is not known. */
function policyText(t: Translate, rules: { available?: boolean; defaultAction?: string; rules?: number } | undefined): string | null {
  if (!rules) return null
  if (rules.available === false) return t('systemOverview.rules.unavailable')
  const action = rules.defaultAction === 'allow' || rules.defaultAction === 'ask' || rules.defaultAction === 'deny' ? rules.defaultAction : null
  if (rules.rules) return action ? t('systemOverview.rules.count', { count: rules.rules, action: t(RULE_ACTIONS[action]) }) : t('systemOverview.rules.countOnly', { count: rules.rules })
  return action ? t(NO_RULES[action]) : null
}

export interface SystemOverviewProps {
  phone?: boolean
  onShowTimeline: (sessionId?: string) => void
  onOpenSession: (sessionId: string) => void
  /** Shows the Session in Management › Sessions when it is loaded there, otherwise opens it. */
  onInspectSession: (sessionId: string) => void
  onShowAgent: (agent: string) => void
  onShowNodes: () => void
  onShowSection: (section: 'webhooks' | 'timers' | 'usage') => void
  onShowActivity: (filters: ActivityFilters, period?: 'recent') => void
}

/** Management unmounts Overview when hidden; a background browser page can keep it mounted. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    const update = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    update()
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  return visible
}

function useReducedMotion(): boolean {
  const query = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  const [reduced, setReduced] = useState(() => !!query?.matches)
  useEffect(() => {
    if (!query) return
    const update = () => setReduced(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [query])
  return reduced
}

function compactDuration(t: Translate, milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (seconds < 60) return t('format.duration.seconds', { seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('format.duration.minutes', { minutes })
  return t('format.duration.hours', { hours: Math.floor(minutes / 60) })
}

function inputText(t: Translate, source: string, ref?: string): string {
  switch (source) {
    case 'webui': return t('systemOverview.row.input.webui')
    case 'channel': return t('systemOverview.row.input.channel', { name: ref || source })
    case 'webhook': return t('systemOverview.row.input.webhook')
    case 'timer': return t('systemOverview.row.input.timer')
    case 'mcp': return t('systemOverview.row.input.mcp')
    case 'mcp-server': return t('systemOverview.row.input.mcpServer', { name: ref || '' })
    default: return t('systemOverview.row.input.channel', { name: source })
  }
}

/** A row's tooltip text: a wait's stated reason follows the generic waiting text. */
function activityTitle(t: Translate, activity: RowActivity): string {
  return activity.kind === 'waiting' && activity.reason ? `${t('systemOverview.row.waiting')} · ${activity.reason}` : activityText(t, activity)
}

function activityText(t: Translate, activity: RowActivity): string {
  switch (activity.kind) {
    case 'ask': return t('systemOverview.row.ask', { tool: activity.tool.name })
    case 'denied': return activity.tool ? t('systemOverview.row.denied', { tool: activity.tool.name }) : t('systemOverview.row.deniedCall')
    case 'failed': return t('systemOverview.row.failed')
    case 'model':
      if (!activity.route) return t('systemOverview.state.requesting')
      if (activity.phase === 'requesting' && (activity.attempt || 1) > 1) return t('systemOverview.row.attempt', { model: activity.route, attempt: activity.attempt! })
      return t(activity.phase === 'answering' ? 'systemOverview.row.answering' : 'systemOverview.row.requesting', { model: activity.route })
    case 'tool': {
      if (!activity.tool) return t('runtimeStatus.tool.executing')
      const target = toolTargetName(activity.tool)
      if (!target) return activity.count > 1 ? `${activity.tool.name} +${activity.count - 1}` : activity.tool.name
      return activity.count > 1 ? t('systemOverview.row.toolMore', { tool: activity.tool.name, target, more: activity.count - 1 }) : t('systemOverview.row.tool', { tool: activity.tool.name, target })
    }
    case 'compacting': return t('systemOverview.row.compacting')
    case 'execs': return t('systemOverview.row.execs', { count: activity.count })
    case 'input': return inputText(t, activity.source, activity.ref)
    case 'message': return t(activity.taskEvent ? 'systemOverview.row.task' : 'systemOverview.row.message', { from: activity.from ? shortSessionId(activity.from) : '' })
    case 'waiting': return activity.reason || t('systemOverview.row.waiting')
    case 'queued': return t('systemOverview.row.queued', { count: activity.count })
    default: return t('systemOverview.row.done')
  }
}

function latestText(t: Translate, item: OverviewRecent): { tone: string; text: string } {
  switch (item.kind) {
    case 'model':
      if (item.outcome === 'ok') return { tone: 'model', text: t('systemOverview.latest.answered', { model: item.model, duration: formatPhraseDuration(item.endedAt - item.startedAt) }) }
      if (item.outcome === 'abort') return { tone: 'idle', text: t('systemOverview.latest.stopped', { model: item.model }) }
      return { tone: 'err', text: t(item.retry ? 'systemOverview.latest.retrying' : 'systemOverview.latest.failed', { model: item.model, status: item.status || item.errorKind || '?' }) }
    case 'tool': {
      if (!item.ok) return { tone: 'err', text: t('systemOverview.latest.toolFailed', { tool: item.tool.name }) }
      const target = toolTargetName(item.tool), duration = formatPhraseDuration(item.endedAt - item.startedAt)
      return { tone: 'tool', text: target ? t('systemOverview.latest.tool', { tool: item.tool.name, target, duration }) : t('systemOverview.latest.toolBuiltin', { tool: item.tool.name, duration }) }
    }
    case 'deny': {
      const target = toolTargetName(item.tool), rule = item.rule?.id || '?'
      return { tone: 'err', text: target ? t('systemOverview.latest.denied', { tool: item.tool.name, target, rule }) : t('systemOverview.latest.deniedBuiltin', { tool: item.tool.name, rule }) }
    }
    case 'ask': {
      const key = item.status === 'approved' ? 'systemOverview.latest.approved' : item.status === 'rejected' ? 'systemOverview.latest.rejected' : item.status === 'expired' ? 'systemOverview.latest.expired' : 'systemOverview.latest.cancelled'
      return { tone: item.status === 'approved' ? 'ok' : 'err', text: t(key, { tool: item.tool.name }) }
    }
  }
}

function Glyph({ mark, x, y }: { mark: 'ask'; x: number; y: number }) {
  return <g className={`ov-mark ov-mark-${mark}`} transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}><circle r={8} /><text y={3.5}>?</text></g>
}

export default function SystemOverview({ phone, onShowTimeline, onOpenSession, onInspectSession, onShowAgent, onShowNodes, onShowSection, onShowActivity }: SystemOverviewProps) {
  const { t } = useI18n()
  const stageRef = useRef<HTMLDivElement>(null)
  const wiresRef = useRef<SVGSVGElement>(null)
  const skyRef = useRef<SVGGElement>(null)
  const engineRef = useRef<OverviewFlowEngine | null>(null)
  const geometryRef = useRef<OverviewGeometry | null>(null)
  const pending = useRef<OverviewEvent[]>([])
  const [store] = useState(() => new OverviewStore())
  const [version, setVersion] = useState(0)
  const [status, setStatus] = useState<WebUiRealtimeStatus>('connecting')
  const [now, setNow] = useState(() => Date.now())
  const [selected, setSelected] = useState<string | null>(null)
  // The Session (`s:`) or Models row (`mk:`) under the mouse and the one with keyboard focus, whose
  // relations are highlighted in that order before the followed Session's.
  const [hovered, setHovered] = useState<string | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  // Where the followed Session's trace goes: the shorter column when it was selected, so that it
  // fills space instead of making the diagram taller.
  const [traceSide, setTraceSide] = useState<'sessions' | 'hubs'>('hubs')
  const sessionsRef = useRef<HTMLDivElement>(null)
  const hubsRef = useRef<HTMLDivElement>(null)
  // The diagram keeps this height while the latest list is held, so the list doesn't move either,
  // but not while keyboard focus is in the diagram: it could be on a row the height hides.
  const [heldHeight, setHeldHeight] = useState<number | null>(null)
  const [pastLoaded, setPastLoaded] = useState(false)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [geometry, setGeometry] = useState<OverviewGeometry | null>(null)
  const measured = useRef<{ structure: string; anchors: Map<string, AnchorBox>; count: number } | null>(null)
  const visible = usePageVisible()
  const reducedMotion = useReducedMotion()
  const mode: Mode = phone || (size.width > 0 && size.width < 760) ? 'list' : size.width > 0 && size.width < 1100 ? 'stacked' : 'wide'

  // Subscribed only while on screen: hidden, the feed stops and Main's hooks go back to counting.
  useEffect(() => {
    if (!visible) return
    store.reset(); pending.current = []; engineRef.current?.clear()
    setPastLoaded(false)
    setVersion(value => value + 1)
    const request = new AbortController()
    let first = true
    const unsubscribe = webUiRealtime.subscribeOverview({
      onMessage: frame => {
        const time = Date.now()
        const events = store.apply(frame, time)
        if (frame.type === 'overview-snapshot') { pending.current = []; engineRef.current?.clear() } else pending.current.push(...events)
        if (first && frame.type === 'overview-snapshot') {
          first = false
          // Without the earlier calls the list starts with what finishes from now on.
          loadActivity({ kind: 'all' }, null, RECENT_LIMIT, request.signal).then(page => store.setPast(page.items, frame), () => {})
            .then(() => { if (!request.signal.aborted) setPastLoaded(true) })
        }
        setNow(time)
        setVersion(value => value + 1)
      },
      onStatus: next => setStatus(next),
    })
    return () => { request.abort(); unsubscribe(); pending.current = []; engineRef.current?.clear() }
  }, [visible, store])

  // Durations tick once a second while something runs; lingers end on their own timer. Idle,
  // nothing is scheduled but the occasional age refresh of the latest entries.
  useEffect(() => {
    if (!visible) return
    const time = Date.now()
    const running = store.models.size + store.tools.size + store.asks.size + store.rows.size > 0
    const expiry = store.nextExpiry(time)
    const delay = Math.min(running ? 1000 : Infinity, expiry !== null ? expiry - time + 30 : Infinity, store.recent.length || store.past.length ? 30_000 : Infinity)
    if (!Number.isFinite(delay)) return
    const timer = window.setTimeout(() => { const next = Date.now(); store.prune(next); setNow(next) }, Math.max(50, delay))
    return () => window.clearTimeout(timer)
  }, [visible, version, now, store, pastLoaded])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width), height = Math.round(entry.contentRect.height)
      setSize(prior => prior.width === width && prior.height === height ? prior : { width, height })
    })
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (mode === 'list' || !skyRef.current) return
    const engine = new OverviewFlowEngine(skyRef.current)
    engineRef.current = engine
    if (geometryRef.current) engine.setGeometry(geometryRef.current)
    return () => { engine.dispose(); engineRef.current = null }
  }, [mode])

  const view = useMemo(() => {
    const groups = sessionGroups(store, now, expanded)
    const routes = routeViews(store, now)
    const providers = providerViews(store, now)
    const nodes = nodeViews(store, now)
    const mcp = mcpViews(store, now)
    const inputs = inputViews(store)
    const wires = overviewWires(store, now)
    return { groups, routes, providers, nodes, mcp, inputs, wires, halos: overviewHalos(store), standing: overviewStandingMarks(store) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, version, now, expanded])

  // Rows and target cards related to the hovered row, else the focused one, else the followed
  // Session; only a row still on screen links. A row that leaves sends no leave or blur event, so
  // a stale hover or focus is ignored, and a followed Session whose row left keeps its trace only.
  const shownRows = useMemo(() => new Set([
    ...view.groups.agents.flatMap(group => group.rows.map(item => 's:' + item.row.id)),
    ...view.routes.routes.map(route => 'mk:' + route.route.key),
  ]), [view])
  const linkKey = [hovered, focused, selected ? 's:' + selected : null].find(key => key && shownRows.has(key)) ?? null
  // Forget them, so that the row coming back later doesn't link again on its own.
  useEffect(() => {
    if (hovered && !shownRows.has(hovered)) setHovered(null)
    if (focused && !shownRows.has(focused)) setFocused(null)
  }, [shownRows, hovered, focused])
  const relations = useMemo(() => linkKey ? overviewRelations(store, linkKey.startsWith('mk:') ? { kind: 'route', key: linkKey.slice(3) } : { kind: 'session', id: linkKey.slice(2) }, now) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, version, now, linkKey])

  // What decides where anchors sit: the stage's size and the rows, keys and inputs it shows. Text
  // inside a row or card doesn't move them, and wires don't reach the outside targets.
  const structure = useMemo(() => [
    mode, size.width, size.height, store.ready, !!store.topology.rules?.agentLayers, selected,
    view.groups.agents.map(group => [group.agent, group.more, group.expanded, ...group.rows.map(item => item.row.id)].join(',')).join(';'),
    view.groups.quiet.length,
    view.routes.routes.map(route => route.route.key + ':' + route.cooling.length).join(','), view.routes.more,
    view.inputs.map(input => input.key).join(','),
  ].join('|'), [mode, size, store, view, selected])

  // After each render: pulse the target cards the deltas reached, measure the anchors again when
  // the structure changed, lay out the wires whose ends moved, then fly the deltas' packets.
  useLayoutEffect(() => {
    const stage = stageRef.current
    const events = pending.current.splice(0)
    if (!stage) return
    // Two identical animations, alternated, restart the pulse without a reflow.
    if (events.length && !reducedMotion) for (const key of overviewPulses(events)) {
      const card = stage.querySelector<HTMLElement>(`[data-ov-target="${CSS.escape(key)}"]`)
      if (card) card.dataset.pulse = card.dataset.pulse === 'a' ? 'b' : 'a'
    }
    if (mode === 'list') return
    if (measured.current?.structure !== structure) measured.current = { structure, anchors: measureAnchors(stage), count: (measured.current?.count || 0) + 1 }
    const next = layoutWires(measured.current.anchors, view.wires, geometryRef.current, measured.current.count)
    if (next.key !== geometryRef.current?.key) {
      geometryRef.current = next
      engineRef.current?.setGeometry(next)
      setGeometry(next)
    }
    if (events.length && engineRef.current) {
      const batch = overviewChoreography(events)
      engineRef.current.play(batch.flights, batch.marks, reducedMotion)
    }
  })

  const flowing = mode !== 'list' && !!geometry && [...geometry.wires.values()].some(wire => wire.spec.state === 'flow')
  useEffect(() => {
    if (!flowing || reducedMotion || !visible) return
    let offset = 0
    const timer = window.setInterval(() => { offset = (offset + 1.3) % 8; wiresRef.current?.style.setProperty('--ov-dash', offset.toFixed(1)) }, 66)
    return () => window.clearInterval(timer)
  }, [flowing, reducedMotion, visible])

  const counters = store.counters
  const windowMinutes = counters.windowMinutes || 15
  const topology = store.topology
  const litInputs = new Set(view.wires.filter(wire => wire.tone === 'input').map(wire => wire.from.keys[0]))
  const builtinRunning = [...store.tools.values()].some(flight => flight.tool.source === 'builtin')
  const providerCount = topology.models?.providers?.length || 0
  const routeCount = topology.models?.routes?.length || 0
  const rules = topology.rules || {}
  const statusLabel = status === 'connected' ? t('systemOverview.live') : status === 'reconnecting' ? t('systemOverview.reconnecting') : t('systemOverview.connecting')
  const policy = policyText(t, topology.rules)
  const select = (sessionId: string) => {
    if (!selected) setTraceSide((sessionsRef.current?.offsetHeight || 0) < (hubsRef.current?.offsetHeight || 0) ? 'sessions' : 'hubs')
    setSelected(selected === sessionId ? null : sessionId)
  }
  // In one column the trace follows the Sessions, near the row that was selected.
  const traceIn = mode === 'list' ? 'sessions' : traceSide
  const trace = selected ? <SelectedTrace t={t} store={store} sessionId={selected} now={now} onOpen={onOpenSession} onInspect={onInspectSession} onTimeline={onShowTimeline} onClose={() => setSelected(null)} /> : null
  const related = (key: string) => relations ? relations.has(key) : undefined
  // Hover with a mouse or keyboard focus links a row; touch only selects.
  const linkHandlers = (key: string) => {
    const clear = (current: string | null) => current === key ? null : current
    return {
      onPointerEnter: (event: ReactPointerEvent) => { if (event.pointerType === 'mouse') setHovered(key) },
      onPointerLeave: () => setHovered(clear),
      onFocus: () => setFocused(key),
      onBlur: () => setFocused(clear),
    }
  }

  const row = (item: RowView) => {
    const { row: session, activity, tone, since } = item
    const live = activity.kind === 'model' || activity.kind === 'tool'
    return <button key={session.id} type="button" className={`ov-srow ov-tone-${tone}`} data-live={live || undefined} data-ov-anchor={'s:' + session.id} data-related={related('s:' + session.id)} {...linkHandlers('s:' + session.id)}
      data-overview-session={session.id} data-overview-activity={activity.kind} aria-pressed={selected === session.id} title={`${session.id} · ${activityTitle(t, activity)}`}
      aria-label={t('systemOverview.row.select', { session: session.name || session.id })} onClick={() => select(session.id)} onDoubleClick={() => onOpenSession(session.id)}>
      <span className="ov-dot" />
      <span className="ov-sid truncate">{session.name || shortSessionId(session.id, session.agent)}</span>
      <span className="ov-what truncate">{activityText(t, activity)}</span>
      <span className="ov-time">{since ? compactDuration(t, now - since) : ''}</span>
    </button>
  }

  const anchorPoint = (keys: string[], side: 'l' | 'r' | 't' | 'b') => geometry ? resolveAnchor(geometry.anchors, { keys, side }) : null

  const counts = <div>
    <div className="ov-kicker text-right">{t('systemOverview.lastMinutes', { minutes: windowMinutes })}</div>
    <div className="ov-big" data-overview-counters>
      <button type="button" onClick={() => onShowSection('usage')} title={t('systemOverview.counter.openUsage')}><b>{formatCount(counters.modelRequests || 0)}</b><span>{t('systemOverview.counter.modelRequests')}</span></button>
      <button type="button" onClick={() => onShowActivity({ kind: 'all' }, 'recent')} title={t('systemOverview.counter.openActivity')}><b>{formatCount(counters.toolCalls || 0)}</b><span>{t('systemOverview.counter.toolCalls')}</span></button>
      <button type="button" data-alert={(counters.providerErrors || 0) > 0} onClick={() => onShowSection('usage')} title={t('systemOverview.counter.openUsage')}><b>{formatCount(counters.providerErrors || 0)}</b><span>{t('systemOverview.counter.providerErrors')}</span></button>
      <button type="button" data-alert={(counters.denied || 0) > 0} onClick={() => onShowActivity({ kind: 'all', outcome: 'denied' }, 'recent')} title={t('systemOverview.counter.openActivity')}><b>{formatCount(counters.denied || 0)}</b><span>{t('systemOverview.counter.denied')}</span></button>
    </div>
    <div className="ov-secondary">{t('systemOverview.counter.secondary', {
      asked: formatCount(counters.asked || 0),
      inputs: t('systemOverview.counter.inputs', { count: counters.inputs || 0, value: formatCount(counters.inputs || 0) }),
      messages: t('systemOverview.counter.messages', { count: counters.messages || 0, value: formatCount(counters.messages || 0) }),
    })}</div>
  </div>

  return <div className="ov-root" data-mode={mode} data-system-overview data-overview-ready={store.ready || undefined} data-linked={relations ? '' : undefined}>
    <div className="flex items-center justify-between gap-3">
      <span className="ov-status" data-status={status} role="status"><span className="ov-live-dot" />{statusLabel}</span>
    </div>
    <div ref={stageRef} className="ov-stage" style={heldHeight === null ? undefined : { height: heldHeight, overflowY: 'clip' }} onFocus={event => { if (event.target.matches(':focus-visible')) setHeldHeight(null) }} role="group" aria-label={t('systemOverview.diagram')}>
      {mode !== 'list' && <svg ref={wiresRef} className="ov-layer ov-wires" aria-hidden="true">
        {geometry && [...geometry.wires.values()].map(wire => <path key={wire.spec.id} d={wire.d} className={`ov-wire${wire.spec.tone ? ' ov-tone-' + wire.spec.tone : ''}`} data-state={wire.spec.state} data-wire={wire.spec.id} data-related={relations ? wireRelated(wire.spec, relations) : undefined} />)}
      </svg>}

      <section className="ov-column ov-inputs" aria-label={t('systemOverview.inputs')}>
        <div className="ov-kicker" data-ov-anchor="inputs">{t('systemOverview.inputs')}</div>
        {view.inputs.map(input => {
          const lit = litInputs.has(input.key) ? 'input' : undefined
          if (input.kind === 'webhooks' || input.kind === 'timers') return <button key={input.key} type="button" className="ov-card ov-input" data-ov-anchor={input.key} data-lit={lit} onClick={() => onShowSection(input.kind as 'webhooks' | 'timers')}>
            <b>{t(input.kind === 'webhooks' ? 'systemOverview.input.webhooks' : 'systemOverview.input.timers')}</b>
            <span>{input.kind === 'webhooks' ? t('systemOverview.input.webhookCount', { count: input.count || 0 }) : t('systemOverview.input.timerCount', { count: input.count || 0 })}</span>
          </button>
          return <div key={input.key} className="ov-card ov-input" data-ov-anchor={input.key} data-lit={lit}>
            <b>{input.kind === 'webui' ? t('systemOverview.input.webui') : input.kind === 'mcp' ? t('systemOverview.input.mcp') : input.name}</b>
            <span>{input.kind === 'mcp' ? t('systemOverview.input.mcpCount', { count: input.count || 0 }) : input.kind === 'channel' ? [input.type, input.status && t(INPUT_STATUS[input.status])].filter(Boolean).join(' · ') : ''}</span>
          </div>
        })}
      </section>

      <section className="ov-main">
        <div className="ov-main-label">
          <b className="ov-strong">{t('systemOverview.mainServer')}</b>
          <span>{t('systemOverview.sessionCount', { count: view.groups.total })}</span>
          <button type="button" className="ov-link" data-overview-timeline onClick={() => onShowTimeline()}>{t('system.section.timeline')}</button>
        </div>
        <div ref={sessionsRef} className="ov-sessions">
          <span className="sr-only" data-ov-anchor="sessions" />
          {!store.ready ? <div className="ov-empty">{t('systemOverview.loading')}</div> : null}
          {view.groups.agents.map(group => <section key={group.agent} className="ov-card ov-agent" data-folded={group.folded || undefined} data-overview-agent={group.agent}>
            <header data-ov-anchor={'a:' + group.agent}>
              <button type="button" onClick={() => onShowAgent(group.agent)} title={t('systemOverview.agent.open', { agent: group.agent })}>{group.agent}</button>
              <span className="ov-counts">{[
                group.active ? t('systemOverview.agent.active', { count: group.active }) : null,
                group.waiting ? t('systemOverview.agent.waiting', { count: group.waiting }) : null,
                t('systemOverview.sessionCount', { count: group.sessions }),
              ].filter(Boolean).join(' · ')}</span>
            </header>
            {group.rows.map(row)}
            {group.more > 0 || group.expanded ? <button type="button" className="ov-more" onClick={() => setExpanded(current => { const next = new Set(current); if (next.has(group.agent)) next.delete(group.agent); else next.add(group.agent); return next })}>
              {group.expanded ? t('systemOverview.agent.fewer') : t('systemOverview.agent.more', { count: group.more })}
            </button> : null}
          </section>)}
          {store.ready && !view.groups.agents.length ? <div className="ov-empty">{t('systemOverview.nothingActive')}</div> : null}
          {view.groups.quiet.length ? <div className="ov-quiet" data-ov-anchor="quiet">
            {view.groups.quiet.map((agent, index) => <span key={agent.agent}>{index ? '· ' : ''}<b className="ov-strong">{agent.agent}</b> <span className="ov-subtle">{formatCount(agent.sessions)}</span></span>)}
            <span className="ov-subtle">· {t('systemOverview.quiet')}</span>
          </div> : null}
          {traceIn === 'sessions' ? trace : null}
        </div>

        <div ref={hubsRef} className="ov-hubs">
          <section className="ov-card ov-hub" aria-label={t('systemOverview.models')}>
            <header data-ov-anchor="models">
              <b>{t('systemOverview.models')}</b>
              <span className="ov-subtle">{t('systemOverview.models.count', { count: routeCount })} · {t('systemOverview.models.providers', { count: providerCount })}</span>
              {store.models.size ? <span className="ov-right ov-pill ov-tone-model">{t('systemOverview.inFlight', { count: store.models.size })}</span> : null}
            </header>
            {view.routes.routes.map(route => <div key={route.route.key} className="ov-mk" tabIndex={0} data-ov-anchor={'mk:' + route.route.key} data-live={route.inFlight > 0 || undefined} data-related={related('mk:' + route.route.key)} {...linkHandlers('mk:' + route.route.key)}>
              <span className="ov-key" title={route.route.key}>{route.route.key}</span>
              <span className="ov-leaf">
                {route.route.targets?.length ? route.route.targets.map(target => {
                  const cooling = route.cooling.find(value => value.target === target)
                  return cooling ? <span key={target} className="inline-flex items-center gap-1"><s>{target}</s><span className="ov-pill ov-tone-ask">{t('systemOverview.models.cooling', { time: compactDuration(t, cooling.until - now) })}</span></span> : <span key={target}>{target}</span>
                }) : route.route.key.startsWith(route.route.provider + '/') ? null : <span>{route.route.provider}</span>}
                {topology.models?.default === route.route.key ? <span className="ov-pill">{t('systemOverview.models.default')}</span> : null}
              </span>
              <span className="ov-flight">{route.inFlight ? t('systemOverview.inFlight', { count: route.inFlight }) : ''}</span>
            </div>)}
            {view.routes.more ? <div className="ov-mk-more" data-ov-anchor="mk:more">{t('systemOverview.models.more', { count: view.routes.more })}</div> : null}
          </section>

          <section className="ov-card ov-hub ov-rules" data-ov-anchor="rules" aria-label={t('systemOverview.rules')}>
            <span className="ov-rules-edge" data-ov-anchor="rules-in" />
            <header>
              <b>{t('systemOverview.rules')}</b>
              {/* The waiting badge takes the subtitle's place. */}
              {store.asks.size ? <span className="ov-right ov-pill ov-tone-ask">{t('systemOverview.rules.waiting', { count: store.asks.size })}</span> : <span className="ov-subtle">{t('systemOverview.rules.subtitle')}</span>}
            </header>
            <div className="ov-rules-body">
              <div className="ov-rline" data-overview-policy>
                <span className="ov-dot" data-status={!topology.rules ? undefined : rules.available === false ? 'error' : 'ok'} />
                <span>{t('systemOverview.rules.policy')}</span><span className="ov-grow" />
                {policy ? <span className="ov-muted" title={policy}>{policy}</span> : null}
              </div>
              {rules.agentLayers ? <div className="ov-rline"><span className="ov-dot" data-status="ok" /><span>{t('systemOverview.rules.agents')}</span><span className="ov-grow" /><span className="ov-muted">{t('systemOverview.rules.agentCount', { count: rules.agentLayers })}</span></div> : null}
              <button type="button" className="ov-counts-row text-left" title={t('systemOverview.counter.openActivity')} onClick={() => onShowActivity({ kind: 'all' }, 'recent')}>
                <span><b>{formatCount(counters.toolCalls || 0)}</b>{t('systemOverview.rules.allowed')}</span>
                <span className="ov-asked"><b>{formatCount(counters.asked || 0)}</b>{t('systemOverview.rules.asked')}</span>
                <span className="ov-denied"><b>{formatCount(counters.denied || 0)}</b>{t('systemOverview.rules.denied')}</span>
                <span className="ov-subtle ml-auto">{t('systemOverview.window', { minutes: windowMinutes })}</span>
              </button>
            </div>
          </section>

          <div className="ov-card ov-builtin" data-ov-anchor="builtin" data-lit={builtinRunning ? 'tool' : undefined}>
            <span className="ov-dot" /><b className="ov-strong">{t('systemOverview.builtin')}</b><span className="ov-muted truncate">{t('systemOverview.builtin.detail')}</span>
          </div>

          {!selected ? <div className="ov-card ov-hint">{t('systemOverview.trace.hint')}</div> : traceIn === 'hubs' ? trace : null}
        </div>
      </section>

      <section className="ov-column ov-outside">
        <div className="ov-outside-group">
          <div className="ov-kicker">{t('systemOverview.apis')}</div>
          {view.providers.providers.map(provider => {
            const error = provider.error
            return <div key={provider.key} className="ov-card ov-api" data-ov-target={provider.key} data-related={related(provider.key)} data-lit={provider.inFlight ? 'model' : undefined} data-overview-provider={provider.name}>
              <b className="ov-strong truncate">{provider.name}</b>
              {error ? <span className={`ov-pill ${error.status === '429' ? 'ov-tone-ask' : 'ov-tone-err'}`} data-overview-provider-error>{error.status ? t('systemOverview.api.error', { status: error.status, age: formatAge(error.at, now) }) : t('systemOverview.api.errorNoStatus', { age: formatAge(error.at, now) })}</span>
                : provider.inFlight ? <span className="ov-pill ov-tone-model">{t('systemOverview.inFlight', { count: provider.inFlight })}</span> : null}
              {provider.type ? <span className="ov-host">{provider.type}</span> : null}
            </div>
          })}
          <IdleTargets t={t} group="api" idle={view.providers.idle} />
        </div>
        <div className="ov-outside-group">
          <div className="ov-kicker">{t('systemOverview.nodes')}</div>
          {view.nodes.nodes.map(node => <button key={node.key} type="button" className="ov-card ov-trow" data-ov-target={node.key} data-related={related(node.key)} data-online={node.online} data-lit={node.running ? 'tool' : undefined} title={t('systemOverview.node.open')} onClick={onShowNodes}>
            <span className="ov-dot" />
            <span className="truncate"><b className="ov-strong">{node.name}</b>{node.kind ? <span className="ov-type">{t(NODE_KINDS[node.kind])}</span> : null}</span>
            <span className="ov-right">{[node.running ? t('systemOverview.target.running', { count: node.running }) : null, node.active ? t('systemOverview.node.active', { count: node.active }) : null].filter(Boolean).join(' · ')}</span>
          </button>)}
          <IdleTargets t={t} group="node" idle={view.nodes.idle} offline={view.nodes.offline} onClick={onShowNodes} title={t('systemOverview.node.open')} />
        </div>
        {view.mcp.idle.total ? <div className="ov-outside-group">
          <div className="ov-kicker">{t('systemOverview.mcpServers')}</div>
          {view.mcp.servers.map(server => <div key={server.key} className="ov-card ov-trow" data-ov-target={server.key} data-related={related(server.key)} data-lit={server.running ? 'tool' : undefined}>
            <span className="ov-dot" data-status="ok" />
            <span className="truncate"><b className="ov-strong">{server.name}</b>{server.transport ? <span className="ov-type">{server.transport}</span> : null}</span>
            <span className="ov-right">{server.running ? t('systemOverview.target.running', { count: server.running }) : ''}</span>
          </div>)}
          {view.mcp.servers.length ? <IdleTargets t={t} group="mcp" idle={view.mcp.idle} />
            : <div className="ov-idle" data-ov-idle="mcp">{t('systemOverview.mcp.noneInUse', { count: view.mcp.idle.total })}</div>}
        </div> : null}
      </section>

      {mode !== 'list' && <svg className="ov-layer ov-sky" aria-hidden="true">
        <g>
          {view.halos.map(halo => { const point = anchorPoint(halo.anchor.keys, halo.anchor.side); return point ? <circle key={halo.key} className={`ov-halo ov-tone-${halo.tone}`} cx={point.x} cy={point.y} r={7} /> : null })}
          {view.standing.map((mark, index) => { const point = anchorPoint(mark.anchor.keys, mark.anchor.side); return point ? <Glyph key={index} mark="ask" x={point.x + (mark.dx || 0)} y={point.y + (mark.dy || 0)} /> : null })}
        </g>
        <g ref={skyRef} />
      </svg>}
    </div>

    <div className="ov-band">
      {/* In one column the counters come first, so that the list below them can end where it ends. */}
      {mode === 'list' ? counts : null}
      <LatestList t={t} items={store.latest()} skew={store.skew} now={now} loading={!store.ready || !pastLoaded} phone={phone} onOpenSession={onOpenSession} onShowAll={() => onShowActivity({ kind: 'all' })}
        onHold={held => setHeldHeight(held && stageRef.current && !stageRef.current.querySelector(':focus-visible') ? stageRef.current.offsetHeight : null)} />
      {mode === 'list' ? null : counts}
    </div>
  </div>
}

/**
 * What finished last. In a pane the list takes the height the diagram leaves and shows as many
 * whole rows as fit; it never scrolls by itself. While the mouse is on it or a row has keyboard
 * focus it is held: it shows what it showed then, and `onHold` lets the diagram above keep still.
 */
function LatestList({ t, items, skew, now, loading, phone, onOpenSession, onShowAll, onHold }: { t: Translate; items: OverviewRecent[]; skew: number; now: number; loading: boolean; phone?: boolean; onOpenSession: (id: string) => void; onShowAll: () => void; onHold: (held: boolean) => void }) {
  const listRef = useRef<HTMLUListElement>(null)
  const [fit, setFit] = useState(LATEST_MIN_ROWS)
  const [pointed, setPointed] = useState(false)
  const [focused, setFocused] = useState(false)
  const [held, setHeld] = useState<OverviewRecent[] | null>(null)
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || phone) return
    const measure = () => setFit(Math.max(LATEST_MIN_ROWS, Math.floor((list.clientHeight + 0.5) / parseFloat(getComputedStyle(list).getPropertyValue('--ov-latest-row')))))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [phone])
  const hold = pointed || focused
  useLayoutEffect(() => {
    setHeld(hold ? items : null)
    onHold(hold)
    // Held is what was shown when the hold began.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hold])
  // A focused row that no longer fits leaves without a blur event.
  useEffect(() => { if (focused && !listRef.current?.contains(document.activeElement)) setFocused(false) }, [focused, fit])
  const shown = (held ?? items).slice(0, phone ? LATEST_PHONE_ROWS : fit)
  return <section className="ov-latest" aria-label={t('systemOverview.latest')} data-phone={phone || undefined} data-overview-held={held ? '' : undefined}>
    <header>
      <span className="ov-kicker">{t('systemOverview.latest')}</span>
      {held && shown.length ? <span className="ov-subtle">{t('systemOverview.latest.paused')}</span> : null}
      <button type="button" className="ov-link ml-auto" data-overview-latest-all onClick={onShowAll}>{t('systemOverview.latest.all')}</button>
    </header>
    <div className="ov-card ov-latest-card" style={{ '--ov-latest-rows': Math.max(LATEST_SPARSE_ROWS, (held ?? items).length) } as CSSProperties}>
      <ul ref={listRef} onPointerEnter={event => { if (event.pointerType === 'mouse') setPointed(true) }} onPointerLeave={() => setPointed(false)}
        onFocus={event => { if (event.target.matches(':focus-visible')) setFocused(true) }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}>
        {shown.map((item, index) => {
          const { tone, text } = latestText(t, item)
          return <li key={index} data-overview-latest={item.kind}>
            <button type="button" onClick={() => onOpenSession(item.sessionId)} title={t('systemOverview.latest.open', { session: item.sessionId })}>
              <span className="ov-when">{formatAge(recentAt(item) + skew, now)}</span>
              <span className={`ov-dot ov-tone-${tone}`} />
              <span className="ov-entry"><b className="ov-strong">{item.sessionId}</b> · {text}</span>
            </button>
          </li>
        })}
      </ul>
      {!shown.length && !loading ? <p className="ov-latest-none" data-overview-latest-none>{t('systemOverview.latest.none')}</p> : null}
    </div>
  </section>
}

// Row activities that mean work in progress, with the trace state they show.
const OVERLAY_STATES = {
  ask: { tone: 'ask', label: 'systemOverview.state.approval' },
  failed: { tone: 'err', label: 'systemOverview.state.failed' },
  model: { tone: 'model', label: 'systemOverview.state.requesting' },
  tool: { tone: 'tool', label: 'systemOverview.state.running' },
  compacting: { tone: 'model', label: 'systemOverview.state.running' },
  execs: { tone: 'tool', label: 'systemOverview.state.running' },
} as const

/** A target group's idle line: the first idle targets by name, then counts. */
function IdleTargets({ t, group, idle, offline = 0, onClick, title }: { t: Translate; group: 'api' | 'node' | 'mcp'; idle: IdleLine; offline?: number; onClick?: () => void; title?: string }) {
  const parts = [
    idle.busy ? t('systemOverview.idle.busy', { count: idle.busy }) : null,
    idle.names.length ? t('systemOverview.idle.names', { names: [...idle.names, ...(idle.more ? [t('systemOverview.idle.more', { count: idle.more })] : [])].join(' · ') }) : null,
    offline ? t('systemOverview.node.offline', { count: offline }) : null,
  ].filter(Boolean).join(' · ')
  if (!parts) return null
  return onClick ? <button type="button" className="ov-idle text-left" data-ov-idle={group} title={title} onClick={onClick}>{parts}</button>
    : <div className="ov-idle" data-ov-idle={group}>{parts}</div>
}

function SelectedTrace({ t, store, sessionId, now, onOpen, onInspect, onTimeline, onClose }: { t: Translate; store: OverviewStore; sessionId: string; now: number; onOpen: (id: string) => void; onInspect: (id: string) => void; onTimeline: (id: string) => void; onClose: () => void }) {
  const feedNow = store.feedNow(now)
  const models = [...store.models.values()].filter(flight => flight.sessionId === sessionId)
  const tools = [...store.tools.values()].filter(flight => flight.sessionId === sessionId)
  const asks = [...store.asks.values()].filter(ask => ask.sessionId === sessionId)
  const recent = store.recent.filter(item => item.sessionId === sessionId)
  const row = store.rows.get(sessionId)
  const lines: Array<{ tone: string; text: string; pending?: boolean }> = []
  // `wait`: the label is a wait's stated reason, which replaced this generic text.
  let state: { tone: string; label: string; wait?: string } = { tone: 'idle', label: t('systemOverview.state.done') }
  for (const ask of asks) {
    const target = toolTargetName(ask.tool), rule = ask.rule?.id || '?'
    lines.push({ tone: 'ask', text: target ? t('systemOverview.trace.ask', { tool: ask.tool.name, target, rule }) : t('systemOverview.trace.askBuiltin', { tool: ask.tool.name, rule }) })
    state = { tone: 'ask', label: t('systemOverview.state.approval') }
  }
  const model = models.sort((a, b) => b.startedAt - a.startedAt)[0]
  if (model) {
    lines.push({ tone: 'model', text: t('systemOverview.trace.model', { model: model.route }) })
    lines.push({ tone: 'model', text: t('systemOverview.trace.sent', { model: model.model, attempt: model.attempt }) })
    if (model.firstAt) {
      lines.push({ tone: 'model', text: t('systemOverview.trace.first', { duration: formatPhraseDuration(model.firstAt - model.startedAt) }) })
      lines.push({ tone: 'model', text: t('systemOverview.trace.answering', { duration: formatPhraseDuration(feedNow - model.firstAt) }) })
    } else lines.push({ tone: 'model', text: t('systemOverview.trace.waitingFirst'), pending: true })
    if (state.tone === 'idle') state = { tone: 'model', label: t(model.firstAt ? 'systemOverview.state.answering' : 'systemOverview.state.requesting') }
  }
  for (const flight of tools) {
    const target = toolTargetName(flight.tool), duration = formatPhraseDuration(feedNow - flight.startedAt)
    lines.push({ tone: 'tool', text: target ? t('systemOverview.trace.tool', { tool: flight.tool.name, target, duration }) : t('systemOverview.trace.toolBuiltin', { tool: flight.tool.name, duration }) })
    if (state.tone === 'idle') state = { tone: 'tool', label: t('systemOverview.state.running') }
  }
  // Work that began before this view opened is known only from the Session's row: show what the
  // row shows, without timings or rules the feed never saw.
  const overlay = !model && !tools.length && !asks.length && row ? rowActivity(store, row, now).activity : null
  const overlayState = overlay && OVERLAY_STATES[overlay.kind as keyof typeof OVERLAY_STATES]
  if (overlay && overlayState) {
    lines.push({ tone: overlayState.tone, text: activityText(t, overlay), pending: overlay.kind === 'model' && overlay.phase === 'requesting' })
    state = { tone: overlayState.tone, label: t(overlay.kind === 'model' && overlay.phase === 'answering' ? 'systemOverview.state.answering' : overlayState.label) }
  }
  // What happened last, while nothing of that kind is in flight.
  const last = recent[0]
  if (last && !model && !tools.length && !asks.length && !overlayState) {
    if (last.kind === 'model') {
      const duration = formatPhraseDuration(last.endedAt - last.startedAt)
      lines.push({ tone: last.outcome === 'ok' ? 'model' : 'err', text: last.outcome === 'ok' ? t('systemOverview.trace.answered', { model: last.model, duration })
        : last.outcome === 'abort' ? t('systemOverview.trace.stopped', { model: last.model })
          : t(last.retry ? 'systemOverview.trace.retrying' : 'systemOverview.trace.failed', { model: last.model, status: last.status || last.errorKind || '?' }) })
      if (last.outcome === 'error' && !last.retry) state = { tone: 'err', label: t('systemOverview.state.failed') }
    } else if (last.kind === 'tool') {
      const target = toolTargetName(last.tool), duration = formatPhraseDuration(last.endedAt - last.startedAt)
      lines.push({ tone: last.ok ? 'tool' : 'err', text: !last.ok ? t('systemOverview.trace.toolFailed', { tool: last.tool.name, duration }) : target ? t('systemOverview.trace.toolDone', { tool: last.tool.name, target, duration }) : t('systemOverview.trace.toolBuiltinDone', { tool: last.tool.name, duration }) })
    } else if (last.kind === 'deny') {
      lines.push({ tone: 'err', text: last.rule?.id ? t('systemOverview.trace.denied', { tool: last.tool.name, rule: last.rule.id }) : t('systemOverview.trace.deniedNoRule', { tool: last.tool.name }) })
      state = { tone: 'err', label: t('systemOverview.state.denied') }
    } else if (last.kind === 'ask' && last.status !== 'approved') {
      lines.push({ tone: 'err', text: t(last.status === 'rejected' ? 'systemOverview.latest.rejected' : last.status === 'expired' ? 'systemOverview.latest.expired' : 'systemOverview.latest.cancelled', { tool: last.tool.name }) })
    }
  }
  if (state.tone === 'idle' && row?.awaitingApproval) state = { tone: 'ask', label: t('systemOverview.state.approval') }
  if (state.tone === 'idle' && row?.state === 'waiting') state = row.waitReason ? { tone: 'wait', label: row.waitReason, wait: t('systemOverview.state.waiting') } : { tone: 'wait', label: t('systemOverview.state.waiting') }
  if (!lines.length) lines.push({ tone: 'idle', text: t('systemOverview.trace.idle'), pending: true })
  return <section className="ov-card ov-hub ov-trace" aria-label={t('systemOverview.trace.label')} data-overview-trace={sessionId}>
    <header>
      <b className="truncate" title={sessionId}>{row?.name || sessionId}</b>
      {state.wait
        ? <span className={`ov-right ov-pill ov-tone-${state.tone}`} data-wait-reason title={`${state.wait} · ${state.label}`}><WaitReasonText kind={state.wait} reason={state.label} className="min-w-0 truncate" /></span>
        : <span className={`ov-right ov-pill ov-tone-${state.tone}`}>{state.label}</span>}
      <button type="button" className="ov-trace-close fw-button fw-button-ghost fw-button-compact fw-button-icon" data-overview-trace-action="close" aria-label={t('systemOverview.trace.close')} data-tooltip={t('systemOverview.trace.close')} onClick={onClose}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
    </header>
    <ol>{lines.map((line, index) => <li key={index} data-pending={line.pending || undefined}><span className={`ov-dot ov-tone-${line.tone}`} /><span>{line.text}</span></li>)}</ol>
    <div className="ov-trace-actions">
      <button type="button" className="ov-link" data-overview-trace-action="open" onClick={() => onOpen(sessionId)}>{t('systemOverview.trace.open')}</button>
      <button type="button" className="ov-link" data-overview-trace-action="timeline" onClick={() => onTimeline(sessionId)}>{t('systemOverview.trace.timeline')}</button>
      <button type="button" className="ov-link" data-overview-trace-action="inspect" onClick={() => onInspect(sessionId)}>{t('systemOverview.trace.inspect')}</button>
    </div>
  </section>
}
