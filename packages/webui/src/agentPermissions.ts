// What an Agent's own rule layer is filled with at creation or from Management › Agents › Settings,
// and how a stored layer is described in plain words. A preset is only a way to fill `rules`: the
// saved layer keeps no reference to it, so a layer is recognised by comparing it with the templates.
import channelAssistantRules from '../../../skills/agent-management/references/memory-templates/channel-assistant.rules.json'
import readOnlyRules from '../../../skills/agent-management/references/memory-templates/read-only.rules.json'
import restrictedWorkerRules from '../../../skills/agent-management/references/memory-templates/restricted-worker.rules.json'
import type { AgentSummary } from './agentCreation'
import { t } from './i18n/core'

/** An Agent's stored rule layer: a rule list or a `{ script, data? }` generator. */
export type AgentRuleLayer = unknown[] | { script: string; data?: unknown }

export type PermissionTemplate = 'readOnly' | 'restrictedWorker' | 'channelAssistant'

export const PERMISSION_TEMPLATES: Record<PermissionTemplate, unknown[]> = {
  readOnly: readOnlyRules,
  restrictedWorker: restrictedWorkerRules,
  channelAssistant: channelAssistantRules,
}

/**
 * `''` until something is chosen; `agent` copies the rules of `source`, `custom` is written later on
 * the Rules tab. `source` is the Agent as it was when chosen: what the form explains is what it
 * submits, even if the Agent's rules change meanwhile.
 */
export type PermissionChoice = { preset: '' | 'none' | PermissionTemplate | 'agent' | 'custom'; source: AgentSummary | null }

export const NO_EXTRA_LIMITS: PermissionChoice = { preset: 'none', source: null }

/** Names in running text: "a", "a and b", "a, b and c" (in English). */
export const joinNames = (names: string[]) => names.length > 1 ? t('systemAgents.names.last', { names: names.slice(0, -1).join(t('systemAgents.names.separator')), last: names.at(-1)! }) : names[0] || ''

/** Rule fields that don't select calls. */
export const RULE_META = ['id', 'action', 'reason', 'approval', 'enabled']

/** A layer whose last rule is a selector-free deny admits only what its earlier rules allow. */
export function isAllowlistLayer(rules: unknown[]): boolean {
  const last = rules.at(-1) as Record<string, unknown> | undefined
  return !!last && last.action === 'deny' && last.enabled !== false && Object.keys(last).every(key => RULE_META.includes(key))
}

/** The rules of an Agent's own layer, expanded when a script generates them. */
export function expandedAgentRules(agent: AgentSummary | undefined): unknown[] {
  if (Array.isArray(agent?.expandedRules)) return agent.expandedRules
  return Array.isArray(agent?.rules) ? agent.rules : []
}

/** Whether an Agent has a layer of its own, whatever a script in it generates (`AgentRulePolicy.HasLocalLayer`). */
export const hasOwnLayer = (agent: AgentSummary | undefined): boolean =>
  !!agent && (!!agent.rulesError || (Array.isArray(agent.rules) ? agent.rules.length > 0 : !!agent.rules))

/** Structural equality; a store may return an object's keys in another order. */
export function same(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => same(item, right[index]))
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return left === right
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length
    && keys.every(key => key in right && same((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]))
}

export function matchingTemplate(rules: unknown): PermissionTemplate | null {
  return (Object.keys(PERMISSION_TEMPLATES) as PermissionTemplate[]).find(name => same(rules, PERMISSION_TEMPLATES[name])) ?? null
}

export type PermissionSummary =
  | { kind: 'none' }
  | { kind: 'template'; template: PermissionTemplate; count: number }
  /** `allowlist`: only what the rules allow. `narrowed`: whatever the layers above allow, less what these restrict. */
  | { kind: 'allowlist' | 'narrowed'; count: number }
  /** A script that generates no rules at the moment. */
  | { kind: 'generatesNone' }
  | { kind: 'invalid' }

/** What an Agent's own layer amounts to. */
export function describeAgentRules(agent: AgentSummary | undefined): PermissionSummary {
  if (agent?.rulesError) return { kind: 'invalid' }
  const rules = expandedAgentRules(agent)
  if (!rules.length) return { kind: hasOwnLayer(agent) ? 'generatesNone' : 'none' }
  const template = matchingTemplate(rules)
  if (template) return { kind: 'template', template, count: rules.length }
  return { kind: isAllowlistLayer(rules) ? 'allowlist' : 'narrowed', count: rules.length }
}

/** The Node tools that make a Node useful. */
const NODE_WORK = ['read', 'write', 'edit', 'exec']

/**
 * Whether a layer plainly keeps its Agent from working on the Node it starts on: a deny of that
 * Node, or of the Node tools there, that selects nothing narrower. Reasons, other rules and their
 * number don't matter. It isn't the rule engine: an earlier rule that plainly admits a file or
 * command tool there takes it back, and what it can't tell counts as no refusal.
 */
