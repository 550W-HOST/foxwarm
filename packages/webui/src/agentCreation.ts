import type { AgentRuleLayer } from './agentPermissions'
import { t } from './i18n/core'

/** Persisted model loop of a Session. An `acp` Session also reports its `runtimeName`: `claude-code` or a configured ACP runtime. */
export type SessionRuntimeKind = 'foxwarm' | 'acp'

/** Creation choice: `foxwarm`, `claude-code` or the name of a configured ACP runtime. */
export type SessionRuntimeSelection = string

export type RuntimeChoice = { value: SessionRuntimeSelection; label: string; available: boolean }

export const isExternalRuntime = (runtime: string | null | undefined) => runtime === 'acp'

/** External runtimes offered by `/api/setup/status`, Claude Code first when it is configured or installed. */
export function runtimeChoices(capabilities: unknown): RuntimeChoice[] {
  const source = capabilities && typeof capabilities === 'object' ? capabilities as Record<string, unknown> : {}
  const claude = source.claudeCode as { available?: unknown } | null | undefined
  const choices: RuntimeChoice[] = claude ? [{ value: 'claude-code', label: 'Claude Code', available: claude.available === true }] : []
  for (const entry of Array.isArray(source.acpRuntimes) ? source.acpRuntimes : []) {
    const runtime = entry as { name?: unknown; label?: unknown; available?: unknown }
    if (typeof runtime.name !== 'string' || !runtime.name) continue
    choices.push({ value: runtime.name, label: typeof runtime.label === 'string' && runtime.label ? runtime.label : runtime.name, available: runtime.available === true })
  }
  return choices
}

/** Product label of an external Session, or null for a Foxwarm Session. */
export function externalRuntimeLabel(session: { runtime?: string | null; runtimeName?: string | null } | null | undefined): string | null {
  if (session?.runtime !== 'acp') return null
  return session.runtimeName === 'claude-code' ? 'Claude Code' : session.runtimeName || 'ACP'
}

export type AcpField = 'model' | 'thoughtLevel'
export type AcpSelector = { currentValue: string; options: { value: string; name: string; group?: string }[] }
export type ExternalRunResult = {
  source?: string
  contextUsed?: number
  contextSize?: number
  cost?: { amount?: unknown; currency?: unknown }
  total_cost_usd?: unknown
  usage?: Partial<Record<'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cachedWriteTokens' | 'thoughtTokens' | 'totalTokens', number>>
}
export type ExternalRuntime = {
  status?: string
  model?: string
  thoughtLevel?: string
  canContinue?: boolean
  configOptions?: Partial<Record<AcpField, AcpSelector>>
  selection?: Partial<Record<AcpField, string>>
  pendingModel?: boolean
  pendingThoughtLevel?: boolean
  lastResult?: ExternalRunResult
}

/** The runtime's latest cumulative estimate. Some agents report credits instead of money. */
export function externalCostEstimate(result: ExternalRunResult | null | undefined) {
  const { amount, currency } = result?.cost ?? { amount: result?.total_cost_usd, currency: 'USD' }
  if (typeof amount === 'number' && Number.isFinite(amount) && typeof currency === 'string' && currency) return { amount, currency }
}

export function externalContextUsage(result: ExternalRunResult | null | undefined) {
  const { contextUsed: usedTokens, contextSize: capacityTokens } = result || {}
  if (typeof usedTokens !== 'number' || !Number.isSafeInteger(usedTokens) || usedTokens < 0
    || typeof capacityTokens !== 'number' || !Number.isSafeInteger(capacityTokens) || capacityTokens <= 0) return null
  return { usedTokens, capacityTokens, freeTokens: Math.max(0, capacityTokens - usedTokens), usageAnchorKey: null }
}

export type AgentSummary = {
  id: string
  /** Optional single-line name shown in place of the ID. */
  displayName?: string | null
  /** Optional plain-text description of what the Agent is for. */
  description?: string | null
  inherit?: string | null
  inheritable?: boolean
  defaultNode?: string | null
  defaultCwd?: string | null
  /** Where a new Session starts as the runtime resolves it; null when it starts without a Node. */
  startingNode?: string | null
  /** Frozen for an Agent transfer: its Sessions don't start new work until it is unfrozen. */
  frozenForTransfer?: boolean
  /** Created for delegated work; `archived` once that work has ended. */
  temporary?: boolean
  archived?: boolean
  sessionCount?: number
  /** Root-first creator ancestry ending with this Agent; null when it can't be resolved. */
  creatorChain?: string[] | null
  /** This Agent's own rule layer, and the rule list it expands to. */
  rules?: AgentRuleLayer
  expandedRules?: unknown[]
  /** Why the stored layer can't be used. */
  rulesError?: string
}

/** Mutable Agent settings as sent to the Agent API; null clears a setting. */
export type AgentSettingsChanges = {
  displayName: string | null
  description: string | null
  inheritAgent: string | null
  defaultNode: string | null
  defaultCwd: string | null
}

/** The name the UI shows for an Agent: its display name, else its ID. */
export function agentDisplayName(agentId: string, agent?: Pick<AgentSummary, 'displayName'> | null): string {
  return agent?.displayName?.trim() || agentId
}

/** The names several of these Agents are shown by, so that a list adds their IDs. */
export function repeatedAgentNames(agents: readonly AgentSummary[]): ReadonlySet<string> {
  const seen = new Set<string>(), repeated = new Set<string>()
  for (const agent of agents) {
    const name = agentDisplayName(agent.id, agent)
    if (seen.has(name)) repeated.add(name)
    seen.add(name)
  }
  return repeated
}

