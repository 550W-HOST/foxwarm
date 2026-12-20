import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ArrowLeft, CheckCircle2, ChevronDown, ChevronUp, Circle, CircleSlash, ListChecks, Loader2, MessageCircleQuestion, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { currentPlanNode, fetchPlanNode, planGroupOf, planNodeAwaitsUser, planProgress, planSegments, planStripLayout, type PlanGroup, type PlanNode, type PlanNodeStatus, type PlanStripGroupChip, type PlanStripItem, type PlanStripRunItem, type PlanStripStepItem, type PlanTask, type PlanTaskStatus, type SessionPlan } from '../sessionPlan'
import { MarkdownContent, MessageMarkdownSurface } from './AssistantMarkdown'

export interface PlanActions {
  /** Opens the Session working on a step or Task (simple mode's read-only view, or the full-mode tab). */
  onOpenSession?: (sessionId: string) => void
  /** Opens a Task (full mode). */
  onOpenTask?: (taskId: string) => void
  /** Shows a step's question in the dock of the plan's Session. */
  onOpenQuestion?: (questionId: string) => void
}

const STATUS_KEYS = {
  pending: 'plan.status.pending', running: 'plan.status.running', waiting: 'plan.status.waiting', done: 'plan.status.done',
  failed: 'plan.status.failed', skipped: 'plan.status.skipped',
} as const
const TASK_STATUS_KEYS = {
  open: 'tasks.status.open', active: 'tasks.status.active', completed: 'tasks.status.completed', cancelled: 'tasks.status.cancelled',
} as const

const TONE: Record<PlanNodeStatus, string> = {
  pending: 'border-fw-border text-fw-text-muted',
  running: 'border-fw-accent-border text-fw-accent',
  waiting: 'border-fw-warning-border bg-fw-warning-surface text-fw-warning',
  done: 'border-fw-border text-fw-success',
  failed: 'border-fw-danger-border text-fw-danger',
  skipped: 'border-fw-border text-fw-text-muted opacity-70',
}

const TASK_TONE: Record<PlanTaskStatus, string> = {
  open: 'border-fw-border text-fw-text-muted',
  active: 'border-fw-accent-border text-fw-accent',
  completed: 'border-fw-border text-fw-success',
  cancelled: 'border-fw-border text-fw-text-muted opacity-70',
}

function StatusIcon({ status, className = 'h-3.5 w-3.5' }: { status: PlanNodeStatus; className?: string }) {
  const props = { 'aria-hidden': true, className: `${className} shrink-0` }
  if (status === 'running') return <Loader2 {...props} className={`${props.className} animate-spin motion-reduce:animate-none`} />
  if (status === 'waiting') return <MessageCircleQuestion {...props} />
  if (status === 'done') return <CheckCircle2 {...props} />
  if (status === 'failed') return <AlertTriangle {...props} />
  if (status === 'skipped') return <CircleSlash {...props} />
  return <Circle {...props} />
}

function TaskStatusIcon({ status, className = 'h-3.5 w-3.5' }: { status: PlanTaskStatus; className?: string }) {
  const props = { 'aria-hidden': true, className: `${className} shrink-0` }
  if (status === 'active') return <Loader2 {...props} className={`${props.className} animate-spin motion-reduce:animate-none`} />
  if (status === 'completed') return <CheckCircle2 {...props} />
  if (status === 'cancelled') return <CircleSlash {...props} />
  return <Circle {...props} />
}

function PulseDot() {
  return (
    <span aria-hidden="true" className="relative flex h-2 w-2 shrink-0">
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-fw-warning opacity-60 motion-reduce:animate-none" />
      <span className="relative inline-flex h-2 w-2 rounded-full bg-fw-warning" />
    </span>
  )
}

/** A step still marked pending (or done, failed) whose attached Tasks are already running. */
const showsActiveTasks = (node: PlanNode) => node.activeTaskCount > 0 && node.status !== 'running' && node.status !== 'waiting'

