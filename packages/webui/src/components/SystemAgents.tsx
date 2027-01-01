// System › Agents: the Agents as a creator tree, and an inspector with the Agent's Sessions,
// prompt layers, skills, rule layers and settings.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Bot, ChevronRight, ExternalLink, Lock, Plus, Snowflake, Trash2 } from 'lucide-react'
import { useUnfreezeAgent } from '../agentTransfers'
import AgentSettingsFields, { EMPTY_AGENT_SETTINGS, agentSettingsChanges, agentSettingsDirty, agentSettingsDraft, nodeDisplayName, type AgentSettingsDraft } from './AgentSettingsFields'
import { agentDisplayName, repeatedAgentNames, type AgentSettingsChanges } from '../agentCreation'
import { isAllowlistLayer, joinNames, type AgentRuleLayer } from '../agentPermissions'
import type { WebUiNodeTarget } from '../nodeTargets'
import type { Session } from './SessionListCore'
import { API_BASE_PATH } from '../config'
import { getStatusTone } from './SystemShared'
import { formatRelativeTime, t } from '../i18n'
import { useI18n } from '../i18n/react'
import type { MessageKey } from '../i18n/core'
import { SystemEmptyDetail, SystemSplit, useSystemSplit } from './SystemSplit'
import { PromptLayers, RuleLayers, pill, systemHeading, type InstallationPrompt, type OpenInCode } from './SystemAgentLayers'
import { SessionStateText, sessionShortName } from './SystemSessions'
import { SkillLayers } from './SystemAgentSkills'
import AgentAutomaticRuns, { type AutomaticRunTarget } from './AgentAutomaticRuns'
import AgentSharing from './AgentSharing'
import SaveBar from './SaveBar'
import { ConfirmDialog } from './ConfirmDialog'
import { FinishedTemporaryAgents, TemporaryAgentCleanup } from './TemporaryAgents'
import { AgentPermissionsSummary, AgentSkillsSummary } from './AgentSettingsSummaries'
import { cleanableAgents } from '../temporaryAgents'
import { tooltip } from '../tooltip'

export type AgentRegistryEntry = {
  frozenForTransfer?: boolean
  id: string
  displayName?: string | null
  description?: string | null
  inherit: string | null
  inheritanceChain: string[]
  /** The Agent that created this one, or null for a top-level Agent. */
  createdBy: string | null
  /** Root-first creator ancestry ending with this Agent; null when it can't be resolved. */
  creatorChain: string[] | null
  /** This Agent's own rule layer: a rule list or a `{ script, data? }` generator. */
  rules: AgentRuleLayer
  /** Expanded rule list produced from `rules` (for read-only preview). */
  expandedRules?: unknown[]
  /** Parse error if the stored local rule layer cannot be expanded. */
  rulesError?: string
  ruleCount: number
  inheritable: boolean
  restricted: boolean
  /** Created for delegated work; `archived` once that work has ended. */
  temporary: boolean
  archived: boolean
  isolationMigration: { migratedAt: number | null; automatic: boolean; node: string | null; failClosed?: string } | null
  startingNode?: string | null
  defaultNode: string | null
  defaultCwd: string | null
  sessionCount: number
  activeSessionCount: number
  waitingSessionCount: number
  queuedSessionCount: number
  /** Latest message time of the Agent's Sessions, in milliseconds. */
  lastActivity: number | null
  memoryRoot: string
  memoryFileCount: number
  memoryLastModified: number | null
}

/** `expectedRules`: the layer the change was based on; Main refuses it when another one is stored by then. */
export type AgentRegistryChanges = AgentSettingsChanges | { rules: AgentRuleLayer; expectedRules?: AgentRuleLayer }

export type AgentMemoryFile = { path: string; absolutePath: string; size: number; modifiedAt: number }

