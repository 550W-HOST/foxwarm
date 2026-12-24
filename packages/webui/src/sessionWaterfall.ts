import { liveSequenceEvents, orderSequenceColumns, sequenceEventKey, type SequenceColumnState, type SequenceData, type SequenceEvent } from './sessionSequence'

/** One bar: a model call, a tool call, a ToolScript subcall of one, or a wait for a tool call's approval. */
export interface WaterfallCall {
  key: string
  sessionId: string
  kind: 'llm' | 'tool' | 'approval'
  start: number
  end: number
  /** Message to open. */
  seq?: number
  name?: string
  label?: string
  detail?: string
  modelId?: string
  /** Sum of the recorded token counts, and whether all of them were recorded. */
  tokens?: number
  tokensComplete?: boolean
  cachedTokens?: number
  cost?: number
  failed: boolean
  canceled: boolean
  error?: string
  live: boolean
  subs: WaterfallCall[]
}

/** Whether a call did work. A wait for approval has its own bar and is no part of any count, sum or running time. */
export const isWork = (call: WaterfallCall) => call.kind !== 'approval'

export interface WaterfallSession {
  id: string
  label: string
  agent?: string
  state: SequenceColumnState
  /** When the Session began, which fixes its place among its parent's calls. */
  createdAt?: number
  parentId?: string
  children: string[]
  calls: WaterfallCall[]
}

export interface WaterfallModel {
  sessions: Map<string, WaterfallSession>
  roots: string[]
}

const failedStatus = (status?: string) => status === 'error' || status === 'failed'

/** The wait for a call's approval, before the call's own time. */
const toApproval = (event: SequenceEvent, start: number, end: number, live: boolean): WaterfallCall => ({
  key: `approval|${event.sessionId}|${live ? 'live' : sequenceEventKey(event)}`, sessionId: event.sessionId, seq: event.callSeq ?? event.seq, kind: 'approval',
  start, end, name: event.name, label: event.label || event.name, detail: event.preview, failed: false, canceled: false, live, subs: [],
})

function toCall(event: SequenceEvent): WaterfallCall {
  const key = event.live ? `live|${event.sessionId}|${event.kind}|${event.start}` : sequenceEventKey(event)
  const usage = event.usage
  const counts = [usage?.cachedTokens, usage?.inputTokens, usage?.outputTokens]
  const recorded = counts.filter(count => count !== undefined)
  const base = { sessionId: event.sessionId, seq: event.callSeq ?? event.seq }
  return {
    ...base,
    key,
    kind: event.kind,
    start: event.start,
    end: Math.max(event.start, event.end),
    name: event.name,
    label: event.label || event.name,
    detail: event.preview,
    modelId: event.modelId,
    tokens: recorded.length ? recorded.reduce((sum, count) => sum + count, 0) : undefined,
    tokensComplete: recorded.length === counts.length,
    cachedTokens: usage?.cachedTokens,
    cost: usage?.cost,
    failed: failedStatus(event.status),
    canceled: event.status === 'canceled',
    error: event.error,
    live: !!event.live,
    subs: (event.subCalls || []).map(sub => ({
      ...base, key: `${key}|${sub.n}`, kind: 'tool', start: sub.start, end: Math.max(sub.start, sub.end), name: sub.name, label: sub.name,
      failed: failedStatus(sub.status), canceled: sub.status === 'canceled', live: false, subs: [],
    })),
  }
}

