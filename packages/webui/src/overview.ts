// System › Overview client state: applies the Main-owned `overview` feed (snapshot, deltas, gap)
// and derives what the Flow view draws. Pure data; no DOM and no translations. The view turns the
// descriptors here into text and the flow engine (overviewFlow.ts) into moving packets. Wires stay
// inside the Main server; outside targets are related to rows by text and linked highlighting
// (`overviewRelations`) and pulse when work reaches them (`overviewPulses`).

export type OverviewTool = { source: string; name: string; node?: string | null; server?: string | null }
export type OverviewRule = { layer?: string | null; id?: string | null }
export type OverviewRow = {
  id: string
  agent: string
  active: boolean
  name?: string
  parent?: string
  model?: string
  node?: string
  state?: string
  /** The turn is held for a tool approval; a background script's approval doesn't hold it. */
  awaitingApproval?: boolean
  hasOpenQuestion?: boolean
  since?: number
  queue?: number
  compacting?: boolean
  execs?: number
  /** Running background commands by the Node they run on (not necessarily `node`). */
  execNodes?: Record<string, number>
  tool?: OverviewTool & { approval?: string }
  requestModel?: string
  /** An explicit wait's stated reason, one bounded line of model text. */
  waitReason?: string
}
export type OverviewModelFlight = {
  id: number
  sessionId: string
  purpose?: string
  route: string
  virtual?: string
  model: string
  provider: string
  attempt: number
  startedAt: number
  firstAt?: number
}
export type OverviewToolFlight = { id: number; sessionId: string; tool: OverviewTool; startedAt: number; approved?: boolean; script?: boolean }
/** The fields of an Activity item (activity.ts) that the latest list shows. */
export type OverviewPastCall = { sessionId: string | null; currentSessionId?: string | null; deleted?: boolean; tool: string; source: string | null; server: string | null; node: string | null; startedAt: number; durationMs: number | null; outcome: string; rules: Array<{ layer: string; id: string; effect: string }> | null }
export type OverviewAsk = { approvalId: string; sessionId: string; tool: OverviewTool; rule?: OverviewRule; startedAt: number }
export type OverviewRecent =
  | (OverviewModelFlight & { kind: 'model'; outcome: string; status?: string; errorKind?: string; retry?: boolean; cooldown?: boolean; endedAt: number })
  | (OverviewToolFlight & { kind: 'tool'; ok: boolean; endedAt: number })
  | (OverviewAsk & { kind: 'ask'; status: string; endedAt: number })
  | { kind: 'deny'; sessionId: string; tool: OverviewTool; rule?: OverviewRule; at: number }
export type OverviewRoute = { key: string; provider: string; type?: string; targets?: string[] }
export type OverviewTopology = {
  sessions?: { total?: number }
  agents?: Array<{ agent: string; sessions: number }>
  models?: { default?: string; routes?: OverviewRoute[]; providers?: Array<{ key: string; type?: string }> }
  rules?: { available?: boolean; defaultAction?: string; rules?: number; agentLayers?: number }
  nodes?: Array<{ id: string; name?: string; kind?: string; online?: boolean }>
  mcp?: Array<{ name: string; enabled?: boolean; transport?: string; status?: string; toolCount?: number }>
  inputs?: {
    channels?: Array<{ id: string; type?: string; running?: boolean; enabled?: boolean; error?: boolean }>
    webhooks?: Array<{ id: string; session?: string }>
    mcpClients?: number
    timers?: number
  }
}
export type OverviewCounters = {
  windowMinutes?: number
  modelRequests?: number
  providerErrors?: number
  toolCalls?: number
  asked?: number
  denied?: number
  inputs?: number
  messages?: number
}
export type OverviewCooldown = { route: string; target: string; until: number }

/** A change worth animating, in the order the feed reported it. */
export type OverviewEvent =
  | { kind: 'model-start'; flight: OverviewModelFlight; short: boolean }
  | { kind: 'model-first'; flight: OverviewModelFlight }
  | { kind: 'model-end'; flight: OverviewModelFlight; outcome: string; status?: string; retry?: boolean; short: boolean }
  | { kind: 'tool-start'; flight: OverviewToolFlight; short: boolean }
  | { kind: 'tool-end'; flight: OverviewToolFlight; ok: boolean; short: boolean }
  | { kind: 'deny'; sessionId: string; tool: OverviewTool; rule?: OverviewRule }
  | { kind: 'ask-start'; ask: OverviewAsk }
  | { kind: 'ask-end'; ask: OverviewAsk; status: string }
  | { kind: 'input'; sessionId: string; source: string; ref?: string }
  | { kind: 'message'; sessionId: string; from: string; taskId?: string; taskEvent?: string }

export type AnchorSide = 'l' | 'r' | 't' | 'b'
/** The first of `keys` present on the stage anchors the end; later keys are fallbacks for folded rows. */
export type AnchorRef = { keys: string[]; side: AnchorSide; frac?: number }
export type WireTone = 'model' | 'tool' | 'ask' | 'err' | 'input' | 'msg'
export type WireState = 'lit' | 'flow' | 'linger'
export type WireSpec = { id: string; from: AnchorRef; to: AnchorRef; tone?: WireTone; state: WireState; arc?: number }

/** The most finished flows kept; enough to fill the latest list on a 1440 px high screen. The feed's snapshot carries as many. */
export const RECENT_LIMIT = 40
/** A wire whose flow just finished stays faintly lit this long. */
export const LINGER_MS = 2400
/** A Session that just went idle keeps its row this long, and a target whose work ended its card. */
export const ROW_LINGER_MS = 12000
/** A denial, input or message marks the Session row this long. */
const FLASH_MS = 6000
const INPUT_FLASH_MS = 2500
export const AGENT_ROW_LIMIT = 5
export const TOTAL_ROW_LIMIT = 30
export const ROUTE_LIMIT = 8
/** At most this many cards per target group; more targets with work are counted on the idle line. */
export const PROVIDER_LIMIT = 6
export const NODE_LIMIT = 8
export const MCP_LIMIT = 6
/** The idle line names this many targets, then counts the rest. */
export const IDLE_NAMES = 4

type Flash = { kind: 'denied' | 'input' | 'message'; until: number; tool?: OverviewTool; source?: string; ref?: string; from?: string; taskEvent?: string }
type Linger = WireSpec & { until: number }

const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const array = <T,>(value: unknown): T[] => Array.isArray(value) ? value as T[] : []

export function agentOf(sessionId: string): string {
  const slash = sessionId.indexOf('/')
  return slash > 0 ? sessionId.slice(0, slash) : 'main'
}

/** The part of a Session ID after its Agent, as rows show it. */
export function shortSessionId(sessionId: string, agent = agentOf(sessionId)): string {
  return sessionId.startsWith(agent + '/') ? sessionId.slice(agent.length + 1) : sessionId
}

function readTool(value: any): OverviewTool {
  return { source: text(value?.source) || 'builtin', name: text(value?.name) || '?', node: text(value?.node) ?? null, server: text(value?.server) ?? null }
}

function readRule(value: any): OverviewRule | undefined {
  if (!value || typeof value !== 'object') return undefined
  return { layer: text(value.layer) ?? null, id: text(value.id) ?? null }
}

