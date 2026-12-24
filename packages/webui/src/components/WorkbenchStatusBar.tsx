import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CirclePlay, ClipboardList, Clock3, Server, ChartPie, PanelBottom, PanelRight } from 'lucide-react'
import { workbenchShortcutLabel } from '../workbenchShortcuts'
import { makeApiUrl } from '../config'
import type { WebUiNodeTarget } from '../nodeTargets'
import type { Session } from './SessionListCore'
import { NodeStatusBadge, StatusBadge, TaskStatusBadge } from './StatusBadge'
import TokenUsageDetails, { type TokenUsage } from './TokenUsageDetails'
import { useLocalDay, useUsageReport } from '../useUsageReport'
import { formatUsdCost, formatUsdCostCompact } from '../usageCost'
import { usageQuery, usageRange, type UsagePeriod } from '../usageOverview'
import { getSessionRuntimeSummary, getSessionWaitReason } from '../sessionRuntimeState'
import { statusBarWaiting, statusBarWaitingSummary } from '../statusBarWaiting'
import { listenForFocusIntoFrame } from './menuPositioning'
import WaitReasonText from './WaitReasonText'
import { formatCompactCount } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { sessionDisplayTitle } from '../sessionTitle'

export const TASK_COUNTS_EVENT = 'foxwarm-task-counts'
type TaskCounts = { open: number; active: number }
type StatusSection = 'waiting' | 'tasks' | 'nodes' | 'total-usage' | 'session-usage' | 'terminal'
type TaskPreview = { id: string; title: string; status: string }
type TotalPeriod = Extract<UsagePeriod, 'today' | 'month'>
const TOTAL_PERIOD_KEY = 'foxwarm.statusUsage.period'
const TOTAL_PERIODS = [{ id: 'today', label: 'workbench.status.today' }, { id: 'month', label: 'workbench.status.thisMonth' }] as const satisfies ReadonlyArray<{ id: TotalPeriod; label: string }>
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

/** A read prompted by Session activity waits this long, so a burst of changes reads once... */
const TASK_ACTIVITY_DELAY_MS = 1_000
/** ...and such reads are at least this far apart, however often activity changes. */
const TASK_ACTIVITY_INTERVAL_MS = 5_000

/**
 * The status bar and Management use the same counts and refresh cadence. Tasks have no realtime
 * events, so a change of `activityKey` (which loaded Sessions are busy or have queued input) reads
 * them again: Task work ends turns, and a Task notification starts a turn or queues for a busy one.
 */
export function useTaskCounts(enabled: boolean, activityKey?: string) {
  const [tasks, setTasks] = useState<TaskCounts | null>(null)
  const refreshRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (!enabled) return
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
    refreshRef.current = () => { void refresh() }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 60_000)
    window.addEventListener(TASK_COUNTS_EVENT, synchronize)
    document.addEventListener('visibilitychange', visible)
    return () => {
      refreshRef.current = null
      disposed = true; controller?.abort(); window.clearInterval(timer)
      window.removeEventListener(TASK_COUNTS_EVENT, synchronize)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [enabled])
  const lastActivityKey = useRef(activityKey)
  const activityRead = useRef<{ timer: number | null; at: number }>({ timer: null, at: 0 })
  useEffect(() => {
    if (activityKey === lastActivityKey.current) return
    lastActivityKey.current = activityKey
    const read = activityRead.current
    // One pending read covers every change until it runs; later changes never postpone it.
    if (read.timer !== null) return
    read.timer = window.setTimeout(() => {
      read.timer = null
      read.at = Date.now()
      refreshRef.current?.()
    }, Math.max(TASK_ACTIVITY_DELAY_MS, read.at + TASK_ACTIVITY_INTERVAL_MS - Date.now()))
  }, [activityKey])
  useEffect(() => () => { if (activityRead.current.timer !== null) window.clearTimeout(activityRead.current.timer) }, [])

  return tasks
}