/** Sessions with their calls in time order, nested by the parent relation; `only` limits them. */
export function buildWaterfallModel(data: SequenceData, now: number, only?: Set<string> | null): WaterfallModel {
  const parents = new Map(data.sessions.map(session => [session.id, session.parentSessionId]))
  const created = new Map(data.sessions.map(session => [session.id, session.createdAt ?? session.startedAt]))
  const sessions = new Map<string, WaterfallSession>()
  for (const column of orderSequenceColumns(data)) {
    if (only && !only.has(column.id)) continue
    sessions.set(column.id, { id: column.id, label: column.label, agent: column.agent, state: column.state, createdAt: created.get(column.id), children: [], calls: [] })
  }
  for (const event of [...data.events, ...liveSequenceEvents(data.sessions, now)]) {
    // The event that completes the request stands for all of it.
    if (event.partial) continue
    const calls = sessions.get(event.sessionId)?.calls
    if (event.awaitingApproval) { calls?.push(toApproval(event, event.start, event.end, true)); continue }
    if (event.approval) calls?.push(toApproval(event, event.approval.start, event.approval.end, false))
    calls?.push(toCall(event))
  }
  const roots: string[] = []
  for (const session of sessions.values()) {
    session.calls.sort((a, b) => a.start - b.start || (a.seq ?? 0) - (b.seq ?? 0))
    // A Session whose parent isn't shown hangs from its nearest shown ancestor.
    let parent = parents.get(session.id)
    const seen = new Set([session.id])
    while (parent && !sessions.has(parent) && !seen.has(parent)) { seen.add(parent); parent = parents.get(parent) }
    if (parent && parent !== session.id && sessions.has(parent) && !seen.has(parent)) { session.parentId = parent; sessions.get(parent)!.children.push(session.id) }
    else roots.push(session.id)
  }
  return { sessions, roots }
}

/** Width of a folded idle stretch, and the shortest idle stretch (in pixels at scale) that folds. */
export const WATERFALL_FOLD_PX = 64
const FOLD_MIN_PX = 110

export interface TimeSegment { from: number; to: number; x: number; width: number; idle: boolean }

export interface TimeScale {
  segments: TimeSegment[]
  width: number
  pxPerMs: number
  x: (time: number) => number
  time: (x: number) => number
}

function segmentAt<T>(segments: T[], before: (segment: T) => boolean): T {
  let low = 0
  let high = segments.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (before(segments[middle])) low = middle
    else high = middle - 1
  }
  return segments[low]
}

/**
 * A proportional time axis from `from` to `to` on which stretches where nothing ran, once they
 * would take more than a sliver of the screen, are folded to a fixed width. A wait for approval
 * runs nothing, so a long one folds too.
 */
export function buildTimeScale(model: WaterfallModel, from: number, to: number, pxPerMs: number): TimeScale {
  const spans: Array<[number, number]> = []
  for (const session of model.sessions.values()) for (const call of session.calls) if (isWork(call) && call.end > from && call.start < to) spans.push([Math.max(from, call.start), Math.min(to, call.end)])
  spans.sort((a, b) => a[0] - b[0])
  const segments: TimeSegment[] = []
  let x = 0
  const add = (start: number, end: number, idle: boolean) => {
    if (end <= start) return
    const width = idle ? WATERFALL_FOLD_PX : (end - start) * pxPerMs
    segments.push({ from: start, to: end, x, width, idle })
    x += width
  }
  // A little air stays on both sides of a fold, so bars don't touch it.
  const air = 8 / pxPerMs
  let active = from
  let reached = from
  const gap = (until: number) => {
    if ((until - reached) * pxPerMs < FOLD_MIN_PX) return
    const foldFrom = reached > from ? reached + air : from
    const foldTo = until < to ? until - air : until
    add(active, foldFrom, false)
    add(foldFrom, foldTo, true)
    active = foldTo
  }
  for (const [start, end] of spans) {
    if (start > reached) gap(start)
    reached = Math.max(reached, end)
  }
  gap(to)
  add(active, to, false)
  if (!segments.length) segments.push({ from, to: from + 1, x: 0, width: 1, idle: false })
  return {
    segments,
    width: x,
    pxPerMs,
    x: time => {
      const segment = segmentAt(segments, item => item.from <= time)
      return segment.x + Math.min(1, Math.max(0, (time - segment.from) / (segment.to - segment.from))) * segment.width
    },
    time: position => {
      const segment = segmentAt(segments, item => item.x <= position)
      return segment.from + Math.min(1, Math.max(0, (position - segment.x) / segment.width)) * (segment.to - segment.from)
    },
  }
}

/** Idle time that ends a stretch of work. */
const STRETCH_BREAK_MS = 15 * 60_000

/** Start of the latest stretch of work: going back from the newest call, up to the first long idle time. */
export function latestStretchStart(model: WaterfallModel): number | null {
  const calls = [...model.sessions.values()].flatMap(session => session.calls.filter(isWork)).sort((a, b) => a.start - b.start)
  let start: number | null = null
  let reached = -Infinity
  for (const call of calls) {
    if (start === null || call.start - reached >= STRETCH_BREAK_MS) start = call.start
    reached = Math.max(reached, call.end)
  }
  return start
}

