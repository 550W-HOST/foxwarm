// The permissions choice of New agent and of Change permissions in Management › Agents › Settings:
// what an Agent's own rules are filled with, what that lets it do, and what a copy leaves out.
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { Check, TriangleAlert, X } from 'lucide-react'
import Select, { type SelectOption } from './Select'
import { API_BASE_PATH } from '../config'
import { agentDisplayName, type AgentSummary } from '../agentCreation'
import { describeAgentRules, expandedAgentRules, joinNames, PERMISSION_TEMPLATES, rulesNamingAgent, uncopiedAncestors, type PermissionChoice, type PermissionSummary, type PermissionTemplate } from '../agentPermissions'
import { useMasterNodeOffered } from '../masterNode'
import { useI18n } from '../i18n/react'

// The rule list belongs to Management; New agent loads it only when someone asks for the rules.
const RuleList = lazy(() => import('./SystemAgentLayers').then(module => ({ default: module.RuleList })))

const NAMED_RULES_SHOWN = 4

/** Agents as options: display name first, with the ID beside it when they differ. */
export const agentOptions = (agents: readonly AgentSummary[]): SelectOption[] => agents.map(agent => {
  const label = agentDisplayName(agent.id, agent)
  return { value: agent.id, label, ...(label === agent.id ? {} : { detail: agent.id }) }
})

export function WarningNote({ children, ...rest }: { children: ReactNode } & { [key: `data-${string}`]: string | boolean | undefined }) {
  return (
    <div {...rest} className="flex items-start gap-2 rounded-fw-md bg-fw-warning-surface px-3 py-2 text-fw-small text-fw-warning">
      <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0 space-y-1 break-words">{children}</div>
    </div>
  )
}

/** What a template lets an Agent do and what it refuses, as two short lists. */
function TemplateAbilities({ template }: { template: PermissionTemplate }) {
  const { t } = useI18n()
  const noMaster = useMasterNodeOffered() === false
  const otherNodes = noMaster ? t('agentCreation.permissions.cannot.otherNodes') : t('agentCreation.permissions.cannot.masterAndOthers')
  const worker = template === 'restrictedWorker'
  const can = worker
    ? [t('agentCreation.permissions.can.ownNode'), t('agentCreation.permissions.can.report'), t('agentCreation.permissions.can.skillsAndHistory')]
    : [t('agentCreation.permissions.can.ownNode'), t('agentCreation.permissions.can.chatFiles'), t('agentCreation.permissions.can.skillsAndHistory')]
  const cannot = worker
    ? [otherNodes, t('agentCreation.permissions.cannot.askOrMessage'), t('agentCreation.permissions.cannot.memory'), t('agentCreation.permissions.cannot.rest')]
    : [otherNodes, t('agentCreation.permissions.cannot.otherSessions'), t('agentCreation.permissions.cannot.memory'), t('agentCreation.permissions.cannot.rest')]
  const list = (title: string, items: string[], allowed: boolean) => (
    <div className="min-w-0">
      <p className="text-fw-small font-medium text-fw-text-strong">{title}</p>
      <ul className="mt-1 space-y-1">
        {items.map(item => (
          <li key={item} className="flex items-start gap-1.5 text-fw-small text-fw-text">
            {allowed ? <Check aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fw-success" /> : <X aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fw-danger" />}
            <span className="min-w-0">{item}</span>
          </li>
        ))}
      </ul>
    </div>
  )
  return (
    <div data-permission-abilities={template} className="grid gap-3 rounded-fw-md bg-fw-surface-sunken px-3 py-2.5 sm:grid-cols-2">
      {list(t('agentCreation.permissions.canTitle'), can, true)}
      {list(t('agentCreation.permissions.cannotTitle'), cannot, false)}
    </div>
  )
}

/** The rules themselves, for whoever wants to check them. */
function RulesDisclosure({ rules }: { rules: unknown[] }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <details data-permission-rules onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer select-none text-fw-small font-medium text-fw-text-muted hover:text-fw-text-strong">{t('agentCreation.permissions.showRules', { count: rules.length })}</summary>
      {open ? <div className="mt-2 max-h-64 overflow-y-auto"><Suspense fallback={<p className="text-fw-small text-fw-text-muted">{t('common.loading')}</p>}><RuleList rules={rules} emptyText="" /></Suspense></div> : null}
    </details>
  )
}

