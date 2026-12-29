import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FileCode2, ListChecks } from 'lucide-react'
import { ManagementSectionActions, useManagementNavigator, type ManagementTarget } from '../management/ManagementRuntime'
import type { TimelineScope } from './SessionTimeline'
import type { ManagementSection, SystemSectionId } from '../management/sections'
import type { Session } from './SessionListCore'
import type { TokenUsage } from './TokenUsageDetails'
import AgentCreationMenu from './AgentCreationMenu'
import AcpEditorsPanel from './AcpEditorsPanel'
import SystemNodes, { type SystemNodeLaunch } from './SystemNodes'
import type { useNodePendingApprovals } from './NodeOnboardingModal'
import SystemTimers, { SessionTimersSection } from './SystemTimers'
import SystemWebhooks from './SystemWebhooks'
import SystemUsage from './SystemUsage'
import SystemActivity from './SystemActivity'
import SystemOverview from './SystemOverview'
import type { ActivityFilters } from '../activity'
import type { UsagePeriod } from '../usageOverview'
import SystemAgents, { type AgentRegistryChanges, type AgentRegistryEntry, type AgentTab } from './SystemAgents'
import { installationLocation, type InstallationPrompt, type OpenInCode } from './SystemAgentLayers'
import { SessionFilterBar, SessionInspector, SystemSessionsList } from './SystemSessions'
import { SYSTEM_INSPECTOR_HEADING_CLASS, renderMetaBadge } from './SystemShared'
import { useSessionSelection } from './SessionSelection'
import { createAgent } from '../createAgent'
import { agentDisplayNames, type AgentCreationRequest, type SessionRuntimeSelection } from '../agentCreation'
import { deleteAgent } from '../temporaryAgents'
import { useNodeDirectory } from '../useNodeDirectory'
import { missingNodeTarget, type NodeStartUse, type WebUiNodeTarget } from '../nodeTargets'
import { getSessionRuntimeStateName, isSessionRuntimeActive } from '../sessionRuntimeState'
import { API_BASE_PATH } from '../config'
import { AGENTS_CHANGED_EVENT } from '../agentTransfers'
import { createSessionListRefreshScheduler, requestSessionListStreamOpenResync } from '../sessionListRefresh'
import { BoundedReplayRevisionMismatch, createEpochRows, filterPresentationPathForAgent, mergeDeltaRows, mergeForcedPresentationPath, mergeHttpRows, pruneEpochRows, replayAtomicWindows, replayCursorBranches, replayCursorWindow, trackHttpRowsRequest } from '../boundedSessionReplay'
import { webUiRealtime } from '../realtime'
import { filterArchitectureSessions, getArchitectureSessionModel, getArchitectureSessionNodeId, type ArchitectureStatusFilter } from '../architectureOperations'
import { makeVscodeWebUrl } from '../vscodeWeb'
import { useI18n } from '../i18n/react'
import { useMasterNodeOffered } from '../masterNode'
import { isMember } from '../memberAccess'
import { unarchiveSession, useArchivedSessions, useDetachedRelations } from '../sessionArchive'

// The Timeline shares Chat rendering pieces; load them only when it is opened.
const SessionTimeline = lazy(() => import('./SessionTimeline'))

export type SystemSection = SystemSectionId

export interface SystemViewProps {
  /** The System sections to render, each placed where the Management runtime shows it. */
  targets: ManagementTarget<SystemSection>[]
  /** Shows another Management section, such as Sessions from an Agent's row. */
  navigate: (section: ManagementSection, scope?: TimelineScope) => void
  timelineScope: TimelineScope
  setTimelineScope: (scope: TimelineScope) => void
  /** The latest request to open Activity with filters; its owner outlives this view. */
  activityRequest: { filters: ActivityFilters; period?: 'recent' } | null
  setActivityRequest: (request: { filters: ActivityFilters; period?: 'recent' }) => void
  currentSession?: string
  onSelectSession: (sessionId: string) => void
  onCreateAgent?: (request: AgentCreationRequest) => Promise<void>
  onCreateSession?: (agentId: string, sessionId?: string, runtime?: SessionRuntimeSelection) => Promise<void>
  onAgentsChanged?: () => void | Promise<void>
  onOpenAgentMemory?: OpenInCode
  /** Opens Tool authorization in Management. */
  onOpenSetupAuthorization?: () => void
  /** Opens the Agents section with this Agent's settings; a new nonce repeats the request. */
  agentRequest?: { agent: string; tab: AgentTab; nonce: number } | null
  /** Opens this timer or webhook; a new nonce repeats the request. */
  automationRequest?: { kind: 'timer' | 'webhook'; id: string; nonce: number } | null
  /** Opens the Sessions list filtered by this state; a new nonce repeats the request. */
  sessionsRequest?: { status: ArchitectureStatusFilter; nonce: number } | null
  /** Opens the Usage section for this period; a new nonce repeats the request. */
  onOpenUsage: (period: UsagePeriod) => void
  usageRequest?: { period: UsagePeriod; nonce: number } | null
  /** Code and Terminal actions on Node rows. */
  nodeLaunch?: SystemNodeLaunch
  /** Node approvals the page already watches. */
  nodePendingApprovals?: ReturnType<typeof useNodePendingApprovals>
}

/** The Agents inspector's selection, kept while the system owner is unmounted. */
const agentSelectionMemory: { agent: string | null; tab: AgentTab; request: number } = { agent: null, tab: 'overview', request: 0 }
// The last Sessions filter request applied; like an Agent request, a remount doesn't replay it.
let appliedSessionsRequest = 0
let appliedAutomationRequest = 0

/** Node order in System: master, then online Nodes, then by name. */
function compareDisplayNodes(left: WebUiNodeTarget, right: WebUiNodeTarget) {
  if (left.id === 'master') return -1
  if (right.id === 'master') return 1
  if (left.online !== right.online) return left.online ? -1 : 1
  return left.displayName.localeCompare(right.displayName)
}

/**
 * The System sections of the Management center (Overview, Sessions, Agents, Nodes, Timers,
 * Webhooks, Timeline, Usage, Activity). One instance owns the bounded Session catalog, the Node directory
 * and the Agent registry these sections share, and renders each requested section.
 */
