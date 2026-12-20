import { API_BASE_PATH } from './config'

/**
 * A Session's plan (`foxwarm.plan/1`): steps its own tools write to `plans/<id>.json` in its
 * Agent's files and `GET /api/sessions/{id}/plan` serves. The plan records intent and progress;
 * the Tasks attached to a step carry the work and its result. Readers ignore unknown fields and
 * show an unknown status as pending; the order of `nodes` is the display order.
 */
export type PlanNodeStatus = 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped'
export type PlanStatus = 'running' | 'waiting' | 'done' | 'cancelled' | 'failed'
export type PlanTaskStatus = 'open' | 'active' | 'completed' | 'cancelled'

export interface PlanNode {
  id: string
  label: string
  status: PlanNodeStatus
  /** The step this step belongs to. */
  parent?: string
  note?: string
  questionId?: string
  /** Tasks this Session created for the step (cancelled ones excluded). */
  taskCount: number
  /** Tasks among them still open or active. */
  activeTaskCount: number
}

export interface PlanTask {
  id: string
  title: string
  status: PlanTaskStatus
  ownerSessionId?: string
  result?: string
  createdAt?: number
  updatedAt?: number
  completedAt?: number
  cancelledAt?: number
}

export interface PlanGroup { id: string; label: string; nodes: string[] }

export interface SessionPlan {
  rev: number
  updatedAt?: string
  title?: string
  status: PlanStatus
  summary?: string
  groups: PlanGroup[]
  nodes: PlanNode[]
}

const NODE_STATUSES = new Set<PlanNodeStatus>(['pending', 'running', 'waiting', 'done', 'failed', 'skipped'])
const PLAN_STATUSES = new Set<PlanStatus>(['running', 'waiting', 'done', 'cancelled', 'failed'])
const TASK_STATUSES = new Set<PlanTaskStatus>(['open', 'active', 'completed', 'cancelled'])

const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const amount = (value: unknown) => Math.max(0, count(value) ?? 0)

export const planNodeStatus = (value: unknown): PlanNodeStatus => NODE_STATUSES.has(value as PlanNodeStatus) ? value as PlanNodeStatus : 'pending'

export function parsePlanNode(value: unknown): PlanNode | null {
  const raw = record(value)
  const id = text(raw?.id)
  if (!raw || !id) return null
  return {
    id,
    label: text(raw.label) ?? id,
    status: planNodeStatus(raw.status),
    parent: text(raw.parent),
    note: text(raw.note),
    questionId: text(raw.questionId),
    taskCount: amount(raw.taskCount),
    activeTaskCount: amount(raw.activeTaskCount),
  }
}

export function parsePlanTask(value: unknown): PlanTask | null {
  const raw = record(value)
  const id = text(raw?.id)
  if (!raw || !id) return null
  return {
    id,
    title: text(raw.title) ?? id,
    status: TASK_STATUSES.has(raw.status as PlanTaskStatus) ? raw.status as PlanTaskStatus : 'open',
    ownerSessionId: text(raw.ownerSessionId),
    result: text(raw.result),
    createdAt: count(raw.createdAt),
    updatedAt: count(raw.updatedAt),
    completedAt: count(raw.completedAt),
    cancelledAt: count(raw.cancelledAt),
  }
}

export function parseSessionPlan(value: unknown): SessionPlan | null {
  const raw = record(value)
  if (!raw || !Array.isArray(raw.nodes)) return null
  const nodes = raw.nodes.map(parsePlanNode).filter((node): node is PlanNode => node !== null)
  return {
    rev: count(raw.rev) ?? 0,
    updatedAt: text(raw.updatedAt),
    title: text(raw.title),
    status: PLAN_STATUSES.has(raw.status as PlanStatus) ? raw.status as PlanStatus : 'running',
    summary: text(raw.summary),
    groups: Array.isArray(raw.groups) ? raw.groups.flatMap(item => {
      const group = record(item)
      const id = text(group?.id)
      if (!group || !id || !Array.isArray(group.nodes)) return []
      return [{ id, label: text(group.label) ?? '', nodes: group.nodes.filter((node): node is string => typeof node === 'string') }]
    }) : [],
    nodes,
  }
}