type NamedRules = { agentId: string; ids: string[] } | { agentId: string; failed: true }

/** The installation rules that name an Agent, read when it is chosen as the source of a copy. */
function useRulesNaming(agentId: string) {
  const [named, setNamed] = useState<NamedRules | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (!agentId) return
    let live = true
    setNamed(null)
    void fetch(`${API_BASE_PATH}/setup/authorization`).then(async response => {
      const payload = await response.json()
      // An installation without a policy file has no rules; an unusable file can't be checked.
      if (!response.ok || payload.error) throw new Error('unavailable')
      return rulesNamingAgent(Array.isArray(payload.expandedRules) ? payload.expandedRules : [], agentId)
    }).then(ids => { if (live) setNamed({ agentId, ids }) }, () => { if (live) setNamed({ agentId, failed: true }) })
    return () => { live = false }
  }, [agentId, generation])
  return { named: named?.agentId === agentId ? named : null, retry: () => setGeneration(value => value + 1) }
}

/** What binds the source Agent but doesn't come with a copy of its rules. Nothing when it is complete. */
function CopyGaps({ source, agents, target }: { source: AgentSummary; agents: readonly AgentSummary[]; target?: AgentSummary }) {
  const { t } = useI18n()
  const { named, retry } = useRulesNaming(source.id)
  const name = agentDisplayName(source.id, source)
  const ancestors = uncopiedAncestors(source, agents, target)
  const ids = named && 'ids' in named ? named.ids : []
  const failed = !!named && 'failed' in named
  if (!ancestors.length && !ids.length && !failed) return null
  const display = (id: string) => agentDisplayName(id, agents.find(agent => agent.id === id))
  const listed = ids.length > NAMED_RULES_SHOWN
    ? t('agentCreation.permissions.gap.more', { rules: ids.slice(0, NAMED_RULES_SHOWN).join(t('systemAgents.names.separator')), count: ids.length - NAMED_RULES_SHOWN })
    : joinNames(ids)
  return (
    <WarningNote data-permission-gaps>
      {ancestors.length || ids.length ? <p className="font-medium">{t('agentCreation.permissions.gap.title', { agent: name })}</p> : null}
      {ancestors.length ? <p data-permission-gap="ancestors">{t('agentCreation.permissions.gap.ancestors', { agent: name, names: joinNames(ancestors.map(display)) })}</p> : null}
      {ids.length ? <p data-permission-gap="installation" title={ids.join('\n')}>{t('agentCreation.permissions.gap.installation', { agent: name, count: ids.length, rules: listed })}</p> : null}
      {failed ? <p data-permission-gap="unknown">{t('agentCreation.permissions.gap.unknown', { agent: name })} <button type="button" onClick={retry} className="font-medium underline">{t('common.retry')}</button></p> : null}
    </WarningNote>
  )
}

const TEMPLATE_LABEL = { restrictedWorker: 'agentCreation.permissions.restrictedWorker', channelAssistant: 'agentCreation.permissions.channelAssistant' } as const

/** One sentence on what an Agent's current own rules amount to. */
export function usePermissionSummary() {
  const { t } = useI18n()
  return (summary: PermissionSummary): string => summary.kind === 'none' ? t('agentCreation.permissions.summary.none')
    : summary.kind === 'invalid' ? t('agentCreation.permissions.summary.invalid')
    : summary.kind === 'template' ? t('agentCreation.permissions.summary.template', { preset: t(TEMPLATE_LABEL[summary.template]) })
    : summary.kind === 'allowlist' ? t('agentCreation.permissions.summary.allowlist', { count: summary.count })
    : t('agentCreation.permissions.summary.narrowed', { count: summary.count })
}