/** The smallest of the spans (ascending) that shows the latest stretch of work in `width` pixels, idle time folded; else the largest. */
export function fittingSpan(model: WaterfallModel, now: number, width: number, spans: readonly number[]): number | null {
  const start = latestStretchStart(model)
  if (start === null) return null
  return spans.find(span => buildTimeScale(model, start, Math.max(start + 1, now), width / span).width <= width) ?? spans.at(-1)!
}

const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400, 21_600, 43_200, 86_400].map(seconds => seconds * 1000)

/** Clock-aligned ticks between two positions, at least `minPx` apart and clear of folds. */
export function timeTicks(scale: TimeScale, left: number, right: number, minPx: number): { step: number; ticks: Array<{ time: number; x: number }> } {
  const step = TICK_STEPS.find(value => value * scale.pxPerMs >= minPx) ?? TICK_STEPS.at(-1)!
  const offset = -new Date(scale.time(left)).getTimezoneOffset() * 60_000
  const ticks: Array<{ time: number; x: number }> = []
  for (const segment of scale.segments) {
    if (segment.idle || segment.x > right || segment.x + segment.width < left) continue
    const start = Math.max(segment.from, scale.time(left - minPx))
    const end = Math.min(segment.to, scale.time(right))
    for (let time = Math.ceil((start + offset) / step) * step - offset; time <= end; time += step) ticks.push({ time, x: scale.x(time) })
  }
  return { step, ticks }
}

/** Calls drawn narrower than this share one row with their neighbours when this many follow each other. */
const NARROW_PX = 10
const GROUP_MIN = 4

export type WaterfallItem =
  | { type: 'call'; key: string; call: WaterfallCall }
  | { type: 'group'; key: string; calls: WaterfallCall[] }

/**
 * A Session's calls as rows. Runs of calls too short to read at this scale become one row that
 * still draws each of them; failures, running calls, approval waits and longer ones keep their own row. Depends
 * only on the scale, so scrolling never regroups.
 */
export function waterfallItems(calls: WaterfallCall[], scale: TimeScale): WaterfallItem[] {
  const items: WaterfallItem[] = []
  let run: WaterfallCall[] = []
  const flush = () => {
    if (run.length >= GROUP_MIN) items.push({ type: 'group', key: `group|${run[0].key}`, calls: run })
    else for (const call of run) items.push({ type: 'call', key: call.key, call })
    run = []
  }
  for (const call of calls) {
    if (call.live || call.failed || !isWork(call) || (call.end - call.start) * scale.pxPerMs >= NARROW_PX) {
      flush()
      items.push({ type: 'call', key: call.key, call })
      continue
    }
    const previous = run.at(-1)
    if (previous && scale.x(call.start) - scale.x(previous.end) >= WATERFALL_FOLD_PX) flush()
    run.push(call)
  }
  flush()
  return items
}

export interface WaterfallTotals {
  modelCalls: number
  toolCalls: number
  failed: number
  running: number
  tokens: number
  cachedTokens: number
  /** Finished model calls that add to a sum, and those that leave it incomplete. */
  withTokens: number
  withoutTokens: number
  cost: number
  withCost: number
  withoutCost: number
}

export function waterfallTotals(calls: Iterable<WaterfallCall>): WaterfallTotals {
  const totals: WaterfallTotals = { modelCalls: 0, toolCalls: 0, failed: 0, running: 0, tokens: 0, cachedTokens: 0, withTokens: 0, withoutTokens: 0, cost: 0, withCost: 0, withoutCost: 0 }
  for (const call of calls) {
    if (!isWork(call)) continue
    if (call.failed) totals.failed++
    if (call.live) totals.running++
    if (call.kind === 'tool') { totals.toolCalls++; continue }
    totals.modelCalls++
    if (call.live) continue
    if (!call.tokensComplete) totals.withoutTokens++
    // A lone zero says nothing about the counts that are missing.
    if (call.tokensComplete || call.tokens) { totals.withTokens++; totals.tokens += call.tokens ?? 0; totals.cachedTokens += call.cachedTokens ?? 0 }
    if (call.cost === undefined) totals.withoutCost++
    else { totals.withCost++; totals.cost += call.cost }
  }
  return totals
}

