import { lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import Chat from './components/Chat'
import TerminalView from './components/TerminalView'
import SearchView from './components/SearchView'
import type { AgentSummary } from './agentCreation'
import { API_BASE_PATH } from './config'
import { normalizeWebUiBranding, saveWebUiBrandingField, type WebUiBranding } from './webUiBranding'
import { readEmbeddedSessionLink } from './embeddedWebUi'
import { makeFoxwarmPopupUrl, type FoxwarmPopupTarget } from './popupWebUi'
import { useChatPreferences } from './chatPreferences'
import { useFrozenAgentsSource } from './agentTransfers'
import { useTheme } from './theme/useTheme'
import { makeVscodeWebUrl, type CodeCommitTarget } from './vscodeWeb'
import { requestCloseWindow, subscribeWindowFrame, windowFrameActive } from './windowFrame'
import { FoxwarmMark } from './components/FoxwarmMark'
import { nodeTargetAllowed, requireNodeTarget, useMasterNodeOffered, useMasterNodeRoot } from './masterNode'
import { modalUiActive, shortcutPlatform, workbenchShortcut } from './workbenchShortcuts'

const SystemView = lazy(() => import('./components/SystemView'))
const LogsView = lazy(() => import('./components/LogsView'))
const TasksView = lazy(() => import('./components/TasksView'))
const ProposalsView = lazy(() => import('./components/ProposalsView'))
const SetupView = lazy(() => import('./components/SetupView'))

function PopupLeafFallback({ label }: { label: string }) {
  return <div className="flex h-full items-center justify-center bg-fw-canvas text-sm text-fw-text-muted">Loading {label}…</div>
}

export default function PopupWebUiApp({ target }: { target: FoxwarmPopupTarget }) {
  useTheme()
  const preferences = useChatPreferences()
  const [settings, setSettings] = useState<WebUiBranding>({ instanceName: '', tabIcon: '' })
  const masterChecked = useMasterNodeRoot()
  const masterOffered = useMasterNodeOffered()
  // The Search view's Agent scope lists the Agents.
  const [agents, setAgents] = useState<AgentSummary[]>([])
  // A chat window shows its Agent's freeze like the main page.
  useFrozenAgentsSource(target.kind === 'chat')
  useEffect(() => {
    if (target.kind !== 'search') return
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/agents`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (Array.isArray(data?.agents)) setAgents(data.agents) }, () => {})
    return () => controller.abort()
  }, [target.kind])

  const navigate = useCallback((next: FoxwarmPopupTarget) => {
    window.location.assign(makeFoxwarmPopupUrl(window.location.href, next).toString())
  }, [])

  const framed = useSyncExternalStore(subscribeWindowFrame, windowFrameActive, () => false)
  const title = 'title' in target && target.title ? target.title : target.kind === 'agents' || target.kind === 'nodes' || target.kind === 'overview' ? 'System' : target.kind === 'tasks' ? 'Tasks' : target.kind === 'proposals' ? 'Proposals' : target.kind === 'logs' ? 'Logs' : target.kind === 'search' ? 'Search' : target.kind === 'setup' ? 'Setup' : target.kind === 'terminal' ? 'Terminal' : 'Chat'

  useEffect(() => {
    document.title = `${title} · Foxwarm`
  }, [title])

  // An app window has no tabs: in the Windows app Ctrl+W closes it, as Ctrl+Shift+W does for every
  // root (installWindowShortcuts). The macOS app's File menu closes it for Cmd+W and Shift+Cmd+W.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const platform = shortcutPlatform()
      if (platform.apple || workbenchShortcut(event, platform) !== 'close-tab' || modalUiActive()) return
      event.preventDefault()
      if (!event.repeat) requestCloseWindow()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    if (target.kind !== 'chat') return
    const handleClick = (event: MouseEvent) => {
      const sessionId = readEmbeddedSessionLink(event.target)
      if (!sessionId) return
      event.preventDefault()
      navigate({ kind: 'chat', sessionId })
    }
    document.addEventListener('click', handleClick, true)
    return () => document.removeEventListener('click', handleClick, true)
  }, [navigate, target.kind])

  const fetchSettings = useCallback(async () => {
    const response = await fetch(`${API_BASE_PATH}/webui/settings`)
    if (!response.ok) return
    const data = await response.json().catch(() => ({}))
    setSettings(normalizeWebUiBranding(data?.settings))
  }, [])

  useEffect(() => {
    if (target.kind === 'setup') void fetchSettings()
  }, [fetchSettings, target.kind])

  const openCommit = async (commit: CodeCommitTarget) => {
    await requireNodeTarget(commit.nodeId)
    window.open(
      makeVscodeWebUrl(API_BASE_PATH, window.location.origin, commit, { openCommit: commit }).toString(),
      '_blank',
      'noopener,noreferrer',
    )
  }

  let content
  if (target.kind === 'chat') {
    content = (
      <Chat
        sessionId={target.sessionId}
        canonicalSessionId={target.sessionId}
        sessionDisplayName={target.title}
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
        onOpenModelSettings={() => navigate({ kind: 'setup' })}
        onOpenSession={sessionId => navigate({ kind: 'chat', sessionId })}
        onOpenCodeCommit={openCommit}
      />
    )
  } else if (target.kind === 'terminal') {
    // A saved popup for master offers New terminal only where master is offered.
    content = target.nodeId === 'master' && !masterChecked
      ? <PopupLeafFallback label="terminal" />
      : <TerminalView initialTerminalId={target.terminalId} initialNodeId={nodeTargetAllowed(target.nodeId, masterOffered) ? target.nodeId : undefined} />
  } else if (target.kind === 'nodes' || target.kind === 'overview') {
    content = <Suspense fallback={<PopupLeafFallback label="System" />}><SystemView section={target.kind} onSelectSession={(sessionId: string) => navigate({ kind: 'chat', sessionId })} /></Suspense>
  } else if (target.kind === 'tasks') {
    content = <Suspense fallback={<PopupLeafFallback label="Tasks" />}><TasksView onOpenSession={(sessionId) => navigate({ kind: 'chat', sessionId })} /></Suspense>
  } else if (target.kind === 'proposals') {
    content = <Suspense fallback={<PopupLeafFallback label="Proposals" />}><ProposalsView onOpenSession={(sessionId) => navigate({ kind: 'chat', sessionId })} /></Suspense>
  } else if (target.kind === 'logs') {
    content = <Suspense fallback={<PopupLeafFallback label="Logs" />}><LogsView /></Suspense>
  } else if (target.kind === 'search') {
    content = <SearchView isMobile={window.innerWidth < 768} timelineView={preferences.timelineView} showUsageBadge={preferences.showUsageBadge} showUserMessageMetadata={preferences.showUserMessageMetadata} agents={agents} />
  } else if (target.kind === 'agents') {
    content = (
      <Suspense fallback={<PopupLeafFallback label="System" />}>
        <SystemView onSelectSession={(sessionId: string) => navigate({ kind: 'chat', sessionId })} />
      </Suspense>
    )
  } else {
    content = (
      <Suspense fallback={<PopupLeafFallback label="Setup" />}>
        <SetupView
          webUiSettings={settings}
          onInstanceNameChange={value => saveWebUiBrandingField('instanceName', value, setSettings)}
          onTabIconChange={value => saveWebUiBrandingField('tabIcon', value, setSettings)}
        />
      </Suspense>
    )
  }

  // Under a window frame (Desktop, PWA overlay) the window's title row is the popup's own:
  // the title on the chrome, as tall as the window controls, and the content as one card.
  if (framed) {
    return <div data-foxwarm-popup-root={target.kind} data-foxwarm-popup-framed="" className="foxwarm-fixed-viewport-shell flex h-full min-h-0 flex-col overflow-hidden">
      <header className="foxwarm-popup-title-row" data-frame-row="column" data-frame-drag>
        <FoxwarmMark className="h-4 w-4 shrink-0" />
        <span className="foxwarm-popup-title">{title}</span>
      </header>
      <div className="foxwarm-popup-card min-h-0 flex-1 overflow-hidden bg-fw-canvas">{content}</div>
    </div>
  }

  return <div data-foxwarm-popup-root={target.kind} className="foxwarm-fixed-viewport-shell h-full min-h-0 overflow-hidden bg-fw-canvas">{content}</div>
}