// System › Overview client state: applies the Main-owned `overview` feed (snapshot, deltas, gap)
// and derives what the Flow view draws. Pure data; no DOM and no translations. The view turns the
// descriptors here into text and the flow engine (overviewFlow.ts) into moving packets.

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
  since?: number
  queue?: number
  compacting?: boolean
  execs?: number
  tool?: OverviewTool & { approval?: string }
  requestModel?: string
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
  nodes?: Array<{ id: string; name?: string; kind?: string; online?: boolean; sessions?: number }>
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
export type WireState = 'static' | 'lit' | 'flow' | 'linger'
export type WireSpec = { id: string; from: AnchorRef; to: AnchorRef; tone?: WireTone; state: WireState; arc?: number }

const RECENT_LIMIT = 20
/** A wire whose flow just finished stays faintly lit this long. */
export const LINGER_MS = 2400
/** A Session that just went idle keeps its row this long. */
export const ROW_LINGER_MS = 12000
/** A denial, input or message marks the Session row this long. */
const FLASH_MS = 6000
const INPUT_FLASH_MS = 2500
export const AGENT_ROW_LIMIT = 5
export const TOTAL_ROW_LIMIT = 30
export const ROUTE_LIMIT = 8
export const PROVIDER_LIMIT = 6
export const NODE_LIMIT = 8
export const MCP_LIMIT = 6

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
    since: number(value.since),
    queue: number(value.queue),
    compacting: value.compacting === true || undefined,
    execs: number(value.execs),
    tool,
    requestModel: text(value.requestModel),
  }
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

export function recentAt(item: OverviewRecent): number {
  return item.kind === 'deny' ? item.at : item.endedAt
}

/** The anchor key of a tool's target: a Node, an MCP server or Main's built-in tools. */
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
export function providerAnchor(provider: string): string[] { return ['api:' + provider, 'api:more', 'apis'] }

export function targetAnchor(key: string): string[] {
  if (key === 'builtin') return ['builtin']
  if (key.startsWith('node:')) return [key, 'node:more', 'node:offline', 'nodes']
  return [key, 'mcp:more', 'mcps']
}

export function inputAnchor(source: string, ref?: string): AnchorRef {
  if (source === 'mcp-server' && ref) return { keys: ['mcp:' + ref, 'mcp:more', 'mcps'], side: 'l' }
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
  routeProvider: (route: string, provider: string) => `ma|${route}|${provider}`,
  sessionRules: (sessionId: string) => `sr|${sessionId}`,
  rulesTarget: (target: string) => `rt|${target}`,
  input: (source: string, ref: string | undefined, sessionId: string) => `in|${source}|${ref || ''}|${sessionId}`,
  message: (from: string, to: string) => `ss|${from}|${to}`,
}