export type AgentTab = 'overview' | 'prompt' | 'skills' | 'rules' | 'settings'
const AGENT_TABS = [['overview', 'systemAgents.tab.overview'], ['prompt', 'systemAgents.tab.prompt'], ['skills', 'systemAgents.tab.skills'], ['rules', 'systemAgents.tab.rules'], ['settings', 'systemAgents.tab.settings']] as const satisfies ReadonlyArray<readonly [AgentTab, MessageKey]>

/** Creator-tree order: each Agent after its creator; `main` first, then by name. */
export function creatorTreeOrder(agents: AgentRegistryEntry[]) {
  const ids = new Set(agents.map(agent => agent.id))
  const byParent = new Map<string, AgentRegistryEntry[]>()
  for (const agent of agents) {
    const parent = agent.createdBy && ids.has(agent.createdBy) && agent.createdBy !== agent.id ? agent.createdBy : ''
    byParent.set(parent, [...(byParent.get(parent) || []), agent])
  }
  const rows: Array<{ agent: AgentRegistryEntry; depth: number }> = []
  const seen = new Set<string>()
  const visit = (parent: string, depth: number) => {
    const children = (byParent.get(parent) || []).sort((left, right) => left.id === 'main' ? -1 : right.id === 'main' ? 1 : left.id.localeCompare(right.id))
    for (const agent of children) {
      if (seen.has(agent.id)) continue
      seen.add(agent.id); rows.push({ agent, depth }); visit(agent.id, depth + 1)
    }
  }
  visit('', 0)
  // A creator cycle has no root; list its members at the top level rather than hiding them.
  for (const agent of agents) if (!seen.has(agent.id)) { seen.add(agent.id); rows.push({ agent, depth: 0 }) }
  return rows
}

/** The access sentence, followed by the one naming the ancestors whose rules also apply. */
const withAncestors = (access: string, ancestors: string[]) =>
  ancestors.length ? t('common.sentences', { first: access, second: t('systemAgents.access.ancestors', { names: joinNames(ancestors) }) }) : access

function AgentRulesPill({ agent }: { agent: AgentRegistryEntry }) {
  const { t } = useI18n()
  if (agent.isolationMigration?.failClosed || agent.creatorChain === null) return pill(t('systemAgents.pill.blocked'), 'danger')
  if (agent.restricted) return pill(<><Lock className="h-2.5 w-2.5" />{t('systemAgents.pill.allowlist')}</>, 'warning')
  if (agent.ruleCount) return pill(t('systemAgents.pill.rules', { count: agent.ruleCount }), 'neutral')
  return null
}

function TemporaryPills({ agent }: { agent: AgentRegistryEntry }) {
  const { t } = useI18n()
  return <>{agent.temporary ? <span data-agent-temporary className="contents">{pill(t('systemAgents.pill.temporary'), 'info')}</span> : null}{agent.archived ? <span data-agent-archived className="contents">{pill(t('systemAgents.pill.archived'), 'muted')}</span> : null}</>
}

