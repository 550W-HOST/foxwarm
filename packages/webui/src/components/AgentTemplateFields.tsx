// New agent's form for a purpose template, written for someone who has never used Foxwarm: only the
// questions the template can't answer itself, what the Agent will be able to do in one line, and
// everything that has a default under More settings. A blank Agent uses AgentSettingsFields.
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import AgentPermissionPicker, { CopyGaps, startsWhereRefused, WarningNote } from './AgentPermissionPicker'
import { agentSettingsChanges, controlClass, EMPTY_AGENT_SETTINGS, FoldedSection, hintClass, labelClass, nodeDisplayName, sectionClass, useStartNode } from './AgentSettingsFields'
import SectionHeading from './SectionHeading'
import Select from './Select'
import { agentDisplayName, validateAgentId, type AgentCreationRequest, type AgentSummary } from '../agentCreation'
import { chosenRules, type PermissionChoice } from '../agentPermissions'
import { templateFirstMessage, templateIdentity, templateMemory, type AgentTemplate } from '../agentTemplates'
import { useI18n } from '../i18n/react'
import { getNodeTargetAvailability, type WebUiNodeTarget } from '../nodeTargets'
import type { ManagementSection } from '../management/sections'

const NodeFolderDialog = lazy(() => import('./NodeFolderDialog'))

export type AgentTemplateDraft = {
  source: AgentTemplate
  name: string
  answer: string
  defaultNode: string
  defaultCwd: string
  permissions: PermissionChoice
  /** The template's own choice of master, which came with the permissions for it and holds only there. */
  onMaster: boolean
  timer: boolean
  /** As set under More settings; null, or an empty name or ID, follows the answers. */
  displayName: string | null
  agentId: string | null
  memory: string | null
}

/** Where the Agent would start: null when the Node directory doesn't list that Node. An offline one is listed. */
export const startingNode = (id: string | null, nodes: readonly WebUiNodeTarget[]): string | null => nodes.some(node => node.id === id) ? id : null

/** What the form starts with. The first Node other than master is filled in when the template needs one. */
export function templateDraft(source: AgentTemplate, nodes: readonly WebUiNodeTarget[], installDefaultNode: string | null | undefined): AgentTemplateDraft {
  const separate = source.needs.includes('node') && (!installDefaultNode || installDefaultNode === 'master' || !startingNode(installDefaultNode, nodes))
    ? nodes.find(node => node.id !== 'master' && node.online)?.id : undefined
  return { source, name: '', answer: '', defaultNode: separate || '', defaultCwd: '', permissions: { preset: source.permissions, source: null }, onMaster: false, timer: false, displayName: null, agentId: null, memory: null }
}

/** The Node the draft asks for; empty for the installation's default. */
export const templateNode = (draft: AgentTemplateDraft): string => draft.onMaster ? 'master' : draft.defaultNode

/** `loading` until the Node directory has answered: where the Agent would start isn't known before. */
export type NodeListState = 'loading' | 'ready' | 'failed'

export type TemplateProblem = 'name' | 'answer' | 'nodeList' | 'node' | 'directory' | 'directoryPath' | 'directoryMissing' | 'directoryNotMade' | 'directoryNoAccess' | 'directoryNotFolder' | 'directoryNoHome' | 'agentId' | 'agentIdTaken' | 'permissions'

/** What only the Node knows about the directory; said under the field. */
const FOLDER_PROBLEMS = { directoryMissing: 'agentCreation.folder.missing', directoryNotMade: 'agentCreation.folder.notMade', directoryNoAccess: 'agentCreation.folder.noAccess', directoryNotFolder: 'agentCreation.folder.notFolder', directoryNoHome: 'agentCreation.folder.noHome' } as const
export const isFolderProblem = (kind: TemplateProblem): kind is keyof typeof FOLDER_PROBLEMS => kind in FOLDER_PROBLEMS

/** Whether the form has to know where the Agent starts before it can be submitted. */
const dependsOnNode = (draft: AgentTemplateDraft) => draft.source.needs.includes('node') || draft.permissions.preset === 'agent' || startsWhereRefused(draft.permissions, 'master')