function sessionModelWire(flight: Pick<OverviewModelFlight, 'sessionId' | 'route'>, state: WireState, tone: WireTone = 'model'): WireSpec {
  return { id: wireIds.sessionModel(flight.sessionId, flight.route), from: { keys: sessionAnchor(flight.sessionId), side: 'r' }, to: { keys: routeAnchor(flight.route), side: 'l', frac: 0.4 }, tone, state }
}
function routeProviderWire(route: string, provider: string, state: WireState, tone: WireTone = 'model', exact = false): WireSpec {
  return { id: wireIds.routeProvider(route, provider), from: { keys: exact ? ['mk:' + route] : routeAnchor(route), side: 'r', frac: 0.4 }, to: { keys: exact ? ['api:' + provider] : providerAnchor(provider), side: 'l' }, tone, state }
}
function sessionRulesWire(sessionId: string, state: WireState, tone: WireTone): WireSpec {
  return { id: wireIds.sessionRules(sessionId), from: { keys: sessionAnchor(sessionId), side: 'r' }, to: { keys: ['rules-in'], side: 'l' }, tone, state }
}
function rulesTargetWire(target: string, state: WireState, tone: WireTone = 'tool', exact = false): WireSpec {
  const builtin = target === 'builtin'
  return { id: wireIds.rulesTarget(target), from: { keys: [builtin ? 'rules' : 'rules-out'], side: builtin ? 'b' : 'r' }, to: { keys: exact ? [target] : targetAnchor(target), side: builtin ? 't' : 'l' }, tone, state }
}
function inputWire(source: string, ref: string | undefined, sessionId: string, state: WireState): WireSpec {
  const from = inputAnchor(source, ref)
  return { id: wireIds.input(source, ref, sessionId), from, to: { keys: sessionAnchor(sessionId), side: from.side === 'l' ? 'r' : 'l' }, tone: 'input', state }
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

  reset(): void {
    this.topology = {}; this.rows.clear(); this.models.clear(); this.tools.clear(); this.asks.clear()
    this.recent = []; this.cooldowns = []; this.counters = {}; this.ready = false
    this.lingerRows.clear(); this.flashes.clear(); this.lingers.clear(); this.seenRoutes.clear(); this.providerErrors.clear()
  }

  apply(frame: any, now: number): OverviewEvent[] {
    if (typeof frame?.at === 'number') this.skew = now - frame.at
    if (frame?.type === 'overview-snapshot') { this.snapshot(frame, now); return [] }
    if (frame?.type === 'overview-delta') return this.delta(frame, now)
    // A gap is always followed by a snapshot; until then the view keeps what it has.
    return []
  }

  /** Feed time now, for durations of flights the feed timed. */
  feedNow(now: number): number { return now - this.skew }

  private snapshot(frame: any, now: number): void {
    const keepSeen = this.seenRoutes
    this.reset()
    this.seenRoutes = keepSeen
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
    for (const value of raw) {
      const kind = value?.kind, phase = value?.phase
      if (kind === 'model' && phase === 'start') {
        const flight = readModel(value); if (!flight) continue
        this.models.set(flight.id, flight); this.seenRoutes.set(flight.route, now); started.add('model:' + flight.id)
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
        this.linger(routeProviderWire(flight.route, flight.provider, 'linger', tone), now)
        if (outcome === 'error') this.noteProviderError(flight.provider, status, now)
        events.push({ kind: 'model-end', flight, outcome, status, retry: value.retry === true || undefined, short: started.has('model:' + flight.id) })
      } else if (kind === 'tool' && phase === 'start') {
        const flight = readToolFlight(value); if (!flight) continue
        this.tools.set(flight.id, flight); started.add('tool:' + flight.id)
        events.push({ kind: 'tool-start', flight, short: ended.has('tool:' + flight.id) })
      } else if (kind === 'tool' && phase === 'end') {
        const flight = this.tools.get(value.id); if (!flight) continue
        this.tools.delete(flight.id)
        const ok = value.ok !== false
        this.remember({ ...flight, kind: 'tool', ok, endedAt: number(value.at) ?? this.feedNow(now) })
        this.linger(sessionRulesWire(flight.sessionId, 'linger', 'tool'), now)
        this.linger(rulesTargetWire(toolTargetKey(flight.tool), 'linger', ok ? 'tool' : 'err'), now)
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
        this.linger(inputWire(source, ref, sessionId, 'linger'), now, INPUT_FLASH_MS)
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
      if (row.active) { this.rows.set(row.id, row); this.lingerRows.delete(row.id); continue }
      const prior = this.rows.get(row.id)
      this.rows.delete(row.id)
      // The Session just went idle (or an event named an idle one): keep its row for a moment.
      this.lingerRows.set(row.id, { row: { ...(prior || {}), ...row, state: 'idle', tool: undefined }, until: now + ROW_LINGER_MS })
    }
    return events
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
    return next
  }

  /** Drops lingers and flashes that ended. */
  prune(now: number): void {
    for (const [key, value] of this.lingers) if (value.until <= now) this.lingers.delete(key)
    for (const [key, value] of this.flashes) if (value.until <= now) this.flashes.delete(key)
    for (const [key, value] of this.lingerRows) if (value.until <= now) this.lingerRows.delete(key)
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
  | { kind: 'compacting' }
  | { kind: 'execs'; count: number }
  | { kind: 'input'; source: string; ref?: string }
  | { kind: 'message'; from?: string; taskEvent?: string }
  | { kind: 'waiting' }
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

const PRIORITY: Record<RowTone, number> = { ask: 0, err: 1, model: 2, tool: 2, input: 3, wait: 4, idle: 5 }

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
  if (row.state === 'running-tool' && row.tool) return { activity: { kind: 'tool', tool: row.tool, count: 1 }, since: row.since }
  if (row.compacting) return { activity: { kind: 'compacting' }, since: row.since }
  if (flash?.kind === 'input') return { activity: { kind: 'input', source: flash.source || '', ref: flash.ref } }
  if (flash?.kind === 'message') return { activity: { kind: 'message', from: flash.from, taskEvent: flash.taskEvent } }
  if (row.execs) return { activity: { kind: 'execs', count: row.execs }, since: row.since }
  if (row.state === 'waiting') return { activity: { kind: 'waiting' }, since: row.since }
  if (row.queue) return { activity: { kind: 'queued', count: row.queue }, since: row.since }
  return { activity: { kind: 'done' } }
}

export type RowView = { row: OverviewRow; activity: RowActivity; tone: RowTone; since?: number }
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
  let shown = 0
  for (const agent of [...byAgent.keys()].sort((a, b) => a.localeCompare(b))) {
    const views = byAgent.get(agent)!.sort((a, b) => PRIORITY[a.tone] - PRIORITY[b.tone] || a.row.id.localeCompare(b.row.id))
    const active = views.filter(view => view.row.active && view.tone !== 'wait').length
    const waiting = views.filter(view => view.tone === 'wait').length
    const open = expanded.has(agent)
    const room = open ? views.length : Math.max(0, Math.min(AGENT_ROW_LIMIT, TOTAL_ROW_LIMIT - shown))
    const rows = views.slice(0, room)
    shown += rows.length
    agents.push({ agent, sessions: counts.get(agent) ?? views.length, active, waiting, rows, more: views.length - rows.length, folded: rows.length === 0, expanded: open })
  }
  const quiet = [...counts].filter(([agent]) => !byAgent.has(agent)).map(([agent, sessions]) => ({ agent, sessions }))
  return { agents, quiet, total: number(store.topology.sessions?.total) ?? [...counts.values()].reduce((sum, value) => sum + value, 0) }
}

export type RouteView = { route: OverviewRoute; inFlight: number; cooling: Array<{ target: string; until: number }>; providers: string[] }

/** The model keys the Models hub lists; past the limit, keys nobody used since this view opened fold away. */
export function routeViews(store: OverviewStore, now: number): { routes: RouteView[]; more: number } {
  const routes = array<OverviewRoute>(store.topology.models?.routes)
  const providerOf = new Map(routes.map(route => [route.key, route.provider]))
  const inFlight = new Map<string, number>()
  for (const flight of store.models.values()) inFlight.set(flight.route, (inFlight.get(flight.route) || 0) + 1)
  const feedNow = store.feedNow(now)
  const views = routes.map(route => ({
    route,
    inFlight: inFlight.get(route.key) || 0,
    cooling: store.cooldowns.filter(value => value.route === route.key && value.until > feedNow).map(value => ({ target: value.target, until: value.until + store.skew })),
    providers: route.targets?.length ? [...new Set(route.targets.map(target => providerOf.get(target) || target.split('/')[0]))] : [route.provider],
  }))
  if (views.length <= ROUTE_LIMIT) return { routes: views, more: 0 }
  const used = new Set<string>([store.topology.models?.default || ''])
  for (const row of store.rows.values()) { if (row.requestModel) used.add(row.requestModel); if (row.model) used.add(row.model) }
  const keep = views.filter(view => view.inFlight || view.cooling.length || used.has(view.route.key) || store.routeSeen(view.route.key)).slice(0, ROUTE_LIMIT)
  return { routes: keep, more: views.length - keep.length }
}

export type ProviderView = { key: string; type?: string; inFlight: number; error?: { status?: string; at: number } }

export function providerViews(store: OverviewStore, now: number): { providers: ProviderView[]; more: number } {
  const inFlight = new Map<string, number>()
  for (const flight of store.models.values()) inFlight.set(flight.provider, (inFlight.get(flight.provider) || 0) + 1)
  const views = array<{ key: string; type?: string }>(store.topology.models?.providers).map(provider => ({ key: provider.key, type: provider.type, inFlight: inFlight.get(provider.key) || 0, error: store.providerError(provider.key, now) }))
  if (views.length <= PROVIDER_LIMIT) return { providers: views, more: 0 }
  const busy = views.filter(view => view.inFlight || view.error)
  const rest = views.filter(view => !view.inFlight && !view.error)
  const keep = [...busy, ...rest].slice(0, PROVIDER_LIMIT)
  const kept = new Set(keep.map(view => view.key))
  return { providers: views.filter(view => kept.has(view.key)), more: views.length - keep.length }
}

export type NodeKind = 'main' | 'provider' | 'app' | 'cli' | 'shell' | 'browser' | 'android'
export type NodeView = { id: string; name: string; kind?: NodeKind; online: boolean; sessions: number; running: number }
const NODE_KINDS = new Set<string>(['main', 'provider', 'app', 'cli', 'shell', 'browser', 'android'])

export function nodeViews(store: OverviewStore): { nodes: NodeView[]; offline: number; more: number } {
  const running = new Map<string, number>()
  for (const flight of store.tools.values()) if (flight.tool.source === 'node') { const node = flight.tool.node || 'master'; running.set(node, (running.get(node) || 0) + 1) }
  const all = array<any>(store.topology.nodes).map(node => ({ id: node.id, name: text(node.name) || node.id, kind: NODE_KINDS.has(node.kind) ? node.kind as NodeKind : undefined, online: node.online === true, sessions: number(node.sessions) || 0, running: running.get(node.id) || 0 }))
  const online = all.filter(node => node.online || node.running)
  const offline = all.length - online.length
  const ordered = [...online.filter(node => node.running), ...online.filter(node => !node.running)]
  const keep = ordered.slice(0, NODE_LIMIT)
  return { nodes: keep, offline, more: ordered.length - keep.length }
}

export type McpView = { name: string; transport?: string; enabled: boolean; status?: string; toolCount?: number; running: number }

export function mcpViews(store: OverviewStore): { servers: McpView[]; more: number } {
  const running = new Map<string, number>()
  for (const flight of store.tools.values()) if (flight.tool.source === 'mcp' && flight.tool.server) running.set(flight.tool.server, (running.get(flight.tool.server) || 0) + 1)
  const all = array<any>(store.topology.mcp).map(server => ({ name: server.name, transport: text(server.transport), enabled: server.enabled !== false, status: text(server.status), toolCount: number(server.toolCount), running: running.get(server.name) || 0 }))
  const ordered = [...all.filter(server => server.running), ...all.filter(server => !server.running)]
  const keep = ordered.slice(0, MCP_LIMIT)
  const kept = new Set(keep.map(server => server.name))
  return { servers: all.filter(server => kept.has(server.name)), more: all.length - keep.length }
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

/** Every wire the stage draws now: configured routes faintly, live flows lit, finished ones lingering. */
export function overviewWires(store: OverviewStore, now: number, visible: { routes: RouteView[]; nodes: NodeView[]; servers: McpView[] }): WireSpec[] {
  const wires = new Map<string, WireSpec>()
  const put = (wire: WireSpec) => {
    const prior = wires.get(wire.id)
    const rank = (state: WireState) => state === 'flow' ? 3 : state === 'lit' ? 2 : state === 'linger' ? 1 : 0
    if (!prior || rank(wire.state) >= rank(prior.state)) wires.set(wire.id, wire)
  }
  for (const view of visible.routes) for (const provider of view.providers) put(routeProviderWire(view.route.key, provider, 'static', undefined, true))
  for (const node of visible.nodes) put(rulesTargetWire('node:' + node.id, 'static', undefined, true))
  for (const server of visible.servers) put(rulesTargetWire('mcp:' + server.name, 'static', undefined, true))
  put(rulesTargetWire('builtin', 'static', undefined, true))
  for (const wire of store.lingerWires(now)) put(wire)
  for (const flight of store.models.values()) {
    const state: WireState = flight.firstAt ? 'flow' : 'lit'
    put(sessionModelWire(flight, state))
    put(routeProviderWire(flight.route, flight.provider, state))
  }
  for (const flight of store.tools.values()) {
    put(sessionRulesWire(flight.sessionId, 'lit', 'tool'))
    put(rulesTargetWire(toolTargetKey(flight.tool), 'lit'))
  }
  for (const ask of store.asks.values()) put(sessionRulesWire(ask.sessionId, 'lit', 'ask'))
  return [...wires.values()]
}

export type HaloSpec = { key: string; anchor: AnchorRef; tone: WireTone }

/** Pulses where something waits: an API before its first output, a Node or MCP server running a call. */
export function overviewHalos(store: OverviewStore): HaloSpec[] {
  const halos = new Map<string, HaloSpec>()
  for (const flight of store.models.values()) if (!flight.firstAt) halos.set('api:' + flight.provider, { key: 'api:' + flight.provider, anchor: { keys: providerAnchor(flight.provider), side: 'l' }, tone: 'model' })
  for (const flight of store.tools.values()) {
    const target = toolTargetKey(flight.tool)
    halos.set(target, { key: target, anchor: { keys: targetAnchor(target), side: target === 'builtin' ? 't' : 'l' }, tone: 'tool' })
  }
  return [...halos.values()]
}

/** One packet trip along wires. `after` delays it until the named flight lands. */
export type FlightSpec = { key?: string; after?: string; legs: Array<{ wire: string; reverse?: boolean }>; tone: WireTone; ring?: boolean; duration: number; delay?: number }
export type MarkSpec = { anchor: AnchorRef; mark: 'ok' | 'deny' | 'ask' | 'code'; text?: string; delay?: number; duration: number; dx?: number; dy?: number }

const RULES_MARK: AnchorRef = { keys: ['rules-in'], side: 'l' }

/** The packets and marks one delta's events produce. Short flights only light their wires. */
export function overviewChoreography(events: OverviewEvent[]): { flights: FlightSpec[]; marks: MarkSpec[] } {
  const flights: FlightSpec[] = [], marks: MarkSpec[] = []
  for (const event of events) {
    switch (event.kind) {
      case 'model-start': {
        if (event.short) break
        const { flight } = event
        flights.push({ key: 'm' + flight.id, legs: [{ wire: wireIds.sessionModel(flight.sessionId, flight.route) }, { wire: wireIds.routeProvider(flight.route, flight.provider) }], tone: 'model', duration: 1100 })
        break
      }
      case 'model-end': {
        const { flight } = event
        if (event.outcome === 'error') {
          if (!event.short) flights.push({ after: 'm' + flight.id, legs: [{ wire: wireIds.routeProvider(flight.route, flight.provider), reverse: true }], tone: 'err', ring: true, duration: 600 })
          marks.push({ anchor: { keys: providerAnchor(flight.provider), side: 'l' }, mark: 'code', text: event.status || '!', duration: 1800, dx: -22, dy: -12 })
        } else if (event.outcome === 'ok' && !event.short) {
          flights.push({ after: 'm' + flight.id, legs: [{ wire: wireIds.routeProvider(flight.route, flight.provider), reverse: true }, { wire: wireIds.sessionModel(flight.sessionId, flight.route), reverse: true }], tone: 'model', ring: true, duration: 1000 })
        }
        break
      }
      case 'tool-start': {
        if (event.short) break
        const { flight } = event
        flights.push({ key: 't' + flight.id, legs: [{ wire: wireIds.sessionRules(flight.sessionId) }, { wire: wireIds.rulesTarget(toolTargetKey(flight.tool)) }], tone: 'tool', duration: 1000 })
        break
      }
      case 'tool-end': {
        if (event.short) break
        const { flight } = event
        flights.push({ after: 't' + flight.id, legs: [{ wire: wireIds.rulesTarget(toolTargetKey(flight.tool)), reverse: true }, { wire: wireIds.sessionRules(flight.sessionId), reverse: true }], tone: event.ok ? 'tool' : 'err', ring: true, duration: 900 })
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
        flights.push({ legs: [{ wire: wireIds.input(event.source, event.ref, event.sessionId) }], tone: 'input', duration: 800 })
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