function AgentRow({ agent, depth, showId, selected, onSelect, onCreateSession }: { agent: AgentRegistryEntry; depth: number; /** Another Agent has the same name. */ showId: boolean; selected: boolean; onSelect: (id: string) => void; onCreateSession?: (id: string) => void }) {
  const { t } = useI18n()
  const active = agent.activeSessionCount
  return (
    <li>
      {/* Selection and focus rings are inset: the list scrolls in its own pane, which clips anything drawn outside the row. */}
      <div role="button" tabIndex={0} data-architecture-agent-id={agent.id} data-architecture-agent-selected={selected ? 'true' : 'false'} data-agent-depth={depth}
        onClick={() => onSelect(agent.id)} onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onSelect(agent.id) } }}
        className={`group flex min-w-0 items-center gap-2 rounded-fw-md py-2 pr-2 outline-none ring-inset focus-visible:ring-2 focus-visible:ring-fw-focus-ring ${selected ? 'bg-fw-accent-surface ring-1 ring-fw-accent-border dark:bg-fw-accent-surface-strong/30' : 'hover:bg-fw-hover'}`}
        style={{ paddingLeft: 10 + depth * 18 }}>
        {depth ? <span className="h-3 w-2.5 shrink-0 self-start border-b border-l border-fw-border-strong" aria-hidden /> : null}
        <span className={`h-2 w-2 shrink-0 rounded-full ${active ? 'bg-fw-accent' : 'bg-fw-border-strong'}`} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span data-agent-name className="truncate text-fw-control font-semibold text-fw-text-strong" title={agent.description ? `${agent.id}\n${agent.description}` : agent.id}>{agentDisplayName(agent.id, agent)}</span>
            {showId ? <span data-agent-row-id className="min-w-0 truncate font-mono text-fw-small text-fw-text-muted">{agent.id}</span> : null}
            <TemporaryPills agent={agent} />
            <AgentRulesPill agent={agent} />
            {agent.frozenForTransfer ? <span data-agent-frozen className="contents">{pill(<><Snowflake className="h-2.5 w-2.5" aria-hidden />{t('systemAgents.pill.frozen')}</>, 'info', t('systemAgents.row.frozenForTransfer'))}</span> : null}
          </div>
          <div className="mt-0.5 truncate text-fw-small text-fw-text-muted">{[agent.inherit ? t('systemAgents.row.memoryFrom', { agent: agent.inherit }) : t('systemAgents.row.ownMemory'), agent.defaultNode ? t('systemAgents.row.startsOn', { node: agent.defaultNode }) : ''].filter(Boolean).join(' · ')}</div>
        </div>
        <div className="shrink-0 text-right text-fw-small tabular-nums text-fw-text-muted">
          {active ? <div className="font-medium text-fw-accent">{t('systemAgents.row.active', { count: active })}</div> : null}
          {agent.waitingSessionCount ? <div>{t('systemOverview.agent.waiting', { count: agent.waitingSessionCount })}</div> : null}
          {!active && !agent.waitingSessionCount ? <div>{t('systemAgents.row.sessions', { count: agent.sessionCount })}</div> : null}
          <div data-agent-last-activity>{agent.lastActivity ? formatRelativeTime(agent.lastActivity) : '—'}</div>
        </div>
        {onCreateSession ? <button type="button" data-agent-row-new-session={agent.id} disabled={!!agent.frozenForTransfer} aria-label={t('systemAgents.newSessionFor', { agent: agentDisplayName(agent.id, agent) })} {...tooltip({ name: t('systemAgents.newSession'), detail: agent.frozenForTransfer ? t('agentCreation.frozen') : undefined })} onClick={event => { event.stopPropagation(); onCreateSession(agent.id) }} className="rounded-md p-1 text-fw-text-muted opacity-0 hover:bg-fw-surface hover:text-fw-text focus:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-fw-text-muted"><Plus className="h-3.5 w-3.5" /></button> : null}
      </div>
    </li>
  )
}

/** The creator tree, then the finished temporary Agents nothing else depends on, folded together. */
function AgentList({ agents, selectedId, onSelect, onCreateSession, onDeleted }: { agents: AgentRegistryEntry[]; selectedId: string | null; onSelect: (id: string) => void; onCreateSession?: (id: string) => void; onDeleted: () => Promise<AgentRegistryEntry[]> }) {
  const finished = useMemo(() => cleanableAgents(agents), [agents])
  const rows = useMemo(() => { const folded = new Set(finished); return creatorTreeOrder(agents.filter(agent => !folded.has(agent))) }, [agents, finished])
  const repeated = useMemo(() => repeatedAgentNames(agents), [agents])
  const row = (agent: AgentRegistryEntry, depth: number) => <AgentRow key={agent.id} agent={agent} depth={depth} showId={repeated.has(agentDisplayName(agent.id, agent))} selected={agent.id === selectedId} onSelect={onSelect} onCreateSession={onCreateSession} />
  return (
    <>
      <ul className="space-y-0.5" data-system-agent-list>{rows.map(({ agent, depth }) => row(agent, depth))}</ul>
      <FinishedTemporaryAgents agents={finished} containsSelection={finished.some(agent => agent.id === selectedId)} onDeleted={onDeleted}>
        {[...finished].sort((left, right) => (right.lastActivity || 0) - (left.lastActivity || 0)).map(agent => row(agent, 0))}
      </FinishedTemporaryAgents>
    </>
  )
}

