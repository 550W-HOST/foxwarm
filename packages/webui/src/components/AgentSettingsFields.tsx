import { useState, type ReactNode } from 'react'
import { ChevronRight, Plus } from 'lucide-react'
import MultiSelect from './MultiSelect'
import SectionHeading from './SectionHeading'
import SegmentedControl from './SegmentedControl'
import Select from './Select'
import AgentPermissionPicker, { agentOptions, startsWhereRefused } from './AgentPermissionPicker'
import { useAgentSkills } from './useAgentSkills'
import type { WebUiNodeTarget } from '../nodeTargets'
import { agentDisplayName, type AgentCreationRequest, type AgentSettingsChanges, type AgentSummary, type SkillCopy } from '../agentCreation'
import { templateMemory, type AgentTemplate } from '../agentTemplates'
import { chosenRules, NO_EXTRA_LIMITS, type PermissionChoice } from '../agentPermissions'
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

/** What only New agent can choose: a memory source, skills to copy and the first rules. */
export type AgentCreationChoices = {
  memory: 'empty' | 'template' | 'copy' | 'share'
  copyMemoryFrom: string
  copySkills: SkillCopy[]
  permissions: PermissionChoice
  /** Set when New agent started from a purpose template. */
  template?: {
    source: AgentTemplate
    answer: string
    /** The memory as edited; null follows the template and the answer. */
    memory: string | null
    timer: boolean
  }
}

export const DEFAULT_CREATION_CHOICES: AgentCreationChoices = { memory: 'empty', copyMemoryFrom: '', copySkills: [], permissions: NO_EXTRA_LIMITS }

/** What New agent starts with for a template. The first Node other than master is filled in when it needs one. */
export function templateDraft(source: AgentTemplate, nodes: readonly WebUiNodeTarget[], installDefaultNode: string | null | undefined): { settings: AgentSettingsDraft; choices: AgentCreationChoices } {
  const separate = source.needs.includes('node') && (!installDefaultNode || installDefaultNode === 'master')
    ? nodes.find(node => node.id !== 'master' && node.online)?.id : undefined
  return {
    settings: { ...EMPTY_AGENT_SETTINGS, displayName: source.name, description: source.summary, defaultNode: separate || '' },
    choices: { ...DEFAULT_CREATION_CHOICES, memory: 'template', permissions: { preset: source.permissions, source: null }, template: { source, answer: '', memory: null, timer: false } },
  }
}

/** Whether the template's question still changes the memory: not once that was edited or comes from another Agent. */
const asksTemplateQuestion = ({ memory, template }: AgentCreationChoices) => memory === 'template' && !!template?.source.field && template.memory === null

/** The first unfinished choice, or null when New agent can be submitted. */
export function unfinishedCreationChoice(settings: AgentSettingsDraft, choices: AgentCreationChoices): 'memory' | 'permissions' | 'directory' | 'answer' | null {
  if (choices.template?.source.directory && !settings.defaultCwd.trim()) return 'directory'
  if (asksTemplateQuestion(choices) && choices.template!.source.field!.required && !choices.template!.answer.trim()) return 'answer'
  if (choices.memory === 'copy' && !choices.copyMemoryFrom || choices.memory === 'share' && !settings.inheritAgent) return 'memory'
  return chosenRules(choices.permissions) === null ? 'permissions' : null
}

export function agentCreationRequest(agentId: string, settings: AgentSettingsDraft, choices: AgentCreationChoices): AgentCreationRequest {
  const { template } = choices
  return {
    agentId: agentId.trim(),
    settings: agentSettingsChanges({ ...settings, inheritAgent: choices.memory === 'share' ? settings.inheritAgent : '' }),
    ...(choices.memory === 'copy' ? { copyMemoryFrom: choices.copyMemoryFrom } : {}),
    ...(choices.memory === 'template' && template ? { initialMemory: template.memory ?? templateMemory(template.source, template.answer) } : {}),
    ...(template ? { firstMessage: template.source.firstMessage } : {}),
    ...(template?.timer && template.source.timer ? { timer: { cron: template.source.timer.cron, message: template.source.timerMessage! } } : {}),
    copySkills: choices.copySkills,
    rules: chosenRules(choices.permissions) ?? [],
    editRules: choices.permissions.preset === 'custom',
  }
}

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

const labelClass = 'block text-fw-control font-medium text-fw-text-strong'
const controlClass = 'fw-field mt-1'
const hintClass = 'text-fw-small font-normal text-fw-text-muted'
const sectionClass = 'space-y-2 border-t border-fw-border-muted pt-4'

/** What a template's timer sends, as the user will find it in the conversation. */
export function TimerMessage({ text }: { text: string }) {
  const { t } = useI18n()
  return (
    <div data-agent-template-timer-message className="mt-2 rounded-fw-md bg-fw-surface-sunken px-3 py-2 text-fw-control text-fw-text">
      <p className="mb-0.5 text-fw-small text-fw-text-muted">{t('agentCreation.templates.timerSends')}</p>{text}
    </div>
  )
}