function ActiveTaskMark({ count }: { count: number }) {
  const { t } = useI18n()
  return (
    <span data-plan-task-active={count} title={t('plan.tasksActive', { count })} className="inline-flex shrink-0 items-center text-fw-accent">
      <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin motion-reduce:animate-none" />
    </span>
  )
}

const sessionLeaf = (id: string) => {
  const parts = id.split('/').filter(Boolean)
  return parts[parts.length - 1] || id
}

/**
 * A Session's plan above its conversation: a collapsible strip of steps by group on wide
 * screens, one "current step · state" chip that opens a list on phones. A step opens its detail,
 * including the Tasks attached to it. Nothing renders for a Session without a plan.
 */
export default function PlanStrip({ sessionId, plan, expanded, isMobile, actions }: { sessionId: string; plan: SessionPlan; expanded: boolean; isMobile: boolean; actions: PlanActions }) {
  const { t } = useI18n()
  const [openNode, setOpenNode] = useState<string | null>(null)
  const [listOpen, setListOpen] = useState(false)
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set())
  const current = currentPlanNode(plan)
  const currentGroupId = current ? planGroupOf(plan, current.id)?.id ?? null : null
  const [openGroup, setOpenGroup] = useState<string | null>(currentGroupId)
  const currentGroupRef = useRef(currentGroupId)
  const stepsRef = useRef<HTMLDivElement | null>(null)
  const [edges, setEdges] = useState({ left: false, right: false })
  const wideReady = !isMobile && expanded
  const planRev = plan.rev
  const currentId = current?.id ?? null

  // Follow the current step when its group changes; otherwise keep the user's choice.
  useEffect(() => {
    if (currentGroupRef.current === currentGroupId) return
    currentGroupRef.current = currentGroupId
    setOpenGroup(currentGroupId)
  }, [currentGroupId])

  // Fade an edge only while content hides beyond it.
  useEffect(() => {
    if (!wideReady) return
    const element = stepsRef.current
    if (!element) return
    const update = () => {
      const left = element.scrollLeft > 1
      const right = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
      setEdges(previous => previous.left === left && previous.right === right ? previous : { left, right })
    }
    update()
    element.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(element)
    window.addEventListener('resize', update)
    return () => {
      element.removeEventListener('scroll', update)
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [wideReady, planRev, openGroup, unfolded])

  // Bring the current step (or its collapsed group chip) into view without scrolling the page.
  useEffect(() => {
    if (!wideReady) return
    const element = stepsRef.current
    const target = element?.querySelector<HTMLElement>('[aria-current="step"]')
    if (!element || !target) return
    const box = element.getBoundingClientRect()
    const item = target.getBoundingClientRect()
    const padding = 12
    const left = item.left - box.left
    const right = item.right - box.left
    if (left < padding) element.scrollLeft = Math.max(0, element.scrollLeft + left - padding)
    else if (right > element.clientWidth - padding) element.scrollLeft = element.scrollLeft + right - element.clientWidth + padding
  }, [wideReady, planRev, currentId, openGroup, unfolded])

  useEffect(() => {
    if (!expanded && !isMobile) { setOpenNode(null); setListOpen(false) }
  }, [expanded, isMobile])

  if (plan.nodes.length === 0) return null
  const progress = planProgress(plan)
  const selected = openNode ? plan.nodes.find(node => node.id === openNode) ?? null : null
  const layout = planStripLayout(plan, openGroup, unfolded)
  const unfold = (key: string) => setUnfolded(previous => {
    if (previous.has(key)) return previous
    const next = new Set(previous)
    next.add(key)
    return next
  })
  const fold = (key: string) => setUnfolded(previous => {
    if (!previous.has(key)) return previous
    const next = new Set(previous)
    next.delete(key)
    return next
  })
  const fade = 18
  const maskImage = edges.left && edges.right
    ? `linear-gradient(to right, transparent 0, #000 ${fade}px, #000 calc(100% - ${fade}px), transparent 100%)`
    : edges.left
      ? `linear-gradient(to right, transparent 0, #000 ${fade}px)`
      : edges.right
        ? `linear-gradient(to right, #000 calc(100% - ${fade}px), transparent 100%)`
        : undefined
  const stepsStyle: CSSProperties | undefined = maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined
  const close = () => { setOpenNode(null); setListOpen(false) }
  const act: PlanActions = {
    onOpenSession: actions.onOpenSession && (id => { close(); actions.onOpenSession!(id) }),
    onOpenTask: actions.onOpenTask && (id => { close(); actions.onOpenTask!(id) }),
    onOpenQuestion: actions.onOpenQuestion && (id => { close(); actions.onOpenQuestion!(id) }),
  }
  if (isMobile) {
    return (
      <section data-plan-strip={sessionId} aria-label={t('plan.label')} className="shrink-0 border-b border-fw-border bg-fw-surface px-3 py-1.5">
        <button type="button" data-plan-summary onClick={() => setListOpen(true)} aria-label={t('plan.open')}
          className="flex w-full min-w-0 items-center gap-2 rounded-lg py-1 text-left text-sm">
          <ListChecks aria-hidden="true" className="h-4 w-4 shrink-0 text-fw-text-muted" />
          {current && <span className={`flex min-w-0 items-center gap-1.5 ${TONE[current.status].split(' ').filter(name => name.startsWith('text-')).join(' ')}`}>
            <StatusIcon status={current.status} />
            <span data-plan-current={current.id} className="min-w-0 truncate font-medium text-fw-text-strong">{current.label}</span>
            <span className="shrink-0">· {t(STATUS_KEYS[current.status])}</span>
          </span>}
          {current && showsActiveTasks(current) && <ActiveTaskMark count={current.activeTaskCount} />}
          {current && planNodeAwaitsUser(current) && <PulseDot />}
          <span className="ml-auto shrink-0 text-xs text-fw-text-muted tabular-nums">{t('plan.progress', progress)}</span>
        </button>
        {(listOpen || selected) && createPortal(
          <div data-plan-sheet className="fixed inset-0 z-40 flex flex-col bg-fw-canvas">
            <SheetHeader title={selected ? selected.label : t('plan.label')} onBack={selected ? () => setOpenNode(null) : undefined} onClose={close} />
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {selected
                ? <PlanNodeDetail sessionId={sessionId} plan={plan} node={selected} actions={act} />
                : <PlanList plan={plan} currentId={current?.id ?? null} onOpen={setOpenNode} />}
            </div>
          </div>,
          document.body,
        )}
      </section>
    )
  }

  if (!expanded) return null

  const renderItem = (item: PlanStripItem) => {
    if (item.kind === 'step') {
      return <StepColumn node={item.node} attached={item.attached} current={item.current} onOpen={setOpenNode} />
    }
    if (!item.open) return <RunChip item={item} onOpen={() => unfold(item.key)} />
    return (
      <div data-plan-run-panel={item.key}
        className="flex items-start gap-1 rounded-xl border border-fw-border bg-fw-surface-sunken/60 p-1 -ml-[5px] -mt-[5px]">
        <RunChip item={item} open onToggle={() => fold(item.key)} />
        {item.steps.map(step => (
          <Fragment key={step.node.id}>
            <Connector />
            <StepColumn node={step.node} attached={step.attached} current={false} onOpen={setOpenNode} />
          </Fragment>
        ))}
      </div>
    )
  }

  const rowItems: Array<{ key: string; content: ReactNode }> = []
  for (const segment of layout.segments) {
    if (segment.group && segment.chip) {
      const group = segment.group
      const chip = segment.chip
      rowItems.push({
        key: `group:${group.id}`,
        content: (
          <div data-plan-group={group.id} className="flex shrink-0 flex-col items-start">
            <GroupChip group={group} chip={chip}
              onToggle={() => setOpenGroup(previous => previous === group.id ? null : group.id)} />
            {layout.openGroup && layout.openGroup.group.id === group.id && (
              <GroupSteps group={layout.openGroup.group} items={layout.openGroup.items} onOpen={setOpenNode} />
            )}
          </div>
        ),
      })
      continue
    }
    for (const item of segment.items) {
      rowItems.push({ key: `${segment.key}:${item.key}`, content: renderItem(item) })
    }
  }

  return (
    <section data-plan-strip={sessionId} aria-label={t('plan.label')} className="shrink-0 border-b border-fw-border bg-fw-surface px-4 py-2">
      <div ref={stepsRef} data-plan-steps data-plan-scroll-left={edges.left || undefined} data-plan-scroll-right={edges.right || undefined}
        style={stepsStyle}
        className="foxwarm-plan-steps -mx-2 flex min-w-0 flex-col overflow-x-auto px-2 pb-2 pt-2">
        <div className="flex w-max items-start gap-1">
          {rowItems.map((entry, index) => (
            <Fragment key={entry.key}>
              {index > 0 && <Connector />}
              {entry.content}
            </Fragment>
          ))}
        </div>
      </div>
      {selected && createPortal(
        <div data-plan-detail-panel className="fixed inset-y-0 right-0 z-40 flex w-[min(30rem,90vw)]">
          <aside role="dialog" aria-label={t('plan.detail.label', { name: selected.label })} className="flex min-w-0 flex-1 flex-col overflow-hidden border-l border-fw-border bg-fw-canvas shadow-2xl">
            <SheetHeader title={selected.label} onClose={close} />
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              <PlanNodeDetail sessionId={sessionId} plan={plan} node={selected} actions={act} />
            </div>
          </aside>
        </div>,
        document.body,
      )}
    </section>
  )
}

function NodeChip({ node, current = false, small = false, onOpen }: { node: PlanNode; current?: boolean; small?: boolean; onOpen: () => void }) {
  const { t } = useI18n()
  const awaits = planNodeAwaitsUser(node)
  return (
    <button type="button" data-plan-node={node.id} data-plan-node-status={node.status} aria-current={current ? 'step' : undefined}
      title={`${node.label} · ${t(STATUS_KEYS[node.status])}${node.note ? ` · ${node.note}` : ''}`} onClick={onOpen}
      className={`flex max-w-[14rem] items-center gap-1.5 rounded-full border bg-fw-surface ${small ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs'} hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${TONE[node.status]} ${current ? 'ring-2 ring-fw-accent/40' : ''}`}>
      <StatusIcon status={node.status} className={small ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
      <span className="min-w-0 truncate font-medium text-fw-text-strong">{node.label}</span>
      {node.taskCount >= 2 && <span data-plan-round={node.taskCount} className="shrink-0 rounded bg-fw-hover px-1 text-[10px] font-semibold text-fw-text-muted tabular-nums">{t('plan.roundShort', { round: node.taskCount })}</span>}
      {showsActiveTasks(node) && <ActiveTaskMark count={node.activeTaskCount} />}
      {awaits && <PulseDot />}
    </button>
  )
}

/** A horizontal connector between two mainline chips. */
function Connector() {
  return <span aria-hidden="true" className="mt-3 h-px w-2.5 shrink-0 bg-fw-border" />
}

/** A mainline step with its attached steps below; attached steps overflow right without widening the column. */
function StepColumn({ node, attached, current, onOpen }: { node: PlanNode; attached: PlanNode[]; current: boolean; onOpen: (id: string) => void }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <NodeChip node={node} current={current} onOpen={() => onOpen(node.id)} />
      {attached.length > 0 && (
        <div className="w-0 overflow-visible">
          <div className="flex w-max flex-col items-start gap-1">
            {attached.map(child => <NodeChip key={child.id} node={child} small onOpen={() => onOpen(child.id)} />)}
          </div>
        </div>
      )}
    </div>
  )
}

/** A group's chip: its name, state icon, finished/total count and Task mark; clicking expands or collapses its steps. */
function GroupChip({ group, chip, onToggle }: { group: PlanGroup; chip: PlanStripGroupChip; onToggle: () => void }) {
  const { t } = useI18n()
  const status = chip.status
  const name = group.label || t('plan.untitled')
  const activeTasks = chip.steps.reduce((sum, step) => sum + (showsActiveTasks(step.node) ? step.node.activeTaskCount : 0), 0)
  const expanded = chip.expanded
  const current = chip.current
  return (
    <button type="button" data-plan-group-chip={group.id} {...(expanded ? { 'data-plan-group-open': '' } : {})}
      aria-expanded={expanded} aria-current={current ? 'step' : undefined}
      title={`${name} · ${chip.done}/${chip.total}`} onClick={onToggle}
      className={`flex max-w-[16rem] items-center gap-1.5 rounded-full border bg-fw-surface px-2.5 py-1 text-xs hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${TONE[status]} ${expanded ? '!border-fw-accent-border !bg-fw-accent-surface/50' : ''} ${current ? 'ring-2 ring-fw-accent/40' : ''}`}>
      <StatusIcon status={status} />
      <span className="min-w-0 truncate font-medium text-fw-text-strong">{name}</span>
      <span data-plan-group-count className="shrink-0 text-[11px] tabular-nums text-fw-text-muted">{chip.done}/{chip.total}</span>
      {activeTasks > 0 && <ActiveTaskMark count={activeTasks} />}
    </button>
  )
}

/** The expanded group's steps, the strip's second row: it starts under the chip with a line down from it. */
function GroupSteps({ group, items, onOpen }: { group: PlanGroup; items: PlanStripStepItem[]; onOpen: (id: string) => void }) {
  return (
    <div data-plan-group-steps={group.id} className="relative w-0 overflow-visible">
      <span aria-hidden="true" className="pointer-events-none absolute left-0 top-0 h-[21px] w-px bg-fw-border" />
      <span aria-hidden="true" className="pointer-events-none absolute left-0 top-[20px] h-px w-3 bg-fw-border" />
      <div className="flex w-max items-start gap-1 pl-3 pt-2">
        {items.map((item, index) => (
          <Fragment key={item.key}>
            {index > 0 && <Connector />}
            <StepColumn node={item.node} attached={item.attached} current={item.current} onOpen={onOpen} />
          </Fragment>
        ))}
      </div>
    </div>
  )
}

/** A run of finished or not-started ungrouped steps: folded into one chip, or open with its steps. */
function RunChip({ item, open = false, onOpen, onToggle }: { item: PlanStripRunItem; open?: boolean; onOpen?: () => void; onToggle?: () => void }) {
  const { t } = useI18n()
  const status: PlanNodeStatus = item.state === 'done' ? 'done' : 'pending'
  const label = item.state === 'done' ? t('plan.fold.runDone', { count: item.count }) : t('plan.fold.runPending', { count: item.count })
  return (
    <button type="button" data-plan-run={item.key} data-plan-run-count={item.count} data-plan-run-state={item.state}
      {...(open ? { 'data-plan-run-open': '' } : {})}
      aria-expanded={open} onClick={open ? onToggle : onOpen}
      className={`flex items-center gap-1.5 rounded-full border bg-fw-surface px-2.5 py-1 text-xs hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${TONE[status]}`}>
      <StatusIcon status={status} />
      <span className="font-medium text-fw-text-strong">{label}</span>
      {open && <ChevronUp aria-hidden="true" className="h-3 w-3 shrink-0 text-fw-text-muted" />}
    </button>
  )
}

function SheetHeader({ title, onBack, onClose }: { title: string; onBack?: () => void; onClose: () => void }) {
  const { t } = useI18n()
  const closeRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    closeRef.current?.focus()
    const handleKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) onClose() }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [onClose])
  return (
    <header className="flex shrink-0 items-center gap-2 border-b border-fw-border px-3 py-2" data-frame-row="inline" data-frame-drag>
      {onBack && <button type="button" data-plan-back onClick={onBack} aria-label={t('plan.detail.back')} title={t('plan.detail.back')}
        className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text hover:bg-fw-hover"><ArrowLeft aria-hidden="true" className="h-5 w-5" /></button>}
      <div className="min-w-0 flex-1 truncate text-sm font-semibold text-fw-text-strong">{title}</div>
      <button ref={closeRef} type="button" data-plan-close onClick={onClose} aria-label={t('common.close')} title={t('common.close')}
        className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text hover:bg-fw-hover"><X aria-hidden="true" className="h-5 w-5" /></button>
    </header>
  )
}