/**
 * One Agent's Sessions, newest first, from the Agent-filtered catalog query (the System list
 * holds only a bounded window). Loaded rows supply live runtime state.
 */
function useAgentSessions(agent: AgentRegistryEntry, live: Session[]) {
  const [rows, setRows] = useState<Session[] | null>(null)
  useEffect(() => {
    let current = true
    const params = new URLSearchParams({ agent: agent.id, limit: '20', childLimit: '20' })
    void fetch(`${API_BASE_PATH}/session-list/architecture?${params}`).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || `Session query failed (${response.status})`)
      const all: Session[] = [...(payload.roots?.sessions || []), ...((payload.children || []) as Array<{ sessions?: Session[] }>).flatMap(group => group.sessions || [])]
      if (current) setRows([...new Map(all.filter(row => (row.agent || 'main') === agent.id).map(row => [row.id, row])).values()])
    }).catch(() => { if (current) setRows([]) })
    return () => { current = false }
  }, [agent.id, agent.sessionCount, agent.lastActivity])
  return useMemo(() => {
    if (!rows) return null
    const byId = new Map(live.map(row => [row.id, row]))
    return rows.map(row => byId.get(row.id) || row).sort((left, right) => (right.lastMessageTime || 0) - (left.lastMessageTime || 0))
  }, [rows, live])
}

function AgentSessionList({ sessions, total, onInspect, onOpen, onShowAll }: { sessions: Session[] | null; total: number; onInspect: (id: string) => void; onOpen: (id: string) => void; onShowAll: () => void }) {
  const { t } = useI18n()
  const [all, setAll] = useState(false)
  if (!sessions) return <div className="text-xs text-fw-text-muted">{t('common.loading')}</div>
  if (!sessions.length) return <div className="text-xs text-fw-text-muted">{t('systemAgents.sessions.empty')}</div>
  const limit = 8
  return (
    <div>
      <ul className="divide-y divide-fw-border-muted" data-agent-sessions>
        {(all ? sessions : sessions.slice(0, limit)).map(session => (
          <li key={session.id} className="flex min-w-0 items-center gap-2 py-1.5 text-xs" data-agent-session-id={session.id}>
            <span className={`h-2 w-2 shrink-0 rounded-full ${getStatusTone(session)}`} aria-hidden />
            <button type="button" onClick={() => onInspect(session.id)} className="min-w-0 flex-1 truncate text-left font-medium text-fw-text-strong hover:text-fw-accent" title={session.id}>{sessionShortName(session)}</button>
            <SessionStateText session={session} />
            <span className="shrink-0 text-fw-text-muted">{session.lastMessageTime ? formatRelativeTime(session.lastMessageTime) : '—'}</span>
            <button type="button" onClick={() => onOpen(session.id)} aria-label={t('system.sessions.openNamed', { session: session.id })} data-tooltip={t('system.sessions.open')} className="rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text"><ExternalLink className="h-3 w-3" /></button>
          </li>
        ))}
      </ul>
      {/* The inspector loads the newest Sessions; the Sessions section lists all of them. */}
      {total > sessions.length && (all || sessions.length <= limit)
        ? <button type="button" data-agent-sessions-all onClick={onShowAll} className="mt-1 text-xs font-medium text-fw-accent hover:underline">{t('systemAgents.sessions.showAllInSessions', { count: total })}</button>
        : sessions.length > limit ? <button type="button" onClick={() => setAll(value => !value)} className="mt-1 text-xs font-medium text-fw-accent hover:underline">{all ? t('systemAgents.sessions.showFewer') : t('systemAgents.sessions.showAll', { count: sessions.length })}</button> : null}
    </div>
  )
}

