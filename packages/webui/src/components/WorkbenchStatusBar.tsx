import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CirclePlay, ClipboardList, Clock3, Server, ChartPie, PanelBottom } from 'lucide-react'
import { makeApiUrl } from '../config'
import type { WebUiNodeTarget } from '../nodeTargets'
import type { Session } from './SessionListCore'
import { NodeStatusBadge, StatusBadge, TaskStatusBadge } from './StatusBadge'
import TokenUsageDetails, { formatUsageNumber, type TokenUsage } from './TokenUsageDetails'
import { useLocalDay, useUsageReport } from '../useUsageReport'
import { formatUsdCost, formatUsdCostCompact } from '../usageCost'
import { usageQuery, usageRange, type UsagePeriod } from '../usageOverview'
import { getSessionRuntimeStateName, isSessionRuntimeActive } from '../sessionRuntimeState'
import { listenForFocusIntoFrame } from './menuPositioning'

export const TASK_COUNTS_EVENT = 'foxwarm-task-counts'
type TaskCounts = { open: number; active: number }
type StatusSection = 'running' | 'waiting' | 'tasks' | 'nodes' | 'total-usage' | 'session-usage'
type TaskPreview = { id: string; title: string; status: string }
type TotalPeriod = Extract<UsagePeriod, 'today' | 'month'>
const TOTAL_PERIOD_KEY = 'foxwarm.statusUsage.period'
const TOTAL_PERIODS: Array<{ id: TotalPeriod; label: string }> = [{ id: 'today', label: 'Today' }, { id: 'month', label: 'This month' }]
const storedTotalPeriod = (): TotalPeriod => {
  try { return window.localStorage.getItem(TOTAL_PERIOD_KEY) === 'month' ? 'month' : 'today' } catch { return 'today' }
}

/**
 * Installation-wide recorded usage for the status bar's chosen period, from the usage ledger.
 * `unavailable` is set when the report cannot be loaded (an older server, no access, a network
 * failure or an unreadable response), so the status bar can leave the Total out.
 */
