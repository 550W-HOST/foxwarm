import { lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import Chat from './components/Chat'
import TerminalView from './components/TerminalView'
import SearchView from './components/SearchView'
import type { AgentSummary } from './agentCreation'
import { API_BASE_PATH } from './config'
import { sectionLabel } from './management/sections'
import { useI18n } from './i18n/react'
import { readEmbeddedSessionLink } from './embeddedWebUi'
import { makeFoxwarmPopupUrl, type FoxwarmPopupTarget } from './popupWebUi'
import { useChatPreferences } from './chatPreferences'
import { useFrozenAgentsSource } from './agentTransfers'
import { useTheme } from './theme/useTheme'
import { useRunningChildren } from './useRunningChildren'
import { makeVscodeWebUrl, type CodeCommitTarget } from './vscodeWeb'
import { requestCloseWindow, subscribeWindowFrame, windowFrameActive } from './windowFrame'
import { FoxwarmMark } from './components/FoxwarmMark'
import { nodeTargetAllowed, requireNodeTarget, useMasterNodeOffered, useMasterNodeRoot } from './masterNode'
import { noteRevealPlace } from './globalSearch'
import { publishAgentNames } from './sessionTitle'
import { modalUiActive, shortcutPlatform, workbenchShortcut } from './workbenchShortcuts'

const StandaloneManagement = lazy(() => import('./management/StandaloneManagement'))

function PopupLeafFallback({ label }: { label: string }) {
  return <div className="flex h-full items-center justify-center bg-fw-canvas text-sm text-fw-text-muted">Loading {label}…</div>
}

export default function PopupWebUiApp({ target }: { target: FoxwarmPopupTarget }) {
  useTheme()
  const preferences = useChatPreferences()
  const masterChecked = useMasterNodeRoot()
  const masterOffered = useMasterNodeOffered()
  const { t } = useI18n()
  // The Search view's Agent scope lists the Agents.
  const [agents, setAgents] = useState<AgentSummary[]>([])
  // A chat window shows its Agent's freeze like the main page.
  useFrozenAgentsSource(target.kind === 'chat')
  useEffect(() => {
    if (target.kind !== 'search') return
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/agents`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (Array.isArray(data?.agents)) { publishAgentNames(data.agents); setAgents(data.agents) } }, () => {})
    return () => controller.abort()
  }, [target.kind])

  const navigate = useCallback((next: FoxwarmPopupTarget) => {
    window.location.assign(makeFoxwarmPopupUrl(window.location.href, next).toString())
  }, [])

  const framed = useSyncExternalStore(subscribeWindowFrame, windowFrameActive, () => false)
  const section = target.kind === 'manage' ? target.section : target.kind === 'agents' ? 'overview' : target.kind === 'setup' ? 'appearance'
    : target.kind === 'chat' || target.kind === 'search' || target.kind === 'terminal' ? null : target.kind
  const title = 'title' in target && target.title ? target.title : section ? t(sectionLabel(section))
    : target.kind === 'search' ? 'Search' : target.kind === 'terminal' ? 'Terminal' : 'Chat'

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

  const openCommit = async (commit: CodeCommitTarget) => {
    await requireNodeTarget(commit.nodeId)
    window.open(
      makeVscodeWebUrl(API_BASE_PATH, window.location.origin, commit, { openCommit: commit }).toString(),
      '_blank',
      'noopener,noreferrer',
    )
  }

  const chatSessionId = target.kind === 'chat' ? target.sessionId : null
  const runningChildren = useRunningChildren(chatSessionId)
  useEffect(() => { noteRevealPlace([chatSessionId]) }, [chatSessionId])

  let content
  if (target.kind === 'chat') {
    content = (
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
        onOpenModelSettings={() => navigate({ kind: 'manage', section: 'models' })}
        onOpenConnections={() => navigate({ kind: 'manage', section: 'connections' })}
        onOpenSession={sessionId => navigate({ kind: 'chat', sessionId })}
        onOpenCodeCommit={openCommit}
      />
    )
  } else if (target.kind === 'terminal') {
    // A saved popup for master offers New terminal only where master is offered.
    content = target.nodeId === 'master' && !masterChecked
      ? <PopupLeafFallback label="terminal" />
      : <TerminalView initialTerminalId={target.terminalId} initialNodeId={nodeTargetAllowed(target.nodeId, masterOffered) ? target.nodeId : undefined} />
  } else if (target.kind === 'search') {
    content = <SearchView initialDraft={target.draft} submitNonce={target.submit ? 1 : undefined} isMobile={window.innerWidth < 768} timelineView={preferences.timelineView} showUsageBadge={preferences.showUsageBadge} showUserMessageMetadata={preferences.showUserMessageMetadata} agents={agents} />
  } else {
    content = <Suspense fallback={<PopupLeafFallback label={title} />}>
      <StandaloneManagement initialSection={section!} onSelectSession={sessionId => navigate({ kind: 'chat', sessionId })} />
    </Suspense>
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