export default function SystemView({
  targets,
  navigate,
  currentSession,
  onSelectSession,
  onCreateAgent,
  onCreateSession,
  onAgentsChanged,
  onOpenAgentMemory,
  onOpenSetupAuthorization,
  agentRequest,
  automationRequest,
  sessionsRequest,
  usageRequest,
  onOpenUsage,
  timelineScope,
  setTimelineScope,
  activityRequest,
  setActivityRequest,
  nodeLaunch,
  nodePendingApprovals,
}: SystemViewProps) {
  const { t, rich } = useI18n()
  const [sessions, setSessions] = useState<Session[]>([])
  const [rootIds, setRootIds] = useState<string[]>([])
  const [rootCursor, setRootCursor] = useState<string | null>(null)
  const [rootTarget, setRootTarget] = useState(50)
  const [childCursors, setChildCursors] = useState<Map<string, string | null>>(new Map())
  const [childTotals, setChildTotals] = useState<Map<string, number>>(new Map())
  const [childIds, setChildIds] = useState<Map<string, string[]>>(new Map())
  const [focusPathIds, setFocusPathIds] = useState<Set<string>>(new Set())
  const [agentCounts, setAgentCounts] = useState<Array<{ agent: string; count: number }>>([])
  const [nodeCounts, setNodeCounts] = useState<Array<{ node: string; count: number }>>([])
  const [globalSummary, setGlobalSummary] = useState<{ total: number; busy: number; queued: number; managed: number } & TokenUsage>({ total: 0, busy: 0, queued: 0, managed: 0, cachedTokens: 0, inputTokens: 0, outputTokens: 0 })
  const [statusCounts, setStatusCounts] = useState<{ all: number; archived: number } | null>(null)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<ArchitectureStatusFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [nodeFilter, setNodeFilter] = useState<string | null>(null)
  const [modelFilter, setModelFilter] = useState<string | null>(null)
  const [inspectedSessionId, setInspectedSessionId] = useState<string | null>(currentSession || null)
  const visible = targets.some(target => target.active)
  const { nodes: nodeTargets, agentDefaultNode, previewSupport, error: nodeTargetsError, loaded: nodeDirectoryLoaded, reload: reloadNodes } = useNodeDirectory({ enabled: visible })
  const masterOffered = useMasterNodeOffered()
  // Before the first load completes or fails, Nodes the directory doesn't list yet are loading, not unavailable.
  const nodeTargetsSettled = nodeDirectoryLoaded || !!nodeTargetsError
  const navigateRef = useRef(navigate); navigateRef.current = navigate
  const setSection = useCallback((next: ManagementSection) => navigateRef.current(next), [])
  const openSection = useManagementNavigator(setSection)
  const agentsActive = targets.some(target => target.section === 'agents' && target.active)
  const [agentRegistry, setAgentRegistry] = useState<AgentRegistryEntry[]>([])
  const pairingAgentNames = useMemo(() => agentDisplayNames(agentRegistry), [agentRegistry])
  // An Agent request applies once; a remount doesn't replay it.
  const pendingAgentRequest = agentRequest && agentRequest.nonce !== agentSelectionMemory.request ? agentRequest : null
  const [selectedRegistryAgentId, setSelectedRegistryAgentId] = useState<string | null>(pendingAgentRequest?.agent || agentSelectionMemory.agent || 'main')
  const [agentFiles, setAgentFiles] = useState(false)
  const [installationPrompt, setInstallationPrompt] = useState<InstallationPrompt>(null)
  const [agentTab, setAgentTab] = useState<AgentTab>(pendingAgentRequest?.tab ?? agentSelectionMemory.tab)
  // Opening a file in Code replaces this tab's content; coming back restores the inspected Agent.
  useEffect(() => { agentSelectionMemory.agent = selectedRegistryAgentId; agentSelectionMemory.tab = agentTab }, [selectedRegistryAgentId, agentTab])
  // Requests that open a selection's details when the pane shows the list alone.
  const [agentDetailRequest, setAgentDetailRequest] = useState(0)
  const [sessionDetailRequest, setSessionDetailRequest] = useState(0)
  useEffect(() => {
    if (!agentRequest || agentRequest.nonce === agentSelectionMemory.request) return
    agentSelectionMemory.request = agentRequest.nonce
    setSelectedRegistryAgentId(agentRequest.agent)
    setAgentTab(agentRequest.tab)
    setAgentDetailRequest(value => value + 1)
  }, [agentRequest?.agent, agentRequest?.nonce])
  useEffect(() => {
    if (!sessionsRequest || sessionsRequest.nonce <= appliedSessionsRequest) return
    appliedSessionsRequest = sessionsRequest.nonce
    setSearchQuery(''); setNodeFilter(null); setModelFilter(null)
    setStatusFilter(sessionsRequest.status)
  }, [sessionsRequest?.status, sessionsRequest?.nonce])
  const [timerRequest, setTimerRequest] = useState<{ id: string } | null>(null)
  const [webhookRequest, setWebhookRequest] = useState<{ id: string } | null>(null)
  useEffect(() => {
    if (!automationRequest || automationRequest.nonce <= appliedAutomationRequest) return
    appliedAutomationRequest = automationRequest.nonce
    const show = automationRequest.kind === 'webhook' ? setWebhookRequest : setTimerRequest
    show({ id: automationRequest.id })
  }, [automationRequest])
  const [timersSessionFilter, setTimersSessionFilter] = useState<string | null>(null)
  const showActivity = useCallback((filters: ActivityFilters, period?: 'recent') => {
    setActivityRequest({ filters, period })
    setSection('activity')
  }, [setSection, setActivityRequest])
  const showSessionTimers = (sessionId: string) => {
    setTimersSessionFilter(sessionId)
    setSection('timers')
  }
  const [agentRegistryError, setAgentRegistryError] = useState('')
  const generationRef = useRef(0)
  const rowStoreRef = useRef(createEpochRows<Session>())
  const branchTargetsRef = useRef(new Map<string, number>())
  const selectedAgentRef = useRef(selectedAgent); selectedAgentRef.current = selectedAgent
  const rootTargetRef = useRef(rootTarget); rootTargetRef.current = rootTarget
  const currentSessionRef = useRef(currentSession); currentSessionRef.current = currentSession
  const invalidationIdentityRef = useRef<string | null>(null)

  const collectArchitectureRoots = async (target: number, agent: string | null) => {
    const result = await replayCursorWindow<Session>({ targetCount: target, pageCap: 100, fetchPage: async (cursor, limit) => {
      const params = new URLSearchParams({ limit: String(limit), childLimit: '10' }); if (agent) params.set('agent', agent); if (cursor) params.set('cursor', cursor)
      const response = await fetch(`${API_BASE_PATH}/session-list/architecture?${params}`); if (!response.ok) throw new Error(`Architecture query failed (${response.status})`)
      const payload = await response.json(); return { ...payload.roots, items: payload.roots?.sessions || [], nextCursor: payload.roots?.nextCursor || null, architecturePayload: payload }
    } })
    const rows = [...result.items]; const ids = new Map<string, string[]>(); const totals = new Map<string, number>(); const cursors = new Map<string, string | null>()
    let summary = globalSummary; let counts = agentCounts; let nodes = nodeCounts; let statuses = statusCounts
    for (const page of result.pages as any[]) { const payload = page.architecturePayload; summary = payload.summary || summary; counts = payload.agentCounts || counts; nodes = payload.nodeCounts || nodes; statuses = payload.statusCounts || statuses
      for (const group of payload.children || []) { ids.set(group.parentSessionId, (group.sessions || []).map((row: Session) => row.id)); totals.set(group.parentSessionId, Number(group.total || 0)); cursors.set(group.parentSessionId, group.nextCursor || null); rows.push(...(group.sessions || [])) } }
    return { rootIds: result.items.map(row => row.id), rootCursor: result.nextCursor, childIds: ids, childTotals: totals, childCursors: cursors, rows, summary, agentCounts: counts, nodeCounts: nodes, statusCounts: statuses, revision: result.revision }
  }

  const collectArchitectureBranches = async (targets: Map<string, number>, agent: string | null, expectedRevision?: string) => replayCursorBranches<Session>({ targets, pageCap: 20, parentBatchCap: 20, expectedRevision,
    fetchBatch: async (parents, limit) => { const response = await fetch(`${API_BASE_PATH}/session-list/children`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'time', limit, ...(agent ? { agent } : {}), parents }) }); if (!response.ok) throw new Error(`Architecture child query failed (${response.status})`)
      const payload = await response.json(); return { reset: payload.reset, revision: payload.revision, groups: (payload.children || []).map((group: any) => ({ parentSessionId: group.parentSessionId, items: group.sessions, nextCursor: group.nextCursor, total: group.total })) } } })

  const collectArchitectureFocus = async (requestedId: string | undefined, selectedAgent: string | null) => {
    if (!requestedId) return { rows: [] as Session[], path: [] as string[], missing: false, revision: undefined as string | undefined }
    const response = await fetch(`${API_BASE_PATH}/session-list/by-id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [requestedId], includePaths: true }) })
    if (!response.ok) throw new Error(`Architecture focus query failed (${response.status})`)
    const payload = await response.json(); const result = payload.results?.[0]
    if (!result?.session) return { rows: [] as Session[], path: [] as string[], missing: true, revision: payload.revision as string | undefined }
    const path = payload.paths?.[requestedId] || [result.session.id]; const rows: Session[] = []
    for (let index = 0; index < path.length; index += 100) { const exactResponse = await fetch(`${API_BASE_PATH}/session-list/by-id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: path.slice(index, index + 100), includePaths: false }) }); if (!exactResponse.ok) throw new Error(`Architecture focus path query failed (${exactResponse.status})`); const exact = await exactResponse.json(); if (payload.revision !== undefined && exact.revision !== payload.revision) throw new BoundedReplayRevisionMismatch(); rows.push(...(exact.results || []).flatMap((item: any) => item.session ? [item.session] : [])) }
    const rowMap = new Map(rows.map(row => [row.id, row])); const filteredPath = filterPresentationPathForAgent(path, rowMap, result.session.id, selectedAgent); const owned = new Set(filteredPath)
    return { rows: rows.filter(row => owned.has(row.id)), path: filteredPath, missing: false, revision: payload.revision as string | undefined }
  }

  const replayArchitecture = async (target: number, branchTargets: Map<string, number>) => trackHttpRowsRequest(rowStoreRef.current, async startEpoch => {
    const generation = ++generationRef.current; const requestAgent = selectedAgentRef.current; const requestFocus = currentSessionRef.current
    const { roots: combined, branches } = await replayAtomicWindows({ loadRoots: async () => { const roots = await collectArchitectureRoots(target, requestAgent); const focus = await collectArchitectureFocus(requestFocus, requestAgent); if (roots.revision !== undefined && focus.revision !== undefined && roots.revision !== focus.revision) throw new BoundedReplayRevisionMismatch(); return { ...roots, focus } },
      loadBranches: combined => { const targets = new Map(branchTargets); for (const parent of combined.focus.path.slice(0, -1)) targets.set(parent, Math.max(1, targets.get(parent) || 0)); return targets.size ? collectArchitectureBranches(targets, requestAgent, combined.revision) : Promise.resolve(new Map<string, { items: Session[]; nextCursor: string | null; total: number }>()) } })
    const { focus, ...roots } = combined
    if (generation !== generationRef.current || selectedAgentRef.current !== requestAgent || currentSessionRef.current !== requestFocus) return
    const ids = new Map(roots.childIds); const totals = new Map(roots.childTotals); const cursors = new Map(roots.childCursors); const rows = [...roots.rows]
    for (const [parent, branch] of branches) { ids.set(parent, branch.items.map(row => row.id)); totals.set(parent, branch.total); cursors.set(parent, branch.nextCursor); rows.push(...branch.items) }
    rows.push(...focus.rows)
    const forced = mergeForcedPresentationPath(roots.rootIds, ids, focus.path); roots.rootIds = forced.rootIds; for (const [parent, children] of forced.childIds) ids.set(parent, children)
    const reachable = new Set(roots.rootIds); let changed = true
    while (changed) { changed = false; for (const [parent, children] of ids) if (reachable.has(parent)) for (const child of children) if (!reachable.has(child)) { reachable.add(child); changed = true } }
    for (const parent of [...branchTargets.keys()]) if (!reachable.has(parent)) { branchTargets.delete(parent); ids.delete(parent); totals.delete(parent); cursors.delete(parent) }
    const keep = new Set([...roots.rootIds, ...[...ids].flatMap(([parent, children]) => [parent, ...children])]); mergeHttpRows(rowStoreRef.current, rows, startEpoch)
    if (focus.missing && requestFocus && (rowStoreRef.current.epochs.get(requestFocus) || 0) <= startEpoch) mergeDeltaRows(rowStoreRef.current, [], [requestFocus])
    pruneEpochRows(rowStoreRef.current, keep)
    setSessions([...rowStoreRef.current.rows.values()]); setRootIds(roots.rootIds); setRootCursor(roots.rootCursor); setRootTarget(target)
    setChildIds(ids); setChildTotals(totals); setChildCursors(cursors); setAgentCounts(roots.agentCounts); setNodeCounts(roots.nodeCounts); setGlobalSummary(roots.summary); setStatusCounts(roots.statusCounts)
    setFocusPathIds(new Set(focus.path))
    branchTargetsRef.current = new Map(branchTargets)
  })

  useEffect(() => {
    branchTargetsRef.current = new Map(); setSessions([]); rowStoreRef.current = createEpochRows<Session>()
    setChildIds(new Map()); setChildTotals(new Map()); setChildCursors(new Map()); setFocusPathIds(new Set()); setRootIds([]); setRootTarget(50)
    void replayArchitecture(50, new Map()).catch(error => console.error('Failed Architecture bootstrap', error))
  }, [selectedAgent])
  useEffect(() => {
    setInspectedSessionId(currentSession || null)
    void replayArchitecture(rootTargetRef.current, new Map(branchTargetsRef.current)).catch(error => console.error('Failed Architecture focus replay', error))
  }, [currentSession])

  const loadAgentRegistry = useCallback(async (): Promise<AgentRegistryEntry[]> => {
    try {
      const response = await fetch(`${API_BASE_PATH}/agents`)
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || t('common.requestFailed', { status: response.status }))
      const nextAgents = Array.isArray(payload.agents) ? payload.agents as AgentRegistryEntry[] : []
      setAgentRegistry(nextAgents)
      setAgentFiles(payload.prompt?.agentFiles === true)
      setInstallationPrompt(payload.prompt?.installation ? { ...payload.prompt.installation, hasOperatorPrompt: payload.prompt.operatorPrompt === true } : null)
      setSelectedRegistryAgentId(previous => previous && nextAgents.some(agent => agent.id === previous) ? previous : nextAgents.find(agent => agent.id === 'main')?.id || nextAgents[0]?.id || null)
      setAgentRegistryError('')
      return nextAgents
    } catch (error) {
      setAgentRegistryError(error instanceof Error ? error.message : String(error))
      return []
    }
  }, [])

  // A transfer or Unfreeze elsewhere changes an Agent's frozen state, or adds an Agent.
  useEffect(() => {
    const onChanged = () => { void loadAgentRegistry() }
    window.addEventListener(AGENTS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(AGENTS_CHANGED_EVENT, onChanged)
  }, [loadAgentRegistry])

  useEffect(() => {
    if (!visible) return
    void loadAgentRegistry()
    if (!agentsActive) return
    const timer = window.setInterval(() => { void loadAgentRegistry() }, 30_000)
    return () => window.clearInterval(timer)
  }, [loadAgentRegistry, agentsActive, visible])

  const architectureSubscriptionIds = useMemo(() => [...rootIds, ...[...childIds].flatMap(([parent, ids]) => [parent, ...ids])].filter((id, index, all) => all.indexOf(id) === index), [rootIds, childIds])
  useEffect(() => {
    if (!visible) return
    const scheduler = createSessionListRefreshScheduler(() => replayArchitecture(rootTargetRef.current, new Map(branchTargetsRef.current)))
    const subscriptionAgent = selectedAgent
    const unsubscribe = webUiRealtime.subscribeSessionList(architectureSubscriptionIds, {
      onOpen: () => requestSessionListStreamOpenResync(scheduler),
      onMessage: data => { if (selectedAgentRef.current !== subscriptionAgent) return
        if (data.type === 'session-list-delta') { mergeDeltaRows(rowStoreRef.current, data.sessions || [], data.deletedIds || []); setSessions([...rowStoreRef.current.rows.values()]) }
        if (data.type === 'session-list-invalidated' || data.type === 'sessions-updated') { const identity = data.eventId !== undefined ? `${data.eventId}:${data.presentationRevision ?? ''}` : null; if (!identity || invalidationIdentityRef.current !== identity) { invalidationIdentityRef.current = identity; scheduler.requestRefresh(); setCatalogRevision(value => value + 1) } }
      },
    })
    return () => { scheduler.dispose(); unsubscribe() }
  }, [visible, selectedAgent, architectureSubscriptionIds.join('\0')])

  // Archived Sessions sit anywhere in the tree, so their filter has its own server list.
  const archivedShown = statusFilter === 'archived'
  const archived = useArchivedSessions({ enabled: visible && archivedShown, agent: selectedAgent, query: searchQuery, revision: catalogRevision })
  const sessionMap = useMemo(() => new Map([...(archivedShown ? archived.rows : []), ...sessions].map(session => [session.id, session])), [sessions, archivedShown, archived.rows])

  const agents = useMemo(() => agentCounts.map(item => ({ name: item.agent, sessionCount: item.count })), [agentCounts])

  // Reset selectedAgent if it no longer exists
  useEffect(() => {
    if (selectedAgent && !agents.some(a => a.name === selectedAgent)) {
      setSelectedAgent(null)
    }
  }, [agents, selectedAgent])

  const filteredSessionSet = useMemo(() => {
    if (!selectedAgent) return null
    return new Set(sessions.filter(s => (s.agent || 'main') === selectedAgent).map(s => s.id))
  }, [sessions, selectedAgent])

  const aliasMap = useMemo(() => {
    const map = new Map<string, string>()

    for (const session of sessions) {
      map.set(session.id, session.id)
      for (const alias of session.aliases || []) {
        map.set(alias, session.id)
      }
    }

    return map
  }, [sessions])

  const normalizedParentMap = useMemo(() => {
    const map = new Map<string, string | null>()

    for (const session of sessions) {
      const resolvedParentId = session.parentSessionId ? aliasMap.get(session.parentSessionId) || null : null
      map.set(
        session.id,
        resolvedParentId && resolvedParentId !== session.id && sessionMap.has(resolvedParentId)
          ? resolvedParentId
          : null,
      )
    }

    return map
  }, [sessions, aliasMap, sessionMap])

  const childrenMap = useMemo(() => {
    const map = new Map<string, Session[]>()
    for (const [parentId, ids] of childIds) map.set(parentId, ids.map(id => sessionMap.get(id))
      .filter((row): row is Session => !!row && (!filteredSessionSet || filteredSessionSet.has(row.id) || focusPathIds.has(row.id))))
    return map
  }, [childIds, sessionMap, filteredSessionSet, focusPathIds])

  const summary = {
    agentCount: agentCounts.length,
    sessionCount: globalSummary.total,
    activeCount: globalSummary.busy,
    waitingCount: sessions.filter(session => getSessionRuntimeStateName(session) === 'waiting').length,
    queuedSessions: globalSummary.queued,
    managedCount: globalSummary.managed,
    totalCachedTokens: globalSummary.cachedTokens,
    totalInputTokens: globalSummary.inputTokens,
    totalOutputTokens: globalSummary.outputTokens,
    cost: globalSummary.cost,
  }

  const visibleSessions = useMemo(
    () => archivedShown ? filterArchitectureSessions(archived.rows, 'archived', '', { nodeId: nodeFilter, model: modelFilter, masterOffered }) : filterArchitectureSessions(sessions, statusFilter, searchQuery, { nodeId: nodeFilter, model: modelFilter, masterOffered })
      .sort((left, right) => (right.lastMessageTime || 0) - (left.lastMessageTime || 0) || left.id.localeCompare(right.id)),
    [sessions, archivedShown, archived.rows, statusFilter, searchQuery, nodeFilter, modelFilter, masterOffered],
  )
  const nodeSessionCounts = useMemo(() => new Map(nodeCounts.map(item => [item.node, Number(item.count) || 0])), [nodeCounts])
  const modelOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const session of archivedShown ? archived.rows : sessions) { const model = getArchitectureSessionModel(session); if (model) counts.set(model, (counts.get(model) || 0) + 1) }
    if (modelFilter && !counts.has(modelFilter)) counts.set(modelFilter, 0)
    return [...counts].sort((left, right) => left[0].localeCompare(right[0])).map(([id, count]) => ({ id, count }))
  }, [sessions, archivedShown, archived.rows, modelFilter])

  const displayNodes = useMemo(() => {
    const byId = new Map(nodeTargets.map(node => [node.id, node]))
    for (const nodeId of nodeSessionCounts.keys()) {
      if (!byId.has(nodeId)) byId.set(nodeId, missingNodeTarget(nodeId, !nodeTargetsSettled))
    }
    return [...byId.values()].sort(compareDisplayNodes)
  }, [nodeTargets, nodeSessionCounts, nodeTargetsSettled])
  // Loaded Sessions per effective Node, counted once per Session list change.
  const loadedNodeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const session of archivedShown ? archived.rows : sessions) { const nodeId = getArchitectureSessionNodeId(session, masterOffered); if (nodeId) counts.set(nodeId, (counts.get(nodeId) || 0) + 1) }
    return counts
  }, [sessions, archivedShown, archived.rows, masterOffered])

  const nodeMap = useMemo(() => new Map(displayNodes.map(node => [node.id, node])), [displayNodes])
  // Where Agents start: the installation default and each Agent's own start Node.
  const startNodes = useMemo(() => {
    const result = new Map<string, NodeStartUse>()
    const use = (id: string) => { let item = result.get(id); if (!item) result.set(id, item = { installation: false, agents: [] }); return item }
    if (agentDefaultNode) use(agentDefaultNode).installation = true
    for (const agent of agentRegistry) if (agent.defaultNode) use(agent.defaultNode).agents.push(agent.id)
    return result
  }, [agentDefaultNode, agentRegistry])
  const inspectedSession = inspectedSessionId ? sessionMap.get(inspectedSessionId) || null : null
  // An archived Session outside the tree window reads its own parent and children.
  const detachedSession = archivedShown && inspectedSession && !rowStoreRef.current.rows.has(inspectedSession.id) ? inspectedSession : null
  const detached = useDetachedRelations(detachedSession, catalogRevision)
  const inspectedParentId = inspectedSession ? normalizedParentMap.get(inspectedSession.id) : null
  const inspectedParent = inspectedParentId ? sessionMap.get(inspectedParentId) || null : null
  const inspectedChildren = inspectedSession ? childrenMap.get(inspectedSession.id) || [] : []
  const inspectedChildTotal = inspectedSession ? childTotals.get(inspectedSession.id) ?? inspectedChildren.length : 0
  const inspectedNodeId = inspectedSession ? getArchitectureSessionNodeId(inspectedSession, masterOffered) : null
  const inspectedNode = inspectedNodeId ? nodeMap.get(inspectedNodeId) || null : null

  const loadSessionRelationships = (sessionId: string, increment = 10) => {
    const targets = new Map(branchTargetsRef.current)
    const loaded = childIds.get(sessionId)?.length || 0
    targets.set(sessionId, Math.max(loaded + increment, targets.get(sessionId) || 0, 10))
    branchTargetsRef.current = targets
    void replayArchitecture(rootTargetRef.current, targets).catch(error => console.error('Failed Architecture relationship replay', error))
  }

  const inspectSession = (sessionId: string) => {
    setInspectedSessionId(sessionId)
    if (!branchTargetsRef.current.has(sessionId)) loadSessionRelationships(sessionId)
  }

  useEffect(() => {
    if (inspectedSessionId && sessionMap.has(inspectedSessionId)) return
    if (currentSession && sessionMap.has(currentSession)) { setInspectedSessionId(currentSession); return }
    const firstActive = sessions.find(isSessionRuntimeActive)
    setInspectedSessionId(firstActive?.id || sessions[0]?.id || null)
  }, [currentSession, inspectedSessionId, sessionMap, sessions])

  const statusFilters: Array<{ id: ArchitectureStatusFilter; label: string; count?: number }> = [
    // Server totals for the chosen Agent; the page's summary already counts the live states.
    { id: 'all', label: t('system.sessions.status.all'), count: statusCounts?.all },
    { id: 'active', label: t('system.sessions.status.active') },
    { id: 'waiting', label: t('system.sessions.status.waiting') },
    { id: 'queued', label: t('system.sessions.status.queued') },
    { id: 'archived', label: t('system.sessions.status.archived'), count: statusCounts?.archived },
  ]


  const createAgentFromRegistry = async (request: AgentCreationRequest) => {
    try {
      if (onCreateAgent) await onCreateAgent(request)
      else {
        const sessionId = await createAgent(request)
        if (!request.editRules) onSelectSession(sessionId)
      }
    } catch (error) {
      // An Agent whose creation stopped halfway is in the list all the same.
      await loadAgentRegistry()
      throw error
    }
    await loadAgentRegistry(); setSelectedRegistryAgentId(request.agentId); await onAgentsChanged?.()
  }

  const createSessionFromRegistry = async (agentId: string, sessionId?: string, runtime: SessionRuntimeSelection = 'foxwarm') => {
    if (onCreateSession) await onCreateSession(agentId, sessionId, runtime)
    else {
      const response = await fetch(`${API_BASE_PATH}/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId, sessionId: sessionId || undefined, runtime }) })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || t('system.agents.error.createSession'))
      if (payload.sessionId) onSelectSession(payload.sessionId)
    }
    await loadAgentRegistry(); await onAgentsChanged?.()
  }

  const openAgentMemory: OpenInCode = (workspace, filePath) => {
    if (onOpenAgentMemory) { onOpenAgentMemory(workspace, filePath); return }
    window.open(makeVscodeWebUrl(API_BASE_PATH, window.location.origin, workspace, filePath ? { openFile: { ...workspace, kind: 'openFile', cwd: workspace.agentFiles ? workspace.path : undefined, path: filePath } } : undefined).toString(), '_blank', 'noopener,noreferrer')
  }

  const saveRegistryAgent = async (agentId: string, changes: AgentRegistryChanges) => {
    const response = await fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(agentId)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) })
    const payload = await response.json().catch(() => ({}))
    if (payload.code === 'AGENT_RULES_CHANGED') {
      await loadAgentRegistry()
      throw new Error(t('agentCreation.permissions.changedMeanwhile'))
    }
    if (!response.ok) throw new Error(payload.error || t('system.agents.error.update'))
    await loadAgentRegistry(); await onAgentsChanged?.()
  }

  const deleteRegistryAgent = async (agentId: string) => {
    await deleteAgent(agentId)
    setSelectedRegistryAgentId(null); await reloadAgents()
  }
  const reloadAgents = async () => { const agents = await loadAgentRegistry(); await onAgentsChanged?.(); return agents }

  const sessionsSummary = [
    { id: 'active' as const, label: 'system.sessions.summary.active' as const, value: summary.activeCount },
    { id: 'waiting' as const, label: 'system.sessions.summary.waiting' as const, value: summary.waitingCount },
    { id: 'queued' as const, label: 'system.sessions.summary.queued' as const, value: summary.queuedSessions },
  ]
  const nodeLabels = useMemo(() => new Map(displayNodes.map(node => [node.id, node.displayName || node.id])), [displayNodes])
  // The node filter is local over loaded rows: it offers the directory, the Nodes loaded Sessions are on and
  // the current filter, so the selected ID stays visible even after it leaves the other two.
  const nodeOptions = useMemo(() => {
    const byId = new Map(nodeTargets.map(node => [node.id, node]))
    for (const nodeId of [...loadedNodeCounts.keys(), ...(nodeFilter ? [nodeFilter] : [])]) {
      if (!byId.has(nodeId)) byId.set(nodeId, nodeMap.get(nodeId) ?? missingNodeTarget(nodeId, !nodeTargetsSettled))
    }
    return [...byId.values()].sort(compareDisplayNodes).map(node => ({ id: node.id, label: node.displayName || node.id, count: loadedNodeCounts.get(node.id) || 0 }))
  }, [nodeTargets, loadedNodeCounts, nodeFilter, nodeMap, nodeTargetsSettled])
  /** Shows a Session in the Sessions list with its details. */
  const showSession = (sessionId: string) => {
    setStatusFilter('all'); setSearchQuery(''); setNodeFilter(null); setModelFilter(null)
    setSection('sessions')
    inspectSession(sessionId)
    setSessionDetailRequest(value => value + 1)
  }
  const showAgentSessions = (agentId: string) => {
    setStatusFilter('all'); setSearchQuery(''); setNodeFilter(null); setModelFilter(null); setSelectedAgent(agentId)
    setSection('sessions')
  }
  const showAgent = (agent: string, tab: AgentTab = 'overview') => {
    setSelectedRegistryAgentId(agent)
    setAgentTab(tab)
    setSection('agents')
    setAgentDetailRequest(value => value + 1)
  }
  const showNodeSessions = (nodeId: string) => {
    setStatusFilter('all'); setSearchQuery(''); setModelFilter(null); setNodeFilter(nodeId)
    setSection('sessions')
  }
  // Creates the empty installation additions file through Code's file route, then opens it.
  const createInstallationPrompt = async () => {
    if (!installationPrompt) return
    const target = installationLocation(installationPrompt.path, agentFiles)
    const params = new URLSearchParams({ ...(target.workspace.agentFiles ? { agentFiles: target.path } : { nodeId: 'master', path: target.path }), create: 'true', overwrite: 'false' })
    const response = await fetch(`${API_BASE_PATH}/vscode-web/fs/write-file?${params}`, { method: 'PUT', body: new Uint8Array() })
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}))
      // Created meanwhile by someone else: open it as it is.
      if (payload.code !== 'FileExists') throw new Error(payload.message || payload.error || t('system.agents.error.createFile', { status: response.status }))
    }
    // Both creation and FileExists establish the target. Opening it must not wait for a
    // second request to list the tenant's Agents.
    setInstallationPrompt({ ...installationPrompt, exists: true })
    openAgentMemory(target.workspace, target.path)
  }
  const managedBadge = summary.managedCount > 0 ? renderMetaBadge(t('system.header.managed', { count: summary.managedCount }), 'active') : null
  // The row stays until the server's next list, which the archive change itself triggers.
  const unarchive = async (sessionId: string) => { await unarchiveSession(sessionId); archived.reload() }
  const renderSessionInspector = () => (
  <SessionInspector
    session={inspectedSession}
    parent={detachedSession ? detached?.parent ?? null : inspectedParent}
    children={detachedSession ? detached?.children ?? [] : inspectedChildren}
    childTotal={detachedSession ? detached?.childTotal ?? 0 : inspectedChildTotal}
    hasMoreChildren={!!(inspectedSession && childCursors.get(inspectedSession.id))}
    current={!!inspectedSession && inspectedSession.id === currentSession}
    node={inspectedNode}
    onInspect={id => sessionMap.has(id) ? inspectSession(id) : onSelectSession(id)}
    onOpen={onSelectSession}
    onUnarchive={isMember() ? undefined : unarchive}
    onLoadMoreChildren={(sessionId) => loadSessionRelationships(sessionId, 20)}
    extra={inspectedSession ? <>
      <SessionTimersSection key={inspectedSession.id} sessionId={inspectedSession.id} onShowTimers={showSessionTimers} />
      <section className="mt-4 flex items-center justify-between gap-2 border-t border-fw-border-muted pt-4" data-session-activity={inspectedSession.id}>
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('system.sessions.activity')}</h3>
        <button type="button" onClick={() => showActivity({ sessionId: inspectedSession.id, tree: true })} className="text-xs font-medium text-fw-accent hover:underline" data-session-activity-open>{t('system.sessions.viewActivity')}</button>
      </section>
    </> : null}
  />
  )
  const selection = useSessionSelection({
    rows: visibleSessions,
    enabled: !isMember() && targets.some(target => target.section === 'sessions' && target.active),
    onChanged: archived.reload,
  })
  const canSelect = !isMember()
  const sessionsHeaderRow = (phone: boolean) => (
    <div className="flex flex-wrap items-center justify-end gap-1 px-1 text-fw-small" data-system-summary="sessions">
      {sessionsSummary.map(item => (
        <button key={item.id} type="button" aria-pressed={statusFilter === item.id}
          onClick={() => setStatusFilter(statusFilter === item.id ? 'all' : item.id)}
          className={`rounded-fw-control px-2 py-1 ${statusFilter === item.id ? 'bg-fw-accent-surface text-fw-accent' : 'text-fw-text-muted hover:bg-fw-hover'}`}>
          {rich(item.label, { value: <strong className="font-semibold tabular-nums text-fw-text-strong">{item.value}</strong> })}
        </button>
      ))}
      {canSelect && !phone && !selection.active ? <button type="button" data-session-select className="fw-button fw-button-compact ml-2" onClick={() => selection.enter()}>
        <ListChecks aria-hidden="true" className="h-4 w-4" /> {t('system.sessions.select')}
      </button> : null}
    </div>
  )
  const sessionsFilterBar = (
  <SessionFilterBar
    filters={{ query: searchQuery, status: statusFilter, agent: selectedAgent, nodeId: nodeFilter, model: modelFilter }}
    onChange={patch => {
      if (patch.query !== undefined) setSearchQuery(patch.query)
      if (patch.status !== undefined) setStatusFilter(patch.status)
      if (patch.agent !== undefined) setSelectedAgent(patch.agent)
      if (patch.nodeId !== undefined) setNodeFilter(patch.nodeId)
      if (patch.model !== undefined) setModelFilter(patch.model)
    }}
    statusOptions={statusFilters}
    agents={agents}
    totalSessions={summary.sessionCount}
    nodes={nodeOptions}
    models={modelOptions}
    usage={{ cachedTokens: summary.totalCachedTokens, inputTokens: summary.totalInputTokens, outputTokens: summary.totalOutputTokens, cost: summary.cost }}
  />
  )
  const sessionToolbar = (phone: boolean) => <div className="space-y-3">{sessionsHeaderRow(phone)}{sessionsFilterBar}</div>
  // The list holds a bounded window: say how much of it is shown and how much exists.
  const sessionLoadMore = archivedShown ? (
    archived.hasMore ? <>
      <div className="border-t border-fw-border-muted px-3 py-2 text-fw-small tabular-nums text-fw-text-muted" data-system-session-count>{t('system.sessions.archivedShown', { count: archived.rows.length, total: archived.total })}</div>
      <button type="button" data-archived-load-more onClick={archived.loadMore} className="min-h-11 w-full border-t border-fw-border-muted px-3 text-fw-control font-medium text-fw-accent hover:bg-fw-hover md:min-h-9">{t('system.sessions.archivedMore')}</button>
    </> : null
  ) : (
    <>
      {/* Only worth a line when the list doesn't show every Session. */}
      {visibleSessions.length < (statusCounts?.all ?? summary.sessionCount) ? <div className="flex items-center justify-between border-t border-fw-border-muted px-3 py-2 text-fw-small tabular-nums text-fw-text-muted" data-system-session-count>
        <span>{t('system.sessions.loadedCount', { count: sessions.length, visible: visibleSessions.length, total: statusCounts?.all ?? summary.sessionCount })}</span>
      </div> : null}
      {rootCursor ? <button type="button" onClick={() => { void replayArchitecture(rootTargetRef.current + 50, new Map(branchTargetsRef.current)) }} className="w-full border-t border-fw-border-muted px-3 py-2.5 text-sm font-medium text-fw-accent hover:bg-fw-hover">{t('system.sessions.loadMoreRoots', { count: 50 })}</button> : null}
    </>
  )
  // New agent is the section's primary action; a new Session starts from an Agent's details.
  const agentToolbar = (
    <>
      <ManagementSectionActions>
        <AgentCreationMenu kind="agent" agents={agentRegistry} currentAgent={selectedRegistryAgentId || undefined} triggerLabel={t('agentCreation.title.agent')}
          triggerClassName="fw-button fw-button-primary fw-button-compact" onCreateAgent={createAgentFromRegistry} onCreateSession={createSessionFromRegistry} onShowAgent={showAgent} onOpenSection={setSection} />
      </ManagementSectionActions>
      <span className="text-fw-small tabular-nums text-fw-text-muted" data-system-summary="agents">{t('system.agents.count', { count: agentRegistry.length || summary.agentCount })}</span>
    </>
  )
  const inspectSessionFromSection = (sessionId: string) => sessionMap.has(sessionId) ? showSession(sessionId) : onSelectSession(sessionId)
  const renderSection = (section: SystemSection, phone: boolean) => (
    section === 'overview' ? (
      <div className={phone ? 'pb-4' : 'flex min-h-full flex-col pb-4'}>
        {managedBadge && <ManagementSectionActions>{managedBadge}</ManagementSectionActions>}
        <SystemOverview phone={phone} onShowTimeline={sessionId => navigate('timeline', { sessionId: sessionId || currentSession, connectedOnly: !!sessionId })}
          onOpenSession={onSelectSession} onInspectSession={inspectSessionFromSection} onShowAgent={agent => showAgent(agent)}
          onShowNodes={() => setSection('nodes')} onShowSection={section => section === 'usage' ? onOpenUsage('today') : setSection(section)} onShowActivity={showActivity} />
      </div>
    ) : section === 'timeline' ? (
      <Suspense fallback={<div className="p-6 text-fw-ui text-fw-text-muted">{t('system.sessions.loadingTimeline')}</div>}>
        <SessionTimeline scope={timelineScope} onScopeChange={setTimelineScope} currentSession={currentSession} onSelectSession={onSelectSession} />
      </Suspense>
    ) : section === 'sessions' ? (
      <>
        {(managedBadge || phone && canSelect) && <ManagementSectionActions>
          {managedBadge}
          {phone && canSelect && !selection.active ? <button type="button" data-session-select aria-label={t('system.sessions.select.label')} data-tooltip className="fw-button fw-button-ghost inline-flex h-11 w-11 items-center justify-center p-0" onClick={() => selection.enter()}>
            <ListChecks aria-hidden="true" className="h-5 w-5" />
          </button> : null}
        </ManagementSectionActions>}
          <SystemSessionsList
            phone={phone}
            detailRequest={sessionDetailRequest}
            toolbar={sessionToolbar(phone)}
            selection={isMember() ? undefined : selection}
            sessions={visibleSessions}
            selectedId={inspectedSessionId}
            currentId={currentSession}
            nodeLabels={nodeLabels}
            onSelect={inspectSession}
            onOpen={onSelectSession}
            footer={sessionLoadMore}
            onUnarchive={archivedShown && !isMember() ? unarchive : undefined}
            notice={archivedShown && archived.error ? <p role="alert" className="flex items-center justify-between gap-3 px-3 py-2 text-fw-control text-fw-danger">{archived.error}<button type="button" className="fw-button fw-button-compact" onClick={archived.reload}>{t('common.retry')}</button></p> : null}
            empty={!archivedShown ? undefined : !archived.loaded ? t('common.loading') : archived.total === 0 && !searchQuery.trim() ? t('system.sessions.noArchived') : undefined}
            detail={renderSessionInspector()}
          />
      </>
    ) : section === 'agents' ? (
      <SystemAgents
        phone={phone}
        agents={agentRegistry}
        error={agentRegistryError}
        sessions={sessions}
        nodes={nodeTargets}
        installDefaultNode={agentDefaultNode}
        agentFiles={agentFiles}
        installationPrompt={installationPrompt}
        selectedId={selectedRegistryAgentId}
        onSelect={setSelectedRegistryAgentId}
        tab={agentTab}
        onTabChange={setAgentTab}
        detailRequest={agentDetailRequest}
        toolbar={agentToolbar}
        onCreateSession={agentId => {
          // A freeze made elsewhere can still refuse it; say so rather than fail silently.
          createSessionFromRegistry(agentId).catch(error => window.alert(error instanceof Error && error.message ? error.message : t('system.agents.error.createSession')))
        }}
        onInspectSession={showSession}
        onOpenSession={onSelectSession}
        onShowAgentSessions={showAgentSessions}
        onOpenAutomaticRun={target => {
          if (target.timerId) setTimerRequest({ id: target.timerId })
          if (target.webhookId) setWebhookRequest({ id: target.webhookId })
          setSection(target.section)
        }}
        onOpenInCode={openAgentMemory}
        onCreateInstallationPrompt={createInstallationPrompt}
        onOpenSetupAuthorization={onOpenSetupAuthorization}
        onSave={saveRegistryAgent}
        onDelete={deleteRegistryAgent}
        onDeleted={reloadAgents}
      />
    ) : section === 'webhooks' ? (
      <>
        {/* Webhooks are read-only here; they are defined in the config file. */}
        <ManagementSectionActions>
          <button type="button" data-webhooks-edit-config aria-label={t('management.webhooks.editConfig')} data-tooltip onClick={() => setSection('config')} className="inline-flex items-center gap-1.5 rounded-md border border-fw-border px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover">
            <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" /><span className="management-action-label">{t('management.webhooks.editConfig')}</span>
          </button>
        </ManagementSectionActions>
        <SystemWebhooks phone={phone} request={webhookRequest} onRequestShown={() => setWebhookRequest(null)} onInspectSession={inspectSessionFromSection} onOpenSession={onSelectSession} />
      </>
    ) : section === 'usage' ? (
      <div className="pb-4"><SystemUsage request={usageRequest} onOpenSession={onSelectSession} /></div>
    ) : section === 'activity' ? (
      <div className="pb-4"><SystemActivity request={activityRequest} onOpenSession={onSelectSession} /></div>
    ) : section === 'timers' ? (
      <SystemTimers phone={phone} request={timerRequest} onRequestShown={() => setTimerRequest(null)} sessionFilter={timersSessionFilter} onSessionFilterChange={setTimersSessionFilter} onInspectSession={inspectSessionFromSection} onOpenSession={onSelectSession} />
    ) : (
      <>
        {nodeTargetsError ? <ManagementSectionActions>{renderMetaBadge(t('system.header.nodeStatusUnavailable'), 'warning')}</ManagementSectionActions> : null}
        <SystemNodes nodes={nodeTargets} previewSupport={previewSupport} loaded={nodeTargetsSettled} directoryLoaded={nodeDirectoryLoaded} error={nodeTargetsError} sessions={sessions} sessionCounts={nodeSessionCounts} startNodes={startNodes} phone={phone} onNodesChanged={reloadNodes} onShowSessions={showNodeSessions} launch={nodeLaunch} pending={nodePendingApprovals} onOpenConfig={() => setSection('config')}
          onOpenPermissions={nodeId => openSection({ section: 'authorization', focus: { authorizationNode: nodeId } })} />
        <AcpEditorsPanel agentNames={pairingAgentNames} directory={nodeTargets} />
      </>
    )
  )

  // Desktop sections scroll below the section header, or fill it and scroll their list and
  // details separately. Phones scroll the whole page beneath the floating page header.
  return <>{targets.map(({ section, phone, render }) => {
    const split = section === 'agents' || section === 'timers' || section === 'webhooks' || section === 'sessions'
    return render(
      <div className={phone ? 'h-full overflow-y-auto overflow-x-hidden px-4' : 'mx-auto flex min-h-0 w-full max-w-[1500px] flex-1 flex-col px-4 pt-4'} data-system-section={section} data-system-scroll={phone ? '' : undefined}>
        <div className={phone ? '' : 'min-h-0 flex-1 overflow-y-auto'} data-system-scroll={phone ? undefined : ''}>
          <div className={phone ? '' : split ? 'h-full pb-4' : section === 'overview' ? 'h-full' : ''}>{renderSection(section, phone)}</div>
        </div>
      </div>,
    )
  })}</>
}