function readModel(value: any): OverviewModelFlight | null {
  const id = number(value?.id), sessionId = text(value?.sessionId)
  if (id === undefined || sessionId === undefined) return null
  return {
    id, sessionId,
    purpose: text(value.purpose),
    route: text(value.route) || text(value.model) || '?',
    virtual: text(value.virtual),
    model: text(value.model) || '?',
    provider: text(value.provider) || '?',
    attempt: number(value.attempt) || 1,
    startedAt: number(value.startedAt) ?? number(value.at) ?? 0,
    firstAt: number(value.firstAt),
  }
}

function readToolFlight(value: any): OverviewToolFlight | null {
  const id = number(value?.id), sessionId = text(value?.sessionId)
  if (id === undefined || sessionId === undefined) return null
  return { id, sessionId, tool: readTool(value.tool), startedAt: number(value.startedAt) ?? number(value.at) ?? 0, approved: value.approved === true || undefined, script: value.script === true || undefined }
}

function readAsk(value: any): OverviewAsk | null {
  const approvalId = text(value?.approvalId), sessionId = text(value?.sessionId)
  if (approvalId === undefined || sessionId === undefined) return null
  return { approvalId, sessionId, tool: readTool(value.tool), rule: readRule(value.rule), startedAt: number(value.startedAt) ?? number(value.at) ?? 0 }
}

function readRow(value: any): OverviewRow | null {
  const id = text(value?.id)
  if (!id) return null
  const tool = value.tool && typeof value.tool === 'object' ? { ...readTool(value.tool), approval: text(value.tool.approval) } : undefined
  return {
    id,
    agent: text(value.agent) || agentOf(id),
    active: value.active === true,
    name: text(value.name),
    parent: text(value.parent),
    model: text(value.model),
    node: text(value.node),
    state: text(value.state),
    awaitingApproval: value.awaitingApproval === true || undefined,
    hasOpenQuestion: value.hasOpenQuestion === true || undefined,
    since: number(value.since),
    queue: number(value.queue),
    compacting: value.compacting === true || undefined,
    execs: number(value.execs),
    execNodes: readCounts(value.execNodes),
    tool,
    requestModel: text(value.requestModel),
    waitReason: text(value.waitReason),
  }
}

function readCounts(value: any): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const counts = Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => !!entry[0] && typeof entry[1] === 'number' && entry[1] > 0))
  return Object.keys(counts).length ? counts : undefined
}

function readRecent(value: any): OverviewRecent | null {
  const kind = text(value?.kind)
  if (kind === 'model') {
    const flight = readModel(value)
    return flight && { ...flight, kind, outcome: text(value.outcome) || 'ok', status: text(value.status), errorKind: text(value.errorKind), retry: value.retry === true || undefined, cooldown: value.cooldown === true || undefined, endedAt: number(value.endedAt) ?? flight.startedAt }
  }
  if (kind === 'tool') {
    const flight = readToolFlight(value)
    return flight && { ...flight, kind, ok: value.ok !== false, endedAt: number(value.endedAt) ?? flight.startedAt }
  }
  if (kind === 'ask') {
    const ask = readAsk(value)
    return ask && { ...ask, kind, status: text(value.status) || 'cancelled', endedAt: number(value.endedAt) ?? ask.startedAt }
  }
  if (kind === 'deny') {
    const sessionId = text(value.sessionId)
    return sessionId ? { kind, sessionId, tool: readTool(value.tool), rule: readRule(value.rule), at: number(value.at) ?? 0 } : null
  }
  return null
}

/**
 * Whether the feed and the Activity index recorded the same call. They share no ID. Both note the
 * end of a call right after it, while Activity's start includes the call's preparation.
 */
function sameCall(a: OverviewRecent, b: OverviewRecent): boolean {
  return a.kind !== 'model' && b.kind !== 'model' && a.kind === b.kind && a.sessionId === b.sessionId && a.tool.source === b.tool.source && a.tool.name === b.tool.name
    && a.tool.server === b.tool.server && Math.abs(recentAt(a) - recentAt(b)) < 250
}

function readPastCall(call: OverviewPastCall): OverviewRecent | null {
  const sessionId = call.currentSessionId || call.sessionId
  if (!sessionId || call.deleted) return null
  const tool = readTool({ source: call.source, name: call.tool, node: call.node, server: call.server })
  const startedAt = call.startedAt, endedAt = startedAt + (call.durationMs || 0)
  const rule = call.rules?.find(item => item.effect === (call.outcome === 'denied' ? 'deny' : 'ask'))
  switch (call.outcome) {
    case 'ok': case 'error': return { kind: 'tool', id: 0, sessionId, tool, startedAt, endedAt, ok: call.outcome === 'ok' }
    case 'denied': return { kind: 'deny', sessionId, tool, rule, at: endedAt }
    case 'approval-rejected': case 'approval-expired': return { kind: 'ask', approvalId: '', sessionId, tool, rule, startedAt, endedAt, status: call.outcome.slice('approval-'.length) }
    default: return null
  }
}

export function recentAt(item: OverviewRecent): number {
  return item.kind === 'deny' ? item.at : item.endedAt
}

/** The key of a tool's target: a Node, an MCP server or Main's built-in tools. */
export function toolTargetKey(tool: OverviewTool): string {
  if (tool.source === 'mcp') return 'mcp:' + (tool.server || '')
  if (tool.source === 'node') return 'node:' + (tool.node || 'master')
  return 'builtin'
}

/** Where a tool ran, as a short target name: the Node, the MCP server or nothing for built-ins. */
export function toolTargetName(tool: OverviewTool): string | null {
  if (tool.source === 'mcp') return tool.server || null
  if (tool.source === 'node') return tool.node || 'master'
  return null
}

export function sessionAnchor(sessionId: string, agent = agentOf(sessionId)): string[] {
  return ['s:' + sessionId, 'a:' + agent, 'quiet', 'sessions']
}

export function routeAnchor(route: string): string[] { return ['mk:' + route, 'mk:more', 'models'] }

/** The input card an input arrives through; MCP server notifications have none (they come from an outside target). */
export function inputAnchor(source: string, ref?: string): AnchorRef | null {
  if (source === 'mcp-server') return null
  const keys = source === 'webui' ? ['in:webui']
    : source === 'channel' ? ['in:channel:' + (ref || ''), 'in:webui']
      : source === 'webhook' ? ['in:webhooks']
        : source === 'timer' ? ['in:timers']
          : source === 'mcp' ? ['in:mcp']
            : ['in:channel:' + source, 'in:webui']
  return { keys: [...keys, 'inputs'], side: 'r' }
}

export const wireIds = {
  sessionModel: (sessionId: string, route: string) => `sm|${sessionId}|${route}`,
  sessionRules: (sessionId: string) => `sr|${sessionId}`,
  rulesBuiltin: () => 'rb',
  input: (source: string, ref: string | undefined, sessionId: string) => `in|${source}|${ref || ''}|${sessionId}`,
  message: (from: string, to: string) => `ss|${from}|${to}`,
}

