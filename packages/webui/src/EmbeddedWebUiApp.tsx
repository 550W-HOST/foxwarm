import { makeFoxwarmPopupUrl } from './popupWebUi'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { DndContext } from '@dnd-kit/core'
import { Bot, LayoutDashboard } from 'lucide-react'
import Chat from './components/Chat'
import SessionListCore from './components/SessionListCore'
import AgentCreationMenu, { type SessionCreationRequest } from './components/AgentCreationMenu'
import GlobalUiSettingsMenu from './components/GlobalUiSettingsMenu'
import CreateTabButton from './components/CreateTabButton'
import { API_BASE_PATH } from './config'
import { useI18n } from './i18n/react'
import { createAgentAndRefresh } from './createAgent'
import { publishAgentNames, sessionDisplayTitle } from './sessionTitle'
import { buildSessionCreationBody, type AgentCreationRequest, type AgentSummary, type SessionRuntimeSelection } from './agentCreation'
import { postFoxwarmEmbedHostMessage, readEmbeddedSessionLink, readFoxwarmActiveTargetMessage, readFoxwarmFocusModelsMessage, readFoxwarmShowAgentMessage, readFoxwarmVisibleSessionIdsMessage, type FoxwarmAgentPage, type FoxwarmActiveTarget, type FoxwarmEmbeddedTarget } from './embeddedWebUi'
import { useNewResults } from './sessionSeen'
import { useSessionIdleNotifications } from './sessionIdleNotifications'
import { useBoundedSessionList } from './boundedSessionList'
import { useTheme } from './theme/useTheme'
import { useRunningChildren } from './useRunningChildren'
import { useChatPreferences } from './chatPreferences'
import { getNodeTargetAvailability, parseWebUiNodeTargets, type WebUiNodeTarget } from './nodeTargets'
import { requireNodeTarget, useMasterNodeRoot } from './masterNode'
import { useDragAccessibility } from './components/dragAccessibility'
import { AGENTS_CHANGED_EVENT, publishFrozenAgents, useAgentsOfSessions, useFrozenAgentsSource } from './agentTransfers'

const StandaloneManagement = lazy(() => import('./management/StandaloneManagement'))

