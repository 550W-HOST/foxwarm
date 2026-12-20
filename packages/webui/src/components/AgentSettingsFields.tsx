import type { ReactNode } from 'react'
import { FolderOpen, IdCard, MemoryStick } from 'lucide-react'
import Select from './Select'
import type { WebUiNodeTarget } from '../nodeTargets'
import type { AgentSettingsChanges, AgentSummary } from '../agentCreation'
import { useI18n } from '../i18n/react'
import { useMasterNodeOffered } from '../masterNode'

/** Mutable Agent settings shared by the New agent dialog and the Agents inspector. */
export type AgentSettingsDraft = {
  displayName: string
  description: string
  inheritAgent: string
  defaultNode: string
  defaultCwd: string
}

export const EMPTY_AGENT_SETTINGS: AgentSettingsDraft = { displayName: '', description: '', inheritAgent: '', defaultNode: '', defaultCwd: '' }

export function agentSettingsDraft(agent: AgentSummary): AgentSettingsDraft {
  return {
    displayName: agent.displayName || '',
    description: agent.description || '',
    inheritAgent: agent.inherit || '',
    defaultNode: agent.defaultNode || '',
    defaultCwd: agent.defaultCwd || '',
  }
}

export function agentSettingsChanges(draft: AgentSettingsDraft): AgentSettingsChanges {
  return {
    // A display name is one line; pasted line breaks become spaces.
    displayName: draft.displayName.replace(/\s*[\r\n]+\s*/g, ' ').trim() || null,
    description: draft.description.trim() || null,
    inheritAgent: draft.inheritAgent || null,
    defaultNode: draft.defaultNode || null,
    defaultCwd: draft.defaultCwd.trim() || null,
  }
}

export function agentSettingsDirty(draft: AgentSettingsDraft, agent: AgentSummary): boolean {
  const next = agentSettingsChanges(draft)
  return next.displayName !== (agent.displayName || null)
    || next.description !== (agent.description || null)
    || next.inheritAgent !== (agent.inherit || null)
    || next.defaultNode !== (agent.defaultNode || null)
    || next.defaultCwd !== (agent.defaultCwd || null)
}

export function nodeDisplayName(nodes: readonly WebUiNodeTarget[], nodeId: string): string {
  return nodes.find(node => node.id === nodeId)?.displayName || nodeId
}

const sectionTitle = 'flex items-center gap-1.5 text-fw-control font-semibold text-fw-text-strong [&>svg]:text-fw-text-muted'
const labelClass = 'mt-2 block text-xs font-medium text-fw-text-muted'
const controlClass = 'mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-surface-sunken px-2.5 py-2 text-sm font-normal text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:cursor-not-allowed disabled:opacity-70 dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-strong'
const hintClass = 'mt-1 block text-[11px] font-normal text-fw-text-muted'

