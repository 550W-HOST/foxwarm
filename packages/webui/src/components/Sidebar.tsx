import { PanelLeftClose, PanelLeftOpen, Search, Network, ClipboardList, Server, Lightbulb } from 'lucide-react'
import { ProposalCount } from './ProposalCount'
import { SidebarNavRow, type SidebarNavEntry } from './SidebarNav'
import { PendingApprovalsDot, useNodesMenu, type NodesMenuOptions } from './NodesMenu'
import { RunningTerminalCount } from './TerminalList'
import SessionListCore from './SessionListCore'
import type { BoundedSessionListPresentationProps, Session } from './SessionListCore'
import type { SessionIdleNotificationMode } from '../sessionIdleNotifications'
import InstanceBrand, { type InstanceBranding } from './InstanceBrand'
import GlobalUiSettingsMenu from './GlobalUiSettingsMenu'
import { useState } from 'react'
import AgentCreationMenu, { type SessionCreationRequest } from './AgentCreationMenu'
import type { AgentSettingsChanges, AgentSummary, SessionRuntimeSelection } from '../agentCreation'
import { useI18n } from '../i18n/react'
import { workbenchShortcutLabel } from '../workbenchShortcuts'

interface SidebarProps {
  sessions: Session[]
  agents: AgentSummary[]
  currentSession: string
  currentView: 'session' | 'agents' | 'setup' | 'logs' | 'tasks' | 'proposals'
  currentSessionRecord?: Session
  onSelectSession: (sessionId: string) => void
  onKeepSession?: (sessionId: string) => void
  onSelectArchitecture: () => void
  onOpenAgentSettings?: (agent: string) => void
  onSelectSearch: () => void
  /** Opens message search prefilled with the session filter text. */
  onSearchMessages?: (query: string) => void
  /** Type of the focused workbench tab, for the active navigation row. */
  activeTabType?: string
  onSelectSetup: () => void
  onSelectLogs?: () => void
  onSelectTasks?: () => void
  onSelectProposals?: () => void
  openProposalCount?: number
  /** The Nodes menu: Code and terminals on each Node, approvals and running terminals. */
  nodesMenu: NodesMenuOptions
  onCreateAgent: (agentId: string, settings: AgentSettingsChanges) => Promise<void>
  onCreateSession: (agentId: string, sessionId?: string, runtime?: SessionRuntimeSelection, parentSessionId?: string) => Promise<void>
  onToggleCollapsed: () => void
  isPeek?: boolean
  idleNotificationModes: Record<string, SessionIdleNotificationMode>
  unreadSessionIds?: ReadonlySet<string>
  onToggleIdleNotificationMode: (sessionId: string, mode: SessionIdleNotificationMode) => void
  bounded: BoundedSessionListPresentationProps
  /** The instance's emoji and name from the WebUI settings; empty fields show the Foxwarm logo and name. */
  branding?: InstanceBranding
}

const DEFAULT_BRANDING: InstanceBranding = { instanceName: '', tabIcon: '' }