/** The phone's vertical list of steps by group. */
function PlanList({ plan, currentId, onOpen }: { plan: SessionPlan; currentId: string | null; onOpen: (id: string) => void }) {
  const { t } = useI18n()
  const row = (node: PlanNode, attached: boolean) => (
    <li key={node.id}>
      <button type="button" data-plan-node={node.id} data-plan-node-status={node.status} aria-current={node.id === currentId ? 'step' : undefined} onClick={() => onOpen(node.id)}
        className={`flex w-full min-w-0 items-center gap-2.5 rounded-lg py-2 text-left hover:bg-fw-hover ${attached ? 'pl-8 pr-2' : 'px-2'} ${node.id === currentId ? 'bg-fw-accent-surface/40' : ''}`}>
        <span className={TONE[node.status].split(' ').filter(name => name.startsWith('text-')).join(' ')}><StatusIcon status={node.status} className="h-4 w-4" /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-fw-text-strong">{node.label}</span>
          <span className="block truncate text-xs text-fw-text-muted">
            {t(STATUS_KEYS[node.status])}{node.taskCount >= 2 ? ` · ${t('plan.roundShort', { round: node.taskCount })}` : ''}{node.note ? ` · ${node.note}` : ''}
          </span>
        </span>
        {showsActiveTasks(node) && <ActiveTaskMark count={node.activeTaskCount} />}
        {planNodeAwaitsUser(node) && <PulseDot />}
      </button>
    </li>
  )
  return (
    <div data-plan-list className="flex flex-col gap-3">
      {plan.summary && <p className="text-sm text-fw-text-muted">{plan.summary}</p>}
      {planSegments(plan).map((segment, index) => (
        <section key={segment.group?.id ?? `ungrouped-${index}`} data-plan-group={segment.group?.id ?? ''}>
          {segment.group?.label && <h3 className="mb-1 px-2 text-xs font-medium uppercase tracking-wide text-fw-text-muted">{segment.group.label}</h3>}
          <ul className="flex flex-col">
            {segment.steps.flatMap(step => [row(step.node, false), ...step.attached.map(child => row(child, true))])}
          </ul>
        </section>
      ))}
    </div>
  )
}