const skillKey = (skill: SkillCopy) => `${skill.agent}/${skill.name}`
const overlaps = (left: string, right: string) => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)

/** New agent's skills: what every Agent has, and skills to copy from other Agents. */
function SkillCopyFields({ value, onChange, agents, sharedFrom, disabled }: {
  value: SkillCopy[]
  onChange: (next: SkillCopy[]) => void
  agents: readonly AgentSummary[]
  /** The Agent whose memory, and so skills, the new one shares. */
  sharedFrom?: AgentSummary
  disabled: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [source, setSource] = useState('')
  const { state, reload } = useAgentSkills(open ? source : '')
  const nameOf = (id: string) => agentDisplayName(id, agents.find(agent => agent.id === id))
  // Only skills of Agents can be copied: shared and built-in ones are there anyway.
  const copyable = (state?.catalog?.skills || []).filter(skill => skill.sourceAgent && !skill.overriddenBy)
  const options = copyable.map(skill => {
    const key = skillKey({ agent: source, name: skill.name })
    const taken = value.find(item => skillKey(item) !== key && overlaps(item.name, skill.name))
    return { value: key, label: skill.name, detail: taken ? t('agentCreation.skills.taken', { skill: taken.name, agent: nameOf(taken.agent) }) : skill.description || undefined, disabled: !!taken }
  })
  const known = new Map([...value, ...copyable.map(skill => ({ agent: source, name: skill.name }))].map(item => [skillKey(item), item]))
  return (
    <section className={sectionClass} data-agent-skill-copies>
      <SectionHeading level="inspector" title={t('agentCreation.skills.title')}
        description={sharedFrom ? t('agentCreation.skills.alwaysShared', { agent: agentDisplayName(sharedFrom.id, sharedFrom) }) : t('agentCreation.skills.always')}
        action={open ? undefined : <button type="button" data-agent-copy-skills disabled={disabled || !agents.length} onClick={() => setOpen(true)} className="fw-button fw-button-compact"><Plus aria-hidden="true" className="h-3.5 w-3.5" />{t('agentCreation.skills.copy')}</button>} />
      {open ? <>
        <Select data-agent-skill-source aria-label={t('agentCreation.skills.source')} value={source} disabled={disabled} className="fw-field" searchable={agents.length > 8}
          placeholder={t('agentCreation.skills.chooseSource')} onChange={setSource} options={agentOptions(agents)} />
        {source || value.length ? (
          <MultiSelect id="agent-skill-copies" data-agent-skill-choices aria-label={t('agentCreation.skills.choices')} value={value.map(skillKey)} options={options} disabled={disabled}
            placeholder={t('agentCreation.skills.choose')} chipLabel={key => ({ label: known.get(key)?.name ?? key, detail: nameOf(known.get(key)?.agent ?? '') })}
            emptyLabel={!source ? t('agentCreation.skills.chooseSource') : state?.error ? state.error : state ? t('agentCreation.skills.none', { agent: nameOf(source) }) : t('common.loading')}
            onChange={next => onChange(next.flatMap(key => known.get(key) ?? []))} />
        ) : null}
        {source && state?.error ? <p role="alert" className="text-fw-small text-fw-danger">{state.error} <button type="button" onClick={reload} className="font-medium underline">{t('common.retry')}</button></p> : null}
        <p className={hintClass}>{t('agentCreation.skills.copyHint')}</p>
      </> : null}
    </section>
  )
}

/**
 * The Agent form: name and description, memory, skills, permissions, then Session defaults. New
 * agent passes `creation` to choose memory, skills and permissions; the inspector edits only the
 * memory share and passes summaries, with their own actions, for the other two.
 */
export default function AgentSettingsFields({ value, onChange, creation, agentId, agents, nodes, installDefaultNode = null, idField, inheritanceChain, skillsSummary, permissionsSummary, disabled = false }: {
  value: AgentSettingsDraft
  onChange: (next: AgentSettingsDraft) => void
  creation?: { value: AgentCreationChoices; onChange: (next: AgentCreationChoices) => void }
  /** The edited Agent; empty while creating one. */
  agentId: string
  agents: readonly AgentSummary[]
  nodes: readonly WebUiNodeTarget[]
  /** Installation `agentDefaultNode`, used when the Agent sets no default Node. */
  installDefaultNode?: string | null
  /** New agent's ID, beside the display name. */
  idField?: ReactNode
  inheritanceChain?: ReactNode
  skillsSummary?: ReactNode
  permissionsSummary?: ReactNode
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
  const others = agents.filter(agent => agent.id !== agentId.trim())
  const inheritable = others.filter(agent => agent.inheritable !== false)
  const choose = (patch: Partial<AgentCreationChoices>) => creation?.onChange({ ...creation.value, ...patch })
  const memory = creation?.value.memory
  const template = creation?.value.template
  const setTemplate = (patch: Partial<NonNullable<AgentCreationChoices['template']>>) => template && choose({ template: { ...template, ...patch } })
  const memorySource = agents.find(agent => agent.id === (memory === 'copy' ? creation!.value.copyMemoryFrom : memory === 'share' ? value.inheritAgent : ''))
  const startNodeLabel = placeholderNode ? nodeDisplayName(nodeOptions, placeholderNode) : t('agentCreation.settings.noNode')
  // New agent folds the Session defaults away, except while the permissions ask for another Node.
  const [defaultsOpen, setDefaultsOpen] = useState<boolean | null>(null)
  const nodeRefused = !!creation && startsWhereRefused(creation.value.permissions, placeholderNode)

  const displayName = (
      <label className={labelClass}>
        {t('agentCreation.settings.displayName')}
        <input data-agent-display-name value={value.displayName} disabled={disabled} onChange={event => set({ displayName: event.target.value })} placeholder={agentId.trim() || t('agentCreation.settings.displayNamePlaceholder')} autoComplete="off" className={controlClass} />
      </label>
  )
  const nameFields = (
    <>
      {idField ? <div className="grid gap-3 sm:grid-cols-2">{idField}{displayName}</div> : displayName}
      {template ? null : <label className={labelClass}>
        {t('agentCreation.settings.description')}
        <textarea data-agent-description value={value.description} disabled={disabled} onChange={event => set({ description: event.target.value })} placeholder={t('agentCreation.settings.descriptionPlaceholder')} rows={creation ? 2 : 3} className={`${controlClass} resize-y py-1.5`} style={{ height: 'auto' }} />
      </label>}
    </>
  )
  const defaultFields = (
    <>
      <label className={labelClass}>
        {t('agentCreation.settings.node')}
        <Select data-agent-default-node value={startNode === 'master' && (!installDefault || noMaster) ? '' : startNode} disabled={disabled} onChange={defaultNode => set({ defaultNode })} className={controlClass} options={[
          { value: '', label: installDefault ? t('agentCreation.settings.installationDefault', { node: nodeDisplayName(nodeOptions, installDefault) }) : noMaster ? t('agentCreation.settings.noDefaultNode') : t('agentCreation.settings.defaultNode', { node: nodeDisplayName(nodes, 'master') }) },
          ...(installDefault && !noMaster ? [{ value: 'master', label: nodeDisplayName(nodes, 'master') }] : []),
          ...nodeOptions.filter(node => node.id !== 'master').map(node => ({ value: node.id, label: node.online ? node.displayName : t('agentCreation.settings.offlineNode', { node: node.displayName }) })),
        ]} />
      </label>
      <label className={labelClass}>
        {template?.source.directoryLabel ?? t('agentCreation.settings.cwd')}{template && !template.source.directory ? <span className="font-normal text-fw-text-muted"> {t('agentCreation.optional')}</span> : null}
        <input data-agent-default-cwd value={value.defaultCwd} disabled={disabled} onChange={event => set({ defaultCwd: event.target.value })} placeholder={placeholderNode ? t('agentCreation.settings.cwdPlaceholder', { node: nodeDisplayName(nodeOptions, placeholderNode) }) : undefined} spellCheck={false} autoComplete="off" className={`${controlClass} font-mono`} />
        {creation ? null : <span className={`mt-1 block ${hintClass}`}>{t('agentCreation.settings.cwdHint')}</span>}
      </label>
    </>
  )

  return (
    <div data-agent-settings className="space-y-4">
      {template ? <>
        {nameFields}
        <div className="grid gap-3 sm:grid-cols-2">{defaultFields}</div>
        {asksTemplateQuestion(creation!.value) ? (
          <label className={labelClass}>
            {template.source.fieldLabel}{template.source.field!.required ? null : <span className="font-normal text-fw-text-muted"> {t('agentCreation.optional')}</span>}
            <input data-agent-template-answer value={template.answer} disabled={disabled} onChange={event => setTemplate({ answer: event.target.value })} placeholder={template.source.fieldPlaceholder} autoComplete="off" className={controlClass} />
          </label>
        ) : null}
      </> : creation ? nameFields : <section className="space-y-3"><SectionHeading level="inspector" title={t('agentCreation.settings.identity')} />{nameFields}</section>}

      <section className={sectionClass} data-agent-memory>
        <SectionHeading level="inspector" title={t('agentCreation.settings.memory')} />
        {inheritanceChain}
        {creation ? <>
          <SegmentedControl label={t('agentCreation.settings.memory')} attribute="data-agent-memory-choice" value={creation.value.memory} fill onChange={next => choose({ memory: next })} options={[
            template ? { value: 'template', label: t('agentCreation.memory.template') } : { value: 'empty', label: t('agentCreation.memory.empty') },
            { value: 'copy', label: t('agentCreation.memory.copy') },
            { value: 'share', label: t('agentCreation.memory.share') },
          ]} />
          {memory === 'template' && template ? <textarea data-agent-template-memory aria-label={t('agentCreation.settings.memory')} value={template.memory ?? templateMemory(template.source, template.answer)} disabled={disabled}
            onChange={event => setTemplate({ memory: event.target.value })} rows={6} className="fw-field resize-y py-1.5 text-fw-small leading-relaxed" style={{ height: 'auto' }} /> : null}
          {memory === 'copy' ? <Select data-agent-memory-copy aria-label={t('agentCreation.memory.copySource')} value={creation.value.copyMemoryFrom} disabled={disabled} className="fw-field" searchable={others.length > 8}
            placeholder={t('agentCreation.chooseAgent')} onChange={copyMemoryFrom => choose({ copyMemoryFrom })} options={agentOptions(others)} />
            : memory === 'share' ? <Select data-agent-settings-inherit aria-label={t('agentCreation.settings.inherit')} value={value.inheritAgent} disabled={disabled} className="fw-field" searchable={inheritable.length > 8}
              placeholder={t('agentCreation.chooseAgent')} onChange={inheritAgent => set({ inheritAgent })} options={agentOptions(inheritable)} /> : null}
          {memory === 'copy' ? <p className={hintClass}>{t('agentCreation.memory.copyHint')}</p> : memory === 'share' ? <p className={hintClass}>{t('agentCreation.memory.shareHint')}</p> : null}
        </> : (
          <label className={labelClass}>
            {t('agentCreation.settings.inherit')}
            <Select data-agent-settings-inherit value={value.inheritAgent} disabled={disabled} onChange={inheritAgent => set({ inheritAgent })} className={controlClass} options={[{ value: '', label: t('agentCreation.settings.inheritNone') }, ...agentOptions(inheritable)]} />
          </label>
        )}
      </section>

      {template?.source.timer ? (
        <section className={sectionClass}>
          <SectionHeading level="inspector" title={t('agentCreation.templates.schedule')} />
          <label className="flex items-start gap-2 text-fw-control text-fw-text">
            <input type="checkbox" data-agent-template-timer checked={template.timer} disabled={disabled} onChange={event => setTemplate({ timer: event.target.checked })} className="mt-0.5 h-4 w-4 shrink-0 accent-fw-accent" />
            <span><span className="text-fw-text-strong">{template.source.timerLabel}</span><span className={`mt-0.5 block ${hintClass}`}>{t('agentCreation.templates.timerHint')}</span></span>
          </label>
          <TimerMessage text={template.source.timerMessage!} />
        </section>
      ) : null}

      {template ? null : creation ? <SkillCopyFields value={creation.value.copySkills} onChange={copySkills => choose({ copySkills })} agents={others} sharedFrom={memory === 'share' ? memorySource : undefined} disabled={disabled} />
        : <section className={sectionClass} data-agent-skills-summary><SectionHeading level="inspector" title={t('agentCreation.skills.title')} />{skillsSummary}</section>}

      <section className={sectionClass}>
        <SectionHeading level="inspector" title={t('agentCreation.permissions.title')} />
        {creation ? <AgentPermissionPicker value={creation.value.permissions} onChange={permissions => choose({ permissions })} agents={others} targetId={agentId.trim()} startNode={placeholderNode} startNodeLabel={startNodeLabel} disabled={disabled} /> : permissionsSummary}
      </section>

      {template ? null : creation ? (
        <details data-agent-session-defaults className="group border-t border-fw-border-muted pt-4" open={defaultsOpen ?? nodeRefused}>
          <summary className="flex cursor-pointer select-none list-none items-center gap-1.5 text-fw-control font-semibold text-fw-text-strong [&::-webkit-details-marker]:hidden"
            onClick={event => { event.preventDefault(); setDefaultsOpen(!(defaultsOpen ?? nodeRefused)) }}>
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-fw-text-muted transition-transform duration-fw group-open:rotate-90 motion-reduce:transition-none" />
            {t('agentCreation.settings.sessionDefaults')}
            <span className="ml-auto min-w-0 truncate pl-3 text-fw-small font-normal text-fw-text-muted">{startNodeLabel}</span>
          </summary>
          <div className="mt-3 space-y-3">{defaultFields}</div>
        </details>
      ) : (
        <section className={`${sectionClass} space-y-3`}><SectionHeading level="inspector" title={t('agentCreation.settings.sessionDefaults')} />{defaultFields}</section>
      )}
    </div>
  )
}