/** The first thing that keeps the form from being submitted. `startNode`: null for none, undefined while unknown. */
export function templateProblem(draft: AgentTemplateDraft, startNode: string | null | undefined): TemplateProblem | null {
  const { source, defaultCwd } = draft, cwd = defaultCwd.trim()
  if (source.asksName && !draft.name.trim()) return 'name'
  // Once the prompt was edited, the answer is what was written there.
  if (source.field?.required && draft.memory === null && !draft.answer.trim()) return 'answer'
  if (startNode === undefined && dependsOnNode(draft)) return 'nodeList'
  if (startNode === null && source.needs.includes('node') || draft.onMaster && startNode !== 'master' || startsWhereRefused(draft.permissions, startNode ?? null)) return 'node'
  if (source.directory && !cwd) return 'directory'
  if (cwd && !/^(?:\/|~(?:$|[\\/])|[A-Za-z]:[\\/])/.test(cwd)) return 'directoryPath'
  if (draft.agentId?.trim() && validateAgentId(draft.agentId)) return 'agentId'
  return chosenRules(draft.permissions) === null ? 'permissions' : null
}

/** `takenIds`: IDs Main has refused although no listed Agent has them, as after a deletion. */
export function templateCreationRequest(draft: AgentTemplateDraft, agents: readonly AgentSummary[], takenIds: readonly string[]): AgentCreationRequest {
  const { source } = draft, suggested = templateIdentity(source, draft.name, agents, takenIds)
  return {
    agentId: draft.agentId?.trim() || suggested.agentId,
    settings: agentSettingsChanges({ ...EMPTY_AGENT_SETTINGS, displayName: draft.displayName?.trim() || suggested.displayName, description: source.summary, defaultNode: templateNode(draft), defaultCwd: draft.defaultCwd }),
    initialMemory: draft.memory ?? templateMemory(source, draft),
    firstMessage: templateFirstMessage(source, draft),
    ...(draft.timer && source.timer ? { timer: { cron: source.timer.cron, message: source.timerMessage! } } : {}),
    rules: chosenRules(draft.permissions) ?? [],
    editRules: draft.permissions.preset === 'custom',
  }
}

/** What a template's timer sends, as the user will find it in the conversation. */
export function TimerMessage({ text }: { text: string }) {
  const { t } = useI18n()
  return (
    <div data-agent-template-timer-message className="mt-2 rounded-fw-md bg-fw-surface-sunken px-3 py-2 text-fw-control text-fw-text">
      <p className="mb-0.5 text-fw-small text-fw-text-muted">{t('agentCreation.templates.timerSends')}</p>{text}
    </div>
  )
}

