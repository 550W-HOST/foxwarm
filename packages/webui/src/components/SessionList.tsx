import type { ManagementSection } from '../management/sections'
import { isMember, workAgents } from '../memberAccess'
import { Bell, CircleHelp, Code2, Download, LayoutDashboard, Lightbulb, LogOut, MessageCircle, MessageSquare, MoreHorizontal, Search, SquareTerminal, X } from 'lucide-react'
import { openPersonalNotifications } from './PersonalNotifications'
import { canSignOut, signOutAccount } from '../accountLogin'
import { downloadBrowserLog } from '../browserLog/client'
import { cloudHelpUrl, useHostedSpace } from '../cloudSpace'
import { saveWebUiMode, useWebUiMode } from '../webUiMode'
import { confirmDiscardModels } from '../management/modelsDraft'
import { ProposalCount } from './ProposalCount'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import SessionListCore from './SessionListCore'
import type { BoundedSessionListPresentationProps, Session } from './SessionListCore'
import type { SessionIdleNotificationMode } from '../sessionIdleNotifications'
import CreateTabButton from './CreateTabButton'
import CodeLaunchButton from './CodeLaunchButton'
import AgentCreationMenu, { type SessionCreationRequest } from './AgentCreationMenu'
import type { AgentCreationRequest, AgentSummary, SessionRuntimeSelection } from '../agentCreation'
import { defaultNodeTarget, type WebUiNodeTarget } from '../nodeTargets'
import { RunningTerminalCount, type TerminalListOptions } from './TerminalList'
import { useI18n } from '../i18n/react'
import { onDialogCancel, useBackdropDismiss } from './backdropDismiss'

export type HomeTab = 'sessions' | 'search' | 'manage'
interface SessionListProps {
  renderPage: (tab: Exclude<HomeTab, 'sessions'>, visible: boolean) => ReactNode
  sessions: Session[]
  agents: AgentSummary[]
  currentSession?: string
  primaryTab: HomeTab
  onSelectTab: (tab: HomeTab) => void
  currentSessionRecord?: Session
  onSelectSession: (sessionId: string) => void
  onKeepSession?: (sessionId: string) => void
  onSelectProposals?: () => void
  openProposalCount?: number
  codePath: string
  codeNodeId: string
  /** No master: Code opens only a chosen Node. */
  codeNodeRequired?: boolean
  codeOpenInNewWindow: boolean
  nodeTargets: readonly WebUiNodeTarget[]
  nodeTargetsError?: string
  onRefreshNodeTargets: () => void
  onOpenCode: (nodeId: string, path: string) => void
  onCodeNodeChange: (nodeId: string) => void
  onCodePathChange: (path: string) => void
  onCodeOpenInNewWindowChange: (enabled: boolean) => void
  onCreateTerminalTab: (options?: { nodeId?: string; path?: string }) => void
  terminalList?: TerminalListOptions
  /** No listed Node can host a terminal and the runtime offers no master. */
  noTerminalNode?: boolean
  onCreateAgent: (request: AgentCreationRequest) => Promise<void>
  onShowAgent: (agent: string, tab?: 'overview' | 'rules') => void
  onOpenSection?: (section: ManagementSection) => void
  onCreateSession: (agentId: string, sessionId?: string, runtime?: SessionRuntimeSelection, parentSessionId?: string, cwd?: string) => Promise<void>
  idleNotificationModes: Record<string, SessionIdleNotificationMode>
  newResultIds?: ReadonlySet<string>
  onToggleIdleNotificationMode: (sessionId: string, mode: SessionIdleNotificationMode) => void
  bounded: BoundedSessionListPresentationProps
}