function sessionModelWire(flight: Pick<OverviewModelFlight, 'sessionId' | 'route'>, state: WireState, tone: WireTone = 'model'): WireSpec {
  return { id: wireIds.sessionModel(flight.sessionId, flight.route), from: { keys: sessionAnchor(flight.sessionId), side: 'r' }, to: { keys: routeAnchor(flight.route), side: 'l', frac: 0.4 }, tone, state }
}
function sessionRulesWire(sessionId: string, state: WireState, tone: WireTone): WireSpec {
  return { id: wireIds.sessionRules(sessionId), from: { keys: sessionAnchor(sessionId), side: 'r' }, to: { keys: ['rules-in'], side: 'l' }, tone, state }
}
/** Built-in tools sit under the Rules hub inside the Main server; Nodes and MCP servers get no wire. */
function rulesBuiltinWire(state: WireState, tone: WireTone = 'tool'): WireSpec {
  return { id: wireIds.rulesBuiltin(), from: { keys: ['rules'], side: 'b' }, to: { keys: ['builtin'], side: 't' }, tone, state }
}
function inputWire(source: string, ref: string | undefined, sessionId: string, state: WireState): WireSpec | null {
  const from = inputAnchor(source, ref)
  return from && { id: wireIds.input(source, ref, sessionId), from, to: { keys: sessionAnchor(sessionId), side: 'l' }, tone: 'input', state }
}
function messageWire(from: string, to: string, state: WireState): WireSpec {
  return { id: wireIds.message(from, to), from: { keys: sessionAnchor(from), side: 'l', frac: 0.7 }, to: { keys: sessionAnchor(to), side: 'l', frac: 0.3 }, tone: 'msg', state, arc: -36 }
}

/**
 * Overview state for one subscription. `apply` takes each feed frame and returns the events to
 * animate; a snapshot replaces everything and animates nothing.
 */
export class OverviewStore {
  topology: OverviewTopology = {}
  rows = new Map<string, OverviewRow>()
  models = new Map<number, OverviewModelFlight>()
  tools = new Map<number, OverviewToolFlight>()
  asks = new Map<string, OverviewAsk>()
  recent: OverviewRecent[] = []
  /** Tool calls that finished before the feed's own list begins, from the Activity index. */
  past: OverviewRecent[] = []
  cooldowns: OverviewCooldown[] = []
  counters: OverviewCounters = {}
  /** Client time minus feed time at the last frame. */
  skew = 0
  ready = false
  private lingerRows = new Map<string, { row: OverviewRow; until: number }>()
  private flashes = new Map<string, Flash>()
  private lingers = new Map<string, Linger>()
  private seenRoutes = new Map<string, number>()
  // Each provider's latest error (status when the provider gave one) at client time.
  private providerErrors = new Map<string, { status?: string; at: number }>()
  // Targets (`api:`, `node:`, `mcp:` keys) whose work just ended, until their card leaves.
  private targetLingers = new Map<string, number>()
  // Targets that have a card, in the order they got it.
  private promoted = new Map<string, number>()
  private promotions = 0

  reset(): void {
    this.topology = {}; this.rows.clear(); this.models.clear(); this.tools.clear(); this.asks.clear()
    this.recent = []; this.past = []; this.cooldowns = []; this.counters = {}; this.ready = false
    this.lingerRows.clear(); this.flashes.clear(); this.lingers.clear(); this.seenRoutes.clear(); this.providerErrors.clear()
    this.targetLingers.clear(); this.promoted.clear()
  }

  apply(frame: any, now: number): OverviewEvent[] {
    // Expired entries go with every frame too: under steady traffic the view's own timer, which
    // also prunes, keeps being rescheduled before it fires.
    this.prune(now)
    if (typeof frame?.at === 'number') this.skew = now - frame.at
    if (frame?.type === 'overview-snapshot') { this.snapshot(frame, now); return [] }
    if (frame?.type === 'overview-delta') return this.delta(frame, now)
    // A gap is always followed by a snapshot; until then the view keeps what it has.
    return []
  }

  /** Feed time now, for durations of flights the feed timed. */
  feedNow(now: number): number { return now - this.skew }

  private snapshot(frame: any, now: number): void {
    // A resynchronizing snapshot keeps the order of the cards and their lingers, and work that
    // ended across the gap lingers like work that ended in a delta.
    // (reset clears these maps in place, so they are set aside first.)
    const before = this.ready ? this.workTargets() : new Set<string>()
    const keepPast = this.past, keepSeen = this.seenRoutes, keepPromoted = this.promoted, keepLingers = this.targetLingers
    this.seenRoutes = new Map(); this.promoted = new Map(); this.targetLingers = new Map()
    this.reset()
    this.past = keepPast; this.seenRoutes = keepSeen; this.promoted = keepPromoted; this.targetLingers = keepLingers
    this.topology = frame.topology && typeof frame.topology === 'object' ? frame.topology : {}
    for (const value of array(frame.sessions)) { const row = readRow(value); if (row?.active) this.rows.set(row.id, row) }
    for (const value of array(frame.inFlight?.models)) { const flight = readModel(value); if (flight) { this.models.set(flight.id, flight); this.seenRoutes.set(flight.route, now) } }
    for (const value of array(frame.inFlight?.tools)) { const flight = readToolFlight(value); if (flight) this.tools.set(flight.id, flight) }
    for (const value of array(frame.inFlight?.asks)) { const ask = readAsk(value); if (ask) this.asks.set(ask.approvalId, ask) }
    this.recent = array(frame.recent).map(readRecent).filter((item): item is OverviewRecent => !!item).slice(0, RECENT_LIMIT)
    for (const item of this.recent) if (item.kind === 'model') {
      this.seenRoutes.set(item.route, now)
      if (item.outcome === 'error') this.noteProviderError(item.provider, item.status, item.endedAt + this.skew)
    }
    this.cooldowns = this.readCooldowns(frame.cooldowns)
    this.counters = frame.counters && typeof frame.counters === 'object' ? frame.counters : {}
    this.ready = true
    const models = [...this.models.values()].sort((a, b) => a.startedAt - b.startedAt)
    const tools = [...this.tools.values()].sort((a, b) => a.startedAt - b.startedAt)
    for (const flight of models) this.promote('api:' + flight.provider)
    for (const flight of tools) this.promote(toolTargetKey(flight.tool))
    for (const row of this.rows.values()) for (const node of Object.keys(row.execNodes || {})) this.promote('node:' + node)
    this.lingerLost(before, now)
  }

  /** Targets with work in flight now: calls, and background commands by their Node. */
  private workTargets(): Set<string> {
    const keys = new Set<string>()
    for (const flight of this.models.values()) keys.add('api:' + flight.provider)
    for (const flight of this.tools.values()) { const key = toolTargetKey(flight.tool); if (key !== 'builtin') keys.add(key) }
    for (const row of this.rows.values()) for (const node of Object.keys(row.execNodes || {})) keys.add('node:' + node)
    return keys
  }

  // A target whose in-flight work just ended keeps its card for the Session rows' linger.
  private lingerLost(before: Set<string>, now: number): void {
    const after = this.workTargets()
    for (const key of before) if (!after.has(key)) this.targetLingers.set(key, now + ROW_LINGER_MS)
  }

  // Gives a target its card place when its work starts, so cards follow the order of events.
  private promote(key: string): void {
    if (key !== 'builtin' && !this.promoted.has(key)) this.promoted.set(key, ++this.promotions)
  }

  private readCooldowns(value: unknown): OverviewCooldown[] {
    return array<any>(value).filter(item => text(item?.route) && text(item?.target) && number(item?.until)).map(item => ({ route: item.route, target: item.target, until: item.until }))
  }