export default function AgentSettingsFields({ value, onChange, agentId, agents, nodes, installDefaultNode = null, inheritanceChain, disabled = false }: {
  value: AgentSettingsDraft
  onChange: (next: AgentSettingsDraft) => void
  /** The edited Agent; empty while creating one. */
  agentId: string
  agents: readonly AgentSummary[]
  nodes: readonly WebUiNodeTarget[]
  /** Installation `agentDefaultNode`, used when the Agent sets no default Node. */
  installDefaultNode?: string | null
  inheritanceChain?: ReactNode
  disabled?: boolean
}) {
  const { t } = useI18n()
  const set = (patch: Partial<AgentSettingsDraft>) => onChange({ ...value, ...patch })
  const known = (id: string) => !id || nodes.some(node => node.id === id)
  const withSaved = (ids: string[]) => {
    // The saved value and the installation default can name the same missing Node.
    const extra = [...new Set(ids.filter(id => !known(id)))].map(id => ({ id, type: 'unknown', displayName: id, online: false, services: {} }) as WebUiNodeTarget)
    return [...nodes, ...extra]
  }
  const startNode = value.defaultNode
  // Without master (confirmed), unset means no Node and master isn't a choice.
  const noMaster = useMasterNodeOffered() === false
  // With an installation default, unset and an explicit master choose different Nodes.
  const installDefault = installDefaultNode && installDefaultNode !== 'master' ? installDefaultNode : null
  const placeholderNode = startNode && !(noMaster && startNode === 'master') ? startNode : installDefault || (noMaster ? null : 'master')
  const nodeOptions = withSaved([value.defaultNode, installDefault || ''])
  const inheritOptions = agents.filter(agent => agent.id !== agentId.trim() && agent.inheritable !== false)

  return (
    <div data-agent-settings className="space-y-4">
      <section>
        <h3 className={sectionTitle}><IdCard className="h-3.5 w-3.5" /> {t('agentCreation.settings.identity')}</h3>
        <label className={labelClass}>
          {t('agentCreation.settings.displayName')}
          <input data-agent-display-name value={value.displayName} disabled={disabled} onChange={event => set({ displayName: event.target.value })} placeholder={agentId.trim() || t('agentCreation.settings.displayNamePlaceholder')} autoComplete="off" className={controlClass} />
        </label>
        <label className={labelClass}>
          {t('agentCreation.settings.description')}
          <textarea data-agent-description value={value.description} disabled={disabled} onChange={event => set({ description: event.target.value })} placeholder={t('agentCreation.settings.descriptionPlaceholder')} rows={3} className={`${controlClass} resize-y`} />
        </label>
      </section>

      <section className="border-t border-fw-border-muted pt-4 dark:border-fw-border">
        <h3 className={sectionTitle}><MemoryStick className="h-3.5 w-3.5" /> {t('agentCreation.settings.memory')}</h3>
        {inheritanceChain}
        <label className={labelClass}>
          {t('agentCreation.settings.inherit')}
          <Select data-agent-settings-inherit value={value.inheritAgent} disabled={disabled} onChange={inheritAgent => set({ inheritAgent })} className={controlClass} options={[{ value: '', label: t('agentCreation.settings.inheritNone') }, ...inheritOptions.map(agent => ({ value: agent.id, label: agent.id }))]} />
        </label>
      </section>

      <section className="border-t border-fw-border-muted pt-4 dark:border-fw-border">
        <h3 className={sectionTitle}><FolderOpen className="h-3.5 w-3.5" /> {t('agentCreation.settings.sessionDefaults')}</h3>
        <label className={labelClass}>
          {t('agentCreation.settings.node')}
          <Select data-agent-default-node value={startNode === 'master' && (!installDefault || noMaster) ? '' : startNode} disabled={disabled} onChange={defaultNode => set({ defaultNode })} className={controlClass} options={[
            { value: '', label: installDefault ? t('agentCreation.settings.installationDefault', { node: nodeDisplayName(nodeOptions, installDefault) }) : noMaster ? t('agentCreation.settings.noDefaultNode') : t('agentCreation.settings.defaultNode', { node: nodeDisplayName(nodes, 'master') }) },
            ...(installDefault && !noMaster ? [{ value: 'master', label: nodeDisplayName(nodes, 'master') }] : []),
            ...nodeOptions.filter(node => node.id !== 'master').map(node => ({ value: node.id, label: node.online ? node.displayName : t('agentCreation.settings.offlineNode', { node: node.displayName }) })),
          ]} />
        </label>
        <label className={labelClass}>
          {t('agentCreation.settings.cwd')}
          <input data-agent-default-cwd value={value.defaultCwd} disabled={disabled} onChange={event => set({ defaultCwd: event.target.value })} placeholder={placeholderNode ? t('agentCreation.settings.cwdPlaceholder', { node: nodeDisplayName(nodeOptions, placeholderNode) }) : undefined} spellCheck={false} autoComplete="off" className={`${controlClass} font-mono`} />
          <span className={hintClass}>{t('agentCreation.settings.cwdHint')}</span>
        </label>
      </section>

    </div>
  )
}