/** Merged time during which at least one of the calls worked, between two times. */
export function busyIntervals(calls: Iterable<WaterfallCall>, from: number, to: number): Array<[number, number]> {
  const spans = [...calls].filter(call => isWork(call) && call.end >= from && call.start <= to).map(call => [Math.max(from, call.start), Math.min(to, call.end)] as [number, number]).sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const [start, end] of spans) {
    const last = merged.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

export const intervalsMs = (intervals: Array<[number, number]>) => intervals.reduce((sum, [start, end]) => sum + end - start, 0)

export type WaterfallRow = { key: string; depth: number; sessionId: string } & (
  | { type: 'session'; session: WaterfallSession; expanded: boolean; expandable: boolean; calls: WaterfallCall[]; sessionCount: number }
  | { type: 'call'; call: WaterfallCall; expanded: boolean }
  | { type: 'group'; calls: WaterfallCall[]; expanded: boolean }
)

export interface WaterfallWindow {
  scale: TimeScale
  left: number
  right: number
  /** How far outside the window a row that is already shown stays. */
  keep: number
}

/**
 * Rows for one time window: Sessions with activity in it and those calls, plus the ancestors that
 * place them. A row joins when its bar enters the window and leaves only once it is `keep` pixels
 * outside, so rows don't flicker at the edge.
 */
export function waterfallRows(model: WaterfallModel, items: Map<string, WaterfallItem[]>, view: WaterfallWindow, shown: ReadonlySet<string>, collapsed: ReadonlySet<string>, opened: ReadonlySet<string>): WaterfallRow[] {
  const near = (key: string, start: number, end: number) => {
    const margin = shown.has(key) ? view.keep : 0
    return view.scale.x(end) >= view.left - margin && view.scale.x(start) <= view.right + margin
  }
  const visit = (id: string, depth: number): { start: number; rows: WaterfallRow[]; calls: WaterfallCall[]; count: number } | null => {
    const session = model.sessions.get(id)!
    const visible = (items.get(id) || []).flatMap((item): Array<{ item: WaterfallItem; calls: WaterfallCall[] }> => {
      const calls = item.type === 'call' ? [item.call] : item.calls
      return near(item.key, calls[0].start, item.type === 'call' ? item.call.end : Math.max(...calls.map(call => call.end))) ? [{ item, calls }] : []
    })
    const children = session.children.map(child => visit(child, depth + 1)).filter(child => child !== null)
    if (!visible.length && !children.length) return null
    const expanded = !collapsed.has(id)
    const own = visible.flatMap(entry => entry.calls)
    const count = 1 + children.reduce((sum, child) => sum + child.count, 0)
    const all = [...own, ...children.flatMap(child => child.calls)]
    const rows: WaterfallRow[] = [{ type: 'session', key: `session|${id}`, depth, sessionId: id, session, expanded, expandable: true, calls: expanded ? own : all, sessionCount: count }]
    if (expanded) {
      const blocks = visible.map(({ item, calls }) => {
        const block: WaterfallRow[] = []
        const pushCall = (call: WaterfallCall, level: number) => {
          const open = call.subs.length > 0 && opened.has(call.key)
          block.push({ type: 'call', key: call.key, depth: level, sessionId: id, call, expanded: open })
          if (open) for (const sub of call.subs) if (near(sub.key, sub.start, sub.end)) block.push({ type: 'call', key: sub.key, depth: level + 1, sessionId: id, call: sub, expanded: false })
        }
        if (item.type === 'call') pushCall(item.call, depth + 1)
        else {
          const open = calls.some(call => opened.has(`group|${call.key}`))
          block.push({ type: 'group', key: item.key, depth: depth + 1, sessionId: id, calls, expanded: open })
          if (open) for (const call of calls) if (near(call.key, call.start, call.end)) pushCall(call, depth + 2)
        }
        return { start: calls[0].start, rows: block }
      })
      // Child Sessions sit where they began, after the call that created them.
      for (const block of [...blocks, ...children].sort((a, b) => a.start - b.start)) rows.push(...block.rows)
    }
    const start = session.createdAt ?? session.calls[0]?.start ?? Math.min(...children.map(child => child.start))
    return { start, rows, calls: all, count }
  }
  return model.roots.map(root => visit(root, 0)).filter(root => root !== null).flatMap(root => root.rows)
}