export function EmbeddedSidebarApp({ target }: { target: Extract<FoxwarmEmbeddedTarget, { kind: 'sidebar' }> }) {
  useTheme()
  const [agents, setAgents] = useState<AgentSummary[]>([])
  const [nodeTargets, setNodeTargets] = useState<WebUiNodeTarget[]>([])
  const [activeTarget, setActiveTarget] = useState<FoxwarmActiveTarget | null>(null)
  const [visibleSessionIds, setVisibleSessionIds] = useState<string[]>([])
  const currentSession = activeTarget?.kind === 'session' ? activeTarget.sessionId : ''
  const boundedSessions = useBoundedSessionList({ focusIds: currentSession ? [currentSession] : [], exactIds: currentSession ? [currentSession] : [], groupable: true, childWindow: 'recent' })
  const sessions = boundedSessions.knownSessions
  const sidebarSessions = boundedSessions.sessions
  const fetchSessions = boundedSessions.refresh
  const loadError = ''
  const boundedPresentation = {
    hasMoreRoots: boundedSessions.hasMoreRoots, childPages: boundedSessions.childPages,
    branchLoadStates: boundedSessions.branchLoadStates,
    descendantBusy: boundedSessions.descendantBusy, invalidationVersion: boundedSessions.invalidationVersion,
    onModeChange: boundedSessions.setMode, onFilterChange: boundedSessions.setQuery,
    onLoadMoreRoots: () => { void boundedSessions.loadMoreRoots() },
    onLoadMoreChildren: (sessionId: string) => { void boundedSessions.loadMoreChildren(sessionId) },
    onExpandBranch: (sessionId: string) => { void boundedSessions.expandBranch(sessionId) },
    onExpandBranches: (sessionIds: string[]) => { void boundedSessions.expandBranches(sessionIds) },
    onRetryBranch: (sessionId: string) => { void boundedSessions.retryBranch(sessionId) },
    onCollapseBranch: boundedSessions.collapseBranch,
    groupView: boundedSessions.groupView,
    loadState: boundedSessions.loadState, onRetryLoad: boundedSessions.retryLoad,
  }

  const fetchAgents = useCallback(async () => {
    const response = await fetch(`${API_BASE_PATH}/agents`)
    if (!response.ok) return
    const data = await response.json()
    const agents = Array.isArray(data.agents) ? data.agents : []
    publishAgentNames(agents)
    setAgents(agents)
    publishFrozenAgents(agents)
  }, [])

  const notificationOpenSessionRef = useRef<((sessionId: string) => void) | null>(null)
  const { idleNotificationModes, toggleIdleNotificationMode, closeNotification } = useSessionIdleNotifications(sessions, {
    visibleSessionIds,
    onOpenSession: (sessionId) => notificationOpenSessionRef.current?.(sessionId),
  })
  const newResultIds = useNewResults(sessions, { visibleSessionIds, onSeen: closeNotification })

  // Unfreeze, a refused creation or send, and the frozen recheck ask Agent lists to read again.
  useEffect(() => {
    const reload = () => { void fetchAgents().catch(() => {}) }
    window.addEventListener(AGENTS_CHANGED_EVENT, reload)
    return () => window.removeEventListener(AGENTS_CHANGED_EVENT, reload)
  }, [fetchAgents])
  useAgentsOfSessions(sessions, agents)

  useEffect(() => {
    void fetchAgents()
    void fetch(`${API_BASE_PATH}/nodes`).then(response => response.ok ? response.json() : null).then(data => { if (data) setNodeTargets(parseWebUiNodeTargets(data)) }).catch(() => {})
  }, [fetchAgents])

  useEffect(() => {
    const handleHostMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return
      const next = readFoxwarmActiveTargetMessage(event.data, target.nonce)
      if (next !== undefined) setActiveTarget(next)
      const nextVisibleSessionIds = readFoxwarmVisibleSessionIdsMessage(event.data, target.nonce)
      if (nextVisibleSessionIds !== undefined) setVisibleSessionIds(nextVisibleSessionIds)
    }
    window.addEventListener('message', handleHostMessage)
    postFoxwarmEmbedHostMessage(target.nonce, { type: 'sidebar-ready' })
    return () => window.removeEventListener('message', handleHostMessage)
  }, [target.nonce])

  const openSession = (sessionId: string) => {
    setActiveTarget({ kind: 'session', sessionId })
    const session = sessions.find(item => item.id === sessionId || item.aliases?.includes(sessionId))
    postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-session', sessionId, title: sessionDisplayTitle(session ?? { id: sessionId }) })
  }
  notificationOpenSessionRef.current = openSession

  const openAgents = (page?: FoxwarmAgentPage) => {
    setActiveTarget({ kind: 'agents' })
    postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-agents', ...page })
  }

  const openSetup = () => {
    setActiveTarget({ kind: 'setup' })
    postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-setup' })
  }

  const createAgent = async (request: AgentCreationRequest) => {
    const sessionId = await createAgentAndRefresh(request, () => [fetchSessions(), fetchAgents()])
    if (!request.editRules) openSession(sessionId)
  }

  const createSession = async (agentId: string, sessionId?: string, runtime: SessionRuntimeSelection = 'foxwarm', parentSessionId?: string, cwd?: string) => {
    const response = await fetch(`${API_BASE_PATH}/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(buildSessionCreationBody(agentId, sessionId || '', runtime, parentSessionId, cwd)),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || typeof data.sessionId !== 'string') throw new Error(data.error || t('agentCreation.error.createSession'))
    await fetchSessions()
    openSession(data.sessionId)
  }

  const [creationRequest, setCreationRequest] = useState<SessionCreationRequest | null>(null)
  const dragAccessibility = useDragAccessibility()
  const currentRecord = sessions.find(item => item.id === currentSession || item.aliases?.includes(currentSession))
  // The Session's Node, else master only where the directory lists it.
  const terminalNodeId = currentRecord?.currentNode || (nodeTargets.some(node => node.id === 'master') ? 'master' : null)
  const { t } = useI18n()
  const agentsActive = activeTarget?.kind === 'agents'
  return (
    <DndContext accessibility={dragAccessibility}>
      <div className="foxwarm-fixed-viewport-shell flex h-full min-h-0 flex-col bg-fw-surface">
        <div className="border-b border-fw-border p-3 dark:border-fw-border">
          <div className="flex items-center justify-between gap-2">
            <h1 className="flex min-w-0 items-center gap-2 truncate text-lg font-bold text-fw-text-strong"><Bot className="h-4 w-4 shrink-0" /> Foxwarm</h1>
            <div className="flex shrink-0 items-stretch gap-1">
              <GlobalUiSettingsMenu
                menuAlign="end"
                onOpenSetup={openSetup}
                onOpenLogs={() => {
                  const popup = window.open(makeFoxwarmPopupUrl(window.location.href, { kind: 'logs' }).toString(), '_blank', 'popup')
                  if (!popup) window.alert('Allow popups to open logs in a new window.')
                  else { try { popup.opener = null } catch {} }
                }}
                setupActive={activeTarget?.kind === 'setup'}
              />
            </div>
          </div>
          {loadError && <div className="mt-2 rounded bg-fw-danger-surface px-2 py-1 text-xs text-fw-danger dark:bg-fw-danger-surface-strong/40 dark:text-fw-danger">{loadError}</div>}
          <div className="mt-3 flex items-stretch gap-1">
            <button
              type="button"
              onClick={() => openAgents()}
              className={`inline-flex min-w-0 flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${agentsActive ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40 dark:text-fw-accent' : 'bg-fw-neutral-surface text-fw-text hover:bg-fw-hover dark:bg-fw-surface-raised/60 dark:text-fw-text-strong dark:hover:bg-fw-hover'}`}
              aria-pressed={agentsActive}
            >
              <LayoutDashboard className="h-4 w-4" />
              <span>{t('sidebar.nav.management')}</span>
            </button>
            <AgentCreationMenu agents={agents} currentAgent={currentRecord?.agent} compact onCreateAgent={createAgent} onShowAgent={(agent, tab = 'overview') => openAgents({ agent, tab })} onCreateSession={createSession} creationRequest={creationRequest} onCreationRequestHandled={() => setCreationRequest(null)} />
          </div>
          {nodeTargets.some(node => node.id === terminalNodeId && getNodeTargetAvailability(node, 'vscode-pty').available) && <div className="mt-2">
            <CreateTabButton
              defaultNodeId={terminalNodeId}
              defaultPath={currentRecord?.cwd || '/'}
              onCreate={() => postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-terminal' })}
            />
          </div>}
        </div>
        <div className="min-h-0 flex-1 border-t border-fw-border">
          <SessionListCore sessions={sidebarSessions} agents={agents} currentSession={currentSession} onSelectSession={openSession} onKeepSession={openSession} toolbarContainerClassName="p-2 pb-1" listContainerClassName="p-2 pt-1" dragEnabled={false} idleNotificationModes={idleNotificationModes} newResultIds={newResultIds} onToggleIdleNotificationMode={toggleIdleNotificationMode} bounded={boundedPresentation} onRequestSession={setCreationRequest} />
        </div>
      </div>
    </DndContext>
  )
}

function EmbeddedLeafFallback({ label }: { label: string }) {
  return <div className="flex h-full items-center justify-center bg-fw-neutral-surface text-sm text-fw-text-muted dark:bg-fw-canvas dark:text-fw-text-muted">Loading {label}…</div>
}

export function EmbeddedAgentsApp({ target }: { target: Extract<FoxwarmEmbeddedTarget, { kind: 'agents' }> }) {
  useTheme()
  const openSession = (sessionId: string) => {
    postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-session', sessionId, title: sessionId })
  }
  const [agentRequest, setAgentRequest] = useState<(FoxwarmAgentPage & { nonce: number }) | null>(null)
  useEffect(() => {
    const handleHostMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return
      const page = readFoxwarmShowAgentMessage(event.data, target.nonce)
      if (page) setAgentRequest(current => ({ ...page, nonce: (current?.nonce || 0) + 1 }))
    }
    window.addEventListener('message', handleHostMessage)
    postFoxwarmEmbedHostMessage(target.nonce, { type: 'agents-ready' })
    return () => window.removeEventListener('message', handleHostMessage)
  }, [target.nonce])
  return (
    <div className="foxwarm-fixed-viewport-shell h-full min-h-0 overflow-hidden bg-fw-canvas">
      <Suspense fallback={<EmbeddedLeafFallback label="Agents" />}>
        <StandaloneManagement initialSection="overview" agentRequest={agentRequest} onSelectSession={openSession} />
      </Suspense>
    </div>
  )
}

export function EmbeddedSetupApp({ target }: { target: Extract<FoxwarmEmbeddedTarget, { kind: 'setup' }> }) {
  useTheme()
  const [focusModelsRequest, setFocusModelsRequest] = useState(0)
  const handleFocusModelsRequestHandled = useCallback((handled: number) => {
    setFocusModelsRequest((current) => (current === handled ? 0 : current))
  }, [])
  useEffect(() => {
    const handleHostMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return
      if (readFoxwarmFocusModelsMessage(event.data, target.nonce)) {
        setFocusModelsRequest((current) => current + 1)
      }
    }
    window.addEventListener('message', handleHostMessage)
    postFoxwarmEmbedHostMessage(target.nonce, { type: 'setup-ready' })
    return () => window.removeEventListener('message', handleHostMessage)
  }, [target.nonce])
  return (
    <div className="foxwarm-fixed-viewport-shell h-full min-h-0 overflow-hidden bg-fw-surface-sunken dark:bg-fw-canvas-edge">
      <Suspense fallback={<EmbeddedLeafFallback label="Setup" />}>
        <StandaloneManagement initialSection="appearance" focusModelsRequest={focusModelsRequest}
          onFocusModelsRequestHandled={handleFocusModelsRequestHandled}
        />
      </Suspense>
    </div>
  )
}