/** A step with the steps attached to it (`parent`). */
export interface PlanStep { node: PlanNode; attached: PlanNode[] }
/** Steps of one group in display order; `group` is null for steps outside every group. */
export interface PlanSegment { group: PlanGroup | null; steps: PlanStep[] }

/**
 * Display segments: the groups in the order of their first step, the steps of each in `nodes`
 * order, consecutive ungrouped steps as their own segment. An attached step follows its host;
 * one whose host is missing is a step of its own.
 */
export function planSegments(plan: SessionPlan): PlanSegment[] {
  const ids = new Set(plan.nodes.map(node => node.id))
  const attached = new Map<string, PlanNode[]>()
  for (const node of plan.nodes) {
    if (!node.parent || node.parent === node.id || !ids.has(node.parent)) continue
    attached.set(node.parent, [...(attached.get(node.parent) ?? []), node])
  }
  const groupOf = new Map<string, PlanGroup>()
  for (const group of plan.groups) for (const id of group.nodes) if (!groupOf.has(id)) groupOf.set(id, group)
  const segments: PlanSegment[] = []
  const byGroup = new Map<string, PlanSegment>()
  for (const node of plan.nodes) {
    if (node.parent && node.parent !== node.id && ids.has(node.parent)) continue
    const step = { node, attached: attached.get(node.id) ?? [] }
    const group = groupOf.get(node.id) ?? null
    if (group) {
      const existing = byGroup.get(group.id)
      if (existing) { existing.steps.push(step); continue }
      const segment = { group, steps: [step] }
      byGroup.set(group.id, segment)
      segments.push(segment)
      continue
    }
    const last = segments[segments.length - 1]
    if (last && last.group === null) last.steps.push(step)
    else segments.push({ group: null, steps: [step] })
  }
  return segments
}

/**
 * The step the plan is at: the first that waits on the user, else the first running or failed,
 * else the first pending, else the last step.
 */
export function currentPlanNode(plan: SessionPlan): PlanNode | null {
  const top = plan.nodes.filter(node => !node.parent || !plan.nodes.some(other => other.id === node.parent))
  return top.find(node => node.status === 'waiting')
    ?? top.find(node => node.status === 'running' || node.status === 'failed')
    ?? top.find(node => node.status === 'pending')
    ?? top[top.length - 1]
    ?? null
}

/** Finished and total top-level steps; skipped steps count as finished. */
export function planProgress(plan: SessionPlan): { done: number; total: number } {
  const top = plan.nodes.filter(node => !node.parent || !plan.nodes.some(other => other.id === node.parent))
  return { done: top.filter(node => node.status === 'done' || node.status === 'skipped').length, total: top.length }
}

/** Whether a step waits on a decision of the user. */
export const planNodeAwaitsUser = (node: PlanNode) => node.status === 'waiting'

/**
 * How the strip folds a top-level step: finished steps (done, skipped) and not-started steps
 * (pending) form runs; anything running, waiting or failed stays visible.
 */
export type PlanStripStepClass = 'finished' | 'pending' | 'active'

export function planStepClass(node: PlanNode): PlanStripStepClass {
  if (node.status === 'done' || node.status === 'skipped') return 'finished'
  if (node.status === 'pending') return 'pending'
  return 'active'
}

export interface PlanStripStepItem {
  kind: 'step'
  key: string
  node: PlanNode
  attached: PlanNode[]
  current: boolean
}

export interface PlanStripRunItem {
  kind: 'run'
  key: string
  state: 'done' | 'pending'
  count: number
  steps: PlanStep[]
  /** The user opened the run: its chip stays as the head of its steps and folds them again. */
  open: boolean
}

export type PlanStripItem = PlanStripStepItem | PlanStripRunItem