/** A Task's result: Markdown collapsed to a few lines, with a toggle when it runs longer. */
function TaskResult({ taskId, text }: { taskId: string; text: string }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const element = ref.current
    if (!element || expanded) return
    const update = () => setOverflow(element.scrollHeight > element.clientHeight + 1)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text, expanded])
  return (
    <div className="mt-2 min-w-0">
      <div ref={ref} data-plan-task-result={taskId} className={expanded ? 'min-w-0' : `max-h-24 overflow-hidden ${overflow ? '[mask-image:linear-gradient(to_bottom,#000_60%,transparent)]' : ''}`}>
        <MessageMarkdownSurface><MarkdownContent text={text} /></MessageMarkdownSurface>
      </div>
      {(overflow || expanded) && (
        <button type="button" data-plan-task-result-toggle aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          className="mt-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs text-fw-text-muted hover:bg-fw-hover">
          <ChevronDown aria-hidden="true" className={`h-3 w-3 ${expanded ? 'rotate-180' : ''}`} />
          {expanded ? t('plan.tasks.showLess') : t('plan.tasks.showMore')}
        </button>
      )}
    </div>
  )
}

/** A step in full: state, host, note, the answer link and the Tasks attached to it. */
function PlanNodeDetail({ sessionId, plan, node, actions }: { sessionId: string; plan: SessionPlan; node: PlanNode; actions: PlanActions }) {
  const { t } = useI18n()
  const [full, setFull] = useState<{ key: string; node: PlanNode | null; tasks: PlanTask[]; failed: boolean } | null>(null)
  const key = `${node.id}@${plan.rev}`
  useEffect(() => {
    const controller = new AbortController()
    fetchPlanNode(sessionId, node.id, controller.signal)
      .then(result => { if (!controller.signal.aborted) setFull({ key, node: result?.node ?? null, tasks: result?.tasks ?? [], failed: result === null }) })
      .catch(() => { if (!controller.signal.aborted) setFull({ key, node: null, tasks: [], failed: true }) })
    return () => controller.abort()
  }, [sessionId, node.id, key])
  const loaded = full?.key === key ? full : null
  const shown = loaded?.node ?? node
  const host = shown.parent ? plan.nodes.find(other => other.id === shown.parent) : undefined
  const tasks = loaded?.tasks ?? []
  return (
    <div data-plan-detail={node.id} className="flex min-w-0 flex-col gap-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${TONE[shown.status]}`}>
          <StatusIcon status={shown.status} />{t(STATUS_KEYS[shown.status])}
        </span>
        {host && <span className="text-xs text-fw-text-muted">{t('plan.attached', { name: host.label })}</span>}
      </div>
      {shown.note && <p className="text-fw-text">{shown.note}</p>}
      {shown.questionId && actions.onOpenQuestion && (
        <div className="flex flex-wrap gap-2">
          <button type="button" data-plan-answer={shown.questionId} onClick={() => actions.onOpenQuestion!(shown.questionId!)}
            className="rounded-full bg-fw-accent px-3 py-1.5 text-sm font-medium text-fw-accent-text hover:opacity-90">{t('plan.detail.answer')}</button>
        </div>
      )}
      <section data-plan-tasks={tasks.length} className="flex flex-col gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-fw-text-muted">{t('plan.tasks.title')}</h3>
        {!loaded && <p className="text-xs text-fw-text-muted">{t('plan.detail.loading')}</p>}
        {loaded?.failed && <p role="alert" className="text-xs text-fw-danger">{t('plan.detail.failed')}</p>}
        {loaded && !loaded.failed && tasks.length === 0 && <p data-plan-tasks-empty className="text-xs text-fw-text-muted">{t('plan.tasks.empty')}</p>}
        {tasks.length > 0 && (
          <ol className="flex flex-col gap-2">
            {tasks.map((task, index) => (
              <li key={task.id} data-plan-task={task.id} data-plan-task-status={task.status}
                className="min-w-0 rounded-lg border border-fw-border bg-fw-surface px-3 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {tasks.length > 1 && <span data-plan-task-round className="shrink-0 text-[11px] font-medium text-fw-text-muted">{t('plan.round', { round: index + 1 })}</span>}
                  <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${TASK_TONE[task.status]}`}>
                    <TaskStatusIcon status={task.status} className="h-3 w-3" />{t(TASK_STATUS_KEYS[task.status])}
                  </span>
                  <span data-plan-task-title className="min-w-0 flex-1 break-words text-sm font-medium text-fw-text-strong">{task.title}</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-fw-text-muted">
                  {task.ownerSessionId && (actions.onOpenSession
                    ? <button type="button" data-plan-task-session={task.ownerSessionId} title={task.ownerSessionId} onClick={() => actions.onOpenSession!(task.ownerSessionId!)}
                      className="min-w-0 truncate rounded text-fw-text hover:underline">{t('plan.tasks.session', { session: sessionLeaf(task.ownerSessionId) })}</button>
                    : <span data-plan-task-session={task.ownerSessionId} title={task.ownerSessionId} className="min-w-0 truncate">{t('plan.tasks.session', { session: sessionLeaf(task.ownerSessionId) })}</span>)}
                  {actions.onOpenTask && (
                    <button type="button" data-plan-task-open={task.id} onClick={() => actions.onOpenTask!(task.id)}
                      className="shrink-0 rounded-full border border-fw-border px-2 py-0.5 text-fw-text-strong hover:bg-fw-hover">{t('plan.tasks.open')}</button>
                  )}
                </div>
                {task.result && <TaskResult taskId={task.id} text={task.result} />}
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  )
}