export default function SessionList({
  renderPage,
  onSelectProposals,
  openProposalCount = 0,
  sessions,
  agents,
  currentSession,
  currentSessionRecord,
  onSelectSession,
  onKeepSession,
  primaryTab,
  onSelectTab,
  codePath,
  codeNodeId,
  codeNodeRequired = false,
  codeOpenInNewWindow,
  nodeTargets,
  nodeTargetsError,
  onRefreshNodeTargets,
  onOpenCode,
  onCodeNodeChange,
  onCodePathChange,
  onCodeOpenInNewWindowChange,
  onCreateTerminalTab,
  terminalList,
  noTerminalNode = false,
  onCreateAgent,
  onShowAgent,
  onOpenSection,
  onCreateSession,
  idleNotificationModes,
  newResultIds,
  onToggleIdleNotificationMode,
  bounded,
}: SessionListProps) {
  const { t, locale } = useI18n()
  const cloud = useHostedSpace()
  const defaultNodeId = defaultNodeTarget(nodeTargets, currentSessionRecord?.currentNode, 'vscode-pty')
  const defaultPath = currentSessionRecord?.cwd || '/'

  const [creationRequest, setCreationRequest] = useState<SessionCreationRequest | null>(null)
  // Primary pages keep their state across switches and while a Chat covers the home screen.
  const [visited, setVisited] = useState<Set<HomeTab>>(() => new Set([primaryTab]))
  useEffect(() => { setVisited(previous => previous.has(primaryTab) ? previous : new Set([...previous, primaryTab])) }, [primaryTab])
  const homeTabs = [
    {id: 'sessions' as const, label: t('sessionList.mobileTitle'), icon: MessageSquare},
    {id: 'search' as const, label: t('sidebar.nav.search'), icon: Search},
    {id: 'manage' as const, label: t('sidebar.nav.management'), icon: LayoutDashboard},
  ]
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null)
  const [utility, setUtility] = useState<'code' | 'terminal' | null>(null)
  // The menu's own actions report a failure in one dismissible notice.
  const [menuFailure, setMenuFailure] = useState<string | null>(null)
  // Only the standalone page switches modes, as in the desktop UI settings menu.
  const modeSwitch = useWebUiMode().switchable
  const moreRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const utilityBackdrop = useBackdropDismiss(() => setUtility(null))

  useEffect(() => {
    if (!utility) return
    const dialog = dialogRef.current!
    dialog.showModal()
    onRefreshNodeTargets()
    return () => { dialog.close(); if (moreRef.current?.isConnected) moreRef.current.focus() }
  }, [utility])

  const moreEntries: ContextMenuEntry[] = [
    ...(onSelectProposals ? [{ key: 'proposals', label: <span className="flex min-w-0 items-center gap-2"><span className="min-w-0 truncate">{t('sidebar.nav.proposals')}</span><span className="ml-auto"><ProposalCount count={openProposalCount} /></span></span>, icon: <Lightbulb size={16} />, onSelect: onSelectProposals }] : []),
    { key: 'code', label: 'Code', icon: <Code2 size={16} />, onSelect: () => setUtility('code') },
    { key: 'terminal', label: <span className="flex min-w-0 items-center gap-2" data-workspace-tool="terminal"><span className="min-w-0 truncate">{t('sidebar.mobile.terminal')}</span><RunningTerminalCount terminals={terminalList?.terminals} className="ml-auto" /></span>, icon: <SquareTerminal size={16} />, onSelect: () => setUtility('terminal') },
    ...(modeSwitch ? [{ key: 'simpleMode', label: <span data-switch-simple-mode>{t('simple.menu.switchToSimple')}</span>, icon: <MessageCircle size={16} />,
      onSelect: () => {
        if (!confirmDiscardModels()) return
        setMenuFailure(null)
        saveWebUiMode('simple').catch(() => setMenuFailure(t('simple.menu.switchFailed')))
      } }] : []),
    ...(cloud ? [{ key: 'help', label: t('sidebar.settings.help'), icon: <CircleHelp size={16} />,
      onSelect: () => { window.open(cloudHelpUrl(locale), '_blank', 'noopener,noreferrer') } }] : []),
    ...(isMember() ? [{ key: 'notifications', label: t('management.section.notifications'), icon: <Bell size={16} />, onSelect: () => { openPersonalNotifications() } },
      { key: 'browserLog', label: <span data-download-browser-log>{t('sidebar.settings.downloadBrowserLog')}</span>, icon: <Download size={16} />,
      onSelect: () => { void downloadBrowserLog() } }] : []),
    ...(canSignOut(cloud) ? [{ key: 'signOut', label: t('sidebar.settings.signOut'), icon: <LogOut size={16} />,
      onSelect: () => {
        if (!confirmDiscardModels()) return
        setMenuFailure(null)
        void signOutAccount().then(done => setMenuFailure(done ? null : t('sidebar.settings.signOutFailed')))
      } }] : []),
  ]
  const navClass = 'flex min-h-12 flex-1 flex-col items-center justify-center gap-1 rounded-lg px-2 text-xs hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring'

  return (
    <div data-mobile-session-home
      className="foxwarm-safe-area-shell foxwarm-fixed-viewport-shell fixed inset-x-0 flex flex-col bg-fw-canvas">
      <section id="mobile-panel-sessions" role="tabpanel" aria-labelledby="mobile-tab-sessions" className="min-h-0 flex-1 flex-col" style={{display: primaryTab === 'sessions' ? 'flex' : 'none'}}>
      <ContextMenu open={!!moreAnchor} entries={isMember() ? moreEntries.filter(item => item.key !== 'code' && item.key !== 'terminal') : moreEntries} anchor={moreAnchor} preferredPlacement="bottom-end" title={t('sidebar.mobile.tools')}
        onClose={() => { setMoreAnchor(null); if (moreRef.current?.isConnected) moreRef.current.focus() }} />

      {menuFailure && <div role="alert" data-mobile-tools-failure className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-sm text-fw-danger">
        <span className="min-w-0 flex-1">{menuFailure}</span>
        <button type="button" onClick={() => setMenuFailure(null)} aria-label={t('common.close')} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-fw-hover"><X className="h-4 w-4" /></button>
      </div>}
      <div className="relative min-h-0 flex-1">
        <SessionListCore sessions={sessions} agents={agents} currentSession={currentSession} onSelectSession={onSelectSession} onKeepSession={onKeepSession}
          idleNotificationModes={idleNotificationModes} newResultIds={newResultIds} onToggleIdleNotificationMode={onToggleIdleNotificationMode}
          bounded={bounded} dragEnabled={false} onRequestSession={setCreationRequest} onOpenSearch={() => onSelectTab('search')}
          onStartSession={isMember() && !agents.length ? undefined : () => { void onCreateSession(workAgents()[0] ?? 'main').catch(error => window.alert(t('sidebar.createSessionFailed', { error: error instanceof Error ? error.message : String(error) }))) }} mobileHeaderActions={(
        <button ref={moreRef} type="button" aria-label={t('sidebar.mobile.tools')} aria-haspopup="menu" aria-expanded={!!moreAnchor}
          onClick={() => setMoreAnchor(moreRef.current)}
          className="mobile-header-circle">
          <MoreHorizontal className="h-5 w-5" />
        </button>

        )} toolbarContainerClassName="px-4 py-2" listContainerClassName="mobile-session-scroll px-4 pt-2" />
        <div className="fixed right-4 z-20" style={{bottom: 'calc(var(--foxwarm-app-safe-area-bottom) + 88px)'}}>
          <AgentCreationMenu agents={agents} currentAgent={currentSessionRecord?.agent} onCreateAgent={onCreateAgent} onShowAgent={onShowAgent} onOpenSection={onOpenSection} onCreateSession={onCreateSession}
            creationRequest={creationRequest} onCreationRequestHandled={() => setCreationRequest(null)} directCreate
            triggerLabel={t('sidebar.newSession')} triggerClassName="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-fw-accent px-4 text-sm font-medium text-fw-accent-text shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring focus-visible:ring-offset-2"
            optionsTriggerClassName="inline-flex h-11 w-9 items-center justify-center rounded-xl border-l border-fw-accent-text/30 bg-fw-accent text-fw-accent-text shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring focus-visible:ring-offset-2" />
        </div>
      </div>
      </section>
      {homeTabs.filter(tab => tab.id !== 'sessions' && (tab.id === primaryTab || visited.has(tab.id))).map(tab => <section key={tab.id} id={`mobile-panel-${tab.id}`} role="tabpanel" aria-labelledby={`mobile-tab-${tab.id}`}
        className="mobile-primary-panel min-h-0 flex-1 flex-col overflow-hidden" style={{display: primaryTab === tab.id ? 'flex' : 'none'}}>{renderPage(tab.id as Exclude<HomeTab, 'sessions'>, primaryTab === tab.id)}</section>)}
      <nav data-sidebar-footer role="tablist" aria-label={t('sidebar.mobile.navigation')} className="mobile-glass-surface mobile-primary-nav flex items-center gap-1 px-2 py-1.5"
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          const index = homeTabs.findIndex(tab => tab.id === primaryTab)
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? homeTabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + homeTabs.length) % homeTabs.length
          onSelectTab(homeTabs[next].id)
          document.getElementById(`mobile-tab-${homeTabs[next].id}`)?.focus()
        }}>
        {homeTabs.map(({id, label, icon: Icon}) => <button key={id} id={`mobile-tab-${id}`} type="button" role="tab" aria-selected={primaryTab === id} aria-controls={`mobile-panel-${id}`} tabIndex={primaryTab === id ? 0 : -1}
          onClick={() => onSelectTab(id)} className={`${navClass} ${primaryTab === id ? 'text-fw-accent' : 'text-fw-text-muted'}`}><Icon className="h-5 w-5" /><span>{label}</span></button>)}
      </nav>
      {utility && createPortal(
        <dialog ref={dialogRef} aria-labelledby="mobile-tool-title" onCancel={onDialogCancel(() => setUtility(null))}
          {...utilityBackdrop}
          className="m-auto max-h-[calc(var(--foxwarm-app-height,100dvh)-2rem)] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-xl border border-fw-border bg-fw-surface p-4 text-fw-text shadow-xl backdrop:bg-fw-overlay/40">
          <header className="mb-2 flex items-center justify-between gap-3"><h2 id="mobile-tool-title" className="text-base font-semibold text-fw-text-strong">{utility === 'code' ? 'Code' : t('sidebar.mobile.terminal')}</h2>
            <button type="button" onClick={() => setUtility(null)} aria-label={t('sidebar.mobile.closeTools')} className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-fw-text-muted hover:bg-fw-hover"><X className="h-5 w-5" /></button></header>
          {utility === 'code' ? <CodeLaunchButton onCancel={() => setUtility(null)} path={codePath} nodeId={codeNodeId} nodeRequired={codeNodeRequired}
            nodeTargets={nodeTargets} nodeTargetsError={nodeTargetsError} openInNewWindow={codeOpenInNewWindow}
            onOpen={(node, path) => {setUtility(null); onOpenCode(node, path)}} onNodeChange={onCodeNodeChange} onPathChange={onCodePathChange}
            onOpenInNewWindowChange={onCodeOpenInNewWindowChange} />
            : <CreateTabButton inlineOptions onCancel={() => setUtility(null)} defaultNodeId={defaultNodeId} defaultPath={defaultPath} noTerminalNode={noTerminalNode}
              onCreate={options => {setUtility(null); onCreateTerminalTab(options)}} nodeTargets={nodeTargets} nodeTargetsError={nodeTargetsError} onRefreshNodeTargets={onRefreshNodeTargets}
              terminalList={terminalList && { ...terminalList, onOpen: terminal => {setUtility(null); terminalList.onOpen(terminal)} }} />}
        </dialog>, document.body)}
    </div>
  )
}