export function EmbeddedChatApp({ target }: { target: Extract<FoxwarmEmbeddedTarget, { kind: 'chat' }> }) {
  useTheme()
  const runningChildren = useRunningChildren(target.sessionId)
  const preferences = useChatPreferences()
  useMasterNodeRoot()
  useFrozenAgentsSource(true)

  useEffect(() => {
    const handleClick = (event: MouseEvent) => {
      const sessionId = readEmbeddedSessionLink(event.target)
      if (!sessionId) return
      event.preventDefault()
      postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-session', sessionId })
    }
    document.addEventListener('click', handleClick, true)
    return () => document.removeEventListener('click', handleClick, true)
  }, [target.nonce])

  return (
    <div className="foxwarm-fixed-viewport-shell h-full min-h-0 overflow-hidden bg-fw-canvas">
      <Chat
        sessionId={target.sessionId}
        canonicalSessionId={target.sessionId}
        sessionDisplayName={target.title}
        runningChildren={runningChildren}
        sendKeyMode={preferences.sendKeyMode}
        timelineView={preferences.timelineView}
        showUsageBadge={preferences.showUsageBadge}
        fullWidth={preferences.fullWidth}
        onFullWidthChange={preferences.setFullWidth}
        showInterAgentMessages={preferences.showInterAgentMessages}
        onShowInterAgentMessagesChange={preferences.setShowInterAgentMessages}
        showCommentary={preferences.showCommentary}
        onShowCommentaryChange={preferences.setShowCommentary}
        showUserMessageMetadata={preferences.showUserMessageMetadata}
        onSendKeyModeChange={preferences.setSendKeyMode}
        onTimelineViewChange={preferences.setTimelineView}
        onShowUsageBadgeChange={preferences.setShowUsageBadge}
        onShowUserMessageMetadataChange={preferences.setShowUserMessageMetadata}
        onOpenModelSettings={() => postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-setup', focus: 'models' })}
        onOpenSession={sessionId => postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-session', sessionId })}
        onOpenCodeCommit={async (commit) => {
          await requireNodeTarget(commit.nodeId)
          postFoxwarmEmbedHostMessage(target.nonce, { type: 'open-commit', nodeId: commit.nodeId, path: commit.path, commitId: commit.commitId })
        }}
      />
    </div>
  )
}