export default function AgentTemplateFields({ value, onChange, agents, takenIds, nodes, nodeList, onRetryNodes, installDefaultNode, searchesWeb, problem, onMakeFolder, onOpenSection, disabled = false }: {
  value: AgentTemplateDraft
  onChange: (next: AgentTemplateDraft) => void
  agents: readonly AgentSummary[]
  takenIds: readonly string[]
  /** The registered Nodes; none until the directory has answered. */
  nodes: readonly WebUiNodeTarget[]
  nodeList: NodeListState
  onRetryNodes: () => void
  installDefaultNode: string | null | undefined
  /** Whether the default model searches the web; null while unknown. */
  searchesWeb: boolean | null
  /** What the last attempt to create was refused for; a new object for every attempt. */
  problem: { kind: TemplateProblem } | null
  /** Makes the missing directory and goes on creating the Agent. */
  onMakeFolder: () => void
  /** Opens the section where something that is missing is set up. */
  onOpenSection?: (section: ManagementSection) => void
  disabled?: boolean
}) {
  const { t } = useI18n()
  const { source, permissions } = value
  const set = (patch: Partial<AgentTemplateDraft>) => onChange({ ...value, ...patch })
  const [moreOpen, setMoreOpen] = useState(false)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const [browsing, setBrowsing] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const directoryId = useId()
  const suggested = templateIdentity(source, value.name, agents, takenIds)
  const agentId = value.agentId?.trim() || suggested.agentId

  const { noMaster, installDefault, startNode: start, value: nodeValue, listed } = useStartNode(templateNode(value), nodes, installDefaultNode)
  const known = nodeList === 'ready', startNode = known ? startingNode(start, nodes) : start, needsNode = source.needs.includes('node')
  // Another Node than master takes the template's own permissions again.
  const setNode = (defaultNode: string) => set({ defaultNode, ...(value.onMaster ? { onMaster: false, permissions: { preset: source.permissions, source: null } } : {}) })
  const masterLost = value.onMaster && known && startNode !== 'master'
  useEffect(() => { if (masterLost) setNode(value.defaultNode) }, [masterLost])
  const machineName = (id: string) => id === 'master' ? t('agentCreation.machine.master') : nodeDisplayName(listed, id)
  const machine = (id: string, chosen = id) => {
    const node = listed.find(item => item.id === id), label = machineName(id)
    return { value: chosen, label: node && !node.online ? t('agentCreation.settings.offlineNode', { node: label }) : label, ...(label === id || id === 'master' ? {} : { detail: id }) }
  }
  // An installation default that is gone leaves the Agent without a Node.
  const noDefault = installDefault ? known && !startingNode(installDefault, nodes) : noMaster
  const machines = [
    noDefault ? { value: '', label: t('agentCreation.settings.noNode') } : machine(installDefault ?? 'master', ''),
    ...(installDefault && !noMaster ? [machine('master')] : []),
    ...listed.filter(node => node.id !== 'master' && (node.id !== installDefault || node.id === value.defaultNode)).map(node => machine(node.id)),
  ]
  // An offline Node counts: it is within reach again once it is back.
  const several = nodes.length > 1
  const refused = known && startsWhereRefused(permissions, startNode)
  const noNode = known && startNode === null
  const masterChoice = known && !!source.masterLabel && startNode === 'master' && (refused || value.onMaster)
  const cannotSearch = source.needs.includes('webSearchModel') && searchesWeb === false
  const place = !known || startNode === null ? t('agentCreation.place.none') : startNode === 'master' ? t('agentCreation.place.master') : t('agentCreation.place.node', { node: nodeDisplayName(listed, startNode) })
  const startTarget = listed.find(node => node.id === startNode)
  const canBrowse = known && !!startTarget && getNodeTargetAvailability(startTarget, 'vscode-fs').available

  const asksDirectory = source.directory || !!source.directoryLabel
  const answerFirst = !!source.field?.required
  const edited = value.memory !== null

  const invalid = (...kinds: TemplateProblem[]) => problem && kinds.includes(problem.kind) ? true : undefined
  // A folded part opens when it holds what has to be corrected.
  useEffect(() => {
    if (!problem) return
    const field = problem.kind === 'directoryPath' || isFolderProblem(problem.kind) ? 'directory' : problem.kind === 'agentIdTaken' ? 'agentId' : problem.kind
    if (field === 'agentId' || field === 'directory' && !asksDirectory) setMoreOpen(true)
    if (field === 'permissions') setPermissionsOpen(true)
    const frame = requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-template-field="${field}"]`)?.focus())
    return () => cancelAnimationFrame(frame)
  }, [problem])

  const optional = <span className="font-normal text-fw-text-muted"> {t('agentCreation.optional')}</span>
  const machineField = machines.length > 1 ? (
    <label className={labelClass}>
      {t('agentCreation.settings.node')}
      <Select data-agent-default-node data-template-field="node" value={nodeValue} disabled={disabled} onChange={setNode} className={controlClass} options={machines} />
      <span className={`mt-1 block ${hintClass}`}>{t('agentCreation.machine.hint')}</span>
    </label>
  ) : null
  const folderProblem = problem && isFolderProblem(problem.kind) ? problem.kind : null
  const directoryField = (
    <div>
      <label htmlFor={directoryId} className={labelClass}>{source.directoryLabel ?? t('agentCreation.settings.cwd')}{source.directory ? null : optional}</label>
      <div className="mt-1 flex gap-2">
        <input id={directoryId} data-agent-default-cwd data-template-field="directory" value={value.defaultCwd} disabled={disabled} aria-invalid={folderProblem ? true : invalid('directory', 'directoryPath')} aria-describedby={folderProblem ? `${directoryId}-problem` : undefined} onChange={event => set({ defaultCwd: event.target.value })}
          placeholder={t('agentCreation.folder.placeholder')} spellCheck={false} autoComplete="off" className="fw-field min-w-0 flex-1 font-mono placeholder:font-sans" />
        {canBrowse ? <button type="button" data-agent-choose-folder disabled={disabled} onClick={() => setBrowsing(true)} className="foxwarm-touch-target fw-button shrink-0"><FolderOpen className="h-4 w-4" aria-hidden="true" />{t('agentCreation.folder.choose')}</button> : null}
      </div>
      {folderProblem ? (
        <div id={`${directoryId}-problem`} role="alert" data-agent-folder-problem={folderProblem} className="mt-1 text-fw-small text-fw-danger">
          <p className="break-words">{t(FOLDER_PROBLEMS[folderProblem], { path: value.defaultCwd.trim() })}</p>
          {folderProblem === 'directoryMissing' || folderProblem === 'directoryNotMade' ? <button type="button" data-agent-make-folder disabled={disabled} onClick={onMakeFolder} className="foxwarm-touch-target mt-1 font-medium underline">{t('agentCreation.folder.make')}</button> : null}
        </div>
      ) : source.directoryHint ? <p className={`mt-1 ${hintClass}`}>{source.directoryHint}</p> : null}
      {browsing && startNode ? <Suspense fallback={null}>
        <NodeFolderDialog node={startNode} nodeLabel={machineName(startNode)} initial={value.defaultCwd} onClose={() => setBrowsing(false)} onPick={defaultCwd => { setBrowsing(false); set({ defaultCwd }) }} />
      </Suspense> : null}
    </div>
  )
  const answerField = source.field ? (
    <label className={labelClass}>
      {source.fieldLabel}{source.field.required ? null : optional}
      <textarea data-agent-template-answer data-template-field="answer" value={value.answer} disabled={disabled || edited} aria-invalid={invalid('answer')} onChange={event => set({ answer: event.target.value })} placeholder={source.fieldPlaceholder} rows={2}
        className={`${controlClass} resize-y py-1.5`} style={{ height: 'auto' }} />
      {edited ? <span className={`mt-1 block ${hintClass}`}>{t('agentCreation.templates.answerInPrompt')}</span> : null}
    </label>
  ) : null

  const addNode = onOpenSection ? <button type="button" data-agent-template-add-node data-template-field="node" disabled={disabled} onClick={() => onOpenSection('nodes')} className="font-medium underline">{t('agentCreation.templates.addNode')}</button> : null

  const permissionSource = permissions.preset === 'agent' ? permissions.source : null
  const sameAs = permissionSource && t('agentCreation.ability.sameAs', { agent: agentDisplayName(permissionSource.id, permissionSource) })
  const ability = noNode && permissions.preset !== 'custom' && (sameAs || permissions.preset !== 'agent')
    ? permissions.preset === 'none' ? t(nodes.length ? 'agentCreation.ability.noNodeChosen' : 'agentCreation.ability.noNodeAll')
      : sameAs ? t('common.sentences', { first: sameAs, second: t('agentCreation.ability.noNode') }) : t('agentCreation.ability.noNode')
    : sameAs ? sameAs
    : refused ? t('agentCreation.ability.refused', { place })
    : permissions.preset === 'none' ? t(several ? 'agentCreation.ability.everywhere' : 'agentCreation.ability.all', { place })
    : permissions.preset === 'readOnly' ? t('agentCreation.ability.readOnly', { place })
    : permissions.preset === 'restrictedWorker' ? t('agentCreation.ability.ownMachine', { place })
    : permissions.preset === 'channelAssistant' ? t('agentCreation.ability.chat', { place })
    : permissions.preset === 'custom' ? t('agentCreation.permissions.customHint')
    : t('agentCreation.error.permissionSource')

  return (
    <div ref={root} data-agent-template-fields={source.id} className="space-y-4">
      {source.asksName ? (
        <label className={labelClass}>
          {source.nameLabel}
          <input data-agent-template-name data-template-field="name" value={value.name} disabled={disabled} aria-invalid={invalid('name')} onChange={event => set({ name: event.target.value })} placeholder={source.namePlaceholder} autoComplete="off" className={controlClass} />
        </label>
      ) : null}
      {answerFirst ? answerField : null}
      {machineField}
      {masterChoice ? (
        <div className="rounded-fw-md border border-fw-border px-3 py-2.5">
          <label className="flex items-start gap-2 text-fw-control text-fw-text">
            <input type="checkbox" data-agent-template-on-master data-template-field="node" checked={value.onMaster} disabled={disabled} aria-invalid={invalid('node')} className="mt-0.5 h-4 w-4 shrink-0 accent-fw-accent"
              onChange={event => set({ onMaster: event.target.checked, permissions: { preset: event.target.checked ? 'none' : source.permissions, source: null } })} />
            <span><span className="font-medium text-fw-text-strong">{source.masterLabel}</span><span className={`mt-0.5 block ${hintClass}`}>{t('agentCreation.machine.onMaster')}</span></span>
          </label>
          {several || value.onMaster ? null : <p className={`mt-2 ${hintClass}`}>{t('agentCreation.machine.orAdd')} {addNode}</p>}
        </div>
      ) : refused ? (
        <WarningNote data-permission-node-warning>
          <p>{t(several ? 'agentCreation.machine.refused' : 'agentCreation.machine.missing', { place })}</p>
          {several ? null : addNode}
        </WarningNote>
      ) : noNode && needsNode ? (
        <WarningNote data-agent-needs-node>
          <p>{t(nodes.length ? 'agentCreation.machine.chooseNode' : 'agentCreation.machine.noNode')}</p>
          {nodes.length ? null : addNode}
        </WarningNote>
      ) : !known && dependsOnNode(value) ? (
        <div role="status" data-agent-node-list={nodeList} className={hintClass}>
          {t(nodeList === 'failed' ? 'agentCreation.machine.listFailed' : 'agentCreation.machine.listLoading')}
          {nodeList === 'failed' ? <> <button type="button" data-template-field="nodeList" onClick={onRetryNodes} disabled={disabled} className="font-medium text-fw-accent hover:underline">{t('common.retry')}</button></> : null}
        </div>
      ) : null}
      {asksDirectory ? directoryField : null}
      {answerFirst ? null : answerField}

      {source.timer ? (
        <section className={sectionClass}>
          <label className="flex items-start gap-2 text-fw-control text-fw-text">
            <input type="checkbox" data-agent-template-timer checked={value.timer} disabled={disabled || cannotSearch} aria-describedby={cannotSearch ? `${directoryId}-timer` : undefined} onChange={event => set({ timer: event.target.checked })} className="mt-0.5 h-4 w-4 shrink-0 accent-fw-accent" />
            <span><span className="font-medium text-fw-text-strong">{t('agentCreation.templates.runs', { schedule: source.timerLabel! })}</span>{cannotSearch ? null : <span className={`mt-0.5 block ${hintClass}`}>{t('agentCreation.templates.timerHint')}</span>}</span>
          </label>
          {cannotSearch ? <p id={`${directoryId}-timer`} data-agent-template-timer-needs className={`ml-6 mt-0.5 ${hintClass}`}>
            {t('agentCreation.templates.timerNeedsSearch')} {onOpenSection ? <button type="button" disabled={disabled} onClick={() => onOpenSection('models')} className="font-medium text-fw-accent hover:underline">{t('agentCreation.templates.openModels')}</button> : null}
          </p> : null}
          {value.timer ? <TimerMessage text={source.timerMessage!} /> : null}
        </section>
      ) : null}

      <section className={sectionClass} data-agent-template-permissions>
        <SectionHeading level="inspector" title={t('agentCreation.permissions.title')} description={<span data-agent-template-ability>{ability}</span>}
          action={<button type="button" data-agent-template-permissions-toggle data-template-field="permissions" aria-expanded={permissionsOpen} disabled={disabled} onClick={() => setPermissionsOpen(!permissionsOpen)} className="foxwarm-touch-target fw-button fw-button-ghost fw-button-compact">{t(permissionsOpen ? 'agentCreation.permissions.fold' : 'agentCreation.permissions.edit')}</button>} />
        {permissionsOpen ? <AgentPermissionPicker value={permissions} onChange={next => set({ permissions: next, onMaster: false })} agents={agents} targetId={agentId} startNode={startNode} startNodeLabel={place} explained disabled={disabled} />
          // What a copy of another Agent's permissions leaves out stays in view when this is folded.
          : permissionSource ? <CopyGaps source={permissionSource} agents={agents} targetId={agentId} /> : null}
      </section>

      <FoldedSection data-agent-template-more title={t('agentCreation.templates.more')} open={moreOpen} onToggle={() => setMoreOpen(!moreOpen)}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={labelClass}>
            {t('agentCreation.settings.displayName')}
            <input data-agent-display-name value={value.displayName ?? suggested.displayName} disabled={disabled} onChange={event => set({ displayName: event.target.value })} placeholder={suggested.displayName} autoComplete="off" className={controlClass} />
          </label>
          <label className={labelClass}>
            {t('agentCreation.agentId')}
            <input data-agent-id data-template-field="agentId" value={value.agentId ?? suggested.agentId} disabled={disabled} aria-invalid={invalid('agentId', 'agentIdTaken')} onChange={event => set({ agentId: event.target.value })} placeholder={suggested.agentId} spellCheck={false} autoComplete="off" className={controlClass} />
            <span className={`mt-1 block ${hintClass}`}>{t('agentCreation.agentIdHint')}</span>
          </label>
        </div>
        {asksDirectory ? null : directoryField}
        <label className={labelClass}>
          {t('agentCreation.templates.prompt')}
          <span className={`mt-0.5 block ${hintClass}`}>{t('agentCreation.templates.promptHint')}</span>
          <textarea data-agent-template-memory value={value.memory ?? templateMemory(source, value)} disabled={disabled} onChange={event => set({ memory: event.target.value })} rows={10} className={`${controlClass} resize-y py-1.5 text-fw-small leading-relaxed`} style={{ height: 'auto' }} />
        </label>
        {edited ? <p className={hintClass}>{t('agentCreation.templates.promptEdited')} <button type="button" data-agent-template-memory-reset disabled={disabled} onClick={() => set({ memory: null })} className="font-medium text-fw-accent hover:underline">{t('agentCreation.templates.promptReset')}</button></p> : null}
      </FoldedSection>
    </div>
  )
}