function AgentSettingsPanel({ agent, agents, nodes, installDefaultNode, onSave, onDelete, onDeleted, onShowTab }: {
  agent: AgentRegistryEntry; agents: AgentRegistryEntry[]; nodes: WebUiNodeTarget[]; installDefaultNode: string | null
  onSave: (agentId: string, changes: AgentRegistryChanges) => Promise<void>; onDelete: (agentId: string) => Promise<void>
  onDeleted: () => Promise<AgentRegistryEntry[]>; onShowTab: (tab: AgentTab) => void
}) {
  const { t, rich } = useI18n()
  const [draft, setDraft] = useState<AgentSettingsDraft>(EMPTY_AGENT_SETTINGS)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [confirm, setConfirm] = useState('')
  useEffect(() => { setDraft(agentSettingsDraft(agent)); setError(''); setDeleteOpen(false); setConfirm('') }, [agent.id, agent.displayName, agent.description, agent.inherit, agent.defaultNode, agent.defaultCwd])
  const barRef = useRef<HTMLDivElement>(null)
  // The sticky bar can wrap as the pane narrows or a save reports an error. Let focus and
  // scrollIntoView reveal the whole field in both the split pane and the phone scroller.
  useLayoutEffect(() => {
    const bar = barRef.current!
    const section = bar.closest<HTMLElement>('[data-system-section]')!
    const measure = () => section.style.setProperty('--agent-settings-bar-height', `${bar.offsetHeight}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    return () => {
      observer.disconnect()
      section.style.removeProperty('--agent-settings-bar-height')
    }
  }, [])
  const dirty = agentSettingsDirty(draft, agent)
  const run = async (action: () => Promise<void>) => { setSaving(true); setError(''); try { await action() } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) } finally { setSaving(false) } }
  const closeDelete = () => { setDeleteOpen(false); setConfirm('') }
  return (
    <div data-agent-settings={agent.id}>
      <AgentSettingsFields value={draft} onChange={setDraft} agentId={agent.id} agents={agents} nodes={nodes} installDefaultNode={installDefaultNode} disabled={saving}
        skillsSummary={<AgentSkillsSummary agent={agent} onView={() => onShowTab('skills')} />}
        permissionsSummary={<AgentPermissionsSummary agent={agent} agents={agents} startNodeLabel={nodeDisplayName(nodes, agent.startingNode || 'master')} onSave={(rules, expectedRules) => onSave(agent.id, { rules, expectedRules })} onView={() => onShowTab('rules')} />}
        inheritanceChain={<div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-fw-text-muted">{agent.inheritanceChain.map((item, index) => <span key={item} className="inline-flex items-center gap-1"><span className={`rounded px-1.5 py-0.5 ${item === agent.id ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40' : 'bg-fw-neutral-surface dark:bg-fw-surface-raised'}`}>{item}</span>{index < agent.inheritanceChain.length - 1 ? <ChevronRight className="h-3 w-3" /> : null}</span>)}</div>} />
      <div ref={barRef} data-agent-settings-bar className="sticky bottom-0 z-10 mt-4">
        <SaveBar dirty={dirty} saving={saving} surface="surface" saveLabel={t('systemAgents.settings.save')}
          onCancel={() => { setDraft(agentSettingsDraft(agent)); setError('') }}
          onSave={() => { void run(() => onSave(agent.id, agentSettingsChanges(draft))) }}
          status={error ? <span role="alert" className="text-fw-danger">{error}</span> : undefined} />
      </div>
      <section className="mt-5 border-t border-fw-border-muted pt-4">
        {agent.id === 'main' ? <p className="text-xs text-fw-text-muted">{t('systemAgents.settings.mainCannotDelete')}</p> : (
          <button type="button" data-agent-delete onClick={() => setDeleteOpen(true)} className="fw-button fw-button-danger fw-button-compact"><Trash2 className="h-3.5 w-3.5" />{t('systemAgents.settings.delete')}</button>
        )}
      </section>
      {deleteOpen && agent.temporary ? <TemporaryAgentCleanup agents={[agent]} finishedOnly={false} onDeleted={onDeleted} onClose={closeDelete} /> : deleteOpen ? (
        <ConfirmDialog title={t('systemAgents.settings.deleteTitle')} confirmLabel={t('systemAgents.settings.deleteConfirmButton')} confirmDisabled={confirm !== agent.id}
          body={<>
            <p>{rich('systemAgents.settings.deleteConfirm', { count: agent.sessionCount, agent: <strong className="font-mono font-semibold text-fw-text-strong">{agent.id}</strong> })}</p>
            <input data-autofocus data-agent-delete-name value={confirm} onChange={event => setConfirm(event.target.value)} aria-label={t('systemAgents.settings.agentName')} autoComplete="off" spellCheck={false}
              className="mt-3 h-fw-control w-full rounded-fw-control border border-fw-border-strong bg-fw-surface px-2.5 font-mono text-fw-control text-fw-text-strong outline-none focus:border-fw-danger-border focus:ring-2 focus:ring-fw-danger/20" />
          </>}
          onConfirm={() => onDelete(agent.id)} onClose={closeDelete} />
      ) : null}
    </div>
  )
}

export type SystemAgentsProps = {
  phone: boolean
  agents: AgentRegistryEntry[]
  error: string
  /** Every loaded Session, for live state in an Agent's Session list. */
  sessions: Session[]
  nodes: WebUiNodeTarget[]
  installDefaultNode: string | null
  agentFiles: boolean
  installationPrompt: InstallationPrompt
  selectedId: string | null
  onSelect: (agentId: string) => void
  tab: AgentTab
  onTabChange: (tab: AgentTab) => void
  /** A new value opens the selected Agent's details on a narrow pane. */
  detailRequest: number
  toolbar: ReactNode
  onCreateSession: (agentId: string) => void
  onInspectSession: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
  /** Shows the Sessions section filtered to this Agent. */
  onShowAgentSessions: (agentId: string) => void
  /** Opens the timer, webhook or channel behind an automatic run. */
  onOpenAutomaticRun: (target: AutomaticRunTarget) => void
  onOpenInCode: OpenInCode
  onCreateInstallationPrompt: () => Promise<void>
  onOpenSetupAuthorization?: () => void
  onSave: (agentId: string, changes: AgentRegistryChanges) => Promise<void>
  onDelete: (agentId: string) => Promise<void>
  /** Reads the Agents again after temporary ones were deleted. */
  onDeleted: () => Promise<AgentRegistryEntry[]>
}

/** A frozen Agent's state in the inspector, with Unfreeze. */
function FrozenNotice({ agent }: { agent: AgentRegistryEntry }) {
  const { t } = useI18n()
  const unfreeze = useUnfreezeAgent()
  const name = agentDisplayName(agent.id, agent)
  return (
    <div data-agent-frozen-notice className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-fw-info-surface px-3 py-2 text-xs leading-5 text-fw-info dark:bg-fw-info-surface-strong/30">
      <Snowflake className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 basis-48">{t('systemAgents.inspector.frozen')}</span>
      <button type="button" data-agent-unfreeze disabled={unfreeze.busy === agent.id} aria-label={t('agentTransfers.unfreezeLabel', { agent: name })} onClick={() => void unfreeze.unfreeze(agent.id, name)}
        className="shrink-0 rounded-md border border-fw-info-border bg-fw-surface px-2 py-1 font-medium text-fw-text-strong hover:bg-fw-hover disabled:opacity-50">
        {unfreeze.busy === agent.id ? t('agentTransfers.unfreezing') : t('agentTransfers.unfreeze')}
      </button>
      {unfreeze.error ? <p role="alert" className="basis-full text-fw-danger">{unfreeze.error.message}</p> : null}
    </div>
  )
}

function AgentInspector({ agent, props }: { agent: AgentRegistryEntry; props: SystemAgentsProps }) {
  const { t, rich } = useI18n()
  const sessions = useAgentSessions(agent, props.sessions)
  const { tab, onTabChange: setTab } = props
  const showAgent = (id: string) => props.onSelect(id)
  const ancestors = (agent.creatorChain || []).slice(0, -1)
  return (
    <section className="rounded-xl border border-fw-border bg-fw-surface" data-architecture-agent-inspector-id={agent.id}>
      <header className="border-b border-fw-border-muted px-4 pt-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="flex min-w-0 items-baseline gap-2 text-base font-semibold text-fw-text-strong">
              <span className="truncate" data-agent-inspector-name>{agentDisplayName(agent.id, agent)}</span>
              {agent.displayName ? <span className="shrink-0 font-mono text-xs font-normal text-fw-text-muted" data-agent-inspector-id>{agent.id}</span> : null}
              <TemporaryPills agent={agent} />
            </h2>
            {agent.description ? <p data-agent-inspector-description className="mt-1 whitespace-pre-line text-xs leading-5 text-fw-text">{agent.description}</p> : null}
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fw-text-muted">
              <span>{agent.inherit ? rich('systemAgents.inspector.memoryFrom', { agent: <span className="text-fw-text-strong">{agent.inherit}</span> }) : t('systemAgents.inspector.ownMemory')}</span>
              {agent.createdBy ? <span>{rich('systemAgents.inspector.createdBy', { agent: <span className="text-fw-text-strong">{agent.createdBy}</span> })}</span> : null}
              <span>{agent.startingNode === null ? t('composer.node.none') : rich('systemAgents.inspector.startsOn', { node: <span className="text-fw-text-strong">{agent.startingNode || agent.defaultNode || props.installDefaultNode || 'master'}</span> })}</span>
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
          <AgentSharing id={agent.id} />
          <button type="button" data-agent-new-session disabled={!!agent.frozenForTransfer} {...tooltip({ detail: agent.frozenForTransfer ? t('agentCreation.frozen') : undefined })} onClick={() => props.onCreateSession(agent.id)} className="fw-button fw-button-primary fw-button-compact shrink-0 whitespace-nowrap"><Plus className="h-3.5 w-3.5" />{t('systemAgents.newSession')}</button>
          </div>
        </div>
        {agent.frozenForTransfer ? <FrozenNotice agent={agent} /> : null}
        {agent.isolationMigration?.failClosed ? <p data-agent-migration-blocked className="mt-3 rounded-lg bg-fw-warning-surface px-3 py-2 text-xs leading-5 text-fw-warning dark:bg-fw-warning-surface-strong/40">{t('systemAgents.inspector.blocked', { reason: agent.isolationMigration.failClosed })}</p>
          : agent.isolationMigration ? <p data-agent-migration className="mt-2 text-xs leading-5 text-fw-text-muted">{agent.isolationMigration.automatic ? t('systemAgents.inspector.migratedAtStartup') : t('systemAgents.inspector.migrated')}</p> : null}
        <div className="-mb-px mt-3 flex gap-4 overflow-x-auto text-xs" role="tablist" aria-label={t('systemAgents.inspector.details')}>
          {AGENT_TABS.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} data-agent-tab={id} onClick={() => setTab(id)} className={`whitespace-nowrap border-b-2 pb-2 font-medium ${tab === id ? 'border-fw-accent text-fw-text-strong' : 'border-transparent text-fw-text-muted hover:text-fw-text'}`}>
              {t(label)}{id === 'rules' && agent.ruleCount > 0 ? <span className="ml-1 text-fw-text-muted">{agent.ruleCount}</span> : null}
            </button>
          ))}
        </div>
      </header>
      <div className="p-4" role="tabpanel" data-agent-tab-panel={tab}>
        {tab === 'overview' ? (
          <div className="space-y-5">
            <section><h3 className={systemHeading}>{t('systemAgents.inspector.sessions')}</h3><div className="mt-1.5"><AgentSessionList sessions={sessions} total={agent.sessionCount} onInspect={props.onInspectSession} onOpen={props.onOpenSession} onShowAll={() => props.onShowAgentSessions(agent.id)} /></div></section>
            <AgentAutomaticRuns key={agent.id} agent={agent} onOpenSession={props.onOpenSession} onOpen={props.onOpenAutomaticRun} />
            <section data-agent-access>
              <h3 className={systemHeading}>{t('systemAgents.inspector.access')}</h3>
              <p className="mt-1.5 text-xs leading-5 text-fw-text">
                {rich('common.sentences', {
                  first: withAncestors(agent.restricted || isAllowlistLayer(agent.expandedRules ?? (Array.isArray(agent.rules) ? agent.rules : [])) ? t('systemAgents.access.allowlist') : agent.ruleCount > 0 ? t('systemAgents.access.narrowed', { count: agent.ruleCount }) : t('systemAgents.access.inherited'), ancestors),
                  second: <button type="button" className="font-medium text-fw-accent hover:underline" onClick={() => setTab('rules')}>{t('systemAgents.access.viewRules')}</button>,
                })}
              </p>
            </section>
            <section>
              <h3 className={systemHeading}>{t('systemAgents.inspector.prompt')}</h3>
              <p className="mt-1.5 text-xs leading-5 text-fw-text">
                {rich('common.sentences', {
                  first: agent.inheritanceChain.length > 1 ? t('systemAgents.prompt.summaryInherited', { names: joinNames(agent.inheritanceChain.slice(0, -1)) }) : t('systemAgents.prompt.summary'),
                  second: <button type="button" className="font-medium text-fw-accent hover:underline" onClick={() => setTab('prompt')}>{t('systemAgents.prompt.view')}</button>,
                })}
              </p>
            </section>
          </div>
        ) : tab === 'prompt' ? <PromptLayers agent={agent} installation={props.installationPrompt} agentFiles={props.agentFiles} onOpen={props.onOpenInCode} onCreateInstallation={props.onCreateInstallationPrompt} onShowAgent={showAgent} />
          : tab === 'skills' ? <SkillLayers agentId={agent.id} onOpen={props.onOpenInCode} onShowAgent={showAgent} />
          : tab === 'rules' ? <RuleLayers agent={agent} agents={props.agents} onSave={rules => props.onSave(agent.id, { rules })} onShowAgent={showAgent} onOpenSetupAuthorization={props.onOpenSetupAuthorization} />
          : <AgentSettingsPanel agent={agent} agents={props.agents} nodes={props.nodes} installDefaultNode={props.installDefaultNode} onSave={props.onSave} onDelete={props.onDelete} onDeleted={props.onDeleted} onShowTab={setTab} />}
      </div>
    </section>
  )
}