export function refusesWholeNode(rules: readonly unknown[], node: string): boolean {
  for (const raw of rules) {
    const rule = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    if (rule.enabled === false || rule.op !== undefined) continue
    const selectors = (rule.match && typeof rule.match === 'object' ? rule.match : rule) as Record<string, unknown>
    if (Object.keys(selectors).some(key => ![...RULE_META, 'tool', 'node', 'targetNode'].includes(key))) continue
    const { tool, node: shorthand, targetNode } = selectors
    const source = tool && typeof tool === 'object' && !Array.isArray(tool) ? tool as { source?: unknown; name?: unknown } : { name: tool }
    if (source.source !== undefined && source.source !== 'node') continue
    const { exact, current } = (shorthand && typeof shorthand === 'object' ? shorthand : {}) as { exact?: unknown; current?: unknown }
    // Only the shorthand takes wildcards.
    const here = shorthand === undefined && targetNode === undefined || current === true
      || [...namesOf(exact), ...namesOf(targetNode)].includes(node) || namesOf(shorthand).some(pattern => globMatches(pattern, node))
    if (!here) continue
    if (rule.action !== 'deny') {
      if (source.name === undefined || namesOf(source.name).some(name => NODE_WORK.includes(name))) return false
    } else if (source.name === undefined && (source.source === 'node' || shorthand !== undefined || targetNode !== undefined)) return true
  }
  return false
}

/** The rules a choice puts in force, as far as they are known; a script's are the ones it generates now. */
export const rulesInForce = (choice: PermissionChoice): unknown[] =>
  choice.preset === 'agent' ? expandedAgentRules(choice.source ?? undefined) : (chosenRules(choice) as unknown[] | null) ?? []

/** The layer a choice stands for: null while it is incomplete, `[]` for no rules of its own. */
export function chosenRules(choice: PermissionChoice): AgentRuleLayer | null {
  if (choice.preset === 'none' || choice.preset === 'custom') return []
  if (choice.preset === 'agent') {
    return !choice.source || choice.source.rulesError ? null : choice.source.rules ?? []
  }
  return choice.preset ? PERMISSION_TEMPLATES[choice.preset] : null
}

/**
 * The creator ancestors of `source` whose rules also bind it but aren't part of its own layer. The
 * ones that already apply to `target`, an existing Agent the layer is copied to, aren't missing.
 */
export function uncopiedAncestors(source: AgentSummary, agents: readonly AgentSummary[], target?: AgentSummary): string[] {
  const shared = new Set((target?.creatorChain || []).slice(0, -1))
  return (source.creatorChain || []).slice(0, -1).filter(id => {
    const ancestor = agents.find(agent => agent.id === id)
    return !shared.has(id) && hasOwnLayer(ancestor)
  })
}

const namesOf = (matcher: unknown): string[] => {
  if (typeof matcher === 'string') return [matcher]
  if (Array.isArray(matcher)) return matcher.filter((item): item is string => typeof item === 'string')
  if (!matcher || typeof matcher !== 'object') return []
  const { equals, oneOf } = matcher as { equals?: unknown; oneOf?: unknown }
  return [...namesOf(equals), ...namesOf(oneOf)]
}

const globMatches = (pattern: string, value: string) =>
  new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(value)


/** Whether a Session ID belongs to an Agent. Bare IDs belong to `main`. */
const sessionBelongsTo = (sessionId: string, agentId: string) =>
  sessionId.includes('/') ? sessionId.startsWith(`${agentId}/`) : agentId === 'main'

/** Whether a Session pattern singles out one Agent's Sessions. */
function patternNamesAgent(pattern: string, agentId: string): boolean {
  if (!pattern.includes('*')) return sessionBelongsTo(pattern, agentId)
  return pattern.startsWith(`${agentId}/`) || !pattern.startsWith('*') && globMatches(pattern, `${agentId}/main`)
}

/**
 * IDs of the enabled installation rules that apply to an Agent because they name it or its
 * Sessions. They bind only that Agent, so a copy of its layer doesn't carry them. Main applies the
 * same test when a model creates an Agent (`GlobalRulesNaming`). Only the shorthand `session` takes
 * wildcards; `match.session` lists exact IDs.
 */
export function rulesNamingAgent(rules: readonly unknown[], agentId: string): string[] {
  return rules.flatMap((raw, index) => {
    const rule = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    if (rule.enabled === false) return []
    const explicit = !!rule.match && typeof rule.match === 'object'
    const match = (explicit ? rule.match : rule) as Record<string, unknown>
    const agents = namesOf(match.agent)
    if (agents.length && !agents.includes(agentId)) return []
    const named = match.session === undefined ? agents.length > 0 : namesOf(match.session).some(session => explicit ? !session.includes('*') && sessionBelongsTo(session, agentId) : patternNamesAgent(session, agentId))
    return named ? [typeof rule.id === 'string' ? rule.id : `rule-${index + 1}`] : []
  })
}
