// What an Agent's own rule layer is filled with at creation or from Management › Agents › Settings,
// and how a stored layer is described in plain words. A preset is only a way to fill `rules`: the
// saved layer keeps no reference to it, so a layer is recognised by comparing it with the templates.
import channelAssistantRules from '../../../skills/agent-management/references/memory-templates/channel-assistant.rules.json'
import restrictedWorkerRules from '../../../skills/agent-management/references/memory-templates/restricted-worker.rules.json'
import type { AgentSummary } from './agentCreation'
import { t } from './i18n/core'

/** An Agent's stored rule layer: a rule list or a `{ script, data? }` generator. */
export type AgentRuleLayer = unknown[] | { script: string; data?: unknown }

export type PermissionTemplate = 'restrictedWorker' | 'channelAssistant'

export const PERMISSION_TEMPLATES: Record<PermissionTemplate, unknown[]> = {
  restrictedWorker: restrictedWorkerRules,
  channelAssistant: channelAssistantRules,
}

/** `''` until something is chosen; `agent` copies `sourceAgent`'s rules, `custom` is written later on the Rules tab. */
export type PermissionChoice = { preset: '' | 'none' | PermissionTemplate | 'agent' | 'custom'; sourceAgent: string }

export const NO_EXTRA_LIMITS: PermissionChoice = { preset: 'none', sourceAgent: '' }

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

/** Structural equality; a store may return an object's keys in another order. */
function same(left: unknown, right: unknown): boolean {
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
  | { kind: 'invalid' }

/** What an Agent's own layer amounts to. */
export function describeAgentRules(agent: AgentSummary | undefined): PermissionSummary {
  if (agent?.rulesError) return { kind: 'invalid' }
  const rules = expandedAgentRules(agent)
  if (!rules.length) return { kind: 'none' }
  const template = matchingTemplate(rules)
  if (template) return { kind: 'template', template, count: rules.length }
  return { kind: isAllowlistLayer(rules) ? 'allowlist' : 'narrowed', count: rules.length }
}

/** The layer a choice stands for: null while it is incomplete, `[]` for no rules of its own. */
export function chosenRules(choice: PermissionChoice, agents: readonly AgentSummary[]): AgentRuleLayer | null {
  if (choice.preset === 'none' || choice.preset === 'custom') return []
  if (choice.preset === 'agent') {
    const source = agents.find(agent => agent.id === choice.sourceAgent)
    return !source || source.rulesError ? null : source.rules ?? []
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
    return !shared.has(id) && !!ancestor && (!!ancestor.rulesError || expandedAgentRules(ancestor).length > 0)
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

/** Whether a Session ID or pattern singles out one Agent's Sessions. Bare IDs belong to `main`. */
function sessionNamesAgent(pattern: string, agentId: string): boolean {
  if (pattern.startsWith(`${agentId}/`)) return true
  if (pattern.startsWith('*')) return false
  if (!pattern.includes('/') && !pattern.includes('*')) return agentId === 'main'
  return pattern.includes('*') && globMatches(pattern, `${agentId}/main`)
}

/**
 * IDs of the enabled installation rules that apply to an Agent because they name it or its
 * Sessions. They bind only that Agent, so a copy of its layer doesn't carry them. Main applies the
 * same test when a model creates an Agent (`GlobalRulesNaming`).
 */
export function rulesNamingAgent(rules: readonly unknown[], agentId: string): string[] {
  return rules.flatMap((raw, index) => {
    const rule = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    if (rule.enabled === false) return []
    const match = (rule.match && typeof rule.match === 'object' ? rule.match : rule) as Record<string, unknown>
    const agents = namesOf(match.agent)
    if (agents.length && !agents.includes(agentId)) return []
    const named = match.session === undefined ? agents.length > 0 : namesOf(match.session).some(pattern => sessionNamesAgent(pattern, agentId))
    return named ? [typeof rule.id === 'string' ? rule.id : `rule-${index + 1}`] : []
  })
}