export interface PlanStripGroupChip {
  key: string
  /** The group's state icon: done when every step finished, else the most urgent active state. */
  status: PlanNodeStatus
  done: number
  total: number
  /** The group holds the current step and is not expanded: the chip carries the current mark. */
  current: boolean
  expanded: boolean
  steps: PlanStep[]
}

export interface PlanStripSegment {
  key: string
  group: PlanGroup | null
  /** The group's header chip; every group segment has one. */
  chip: PlanStripGroupChip | null
  /** The group is expanded: its steps show in the second row (`openGroup`). */
  expanded: boolean
  /** Ungrouped steps and runs in order; empty for a group segment. */
  items: PlanStripItem[]
}

/** The expanded group's steps, drawn in the second row under its chip. */
export interface PlanStripOpenGroup {
  key: string
  group: PlanGroup
  chip: PlanStripGroupChip
  items: PlanStripStepItem[]
}

export interface PlanStripLayout {
  /** The first row: group chips and ungrouped steps or runs, in order. */
  segments: PlanStripSegment[]
  /** The one expanded group, or null when none is expanded. */
  openGroup: PlanStripOpenGroup | null
}

/** Up to this many top-level steps the strip shows every ungrouped step. */
export const PLAN_STRIP_FOLD_THRESHOLD = 6

/** The group a top-level step belongs to; the first group that names it wins. */
export function planGroupOf(plan: SessionPlan, nodeId: string): PlanGroup | null {
  for (const group of plan.groups) if (group.nodes.includes(nodeId)) return group
  return null
}

/** The group to expand by default: the one holding the current step, or none. */
export function defaultPlanOpenGroup(plan: SessionPlan): string | null {
  const current = currentPlanNode(plan)
  return current ? planGroupOf(plan, current.id)?.id ?? null : null
}

function groupStatus(steps: PlanStep[]): PlanNodeStatus {
  const statuses = steps.map(step => step.node.status)
  if (statuses.length > 0 && statuses.every(status => status === 'done' || status === 'skipped')) return 'done'
  if (statuses.includes('waiting')) return 'waiting'
  if (statuses.includes('failed')) return 'failed'
  if (statuses.includes('running')) return 'running'
  return 'pending'
}

/**
 * The strip's two rows. The first row holds each group chip in display order, with ungrouped
 * steps in their own positions; at most one group is expanded (`openGroupId`), and its steps
 * form the second row. With more than `PLAN_STRIP_FOLD_THRESHOLD` top-level steps, ungrouped
 * runs of two or more finished or not-started steps fold to one run chip; the current step
 * never enters a run. `openRuns` holds the run keys the user opened; an opened run keeps its
 * chip as the head of its steps. A group holding the current step marks its chip only while
 * the group is not expanded; its current step carries the mark in the second row.
 */