  private delta(frame: any, now: number): OverviewEvent[] {
    if (frame.topology && typeof frame.topology === 'object') this.topology = frame.topology
    if (Array.isArray(frame.cooldowns)) this.cooldowns = this.readCooldowns(frame.cooldowns)
    if (frame.counters && typeof frame.counters === 'object') this.counters = frame.counters
    const raw = array<any>(frame.events)
    // A flight that starts and ends within one delta is short: it lights its wires, nothing flies.
    const ended = new Set<string>()
    for (const value of raw) if (value?.phase === 'end' && (value.kind === 'model' || value.kind === 'tool')) ended.add(value.kind + ':' + value.id)
    const started = new Set<string>()
    const events: OverviewEvent[] = []
    // Targets with work at any point in this delta, including calls that start and end in it.
    const touched = this.workTargets()
    const begin = (key: string) => { if (key !== 'builtin') { touched.add(key); this.promote(key) } }
    for (const value of raw) {
      const kind = value?.kind, phase = value?.phase
      if (kind === 'model' && phase === 'start') {
        const flight = readModel(value); if (!flight) continue
        this.models.set(flight.id, flight); this.seenRoutes.set(flight.route, now); started.add('model:' + flight.id)
        begin('api:' + flight.provider)
        events.push({ kind: 'model-start', flight, short: ended.has('model:' + flight.id) })
      } else if (kind === 'model' && phase === 'first') {
        const flight = this.models.get(value.id); if (!flight) continue
        flight.firstAt = number(value.at) ?? this.feedNow(now)
        events.push({ kind: 'model-first', flight })
      } else if (kind === 'model' && phase === 'end') {
        const flight = this.models.get(value.id); if (!flight) continue
        this.models.delete(flight.id)
        const outcome = text(value.outcome) || 'ok', status = text(value.status)
        const endedAt = number(value.at) ?? this.feedNow(now)
        this.remember({ ...flight, kind: 'model', outcome, status, errorKind: text(value.errorKind), retry: value.retry === true || undefined, cooldown: value.cooldown === true || undefined, endedAt })
        const tone: WireTone = outcome === 'error' ? 'err' : 'model'
        this.linger(sessionModelWire(flight, 'linger', outcome === 'error' && value.retry === true ? 'model' : tone), now)
        if (outcome === 'error') this.noteProviderError(flight.provider, status, now)
        events.push({ kind: 'model-end', flight, outcome, status, retry: value.retry === true || undefined, short: started.has('model:' + flight.id) })
      } else if (kind === 'tool' && phase === 'start') {
        const flight = readToolFlight(value); if (!flight) continue
        this.tools.set(flight.id, flight); started.add('tool:' + flight.id)
        begin(toolTargetKey(flight.tool))
        events.push({ kind: 'tool-start', flight, short: ended.has('tool:' + flight.id) })
      } else if (kind === 'tool' && phase === 'end') {
        const flight = this.tools.get(value.id); if (!flight) continue
        this.tools.delete(flight.id)
        const ok = value.ok !== false
        this.remember({ ...flight, kind: 'tool', ok, endedAt: number(value.at) ?? this.feedNow(now) })
        this.linger(sessionRulesWire(flight.sessionId, 'linger', 'tool'), now)
        if (toolTargetKey(flight.tool) === 'builtin') this.linger(rulesBuiltinWire('linger', ok ? 'tool' : 'err'), now)
        events.push({ kind: 'tool-end', flight, ok, short: started.has('tool:' + flight.id) })
      } else if (kind === 'deny') {
        const sessionId = text(value.sessionId); if (!sessionId) continue
        const tool = readTool(value.tool), rule = readRule(value.rule)
        this.remember({ kind: 'deny', sessionId, tool, rule, at: number(value.at) ?? this.feedNow(now) })
        this.flashes.set(sessionId, { kind: 'denied', until: now + FLASH_MS, tool })
        this.linger(sessionRulesWire(sessionId, 'linger', 'err'), now)
        events.push({ kind: 'deny', sessionId, tool, rule })
      } else if (kind === 'ask' && phase === 'start') {
        const ask = readAsk(value); if (!ask) continue
        this.asks.set(ask.approvalId, ask)
        events.push({ kind: 'ask-start', ask })
      } else if (kind === 'ask' && phase === 'end') {
        const approvalId = text(value.approvalId); if (!approvalId) continue
        const ask = this.asks.get(approvalId); if (!ask) continue
        this.asks.delete(approvalId)
        const status = text(value.status) || 'cancelled'
        this.remember({ ...ask, kind: 'ask', status, endedAt: number(value.at) ?? this.feedNow(now) })
        if (status !== 'approved') {
          this.flashes.set(ask.sessionId, { kind: 'denied', until: now + FLASH_MS, tool: ask.tool })
          this.linger(sessionRulesWire(ask.sessionId, 'linger', 'err'), now)
        }
        events.push({ kind: 'ask-end', ask, status })
      } else if (kind === 'input') {
        const sessionId = text(value.sessionId), source = text(value.source); if (!sessionId || !source) continue
        const ref = text(value.ref)
        this.flashes.set(sessionId, { kind: 'input', until: now + INPUT_FLASH_MS, source, ref })
        const wire = inputWire(source, ref, sessionId, 'linger')
        if (wire) this.linger(wire, now, INPUT_FLASH_MS)
        events.push({ kind: 'input', sessionId, source, ref })
      } else if (kind === 'message') {
        const sessionId = text(value.sessionId), from = text(value.from); if (!sessionId || !from) continue
        const taskEvent = text(value.taskEvent)
        this.flashes.set(sessionId, { kind: 'message', until: now + INPUT_FLASH_MS, from, taskEvent })
        this.linger(messageWire(from, sessionId, 'linger'), now, INPUT_FLASH_MS)
        events.push({ kind: 'message', sessionId, from, taskId: text(value.taskId), taskEvent })
      }
    }
    for (const value of array(frame.sessions)) {
      const row = readRow(value); if (!row) continue
      if (row.active) {
        this.rows.set(row.id, row); this.lingerRows.delete(row.id)
        for (const node of Object.keys(row.execNodes || {})) begin('node:' + node)
        continue
      }
      const prior = this.rows.get(row.id)
      this.rows.delete(row.id)
      // The Session just went idle (or an event named an idle one): keep its row for a moment.
      this.lingerRows.set(row.id, { row: { ...(prior || {}), ...row, state: 'idle', tool: undefined }, until: now + ROW_LINGER_MS })
    }
    this.lingerLost(touched, now)
    return events
  }

  /** What finished last, newest first: the feed's own list, then what came before it. */
  latest(): OverviewRecent[] {
    // A call that ended while the first snapshot was prepared is in both lists. Each of the feed's
    // calls hides at most one earlier one, so calls alike and close together all stay.
    const past = [...this.past]
    for (const item of this.recent) {
      const twin = past.findIndex(other => sameCall(item, other))
      if (twin >= 0) past.splice(twin, 1)
    }
    return [...this.recent, ...past].slice(0, RECENT_LIMIT)
  }

  /**
   * Continues the first snapshot's list with earlier calls (newest first). The feed only knows
   * what finished while someone watched, and has everything since its list's first entry.
   */
  setPast(calls: OverviewPastCall[], snapshot: any): void {
    const known = array(snapshot.recent).map(readRecent).filter((item): item is OverviewRecent => !!item)
    const before = known.length ? Math.min(...known.map(recentAt)) : number(snapshot.at) ?? 0
    this.past = calls.map(readPastCall).filter((item): item is OverviewRecent => !!item && recentAt(item) < before).sort((a, b) => recentAt(b) - recentAt(a))
  }