export default function Sidebar({
  sessions,
  agents,
  currentSession,
  currentView,
  currentSessionRecord,
  onSelectSession,
  onKeepSession,
  onSelectArchitecture,
  onOpenAgentSettings,
  onSelectSearch,
  onSearchMessages,
  activeTabType,
  onSelectSetup,
  onSelectLogs,
  onSelectTasks,
  onSelectProposals,
  openProposalCount = 0,
  nodesMenu,
  onCreateAgent,
  onCreateSession,
  onToggleCollapsed,
  isPeek = false,
  idleNotificationModes,
  unreadSessionIds,
  onToggleIdleNotificationMode,
  bounded,
  branding = DEFAULT_BRANDING,
}: SidebarProps) {
  const { t } = useI18n()
  const [creationRequest, setCreationRequest] = useState<SessionCreationRequest | null>(null)
  const nodes = useNodesMenu(nodesMenu, 'below')
  const navEntries: SidebarNavEntry[] = [
    { key: 'system', icon: Network, label: t('sidebar.nav.system'), title: t('sidebar.nav.systemTitle'), active: currentView === 'agents', onClick: onSelectArchitecture },
    ...(onSelectTasks ? [{ key: 'tasks', icon: ClipboardList, label: t('sidebar.nav.tasks'), title: t('sidebar.nav.tasks'), active: currentView === 'tasks', onClick: onSelectTasks }] : []),
    ...(onSelectProposals ? [{ key: 'proposals', icon: Lightbulb, label: t('sidebar.nav.proposals'), title: t('sidebar.nav.proposals'), active: currentView === 'proposals', onClick: onSelectProposals, trailing: <ProposalCount count={openProposalCount} /> }] : []),
    { key: 'search', icon: Search, label: t('sidebar.nav.search'), title: t('sidebar.nav.searchTitle'), active: activeTabType === 'search', onClick: onSelectSearch },
    {
      key: 'nodes', icon: Server, label: t('sidebar.nav.nodes'), title: t('sidebar.nav.nodes'), active: nodesMenu.active, onClick: nodes.toggle, buttonRef: nodes.triggerRef, popup: { open: nodes.open },
      trailing: <RunningTerminalCount terminals={nodesMenu.terminalList?.terminals} />,
      decoration: <PendingApprovalsDot total={nodes.pendingTotal} className="-right-1 -top-1" />,
    },
  ]

  // Brand row with settings, then one row of navigation buttons, then the Session list.
  // Under a window frame the brand row is the title row's left end (index.css).
  return (
    <div className="foxwarm-sidebar-panel h-full bg-fw-sidebar-surface border-r border-fw-border flex flex-col" data-frame-row="column">
      <div className="foxwarm-sidebar-brand-row shrink-0 px-3 pt-3" data-frame-drag>
        <div className="mb-2 flex items-center justify-between gap-2 pl-1" data-sidebar-brand>
          <InstanceBrand branding={branding} />
          <div className="flex shrink-0 items-center gap-1">
            <GlobalUiSettingsMenu
              menuAlign="end"
              menuSide="bottom"
              onOpenSetup={onSelectSetup} onOpenLogs={onSelectLogs}
              setupActive={currentView === 'setup' || currentView === 'logs'}
            />
            <button
              type="button"
              onClick={onToggleCollapsed}
              data-sidebar-toggle
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-fw-border bg-fw-surface-sunken text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:border-fw-border dark:bg-fw-surface dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
              title={isPeek ? t('sidebar.pinOpen') : t('sidebar.collapseShortcut', { shortcut: workbenchShortcutLabel('toggle-sidebar') })}
              aria-label={isPeek ? t('sidebar.pinOpen') : t('sidebar.collapse')}
            >
              {isPeek ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
      <div className="foxwarm-sidebar-body flex min-h-0 flex-1 flex-col">
        <div className="foxwarm-sidebar-nav shrink-0 px-3 pb-2 border-b border-fw-border">
          <SidebarNavRow entries={navEntries} />
          {nodes.element}
        </div>

        <div className="flex-1 min-h-0">
          <SessionListCore
            sessions={sessions}
            agents={agents}
            currentSession={currentSession}
            onSelectSession={onSelectSession}
            onKeepSession={onKeepSession}
            idleNotificationModes={idleNotificationModes}
            unreadSessionIds={unreadSessionIds}
            onToggleIdleNotificationMode={onToggleIdleNotificationMode}
            bounded={bounded}
            onRequestSession={setCreationRequest}
            onOpenAgentSettings={onOpenAgentSettings}
            onStartSession={() => { void onCreateSession('main').catch(error => window.alert(t('sidebar.createSessionFailed', { error: error instanceof Error ? error.message : String(error) }))) }}
            onSearchMessages={onSearchMessages}
            toolbarActions={
              <AgentCreationMenu
                agents={agents}
                currentAgent={currentSessionRecord?.agent}
                onCreateAgent={onCreateAgent}
                onCreateSession={onCreateSession}
                creationRequest={creationRequest}
                onCreationRequestHandled={() => setCreationRequest(null)}
                directCreate
                triggerClassName="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-fw-border bg-fw-surface text-fw-text-muted transition hover:border-fw-accent-border hover:text-fw-accent focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/30 dark:border-fw-border dark:bg-fw-canvas dark:text-fw-text"
                optionsTriggerClassName="inline-flex h-7 w-5 shrink-0 items-center justify-center rounded-lg border border-l-0 border-fw-border bg-fw-surface text-fw-text-muted transition hover:border-fw-accent-border hover:text-fw-accent focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/30 dark:border-fw-border dark:bg-fw-canvas dark:text-fw-text"
              />
            }
            toolbarContainerClassName="p-2 pb-1"
            listContainerClassName="p-2 pt-1"
          />
        </div>
      </div>
    </div>
  )
}