export function planStripLayout(plan: SessionPlan, openGroupId: string | null = null, openRuns: ReadonlySet<string> = new Set()): PlanStripLayout {
  const currentId = currentPlanNode(plan)?.id ?? null
  const segments = planSegments(plan)
  const total = segments.reduce((sum, segment) => sum + segment.steps.length, 0)
  const short = total <= PLAN_STRIP_FOLD_THRESHOLD
  const stepItem = (step: PlanStep): PlanStripStepItem => ({
    kind: 'step', key: step.node.id, node: step.node, attached: step.attached,
    current: step.node.id === currentId,
  })
  let openGroup: PlanStripOpenGroup | null = null
  const row = segments.map((segment, index) => {
    const key = segment.group?.id ?? `ungrouped-${index}`
    const steps = segment.steps
    if (segment.group) {
      const classes = steps.map(step => planStepClass(step.node))
      const expanded = openGroupId === segment.group.id
      const chip: PlanStripGroupChip = {
        key: segment.group.id,
        status: groupStatus(steps),
        done: classes.filter(value => value === 'finished').length,
        total: steps.length,
        current: !expanded && steps.some(step => step.node.id === currentId),
        expanded,
        steps,
      }
      if (expanded) openGroup = { key: segment.group.id, group: segment.group, chip, items: steps.map(step => stepItem(step)) }
      return { key, group: segment.group, chip, expanded, items: [] }
    }
    if (short) return { key, group: null, chip: null, expanded: false, items: steps.map(step => stepItem(step)) }
    const items: PlanStripItem[] = []
    for (let at = 0; at < steps.length;) {
      const step = steps[at]
      const stepClass = planStepClass(step.node)
      if (stepClass === 'active' || step.node.id === currentId) {
        items.push(stepItem(step))
        at++
        continue
      }
      const runSteps: PlanStep[] = []
      while (at < steps.length) {
        const next = steps[at]
        if (planStepClass(next.node) !== stepClass || next.node.id === currentId) break
        runSteps.push(next)
        at++
      }
      if (runSteps.length < 2) {
        items.push(stepItem(runSteps[0]))
        continue
      }
      const state = stepClass === 'finished' ? 'done' : 'pending'
      const runKey = `run:${state}:${runSteps[0].node.id}`
      items.push({ kind: 'run', key: runKey, state, count: runSteps.length, steps: runSteps, open: openRuns.has(runKey) })
    }
    return { key, group: null, chip: null, expanded: false, items }
  })
  return { segments: row, openGroup }
}

const planUrl = (sessionId: string) => `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/plan`

/** The plan of a Session, or null when it has none (404). */
export async function fetchSessionPlan(sessionId: string, signal?: AbortSignal): Promise<SessionPlan | null> {
  const response = await fetch(planUrl(sessionId), { cache: 'no-store', signal })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`Plan read failed with HTTP ${response.status}`)
  const payload = await response.json()
  return parseSessionPlan(record(payload)?.plan)
}

/** One step with the Tasks attached to it, in creation order. */
export interface PlanNodeRead { node: PlanNode; tasks: PlanTask[] }

export async function fetchPlanNode(sessionId: string, nodeId: string, signal?: AbortSignal): Promise<PlanNodeRead | null> {
  const response = await fetch(`${planUrl(sessionId)}?node=${encodeURIComponent(nodeId)}`, { cache: 'no-store', signal })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`Plan step read failed with HTTP ${response.status}`)
  const payload = record(await response.json())
  const node = parsePlanNode(payload?.node)
  if (!node) return null
  const tasks = Array.isArray(payload?.tasks) ? payload.tasks.map(parsePlanTask).filter((task): task is PlanTask => task !== null) : []
  return { node, tasks }
}

/** How long a Session known to have no plan waits between reads while it keeps changing. */
export const PLAN_MISSING_RECHECK_MS = 30_000
/** A list-stream (re)connect this soon after a read doesn't read again. */
export const PLAN_REOPEN_MERGE_MS = 2_000

/**
 * When to read a Session's plan again. With a plan, every change of the Session reads it. Once
 * a read found none, its changes read at most once per `PLAN_MISSING_RECHECK_MS`, and at once
 * when a turn ends (busy to idle), since the Session writes its plan during its turns. Each
 * method returns the delay before the read, or null for none.
 */
export class PlanReadGate {
  private missing = false
  private lastRead = Number.NEGATIVE_INFINITY
  private busy: boolean | undefined
  constructor(private readonly now: () => number = Date.now) {}
  /** A read starts. */
  started(): void { this.lastRead = this.now() }
  /** A read finished: whether the Session has a plan. */
  settled(found: boolean): void { this.missing = !found }
  /** The list stream (re)connected. */
  opened(): number | null { return this.now() - this.lastRead < PLAN_REOPEN_MERGE_MS ? null : 0 }
  /** The Session changed; `busy` is its row's flag when the notice carries it. */
  changed(busy?: boolean): number | null {
    const turnEnded = this.busy === true && busy === false
    if (busy !== undefined) this.busy = busy
    if (!this.missing || turnEnded) return 0
    return Math.max(0, this.lastRead + PLAN_MISSING_RECHECK_MS - this.now())
  }
}