/** Whether the Agent would start on master under a template that refuses everything there. */
export function startsWhereRefused(choice: PermissionChoice, agents: readonly AgentSummary[], startNode: string | null): boolean {
  if (startNode !== 'master') return false
  if (choice.preset === 'restrictedWorker' || choice.preset === 'channelAssistant') return true
  return choice.preset === 'agent' && describeAgentRules(agents.find(agent => agent.id === choice.sourceAgent)).kind === 'template'
}

export default function AgentPermissionPicker({ value, onChange, agents, target, startNode, startNodeLabel, disabled = false }: {
  value: PermissionChoice
  onChange: (next: PermissionChoice) => void
  agents: readonly AgentSummary[]
  /** The existing Agent whose rules are replaced; absent for a new one, which can also defer its rules. */
  target?: AgentSummary
  /** Where the Agent's new Sessions start; null without a Node. */
  startNode: string | null
  startNodeLabel: string
  disabled?: boolean
}) {
  const { t } = useI18n()
  const summarize = usePermissionSummary()
  const sources = agents.filter(agent => agent.id !== target?.id)
  const source = value.preset === 'agent' ? sources.find(agent => agent.id === value.sourceAgent) : undefined
  const sourceSummary = source ? describeAgentRules(source) : null
  const template = value.preset === 'restrictedWorker' || value.preset === 'channelAssistant' ? value.preset
    : sourceSummary?.kind === 'template' ? sourceSummary.template : null
  const rules = source ? expandedAgentRules(source) : template ? PERMISSION_TEMPLATES[template] : []
  return (
    <div data-agent-permissions className="space-y-2">
      <Select data-agent-permission-preset aria-label={t('agentCreation.permissions.title')} value={value.preset} disabled={disabled} className="fw-field"
        placeholder={t('agentCreation.permissions.choose')}
        onChange={preset => onChange({ preset: preset as PermissionChoice['preset'], sourceAgent: preset === 'agent' ? value.sourceAgent : '' })}
        options={[
          { value: 'none', label: t('agentCreation.permissions.none') },
          { value: 'restrictedWorker', label: t('agentCreation.permissions.restrictedWorker'), detail: t('agentCreation.permissions.restrictedWorkerFor') },
          { value: 'channelAssistant', label: t('agentCreation.permissions.channelAssistant'), detail: t('agentCreation.permissions.channelAssistantFor') },
          ...(sources.length ? [{ value: 'agent', label: t('agentCreation.permissions.sameAsAgent') }] : []),
          ...(target ? [] : [{ value: 'custom', label: t('agentCreation.permissions.custom') }]),
        ]} />
      {value.preset === 'agent' ? (
        <Select data-agent-permission-source aria-label={t('agentCreation.permissions.source')} value={value.sourceAgent} disabled={disabled} className="fw-field" searchable={sources.length > 8}
          placeholder={t('agentCreation.chooseAgent')} onChange={sourceAgent => onChange({ ...value, sourceAgent })}
          options={agentOptions(sources).map((option, index) => sources[index].rulesError ? { ...option, disabled: true, detail: t('agentCreation.permissions.invalidSource') } : option)} />
      ) : null}
      {value.preset === 'none' ? <p className="text-fw-small text-fw-text-muted">{t('agentCreation.permissions.noneHint')}</p>
        : value.preset === 'custom' ? <p className="text-fw-small text-fw-text-muted">{t('agentCreation.permissions.customHint')}</p>
        : source && sourceSummary ? (
          <p data-permission-source-summary className="text-fw-small text-fw-text-muted">
            {sourceSummary.kind === 'none' ? t('agentCreation.permissions.sourceWithoutRules', { agent: agentDisplayName(source.id, source) })
              : t('common.sentences', { first: summarize(sourceSummary), second: t('agentCreation.permissions.copyHint') })}
          </p>
        ) : null}
      {template ? <TemplateAbilities template={template} /> : null}
      {startsWhereRefused(value, agents, startNode) ? <WarningNote data-permission-node-warning><p>{t('agentCreation.permissions.masterWarning', { node: startNodeLabel })}</p></WarningNote> : null}
      {source ? <CopyGaps source={source} agents={agents} target={target} /> : null}
      {rules.length ? <RulesDisclosure rules={rules} /> : null}
    </div>
  )
}