function useInstallationTotal(period: TotalPeriod) {
  const day = useLocalDay()
  const range = useMemo(() => {
    const buckets = usageRange(period, new Date())!
    return { unit: buckets.unit, boundaries: [buckets.boundaries[0], buckets.boundaries[buckets.boundaries.length - 1]] }
  }, [period, day])
  const { report, error } = useUsageReport(usageQuery(range))
  const total = report && report.boundaries.join() === range.boundaries.join() ? report.total : null
  return { total, unavailable: !total && !!error }
}
function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export default function WorkbenchStatusBar({ running, sessions, nodes, currentSession, currentSessionId, onOpenTasks, onOpenNodes, onOpenSessions, onOpenUsage, onToggleTerminal, terminalVisible = false }: {
  running: number; sessions: readonly Session[]; nodes: readonly WebUiNodeTarget[]
  currentSession?: Session; currentSessionId?: string
  onOpenTasks: () => void; onOpenNodes: () => void
  /** Opens System › Sessions filtered by this state. */
  onOpenSessions?: (status: 'active' | 'waiting') => void
  /** Opens System › Usage for this period. */
  onOpenUsage?: (period: UsagePeriod) => void
  onToggleTerminal?: () => void; terminalVisible?: boolean
}) {
  const [tasks, setTasks] = useState<TaskCounts | null>(null)
  const [open, setOpen] = useState<StatusSection | null>(null)
  const [position, setPosition] = useState<{ left: number; bottom: number } | null>(null)
  const [taskPreview, setTaskPreview] = useState<TaskPreview[]>([])
  const [taskPreviewState, setTaskPreviewState] = useState<'loading' | 'ready' | 'error'>('loading')
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popupRef = useRef<HTMLDivElement | null>(null)
  const [totalPeriod, setTotalPeriodState] = useState<TotalPeriod>(storedTotalPeriod)
  const setTotalPeriod = (period: TotalPeriod) => {
    setTotalPeriodState(period)
    try { window.localStorage.setItem(TOTAL_PERIOD_KEY, period) } catch {}
  }
  const { total, unavailable: totalUnavailable } = useInstallationTotal(totalPeriod)
  const totalUsage: TokenUsage | undefined = total ? { cachedTokens: total.cachedTokens, inputTokens: total.inputTokens, outputTokens: total.outputTokens, ...(total.cost !== undefined ? { cost: total.cost } : {}) } : undefined
  const totalPeriodLabel = TOTAL_PERIODS.find(item => item.id === totalPeriod)!.label
  useEffect(() => { if (totalUnavailable) setOpen(current => current === 'total-usage' ? null : current) }, [totalUnavailable])

  useEffect(() => {
    let controller: AbortController | null = null
    let disposed = false
    const refresh = async () => {
      if (document.hidden || disposed) return
      controller?.abort()
      const request = new AbortController()
      controller = request
      try {
        const counts = await Promise.all(['open', 'active'].map(async status => {
          const url = makeApiUrl('/tasks')
          url.searchParams.set('status', status); url.searchParams.set('limit', '1')
          const response = await fetch(url, { signal: request.signal })
          if (!response.ok) throw new Error('Task counts unavailable')
          const data = await response.json()
          if (!validCount(data.total)) throw new Error('Invalid task count')
          return data.total
        }))
        if (!request.signal.aborted && !disposed) setTasks({ open: counts[0], active: counts[1] })
      } catch {
        if (!request.signal.aborted && !disposed) setTasks(null)
      }
    }
    const synchronize = (event: Event) => {
      const counts = (event as CustomEvent<TaskCounts>).detail
      if (!counts || !validCount(counts.open) || !validCount(counts.active)) return
      controller?.abort(); setTasks(counts)
    }
    const visible = () => { if (!document.hidden) void refresh() }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 60_000)
    window.addEventListener(TASK_COUNTS_EVENT, synchronize)
    document.addEventListener('visibilitychange', visible)
    return () => {
      disposed = true; controller?.abort(); window.clearInterval(timer)
      window.removeEventListener(TASK_COUNTS_EVENT, synchronize)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [])

  useEffect(() => {
    if (open !== 'tasks') return
    const controller = new AbortController()
    setTaskPreviewState('loading')
    void Promise.all(['active', 'open'].map(async status => {
      const url = makeApiUrl('/tasks')
      url.searchParams.set('status', status); url.searchParams.set('limit', '3')
      const response = await fetch(url, { signal: controller.signal })
      if (!response.ok) throw new Error('Task details unavailable')
      const data = await response.json()
      return Array.isArray(data.tasks) ? data.tasks.filter((task: TaskPreview) => typeof task?.id === 'string' && typeof task.title === 'string' && typeof task.status === 'string').slice(0, 3) as TaskPreview[] : []
    })).then(windows => {
      if (!controller.signal.aborted) { setTaskPreview(windows.flat()); setTaskPreviewState('ready') }
    }).catch(() => { if (!controller.signal.aborted) setTaskPreviewState('error') })
    return () => controller.abort()
  }, [open])

  useLayoutEffect(() => {
    if (!open) { setPosition(null); return }
    const update = () => {
      const trigger = triggerRef.current?.getBoundingClientRect()
      if (!trigger) return
      const width = Math.min(320, innerWidth - 16)
      setPosition({ left: Math.max(8, Math.min(trigger.left, innerWidth - width - 8)), bottom: Math.max(8, innerHeight - trigger.top + 6) })
    }
    update()
    window.addEventListener('resize', update); window.addEventListener('scroll', update, true)
    return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true) }
  }, [open])

  const popupPositioned = position !== null
  useLayoutEffect(() => {
    if (open && popupPositioned) popupRef.current?.focus({ preventScroll: true })
  }, [open, popupPositioned])

  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!popupRef.current?.contains(event.target as Node) && !triggerRef.current?.contains(event.target as Node)) setOpen(null)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setOpen(null); triggerRef.current?.focus({ preventScroll: true }) }
    }
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape)
    const stopFrameFocus = listenForFocusIntoFrame(() => setOpen(null))
    return () => { stopFrameFocus(); document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [open])

  useEffect(() => {
    if (open === 'session-usage' && !currentSessionId) setOpen(null)
  }, [open, currentSessionId])

  const waiting = sessions.filter(session => getSessionRuntimeStateName(session) === 'waiting')
  const active = sessions.filter(isSessionRuntimeActive)
  const onlineNodes = nodes.filter(node => node.online === true).length
  const label = open === 'total-usage' ? 'Total usage' : open === 'session-usage' ? 'Session usage' : open === 'running' ? 'Sessions' : open === 'waiting' ? 'Waiting sessions' : open === 'tasks' ? 'Tasks' : 'Nodes'
  const openSection = (section: StatusSection, element: HTMLButtonElement) => {
    triggerRef.current = element; setOpen(current => current === section ? null : section)
  }
  const itemProps = (section: StatusSection, title: string) => ({
    type: 'button' as const, className: 'foxwarm-status-item', title, 'aria-label': title,
    'aria-expanded': open === section, 'aria-haspopup': 'dialog' as const,
    'data-active': open === section || undefined,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => openSection(section, event.currentTarget),
  })
  const totalTokens = (usage: TokenUsage) => usage.cachedTokens + usage.inputTokens + usage.outputTokens
  const usageValue = (usage?: TokenUsage) => usage ? formatUsageNumber(totalTokens(usage)) : '—'
  const row = (name: string, count: number) => <div className="flex items-center justify-between gap-4 py-0.5"><span className="text-fw-text-muted">{name}</span><span className="tabular-nums text-fw-text">{count}</span></div>
  return <>
    <footer data-workbench-status-bar className="foxwarm-status-bar" aria-label="Workbench status">
      <div className="flex h-full items-center gap-0.5">
        {onToggleTerminal && <button type="button" className="foxwarm-status-item" title={terminalVisible ? 'Hide the terminal panel' : 'Show the terminal panel below the tabs'} aria-label="Toggle terminal panel" aria-expanded={terminalVisible} data-active={terminalVisible || undefined} data-status-terminal-panel onClick={() => { setOpen(null); onToggleTerminal() }}><PanelBottom aria-hidden="true" /><span>Terminal panel</span></button>}
        <button {...itemProps('running', `Running sessions: ${running}`)}><CirclePlay aria-hidden="true" /><span>Running</span><span>{running}</span></button>
        <button {...itemProps('waiting', `Waiting in loaded sessions: ${waiting.length}`)}><Clock3 aria-hidden="true" /><span>Waiting</span><span>{waiting.length}</span></button>
        {tasks && <button {...itemProps('tasks', `Tasks: ${tasks.active} active, ${tasks.open} open`)}><ClipboardList aria-hidden="true" /><span>Tasks</span><span data-status-task-counts>{tasks.active} active · {tasks.open} open</span></button>}
      </div>
      <div className="foxwarm-status-usage-group flex h-full items-center gap-0.5">
        {!totalUnavailable && <button {...itemProps('total-usage', 'Total token usage')} title={`Total token usage · ${totalPeriodLabel.toLowerCase()}${totalUsage?.cost !== undefined ? ` · ${formatUsdCost(totalUsage.cost)}` : ''}`}><ChartPie aria-hidden="true" /><span data-status-usage-label>{totalPeriodLabel}</span><span>{totalUsage?.cost !== undefined ? formatUsdCostCompact(totalUsage.cost) : usageValue(totalUsage)}</span></button>}
        {currentSessionId && <button {...itemProps('session-usage', 'Current Session token usage')}><ChartPie aria-hidden="true" /><span>Session</span><span>{usageValue(currentSession?.tokenUsage)}</span></button>}
        <button {...itemProps('nodes', `Nodes: ${onlineNodes} online, ${nodes.length} total`)}><Server aria-hidden="true" /><span>Nodes</span><span>{onlineNodes}/{nodes.length}</span></button>
      </div>
    </footer>
    {open && createPortal(<div ref={popupRef} role="dialog" aria-label={label} tabIndex={-1} data-workbench-status-popup className={`foxwarm-status-popup${open === 'nodes' ? ' foxwarm-status-popup-node-directory' : ''}`} style={{ left: position?.left ?? 8, bottom: position?.bottom ?? 32, visibility: position ? 'visible' : 'hidden' }}>
      <h3 className="mb-1 shrink-0 text-sm font-medium text-fw-text-strong">{label}</h3>
      {open === 'total-usage' && <>
        <div className="mb-3 inline-flex rounded-md border border-fw-border p-0.5" role="group" aria-label="Usage period" data-status-usage-period={totalPeriod}>
          {TOTAL_PERIODS.map(item => <button key={item.id} type="button" aria-pressed={totalPeriod === item.id} onClick={() => setTotalPeriod(item.id)} className={`rounded px-2 py-0.5 text-[11px] font-medium ${totalPeriod === item.id ? 'bg-fw-text-strong text-fw-surface' : 'text-fw-text-muted hover:bg-fw-hover'}`}>{item.label}</button>)}
        </div>
        <TokenUsageDetails usage={totalUsage} detailed />
        {total ? <div className="foxwarm-status-popup-section">
          {row('Model requests', total.requests)}
          {total.unpricedRequests > 0 ? <div className="py-0.5 text-fw-text-muted">{total.unpricedRequests} without a price count tokens only</div> : null}
        </div> : null}
      </>}
      {open === 'session-usage' && <>
        <div className="mb-3 truncate text-xs text-fw-text-muted" title={currentSessionId}>{currentSession?.displayName || currentSessionId}</div>
        <TokenUsageDetails usage={currentSession?.tokenUsage} detailed />
      </>}
      {open === 'running' && <>{row('Running', running)}{row('Loaded sessions', sessions.length)}</>}
      {open === 'waiting' && row('Waiting · loaded sessions', waiting.length)}
      {(open === 'running' || open === 'waiting') && <div className="foxwarm-status-popup-section">{(open === 'running' ? active : waiting).slice(0, 4).map(session => <div key={session.id} className="flex min-w-0 items-center justify-between gap-3 py-1"><span className="truncate" title={session.id}>{session.displayName || session.id}</span><span className="shrink-0 text-[11px] text-fw-text-muted">{getSessionRuntimeStateName(session)}</span></div>)}{!(open === 'running' ? active : waiting).length && <div className="py-1 text-fw-text-muted">No matching loaded sessions</div>}</div>}
      {open === 'tasks' && <>
        {tasks && <>{row('Active', tasks.active)}{row('Open', tasks.open)}</>}
        {taskPreviewState !== 'ready' || taskPreview.length > 0 ? <div className="foxwarm-status-popup-section">
          {taskPreviewState === 'loading' ? <span className="text-fw-text-muted">Loading…</span> : taskPreviewState === 'error' ? <span className="text-fw-text-muted">Unable to load tasks</span> : taskPreview.map(task => <div key={task.id} className="flex min-w-0 items-center justify-between gap-3 py-1"><span className="truncate" title={task.title}>{task.title}</span><TaskStatusBadge status={task.status} /></div>)}
        </div> : null}
      </>}
      {open === 'nodes' && <>
        <div className="shrink-0">{row('Online', onlineNodes)}{row('Total', nodes.length)}</div>
        <div role="list" aria-label="Node directory" tabIndex={0} className="foxwarm-status-popup-section foxwarm-status-node-list">
          {nodes.map(node => <div role="listitem" key={node.id} className="flex min-w-0 items-center justify-between gap-3 py-1">
            <span className="truncate" title={node.id}>{node.displayName}</span>
            <span className="flex shrink-0 items-center gap-1"><NodeStatusBadge online={node.online} />{node.protocolStatus === 'upgrade-required' ? <StatusBadge tone="warning">Upgrade required</StatusBadge> : null}</span>
          </div>)}
        </div>
      </>}
      {(open === 'tasks' || open === 'nodes' || (onOpenUsage && open === 'total-usage') || (onOpenSessions && (open === 'running' || open === 'waiting'))) && <div className="foxwarm-status-popup-section shrink-0">
        <button type="button" data-status-open className="w-full rounded-md px-2 py-1.5 text-left text-xs font-medium text-fw-accent hover:bg-fw-hover" onClick={() => {
          const section = open
          setOpen(null)
          if (section === 'tasks') onOpenTasks()
          else if (section === 'nodes') onOpenNodes()
          else if (section === 'total-usage') onOpenUsage?.(totalPeriod)
          else onOpenSessions?.(section === 'running' ? 'active' : 'waiting')
        }}>{open === 'tasks' ? 'Open Tasks' : open === 'nodes' ? 'Open in System › Nodes' : open === 'total-usage' ? 'Open in System › Usage' : 'Open in System › Sessions'}</button>
      </div>}
    </div>, document.body)}
  </>
}