/** Display names by Agent ID, for surfaces that only know a Session's Agent ID. */
export function agentDisplayNames(agents: readonly AgentSummary[] | undefined): ReadonlyMap<string, string> {
  const names = new Map<string, string>()
  for (const agent of agents || []) {
    const name = agent.displayName?.trim()
    if (name) names.set(agent.id, name)
  }
  return names
}

/** Display names as `agentDisplayNames`, with the ID added to those several Agents share. */
export function distinctAgentNames(agents: readonly AgentSummary[] | undefined): ReadonlyMap<string, string> {
  const repeated = repeatedAgentNames(agents || [])
  return new Map([...agentDisplayNames(agents)].map(([id, name]) => [id, repeated.has(name) ? `${name} (${id})` : name]))
}

/** A skill to copy into a new Agent: its name as `agent` finds it. */
export type SkillCopy = { agent: string; name: string }

/** Everything New agent submits. */
export type AgentCreationRequest = {
  agentId: string
  settings: AgentSettingsChanges
  copyMemoryFrom?: string
  /** The new Agent's own memory, instead of a copy. */
  initialMemory?: string
  /** A repeating message to its main Session, created after the Agent. */
  timer?: { cron: string; message: string }
  /** Put in the main Session's composer for the user to send. */
  firstMessage?: string
  copySkills?: SkillCopy[]
  rules?: AgentRuleLayer
  /** Show the new Agent's Rules tab instead of its main Session. */
  editRules?: boolean
}

/** Creation sends only the settings that were chosen. */
export function buildAgentCreationBody({ agentId, settings, copyMemoryFrom, initialMemory, copySkills, rules }: AgentCreationRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { agentId: agentId.trim() }
  for (const key of ['displayName', 'description', 'inheritAgent', 'defaultNode', 'defaultCwd'] as const) {
    const value = settings[key]?.trim()
    if (value) body[key] = value
  }
  if (copyMemoryFrom) body.copyMemoryFrom = copyMemoryFrom
  if (initialMemory) body.initialMemory = initialMemory
  if (copySkills?.length) body.copySkills = copySkills
  if (rules && (!Array.isArray(rules) || rules.length)) body.rules = rules
  return body
}

/**
 * Where a new Session of this Agent starts: the Agent's own default Node, else the installation
 * default once it has been read (`undefined` until then), else, before that read, the registry's
 * resolved `startingNode`. With none of these it starts on master. Master means no Node (`node:
 * null`, and no working directory) once the runtime has confirmed it has no master. The working
 * directory applies on that Node. Null when nothing chooses placement.
 */
export function agentStartLocation(agent: AgentSummary | undefined, installDefaultNode: string | null | undefined, masterOffered: boolean | null): { node: string | null; cwd: string | null } | null {
  if (!agent) return null
  const resolved = installDefaultNode === undefined && agent.startingNode !== 'master' ? agent.startingNode : null
  const chosen = agent.defaultNode || installDefaultNode || resolved
  if (!chosen && !agent.defaultCwd) return null
  const node = chosen || 'master'
  return node === 'master' && masterOffered === false ? { node: null, cwd: null } : { node, cwd: agent.defaultCwd || null }
}

/**
 * Where a new child of a Session in the same Agent starts: on its parent's Node (master when the
 * parent names none and there is one). The Agent's working directory applies only when that is
 * the Agent's effective default Node, as Main decides it. A parent without a Node where there is
 * no master passes that on: the child starts without a Node, whatever the Agent's default.
 */
export function childStartLocation(agent: AgentSummary | undefined, parentNode: string | null | undefined, installDefaultNode: string | null | undefined, masterOffered: boolean | null): { node: string | null; cwd: string | null } | null {
  if (!agent) return null
  const node = parentNode || (masterOffered === false ? null : 'master')
  if (!node) return { node: null, cwd: null }
  const resolved = installDefaultNode === undefined && agent.startingNode !== 'master' ? agent.startingNode : null
  const effective = agent.defaultNode || installDefaultNode || resolved || 'master'
  return { node, cwd: agent.defaultCwd && node === effective ? agent.defaultCwd : null }
}

export function validateAgentId(agentId: string): string | null {
  if (!agentId.trim()) return t('agentCreation.error.agentIdRequired')
  if (!/^[a-zA-Z0-9_-]+$/.test(agentId.trim())) {
    return t('agentCreation.error.agentIdCharacters')
  }
  return null
}

export function validateSessionId(sessionId: string): string | null {
  if (sessionId.includes('/')) return t('agentCreation.error.sessionIdSlash')
  return null
}

export function buildSessionCreationBody(agentId: string, sessionId: string, runtime: SessionRuntimeSelection = 'foxwarm', parentSessionId?: string, cwd?: string): { agentId: string; sessionId?: string; runtime?: SessionRuntimeSelection; parentSessionId?: string; cwd?: string } {
  const body: { agentId: string; sessionId?: string; runtime?: SessionRuntimeSelection; parentSessionId?: string; cwd?: string } = { agentId }
  if (cwd?.trim()) body.cwd = cwd.trim()
  if (runtime !== 'foxwarm') body.runtime = runtime
  const trimmed = sessionId.trim()
  if (trimmed) body.sessionId = trimmed
  if (parentSessionId) body.parentSessionId = parentSessionId
  return body
}