  private remember(item: OverviewRecent): void {
    this.recent.unshift(item)
    if (this.recent.length > RECENT_LIMIT) this.recent.length = RECENT_LIMIT
  }

  private linger(wire: WireSpec, now: number, duration = LINGER_MS): void {
    this.lingers.set(wire.id, { ...wire, state: 'linger', until: now + duration })
  }

  private noteProviderError(provider: string, status: string | undefined, at: number): void {
    const prior = this.providerErrors.get(provider)
    if (!prior || at >= prior.at) this.providerErrors.set(provider, { status, at })
  }

  /** The earliest time a linger or flash ends, so the view can redraw then; null when none. */
  nextExpiry(now: number): number | null {
    let next: number | null = null
    const consider = (until: number) => { if (until > now && (next === null || until < next)) next = until }
    for (const value of this.lingers.values()) consider(value.until)
    for (const value of this.flashes.values()) consider(value.until)
    for (const value of this.lingerRows.values()) consider(value.until)
    for (const until of this.targetLingers.values()) consider(until)
    for (const cooldown of this.cooldowns) consider(cooldown.until + this.skew)
    const window = (this.counters.windowMinutes || 15) * 60_000
    for (const error of this.providerErrors.values()) consider(error.at + window)
    return next
  }

  /** Drops lingers and flashes that ended. */
  prune(now: number): void {
    for (const [key, value] of this.lingers) if (value.until <= now) this.lingers.delete(key)
    for (const [key, value] of this.flashes) if (value.until <= now) this.flashes.delete(key)
    for (const [key, value] of this.lingerRows) if (value.until <= now) this.lingerRows.delete(key)
    for (const [key, until] of this.targetLingers) if (until <= now) this.targetLingers.delete(key)
    const window = (this.counters.windowMinutes || 15) * 60_000
    for (const [key, error] of this.providerErrors) if (now - error.at >= window) this.providerErrors.delete(key)
    this.liveTargets(now)
  }

  /**
   * Targets with work now (a call in flight, a running background command, a recent provider
   * error, a cooling model, or the linger after in-flight work ended), keyed like their anchors,
   * in the order their work started (`promote`; an error or cooldown alone comes last). A target
   * that has none any more leaves; one that starts again is added at the end, so cards keep
   * their order while they are shown.
   */
  liveTargets(now: number): ReadonlyMap<string, number> {
    const live = new Set<string>()
    for (const flight of this.models.values()) live.add('api:' + flight.provider)
    for (const flight of this.tools.values()) { const key = toolTargetKey(flight.tool); if (key !== 'builtin') live.add(key) }
    for (const row of this.rows.values()) for (const node of Object.keys(row.execNodes || {})) live.add('node:' + node)
    for (const provider of this.providerErrors.keys()) if (this.providerError(provider, now)) live.add('api:' + provider)
    const feedNow = this.feedNow(now)
    for (const cooldown of this.cooldowns) if (cooldown.until > feedNow) live.add('api:' + this.providerOf(cooldown.target))
    for (const [key, until] of this.targetLingers) if (until > now) live.add(key)
    for (const key of [...this.promoted.keys()]) if (!live.has(key)) this.promoted.delete(key)
    for (const key of live) if (!this.promoted.has(key)) this.promoted.set(key, ++this.promotions)
    return this.promoted
  }

  /** The provider behind a concrete model such as a failover target. */
  providerOf(model: string): string {
    return array<OverviewRoute>(this.topology.models?.routes).find(route => route.key === model)?.provider || model.split('/')[0]
  }

  flashOf(sessionId: string, now: number): Flash | undefined {
    const flash = this.flashes.get(sessionId)
    return flash && flash.until > now ? flash : undefined
  }

  /** Rows the view shows: active Sessions, Sessions that just went idle and Sessions with a flash. */
  visibleRows(now: number): OverviewRow[] {
    const rows = new Map(this.rows)
    for (const [id, value] of this.lingerRows) if (value.until > now && !rows.has(id)) rows.set(id, value.row)
    for (const [id, flash] of this.flashes) if (flash.until > now && !rows.has(id)) rows.set(id, { id, agent: agentOf(id), active: false, state: 'idle' })
    for (const flight of this.models.values()) if (!rows.has(flight.sessionId)) rows.set(flight.sessionId, { id: flight.sessionId, agent: agentOf(flight.sessionId), active: true })
    for (const flight of this.tools.values()) if (!rows.has(flight.sessionId)) rows.set(flight.sessionId, { id: flight.sessionId, agent: agentOf(flight.sessionId), active: true })
    for (const ask of this.asks.values()) if (!rows.has(ask.sessionId)) rows.set(ask.sessionId, { id: ask.sessionId, agent: agentOf(ask.sessionId), active: true })
    return [...rows.values()]
  }

  /** A Session row that went idle and is still shown, as it was when it left the active set. */
  lingeringRow(sessionId: string, now: number): OverviewRow | undefined {
    const value = this.lingerRows.get(sessionId)
    return value && value.until > now ? value.row : undefined
  }

  lingerWires(now: number): WireSpec[] {
    return [...this.lingers.values()].filter(value => value.until > now)
  }

  /** The provider's latest error inside the counters' window, if any. */
  providerError(provider: string, now: number): { status?: string; at: number } | undefined {
    const error = this.providerErrors.get(provider)
    return error && now - error.at < (this.counters.windowMinutes || 15) * 60_000 ? error : undefined
  }

  routeSeen(route: string): boolean { return this.seenRoutes.has(route) }
}

/** What a Session row says it is doing, most important first. */
export type RowActivity =
  | { kind: 'ask'; tool: OverviewTool }
  | { kind: 'denied'; tool?: OverviewTool }
  | { kind: 'failed' }
  | { kind: 'model'; route: string; phase: 'requesting' | 'answering'; attempt?: number; provider?: string; purpose?: string }
  | { kind: 'tool'; tool: OverviewTool; count: number }
  | { kind: 'tool'; tool?: undefined }
  | { kind: 'compacting' }
  | { kind: 'execs'; count: number }
  | { kind: 'input'; source: string; ref?: string }
  | { kind: 'message'; from?: string; taskEvent?: string }
  | { kind: 'waiting'; reason?: string }
  | { kind: 'queued'; count: number }
  | { kind: 'done' }

export type RowTone = 'ask' | 'err' | 'model' | 'tool' | 'input' | 'wait' | 'idle'

export function activityTone(activity: RowActivity): RowTone {
  switch (activity.kind) {
    case 'ask': return 'ask'
    case 'denied': case 'failed': return 'err'
    case 'model': case 'compacting': return 'model'
    case 'tool': case 'execs': return 'tool'
    case 'input': case 'message': return 'input'
    case 'waiting': case 'queued': return 'wait'
    default: return 'idle'
  }
}

const PRIORITY: Record<RowTone, number> = { ask: 0, model: 2, tool: 2, input: 2, wait: 3, err: 4, idle: 5 }
function rowPriority({ row, tone }: RowView) {
  if (tone === 'ask' || (row.active && row.awaitingApproval)) return 0
  if (row.active && row.hasOpenQuestion) return 1
  return PRIORITY[tone]
}

