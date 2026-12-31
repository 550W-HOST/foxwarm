import type { ManagementSection } from '../management/sections'
import { isMember, workAgents } from '../memberAccess'
import { PanelLeftClose, PanelLeftOpen, LayoutDashboard, Server, Lightbulb } from 'lucide-react'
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
import type { AgentCreationRequest, AgentSummary, SessionRuntimeSelection } from '../agentCreation'
import { useI18n } from '../i18n/react'
import { workbenchShortcutLabel } from '../workbenchShortcuts'
import { tooltip } from '../tooltip'

interface SidebarProps {
  sessions: Session[]
  agents: AgentSummary[]
  currentSession: string
  currentView: 'session' | 'management' | 'appearance' | 'logs' | 'proposals'
  currentSessionRecord?: Session
  onSelectSession: (sessionId: string) => void
  onKeepSession?: (sessionId: string) => void
  onSelectManagement: () => void
  onOpenAgentSettings?: (agent: string) => void
  /** Opens global search; the Session list's search field replaces its filter. */
  onOpenSearch: (initialQuery?: string) => void
  onSelectSetup: () => void
  onSelectLogs?: () => void
  onSelectProposals?: () => void
  openProposalCount?: number
  /** The Nodes menu: Code and terminals on each Node, approvals and running terminals. */
  nodesMenu: NodesMenuOptions
  onCreateAgent: (request: AgentCreationRequest) => Promise<void>
  onShowAgent: (agent: string, tab?: 'overview' | 'rules') => void
  onOpenSection?: (section: ManagementSection) => void
  onCreateSession: (agentId: string, sessionId?: string, runtime?: SessionRuntimeSelection, parentSessionId?: string, cwd?: string) => Promise<void>
  onToggleCollapsed: () => void
  isPeek?: boolean
  idleNotificationModes: Record<string, SessionIdleNotificationMode>
  newResultIds?: ReadonlySet<string>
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
  onSelectManagement,
  onOpenAgentSettings,
  onOpenSearch,
  onSelectSetup,
  onSelectLogs,
  onSelectProposals,
  openProposalCount = 0,
  nodesMenu,
  onCreateAgent,
  onShowAgent,
  onOpenSection,
  onCreateSession,
  onToggleCollapsed,
  isPeek = false,
  idleNotificationModes,
  newResultIds,
  onToggleIdleNotificationMode,
  bounded,
  branding = DEFAULT_BRANDING,
}: SidebarProps) {
  const { t } = useI18n()
  const [creationRequest, setCreationRequest] = useState<SessionCreationRequest | null>(null)
  const nodes = useNodesMenu(nodesMenu, 'below')
  const runningTerminals = nodesMenu.terminalList?.terminals?.length
  const navEntries: SidebarNavEntry[] = [
    { key: 'management', icon: LayoutDashboard, label: t('sidebar.nav.management'), active: currentView === 'management', onClick: onSelectManagement },
    ...(onSelectProposals ? [{ key: 'proposals', icon: Lightbulb, label: t('sidebar.nav.proposals'), active: currentView === 'proposals', onClick: onSelectProposals, trailing: <ProposalCount count={openProposalCount} /> }] : []),
    {
      key: 'nodes', icon: Server, label: t('sidebar.nav.nodes'), active: nodesMenu.active, onClick: nodes.toggle, buttonRef: nodes.triggerRef, popup: { open: nodes.open },
      trailing: <RunningTerminalCount terminals={nodesMenu.terminalList?.terminals} icon />,
      detail: runningTerminals ? t('nodes.terminals.count', { count: runningTerminals }) : undefined,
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
              setupActive={currentView === 'appearance' || currentView === 'logs'}
            />
            <button
              type="button"
              onClick={onToggleCollapsed}
              data-sidebar-toggle
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-fw-border bg-fw-surface-sunken text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:border-fw-border dark:bg-fw-surface dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
              {...tooltip({ keys: isPeek ? undefined : workbenchShortcutLabel('toggle-sidebar') })}
              aria-label={isPeek ? t('sidebar.pinOpen') : t('sidebar.collapse')}
            >
              {isPeek ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
      <div className="foxwarm-sidebar-body flex min-h-0 flex-1 flex-col">
        <div className="foxwarm-sidebar-nav shrink-0 px-3 pb-2 border-b border-fw-border">
          <SidebarNavRow entries={isMember() ? navEntries.filter(item => item.key !== 'nodes') : navEntries} />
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
            newResultIds={newResultIds}
            onToggleIdleNotificationMode={onToggleIdleNotificationMode}
            bounded={bounded}
            onRequestSession={setCreationRequest}
            onOpenAgentSettings={onOpenAgentSettings}
            onStartSession={isMember() && !agents.length ? undefined : () => { void onCreateSession(workAgents()[0] ?? 'main').catch(error => window.alert(t('sidebar.createSessionFailed', { error: error instanceof Error ? error.message : String(error) }))) }}
            onOpenSearch={onOpenSearch}
            toolbarActions={
              <AgentCreationMenu
                agents={agents}
                currentAgent={currentSessionRecord?.agent}
                onCreateAgent={onCreateAgent} onShowAgent={onShowAgent} onOpenSection={onOpenSection}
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