export default function WorkbenchStatusBar({ tasks, onOpenTask, running, sessions, nodes, currentSession, currentSessionId, onOpenTasks, onOpenNodes, onOpenOverview, onOpenSessions, onOpenUsage, onToggleTerminal, terminalVisible = false, terminalNotice, onToggleSessionPanel, briefUnread, sessionPanelOpen = false }: {
  tasks: TaskCounts | null; onOpenTask: (id: string) => void
  running: number; sessions: readonly Session[]; nodes: readonly WebUiNodeTarget[]
  currentSession?: Session; currentSessionId?: string
  onOpenTasks: () => void; onOpenNodes: () => void
  /** Opens Management › Overview, where the running Sessions are shown live. */
  onOpenOverview: () => void
  /** Opens Management › Sessions filtered by this state. */
  onOpenSessions?: (status: 'active' | 'waiting') => void
  /** Opens Management › Usage for this period. */
  onOpenUsage?: (period: UsagePeriod) => void
  onToggleTerminal?: () => void; terminalVisible?: boolean
  /** Set when no Node can host a terminal: the terminal button explains how to get one instead. */
  terminalNotice?: string
  /** The Session panel toggle at the right end, mirroring the Terminal panel toggle. */
  onToggleSessionPanel?: () => void; sessionPanelOpen?: boolean; briefUnread?: boolean
}) {
  const { t } = useI18n()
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
  const totalPeriodLabel = t(TOTAL_PERIODS.find(item => item.id === totalPeriod)!.label)
  useEffect(() => { if (totalUnavailable) setOpen(current => current === 'total-usage' ? null : current) }, [totalUnavailable])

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
  useEffect(() => {
    if (open === 'terminal' && !terminalNotice) setOpen(null)
  }, [open, terminalNotice])

  const { waiting, awaitingApproval } = statusBarWaiting(sessions)
  const runningShown = Math.max(0, running - awaitingApproval.length)
  const onlineNodes = nodes.filter(node => node.online === true).length
  const label = open === 'terminal' ? t('workbench.status.terminalPanel') : open === 'total-usage' ? t('workbench.status.totalUsage') : open === 'session-usage' ? t('workbench.status.sessionUsage') : open === 'waiting' ? t('workbench.status.waitingSessions') : open === 'tasks' ? t('workbench.status.tasks') : t('workbench.status.nodes')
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
  const usageValue = (usage?: TokenUsage) => usage ? formatCompactCount(totalTokens(usage)) : '—'
  const row = (name: string, count: number) => <div className="flex items-center justify-between gap-4 py-0.5"><span className="text-fw-text-muted">{name}</span><span className="tabular-nums text-fw-text">{count}</span></div>
  return <>
    <footer data-workbench-status-bar className="foxwarm-status-bar" aria-label={t('workbench.status.label')}>
      <div className="flex h-full items-center gap-0.5">
        {onToggleTerminal && terminalNotice && <button {...itemProps('terminal', t('workbench.status.toggleTerminal'))} data-status-terminal-panel
          onClick={event => { const opening = open !== 'terminal'; openSection('terminal', event.currentTarget); if (opening) onToggleTerminal() }}><PanelBottom aria-hidden="true" /><span>{t('workbench.status.terminalPanel')}</span></button>}
        {onToggleTerminal && !terminalNotice && <button type="button" className="foxwarm-status-item" title={terminalVisible ? t('workbench.status.hideTerminal') : t('workbench.status.showTerminal')} aria-label={t('workbench.status.toggleTerminal')} aria-expanded={terminalVisible} data-active={terminalVisible || undefined} data-status-terminal-panel onClick={() => { setOpen(null); onToggleTerminal() }}><PanelBottom aria-hidden="true" /><span>{t('workbench.status.terminalPanel')}</span></button>}
        <button type="button" className="foxwarm-status-item" data-status-running title={t('workbench.status.runningOverview', { count: runningShown })} aria-label={t('workbench.status.runningOverview', { count: runningShown })}
          onClick={() => { setOpen(null); onOpenOverview() }}><CirclePlay aria-hidden="true" /><span>{t('workbench.status.running')}</span><span>{runningShown}</span></button>
        <button {...itemProps('waiting', t('workbench.status.waitingTitle', { count: waiting.length }))}><Clock3 aria-hidden="true" /><span>{t('workbench.status.waiting')}</span><span>{waiting.length}</span></button>
        {tasks && <button {...itemProps('tasks', t('workbench.status.tasksTitle', { active: tasks.active, open: tasks.open }))}><ClipboardList aria-hidden="true" /><span>{t('workbench.status.tasks')}</span><span data-status-task-counts>{t('workbench.status.taskCounts', { active: tasks.active, open: tasks.open })}</span></button>}
      </div>
      <div className="foxwarm-status-usage-group flex h-full items-center gap-0.5">
        {!totalUnavailable && <button {...itemProps('total-usage', t('workbench.status.totalTokens'))} title={totalUsage?.cost !== undefined ? t('workbench.status.totalTokensCost', { period: totalPeriodLabel, cost: formatUsdCost(totalUsage.cost) }) : t('workbench.status.totalTokensPeriod', { period: totalPeriodLabel })}><ChartPie aria-hidden="true" /><span data-status-usage-label>{totalPeriodLabel}</span><span>{totalUsage?.cost !== undefined ? formatUsdCostCompact(totalUsage.cost) : usageValue(totalUsage)}</span></button>}
        {currentSessionId && <button {...itemProps('session-usage', t('workbench.status.sessionTokens'))}><ChartPie aria-hidden="true" /><span>{t('workbench.status.session')}</span><span>{usageValue(currentSession?.tokenUsage)}</span></button>}
        <button {...itemProps('nodes', t('workbench.status.nodesTitle', { online: onlineNodes, total: nodes.length }))}><Server aria-hidden="true" /><span>{t('workbench.status.nodes')}</span><span>{onlineNodes}/{nodes.length}</span></button>
        {onToggleSessionPanel && <button type="button" className="foxwarm-status-item relative" data-status-session-panel aria-pressed={sessionPanelOpen}
          title={t(sessionPanelOpen ? 'sessionPanel.hideShortcut' : briefUnread ? 'sessionPanel.showShortcutBrief' : 'sessionPanel.showShortcut', { shortcut: workbenchShortcutLabel('toggle-session-panel') })}
          aria-label={sessionPanelOpen ? t('sessionPanel.hide') : t(briefUnread ? 'sessionPanel.showBrief' : 'sessionPanel.show')} data-active={sessionPanelOpen || undefined}
          onClick={() => { setOpen(null); onToggleSessionPanel() }}><PanelRight aria-hidden="true" />
          {!sessionPanelOpen && briefUnread && <span data-status-brief-dot aria-hidden="true" className="pointer-events-none absolute right-[5px] top-[4px] h-[7px] w-[7px] rounded-full border border-fw-surface bg-fw-accent" />}
        </button>}
      </div>
    </footer>
    {open && createPortal(<div ref={popupRef} role="dialog" aria-label={label} tabIndex={-1} data-workbench-status-popup className={`foxwarm-status-popup${open === 'nodes' ? ' foxwarm-status-popup-node-directory' : ''}`} style={{ left: position?.left ?? 8, bottom: position?.bottom ?? 32, visibility: position ? 'visible' : 'hidden' }}>
      <h3 className="mb-1 shrink-0 text-sm font-medium text-fw-text-strong">{label}</h3>
      {open === 'total-usage' && <>
        <div className="mb-3 inline-flex rounded-md border border-fw-border p-0.5" role="group" aria-label={t('workbench.status.usagePeriod')} data-status-usage-period={totalPeriod}>
          {TOTAL_PERIODS.map(item => <button key={item.id} type="button" aria-pressed={totalPeriod === item.id} onClick={() => setTotalPeriod(item.id)} className={`rounded px-2 py-0.5 text-[11px] font-medium ${totalPeriod === item.id ? 'bg-fw-text-strong text-fw-surface' : 'text-fw-text-muted hover:bg-fw-hover'}`}>{t(item.label)}</button>)}
        </div>
        <TokenUsageDetails usage={totalUsage} detailed />
        {total ? <div className="foxwarm-status-popup-section">
          {row(t('workbench.status.modelRequests'), total.requests)}
          {total.unpricedRequests > 0 ? <div className="py-0.5 text-fw-text-muted">{t('workbench.status.unpriced', { count: total.unpricedRequests })}</div> : null}
        </div> : null}
      </>}
      {open === 'session-usage' && <>
        <div className="mb-3 truncate text-xs text-fw-text-muted" title={currentSessionId}>{sessionDisplayTitle(currentSession ?? { id: currentSessionId ?? '' })}</div>
        <TokenUsageDetails usage={currentSession?.tokenUsage} detailed />
      </>}
      {open === 'terminal' && <p data-status-terminal-no-node className="py-1 text-fw-text-muted">{terminalNotice}</p>}
      {open === 'waiting' && <>
        {row(t('workbench.status.waitingLoaded'), waiting.length)}
        <div className="foxwarm-status-popup-section">{waiting.slice(0, 4).map(session => {
          // A wait's stated reason replaces the state name; the wait summary leads its tooltip.
          const reason = getSessionWaitReason(session)
          return <div key={session.id} className="flex min-w-0 items-center justify-between gap-3 py-1"><span className="truncate" title={session.id}>{sessionDisplayTitle(session)}</span>{reason
            ? <span className="flex min-w-0 max-w-[60%] text-fw-small text-fw-text-muted" title={`${getSessionRuntimeSummary(session)} · ${reason}`}><WaitReasonText kind={getSessionRuntimeSummary(session)} reason={reason} data-status-wait-reason="" className="min-w-0 truncate" /></span>
            : <span className="min-w-0 truncate text-fw-small text-fw-text-muted" data-status-wait-summary="">{statusBarWaitingSummary(session)}</span>}</div>
        })}{!waiting.length && <div className="py-1 text-fw-text-muted">{t('workbench.status.noLoadedSessions')}</div>}</div>
      </>}
      {open === 'tasks' && <>
        {tasks && <>{row(t('workbench.status.active'), tasks.active)}{row(t('workbench.status.open'), tasks.open)}</>}
        {taskPreviewState !== 'ready' || taskPreview.length > 0 ? <div className="foxwarm-status-popup-section">
          {taskPreviewState === 'loading' ? <span className="text-fw-text-muted">{t('common.loading')}</span> : taskPreviewState === 'error' ? <span className="text-fw-text-muted">{t('workbench.status.tasksFailed')}</span> : taskPreview.map(task => <button type="button" key={task.id} data-status-task={task.id} onClick={() => { setOpen(null); onOpenTask(task.id) }} className="flex w-full min-w-0 items-center justify-between gap-3 rounded px-1 py-1 text-left hover:bg-fw-hover"><span className="truncate" title={task.title}>{task.title}</span><TaskStatusBadge status={task.status} /></button>)}
        </div> : null}
      </>}
      {open === 'nodes' && <>
        <div className="shrink-0">{row(t('workbench.status.online'), onlineNodes)}{row(t('workbench.status.total'), nodes.length)}</div>
        <div role="list" aria-label={t('workbench.status.nodeDirectory')} tabIndex={0} className="foxwarm-status-popup-section foxwarm-status-node-list">
          {nodes.map(node => <div role="listitem" key={node.id} className="flex min-w-0 items-center justify-between gap-3 py-1">
            <span className="truncate" title={node.id}>{node.displayName}</span>
            <span className="flex shrink-0 items-center gap-1"><NodeStatusBadge online={node.online} />{node.protocolStatus === 'upgrade-required' ? <StatusBadge tone="warning">{t('nodes.status.upgradeRequired')}</StatusBadge> : null}</span>
          </div>)}
        </div>
      </>}
      {(open === 'tasks' || open === 'nodes' || open === 'terminal' || (onOpenUsage && open === 'total-usage') || (onOpenSessions && open === 'waiting')) && <div className="foxwarm-status-popup-section shrink-0">
        <button type="button" data-status-open className="w-full rounded-md px-2 py-1.5 text-left text-xs font-medium text-fw-accent hover:bg-fw-hover" onClick={() => {
          const section = open
          setOpen(null)
          if (section === 'tasks') onOpenTasks()
          else if (section === 'nodes' || section === 'terminal') onOpenNodes()
          else if (section === 'total-usage') onOpenUsage?.(totalPeriod)
          else onOpenSessions?.('waiting')
        }}>{open === 'tasks' ? t('workbench.status.openTasks') : open === 'nodes' || open === 'terminal' ? t('workbench.status.openNodes') : open === 'total-usage' ? t('workbench.status.openUsage') : t('workbench.status.openSessions')}</button>
      </div>}
    </div>, document.body)}
  </>
}