export function rowActivity(store: OverviewStore, row: OverviewRow, now: number): { activity: RowActivity; since?: number } {
  const id = row.id
  const asks = [...store.asks.values()].filter(ask => ask.sessionId === id)
  if (asks.length) return { activity: { kind: 'ask', tool: asks[asks.length - 1].tool }, since: asks[asks.length - 1].startedAt + store.skew }
  if (row.tool?.approval === 'pending') return { activity: { kind: 'ask', tool: row.tool }, since: row.since }
  const flash = store.flashOf(id, now)
  if (flash?.kind === 'denied') return { activity: { kind: 'denied', tool: flash.tool } }
  if (row.state === 'llm-failed') return { activity: { kind: 'failed' }, since: row.since }
  const models = [...store.models.values()].filter(flight => flight.sessionId === id)
  if (models.length) {
    const flight = models.reduce((latest, value) => value.startedAt >= latest.startedAt ? value : latest)
    return { activity: { kind: 'model', route: flight.route, phase: flight.firstAt ? 'answering' : 'requesting', attempt: flight.attempt, provider: flight.provider, purpose: flight.purpose }, since: flight.startedAt + store.skew }
  }
  const tools = [...store.tools.values()].filter(flight => flight.sessionId === id)
  if (tools.length) {
    const flight = tools.reduce((latest, value) => value.startedAt >= latest.startedAt ? value : latest)
    return { activity: { kind: 'tool', tool: flight.tool, count: tools.length }, since: flight.startedAt + store.skew }
  }
  // Before its attempt is prepared (or while it waits to retry) only the overlay knows the request; its key may be unknown.
  if (row.state === 'requesting-model') return { activity: { kind: 'model', route: row.requestModel || row.model || '', phase: 'requesting' }, since: row.since }
  // The batch can still be settling after the last invocation has finished.
  if (row.state === 'running-tool') return { activity: row.tool ? { kind: 'tool', tool: row.tool, count: 1 } : { kind: 'tool' }, since: row.since }
  if (row.compacting) return { activity: { kind: 'compacting' }, since: row.since }
  if (flash?.kind === 'input') return { activity: { kind: 'input', source: flash.source || '', ref: flash.ref } }
  if (flash?.kind === 'message') return { activity: { kind: 'message', from: flash.from, taskEvent: flash.taskEvent } }
  if (row.execs) return { activity: { kind: 'execs', count: row.execs }, since: row.since }
  if (row.state === 'waiting') return { activity: { kind: 'waiting', reason: row.waitReason }, since: row.since }
  if (row.queue) return { activity: { kind: 'queued', count: row.queue }, since: row.since }
  return { activity: { kind: 'done' } }
}

export type RowView = { row: OverviewRow; activity: RowActivity; tone: RowTone; since?: number }

/** Counts as waiting, not running: an open approval alone doesn't, because the turn may go on beside it. */
const isWaiting = ({ row, tone }: RowView) => tone === 'wait' || row.awaitingApproval === true || row.tool?.approval === 'pending' || tone === 'ask' && row.state === 'waiting'

export type AgentView = { agent: string; sessions: number; active: number; waiting: number; rows: RowView[]; more: number; folded: boolean; expanded: boolean }

/** Sessions grouped by Agent, capped per Agent and overall; Agents with nothing to show are quiet. */
export function sessionGroups(store: OverviewStore, now: number, expanded: ReadonlySet<string> = new Set()): { agents: AgentView[]; quiet: Array<{ agent: string; sessions: number }>; total: number } {
  const counts = new Map(array<{ agent: string; sessions: number }>(store.topology.agents).map(value => [value.agent, number(value.sessions) || 0]))
  const byAgent = new Map<string, RowView[]>()
  for (const row of store.visibleRows(now)) {
    const { activity, since } = rowActivity(store, row, now)
    const view: RowView = { row, activity, tone: activityTone(activity), since }
    const list = byAgent.get(row.agent) || []
    list.push(view)
    byAgent.set(row.agent, list)
  }
  const agents: AgentView[] = []
  // Allocate the global budget before grouping for display: failures in an earlier Agent
  // must not hide running or waiting Sessions in a later one.
  const prioritized = [...byAgent.values()].flatMap(views =>
    views.sort((a, b) => rowPriority(a) - rowPriority(b) || a.row.id.localeCompare(b.row.id)).slice(0, AGENT_ROW_LIMIT))
  const selected = new Set(prioritized.sort((a, b) => rowPriority(a) - rowPriority(b)).slice(0, TOTAL_ROW_LIMIT))
  for (const agent of [...byAgent.keys()].sort((a, b) => a.localeCompare(b))) {
    const views = byAgent.get(agent)!
    const active = views.filter(view => view.row.active && view.row.state !== 'llm-failed' && !isWaiting(view)).length
    const waiting = views.filter(isWaiting).length
    const open = expanded.has(agent)
    const rows = open ? views : views.filter(view => selected.has(view))
    agents.push({ agent, sessions: counts.get(agent) ?? views.length, active, waiting, rows, more: views.length - rows.length, folded: rows.length === 0, expanded: open })
  }
  const quiet = [...counts].filter(([agent]) => !byAgent.has(agent)).map(([agent, sessions]) => ({ agent, sessions }))
  return { agents, quiet, total: number(store.topology.sessions?.total) ?? [...counts.values()].reduce((sum, value) => sum + value, 0) }
}

export type RouteView = { route: OverviewRoute; inFlight: number; cooling: Array<{ target: string; until: number }> }

/** The model keys the Models hub lists; past the limit, keys nobody used since this view opened fold away. */
export function routeViews(store: OverviewStore, now: number): { routes: RouteView[]; more: number } {
  const routes = array<OverviewRoute>(store.topology.models?.routes)
  const inFlight = new Map<string, number>()
  for (const flight of store.models.values()) inFlight.set(flight.route, (inFlight.get(flight.route) || 0) + 1)
  const feedNow = store.feedNow(now)
  const views = routes.map(route => ({
    route,
    inFlight: inFlight.get(route.key) || 0,
    cooling: store.cooldowns.filter(value => value.route === route.key && value.until > feedNow).map(value => ({ target: value.target, until: value.until + store.skew })),
  }))
  if (views.length <= ROUTE_LIMIT) return { routes: views, more: 0 }
  const used = new Set<string>([store.topology.models?.default || ''])
  for (const row of store.rows.values()) { if (row.requestModel) used.add(row.requestModel); if (row.model) used.add(row.model) }
  const keep = views.filter(view => view.inFlight || view.cooling.length || used.has(view.route.key) || store.routeSeen(view.route.key)).slice(0, ROUTE_LIMIT)
  return { routes: keep, more: views.length - keep.length }
}

/**
 * One target group's idle line: the first idle targets by name, how many more are idle, and how
 * many with work did not fit in the group's cards.
 */
export type IdleLine = { names: string[]; more: number; busy: number; total: number }

// Splits a group into cards (targets with work, in promotion order, up to `limit`) and the line.
function splitTargets<T extends { key: string; name: string }>(views: T[], live: ReadonlyMap<string, number>, limit: number): { cards: T[]; idle: IdleLine } {
  const working = views.filter(view => live.has(view.key)).sort((a, b) => live.get(a.key)! - live.get(b.key)!)
  const cards = working.slice(0, limit)
  const idle = views.filter(view => !live.has(view.key))
  return { cards, idle: { names: idle.slice(0, IDLE_NAMES).map(view => view.name), more: Math.max(0, idle.length - IDLE_NAMES), busy: working.length - cards.length, total: views.length } }
}