export default function SystemAgents(props: SystemAgentsProps) {
  const { t } = useI18n()
  const split = useSystemSplit(props.phone)
  const agent = props.agents.find(item => item.id === props.selectedId) || null
  useEffect(() => { if (props.detailRequest) split.open() }, [props.detailRequest])
  const select = (id: string) => { props.onSelect(id); split.open() }
  return (
    <SystemSplit split={split} name="agents" backLabel={t('system.section.agents')} detailWidth="minmax(380px,460px)"
      toolbar={<>
        <div className="flex items-center gap-2 px-1">{props.toolbar}</div>
        {props.error ? <div role="alert" className="mt-2 rounded-xl border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">{props.error}</div> : null}
      </>}
      list={props.agents.length ? <AgentList agents={props.agents} selectedId={split.narrow ? null : props.selectedId} onSelect={select} onCreateSession={split.narrow ? undefined : props.onCreateSession} onDeleted={props.onDeleted} />
        : props.error ? null : <div className="rounded-xl border border-dashed border-fw-border-strong py-10 text-center text-sm text-fw-text-muted">{t('systemAgents.empty')}</div>}
      detail={agent ? <AgentInspector key={agent.id} agent={agent} props={props} /> : <SystemEmptyDetail icon={<Bot className="h-6 w-6" />} title={t('systemAgents.select')} />}
    />
  )
}