export type ProviderView = { key: string; name: string; type?: string; inFlight: number; error?: { status?: string; at: number } }

/** Model APIs: a card for each provider with work, the others on one line. */
export function providerViews(store: OverviewStore, now: number): { providers: ProviderView[]; idle: IdleLine } {
  const inFlight = new Map<string, number>()
  for (const flight of store.models.values()) inFlight.set(flight.provider, (inFlight.get(flight.provider) || 0) + 1)
  const views = array<{ key: string; type?: string }>(store.topology.models?.providers).map(provider => ({ key: 'api:' + provider.key, name: provider.key, type: provider.type, inFlight: inFlight.get(provider.key) || 0, error: store.providerError(provider.key, now) }))
  const { cards, idle } = splitTargets(views, store.liveTargets(now), PROVIDER_LIMIT)
  return { providers: cards, idle }
}

export type NodeKind = 'main' | 'provider' | 'app' | 'cli' | 'shell' | 'browser' | 'android'
/** `running`: tool calls and background commands on the Node; `active`: active Sessions placed there. */
export type NodeView = { key: string; id: string; name: string; kind?: NodeKind; online: boolean; running: number; active: number }
const NODE_KINDS = new Set<string>(['main', 'provider', 'app', 'cli', 'shell', 'browser', 'android'])

/** Nodes: a card for each Node with work; the other online Nodes on one line with the offline count. */
export function nodeViews(store: OverviewStore, now: number): { nodes: NodeView[]; idle: IdleLine; offline: number } {
  const running = new Map<string, number>(), active = new Map<string, number>()
  const add = (map: Map<string, number>, node: string, count = 1) => map.set(node, (map.get(node) || 0) + count)
  for (const flight of store.tools.values()) if (flight.tool.source === 'node') add(running, flight.tool.node || 'master')
  for (const row of store.rows.values()) {
    if (row.active && row.state !== 'llm-failed' && row.state !== 'waiting' && !row.awaitingApproval && row.tool?.approval !== 'pending')
      add(active, row.node || 'master')
    for (const [node, count] of Object.entries(row.execNodes || {})) add(running, node, count)
  }
  const live = store.liveTargets(now)
  const all = array<any>(store.topology.nodes).filter(node => text(node?.id)).map(node => ({ key: 'node:' + node.id, id: node.id as string, name: text(node.name) || node.id, kind: NODE_KINDS.has(node.kind) ? node.kind as NodeKind : undefined, online: node.online === true, running: running.get(node.id) || 0, active: active.get(node.id) || 0 }))
  const shown = all.filter(node => node.online || live.has(node.key))
  const { cards, idle } = splitTargets(shown, live, NODE_LIMIT)
  return { nodes: cards, idle, offline: all.length - shown.length }
}

export type McpView = { key: string; name: string; transport?: string; running: number; status?: string }

/** MCP servers: a card for each server with a call running or just finished, the others on one line. */
export function mcpViews(store: OverviewStore, now: number): { servers: McpView[]; idle: IdleLine } {
  const running = new Map<string, number>()
  for (const flight of store.tools.values()) if (flight.tool.source === 'mcp' && flight.tool.server) running.set(flight.tool.server, (running.get(flight.tool.server) || 0) + 1)
  const views = array<any>(store.topology.mcp).filter(server => text(server?.name)).map(server => ({ key: 'mcp:' + server.name, name: server.name as string, transport: text(server.transport), running: running.get(server.name) || 0, status: text(server.status) }))
  const { cards, idle } = splitTargets(views, store.liveTargets(now), MCP_LIMIT)
  return { servers: cards, idle }
}

export type InputView = { key: string; kind: 'webui' | 'channel' | 'webhooks' | 'timers' | 'mcp'; name?: string; type?: string; count?: number; status?: 'running' | 'stopped' | 'error' | 'off' }

export function inputViews(store: OverviewStore): InputView[] {
  const inputs = store.topology.inputs || {}
  const views: InputView[] = [{ key: 'in:webui', kind: 'webui' }]
  for (const channel of array<any>(inputs.channels)) {
    if (!text(channel?.id)) continue
    const status = channel.enabled === false ? 'off' : channel.error ? 'error' : channel.running ? 'running' : 'stopped'
    views.push({ key: 'in:channel:' + channel.id, kind: 'channel', name: channel.id, type: text(channel.type), status })
  }
  const webhooks = array(inputs.webhooks).length
  if (webhooks) views.push({ key: 'in:webhooks', kind: 'webhooks', count: webhooks })
  if (number(inputs.timers)) views.push({ key: 'in:timers', kind: 'timers', count: inputs.timers })
  if (number(inputs.mcpClients)) views.push({ key: 'in:mcp', kind: 'mcp', count: inputs.mcpClients })
  return views
}

/**
 * Every wire the stage draws now: live flows lit and finished ones fading. Configured routes and
 * idle targets have none ([D-live-overview], 2026-12-14), and no wire leaves the Main server for
 * a model API, Node or MCP server ([D-live-overview], 2026-12-22).
 */
export function overviewWires(store: OverviewStore, now: number): WireSpec[] {
  const wires = new Map<string, WireSpec>()
  const put = (wire: WireSpec) => {
    const prior = wires.get(wire.id)
    const rank = (state: WireState) => state === 'flow' ? 3 : state === 'lit' ? 2 : 1
    if (!prior || rank(wire.state) >= rank(prior.state)) wires.set(wire.id, wire)
  }
  for (const wire of store.lingerWires(now)) put(wire)
  for (const flight of store.models.values()) put(sessionModelWire(flight, flight.firstAt ? 'flow' : 'lit'))
  for (const flight of store.tools.values()) {
    put(sessionRulesWire(flight.sessionId, 'lit', 'tool'))
    if (toolTargetKey(flight.tool) === 'builtin') put(rulesBuiltinWire('lit'))
  }
  for (const ask of store.asks.values()) put(sessionRulesWire(ask.sessionId, 'lit', 'ask'))
  return [...wires.values()]
}

export type HaloSpec = { key: string; anchor: AnchorRef; tone: WireTone }

/** A pulse on the built-in tools while one runs; outside targets pulse once instead (`overviewPulses`). */
export function overviewHalos(store: OverviewStore): HaloSpec[] {
  return [...store.tools.values()].some(flight => toolTargetKey(flight.tool) === 'builtin') ? [{ key: 'builtin', anchor: { keys: ['builtin'], side: 't' }, tone: 'tool' }] : []
}

/** A row the view relates targets to: a Session row or a Models row, hovered, focused or followed. */
export type OverviewFocus = { kind: 'session'; id: string } | { kind: 'route'; key: string }

/**
 * Keys of the rows and cards related to the focused row ([D-live-overview], 2026-12-22), keyed like
 * the rows (`s:`, `mk:`) and target cards (`api:`, `node:`, `mcp:`). A Session relates to its model
 * keys (in flight, requested and configured) and the APIs behind them (the API a request went to,
 * otherwise the key's configured ones), the Node it is placed on, the Nodes its calls and background
 * commands run on and the MCP servers it calls; a row lingering after it went idle keeps its
 * configured key and its Node. A model key relates to its configured APIs, the APIs
 * its requests went to and the Sessions requesting it or configured with it.
 */
export function overviewRelations(store: OverviewStore, focus: OverviewFocus, now: number): Set<string> {
  const keys = new Set<string>()
  const routes = new Map(array<OverviewRoute>(store.topology.models?.routes).map(route => [route.key, route]))
  const addRoute = (key: string) => {
    keys.add('mk:' + key)
    const route = routes.get(key)
    if (route) for (const provider of route.targets?.length ? route.targets.map(target => store.providerOf(target)) : [route.provider]) keys.add('api:' + provider)
  }
  if (focus.kind === 'route') {
    addRoute(focus.key)
    for (const flight of store.models.values()) if (flight.route === focus.key) { keys.add('api:' + flight.provider); keys.add('s:' + flight.sessionId) }
    for (const row of store.visibleRows(now)) if (row.requestModel === focus.key || row.model === focus.key) keys.add('s:' + row.id)
    return keys
  }
  const id = focus.id
  keys.add('s:' + id)
  const flights = [...store.models.values()].filter(flight => flight.sessionId === id)
  for (const flight of flights) { keys.add('mk:' + flight.route); keys.add('api:' + flight.provider) }
  // A row in its linger keeps its configured key and its Node; its request and commands are over.
  const active = store.rows.get(id), row = active ?? store.lingeringRow(id, now)
  for (const key of [active?.requestModel, row?.model]) if (key && !flights.some(flight => flight.route === key)) addRoute(key)
  if (row) keys.add('node:' + (row.node || 'master'))
  for (const node of Object.keys(active?.execNodes || {})) keys.add('node:' + node)
  const tools = [...store.tools.values()].filter(flight => flight.sessionId === id).map(flight => flight.tool)
  if (active?.tool) tools.push(active.tool)
  for (const tool of tools) { const key = toolTargetKey(tool); if (key !== 'builtin') keys.add(key) }
  return keys
}

/** Whether a wire belongs to the related rows: every row it joins (`s:`, `mk:`) is among `keys`. */
export function wireRelated(wire: WireSpec, keys: ReadonlySet<string>): boolean {
  const ends = [wire.from.keys[0], wire.to.keys[0]].filter(key => key.startsWith('s:') || key.startsWith('mk:'))
  return ends.length > 0 && ends.every(key => keys.has(key))
}

/**
 * Target cards that pulse once for a delta's events: a model API when a request to it starts or
 * its first output arrives, a Node or MCP server when a call starts there.
 */
export function overviewPulses(events: OverviewEvent[]): string[] {
  const keys = new Set<string>()
  for (const event of events) {
    if (event.kind === 'model-start' || event.kind === 'model-first') keys.add('api:' + event.flight.provider)
    else if (event.kind === 'tool-start') { const key = toolTargetKey(event.flight.tool); if (key !== 'builtin') keys.add(key) }
  }
  return [...keys]
}

/** One packet trip along wires. `after` delays it until the named flight lands. */
export type FlightSpec = { key?: string; after?: string; legs: Array<{ wire: string; reverse?: boolean }>; tone: WireTone; ring?: boolean; duration: number; delay?: number }
export type MarkSpec = { anchor: AnchorRef; mark: 'ok' | 'deny' | 'ask' | 'code'; text?: string; delay?: number; duration: number; dx?: number; dy?: number }

const RULES_MARK: AnchorRef = { keys: ['rules-in'], side: 'l' }

// A tool call's legs: to the Rules hub, and on to the built-in tools when it runs in Main.
function toolLegs(flight: OverviewToolFlight, reverse = false): Array<{ wire: string; reverse?: boolean }> {
  const legs = [{ wire: wireIds.sessionRules(flight.sessionId) }]
  if (toolTargetKey(flight.tool) === 'builtin') legs.push({ wire: wireIds.rulesBuiltin() })
  return reverse ? legs.reverse().map(leg => ({ ...leg, reverse: true })) : legs
}

/** The packets and marks one delta's events produce. Short flights only light their wires. */
export function overviewChoreography(events: OverviewEvent[]): { flights: FlightSpec[]; marks: MarkSpec[] } {
  const flights: FlightSpec[] = [], marks: MarkSpec[] = []
  for (const event of events) {
    switch (event.kind) {
      case 'model-start': {
        if (event.short) break
        const { flight } = event
        flights.push({ key: 'm' + flight.id, legs: [{ wire: wireIds.sessionModel(flight.sessionId, flight.route) }], tone: 'model', duration: 700 })
        break
      }
      case 'model-end': {
        const { flight } = event
        const wire = wireIds.sessionModel(flight.sessionId, flight.route)
        if (event.outcome === 'error') {
          if (!event.short) flights.push({ after: 'm' + flight.id, legs: [{ wire, reverse: true }], tone: 'err', ring: true, duration: 600 })
          marks.push({ anchor: { keys: routeAnchor(flight.route), side: 'l', frac: 0.4 }, mark: 'code', text: event.status || '!', duration: 1800, dx: -18, dy: -12 })
        } else if (event.outcome === 'ok' && !event.short) {
          flights.push({ after: 'm' + flight.id, legs: [{ wire, reverse: true }], tone: 'model', ring: true, duration: 700 })
        }
        break
      }
      case 'tool-start': {
        if (event.short) break
        flights.push({ key: 't' + event.flight.id, legs: toolLegs(event.flight), tone: 'tool', duration: 800 })
        break
      }
      case 'tool-end': {
        if (event.short) break
        flights.push({ after: 't' + event.flight.id, legs: toolLegs(event.flight, true), tone: event.ok ? 'tool' : 'err', ring: true, duration: 750 })
        break
      }
      case 'deny':
        flights.push({ key: 'd' + event.sessionId, legs: [{ wire: wireIds.sessionRules(event.sessionId) }], tone: 'tool', duration: 450 })
        marks.push({ anchor: RULES_MARK, mark: 'deny', delay: 450, duration: 1400, dx: -14, dy: 14 })
        flights.push({ after: 'd' + event.sessionId, legs: [{ wire: wireIds.sessionRules(event.sessionId), reverse: true }], tone: 'err', ring: true, duration: 650, delay: 150 })
        break
      case 'ask-start':
        flights.push({ key: 'a' + event.ask.approvalId, legs: [{ wire: wireIds.sessionRules(event.ask.sessionId) }], tone: 'ask', duration: 450 })
        break
      case 'ask-end':
        if (event.status === 'approved') marks.push({ anchor: RULES_MARK, mark: 'ok', duration: 1000, dx: -14, dy: -30 })
        else {
          marks.push({ anchor: RULES_MARK, mark: 'deny', duration: 1400, dx: -14, dy: -30 })
          flights.push({ legs: [{ wire: wireIds.sessionRules(event.ask.sessionId), reverse: true }], tone: 'err', ring: true, duration: 650 })
        }
        break
      case 'input':
        if (inputAnchor(event.source, event.ref)) flights.push({ legs: [{ wire: wireIds.input(event.source, event.ref, event.sessionId) }], tone: 'input', duration: 800 })
        break
      case 'message':
        flights.push({ legs: [{ wire: wireIds.message(event.from, event.sessionId) }], tone: 'msg', duration: 900 })
        break
    }
  }
  return { flights, marks }
}

/** Rules hub marks that stay while their state lasts: a "?" while any call waits for approval. */
export function overviewStandingMarks(store: OverviewStore): MarkSpec[] {
  return store.asks.size ? [{ anchor: RULES_MARK, mark: 'ask', duration: Infinity, dx: -14, dy: -30 }] : []
}
