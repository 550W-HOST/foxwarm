import { isMember, workAgents } from '../memberAccess'
import { getSessionRuntimeTone } from '../sessionRuntimeState'
import GlobalUiSettingsMenu from './GlobalUiSettingsMenu'
import { PanelLeftOpen, Plus, Search, LayoutDashboard, Server, Lightbulb, RotateCw, SquareTerminal } from 'lucide-react'
import { PendingApprovalsDot, useNodesMenu, type NodesMenuOptions } from './NodesMenu'
import { SessionListLoading, type Session } from './SessionListCore'
import type { BoundedListLoadState } from '../boundedSessionList'
import { getSessionRuntimeStateName, isSessionRuntimeActive, getSessionRuntimeSummary } from '../sessionRuntimeState'
import { useI18n } from '../i18n/react'
import { workbenchShortcutLabel } from '../workbenchShortcuts'
import { sessionDisplayTitle } from '../sessionTitle'
import { tooltip } from '../tooltip'

interface CollapsedSidebarProps {
  sessions: Session[]
  /** Until the first window loads the rail shows loading, or Retry after a failure, instead of no tiles. */
  loadState: BoundedListLoadState
  onRetryLoad: () => void
  currentSession: string
  onSelectSession: (sessionId: string) => void
  onCreateSession: () => void
  /** Opens global search. */
  onOpenSearch: () => void
  onSelectManagement?: () => void
  /** Highlights the matching navigation icon. */
  activeView?: 'management' | 'proposals'
  onSelectSetup: () => void
  onSelectLogs: () => void
  /** Highlights the gear while Appearance or Logs is the current view. */
  setupActive?: boolean
  onSelectProposals?: () => void
  openProposalCount?: number
  onToggleCollapsed: () => void
  newResultIds?: ReadonlySet<string>
  /** The Nodes menu, opened beside the rail. */
  nodesMenu?: NodesMenuOptions
}

function getSessionInitial(session: Session): string {
  const title = sessionDisplayTitle(session)
  const trimmed = title.trim()
  if (!trimmed) return '•'
  const firstCodePoint = Array.from(trimmed)[0]
  return firstCodePoint.toUpperCase()
}

export default function CollapsedSidebar({
  sessions,
  loadState,
  onRetryLoad,
  currentSession,
  onSelectSession,
  onCreateSession,
  onOpenSearch,
  onSelectManagement,
  activeView,
  onSelectSetup,
  onSelectLogs,
  setupActive = false,
  onSelectProposals,
  openProposalCount = 0,
  onToggleCollapsed,
  newResultIds = new Set(),
  nodesMenu,
}: CollapsedSidebarProps) {
  const { t } = useI18n()
  const rootSessions = sessions
    .filter((s) => (s.pinned || !s.parentSessionId) && !s.archived)

  return (
    <div data-tooltip-side="right" className="foxwarm-sidebar-panel foxwarm-sidebar-rail h-full w-12 flex flex-col items-center bg-fw-sidebar-surface border-r border-fw-border" data-frame-row="column">
      {/* Header and navigation, as in the expanded sidebar. Under a window frame the toggle is in the title row. */}
      <div className="foxwarm-sidebar-rail-top flex w-full shrink-0 justify-center pt-3" data-frame-drag>
        <button
          type="button"
          onClick={onToggleCollapsed}
          data-frame-no-drag
          className="foxwarm-sidebar-rail-toggle flex h-8 w-8 items-center justify-center rounded-lg text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text-muted dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse transition"
          {...tooltip({ keys: workbenchShortcutLabel('toggle-sidebar') })}
          aria-label={t('sidebar.expand')}
        >
          <PanelLeftOpen className="h-4 w-4" />
        </button>
      </div>
      <div className="foxwarm-sidebar-body flex min-h-0 w-full flex-1 flex-col items-center">
        <div className="foxwarm-sidebar-rail-head flex w-full flex-col items-center gap-1 border-b border-fw-border pb-3 pt-1" data-sidebar-nav-list>
          <GlobalUiSettingsMenu variant="rail" menuAlign="start" menuSide="bottom" onOpenSetup={onSelectSetup} onOpenLogs={onSelectLogs} setupActive={setupActive} />
          <div className="my-1 h-px w-6 bg-fw-border" aria-hidden="true" />
          {onSelectManagement && <RailButton label={t('sidebar.nav.management')} active={activeView === 'management'} onClick={onSelectManagement}><LayoutDashboard className="h-4 w-4" /></RailButton>}
          {onSelectProposals && <RailButton label={openProposalCount > 0 ? t('sidebar.nav.proposalsOpen', { count: openProposalCount }) : t('sidebar.nav.proposals')} active={activeView === 'proposals'} onClick={onSelectProposals}>
            <span className="relative inline-flex"><Lightbulb className="h-4 w-4" aria-hidden="true" />{openProposalCount > 0 && <span data-proposal-count-dot className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-fw-accent" aria-hidden="true" />}</span>
          </RailButton>}
          <RailButton label={t('globalSearch.field')} keys={workbenchShortcutLabel('open-search')} active={false} onClick={onOpenSearch} data-global-search-rail={true}><Search className="h-4 w-4" /></RailButton>
          {!isMember() && nodesMenu && <NodesRailButton options={nodesMenu} />}
        </div>

        {/* Session rail */}
        <div className="foxwarm-sidebar-rail-list flex-1 flex flex-col items-center gap-1.5 py-2 overflow-y-auto w-full scrollbar-none">
          {(!isMember() || workAgents().length > 0) && <button
            type="button"
            onClick={onCreateSession}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text-muted dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse transition"
            data-tooltip
            aria-label={t('sidebar.newSession')}
          >
            <Plus className="h-4 w-4" />
          </button>}
          {rootSessions.length === 0 && loadState.status === 'loading' && <SessionListLoading compact />}
          {rootSessions.length === 0 && loadState.status === 'error' && (
            <button type="button" onClick={onRetryLoad} data-session-list-retry data-tooltip aria-label={t('sessionList.loadFailedRetry')}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fw-danger hover:bg-fw-hover transition">
              <RotateCw className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
          {rootSessions.slice(0, 20).map((session) => {
            const isActive = session.id === currentSession
            const initial = getSessionInitial(session)
            const runtimeState = getSessionRuntimeStateName(session)
            const activeRuntime = isSessionRuntimeActive(session)
            const showRuntimeIndicator = activeRuntime || runtimeState === 'waiting' || runtimeState === 'llm-failed' || !!session.runtimeState?.compaction
            const outcome = runtimeState === 'llm-failed' ? ` — ${getSessionRuntimeSummary(session)}` : ''
            const isNewResult = newResultIds.has(session.id)
            const tone = getSessionRuntimeTone(session)
            const indicatorColor = tone === 'muted' ? 'bg-fw-text-muted' : `bg-fw-${tone}`
            return (
              <button
                key={session.id}
                type="button"
                onClick={() => onSelectSession(session.id)}
                data-tooltip={`${sessionDisplayTitle(session)}${outcome}${isNewResult ? ` — ${t('sessionRow.newResult')}` : ''}`}
                aria-label={`${sessionDisplayTitle(session)}${outcome}${isNewResult ? `, ${t('sessionRow.newResult')}` : ''}`}
                className={`collapsed-session-tile relative flex h-8 w-8 items-center justify-center rounded-lg text-xs font-bold transition shrink-0 ${
                  isActive
                    ? 'bg-fw-accent-surface text-fw-accent ring-1 ring-fw-focus-ring dark:bg-fw-accent-surface-strong/40 dark:text-fw-accent dark:ring-fw-focus-ring'
                    : 'bg-fw-neutral-surface text-fw-text hover:bg-fw-hover dark:bg-fw-surface-raised/60 dark:text-fw-text dark:hover:bg-fw-hover'
                }`}
              >
                {initial}
                {showRuntimeIndicator && (
                  activeRuntime
                    ? <svg aria-hidden="true" data-runtime-perimeter viewBox="0 0 32 32" className={`collapsed-runtime-perimeter pointer-events-none absolute inset-0 h-full w-full ${tone === 'muted' ? 'text-fw-text-muted' : `text-fw-${tone}`}`}>
                        <rect className="collapsed-runtime-perimeter-segment" x="1" y="1" width="30" height="30" rx="7" pathLength="100" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
                      </svg>
                    : <span aria-hidden="true" className={`absolute top-0.5 right-0.5 h-2 w-2 rounded-full ring-1 ring-fw-focus-ring dark:ring-fw-focus-ring ${indicatorColor}`} />
                )}
                {isNewResult && <span aria-hidden="true" className="absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full bg-fw-accent ring-1 ring-fw-focus-ring dark:ring-fw-focus-ring" />}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function NodesRailButton({ options }: { options: NodesMenuOptions }) {
  const { t } = useI18n()
  const nodes = useNodesMenu(options, 'beside')
  const count = options.terminalList?.terminals?.length || 0
  return (
    <>
      <button ref={nodes.triggerRef} type="button" onClick={nodes.toggle} aria-label={t('sidebar.nav.nodes')} {...tooltip({ name: t('sidebar.nav.nodes'), detail: count ? t('nodes.terminals.count', { count }) : undefined })} aria-haspopup="dialog" aria-expanded={nodes.open}
        data-sidebar-nav="nodes" data-active={options.active || undefined}
        className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition ${options.active || nodes.open ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40' : 'text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong'}`}>
        <Server className="h-4 w-4" aria-hidden="true" />
        <PendingApprovalsDot total={nodes.pendingTotal} className="right-1 top-1" />
        {count > 0 ? <span data-running-terminal-count={count} aria-hidden="true" className="pointer-events-none absolute -bottom-1 -right-1 flex items-center gap-px rounded-full bg-fw-neutral-surface px-1 text-[10px] font-medium leading-[14px] tabular-nums text-fw-text-muted ring-1 ring-fw-border dark:bg-fw-surface-raised">
          <SquareTerminal className="h-2.5 w-2.5" />{count}
        </span> : null}
      </button>
      {nodes.element}
    </>
  )
}

function RailButton({ label, keys, active, onClick, children, ...data }: { label: string; keys?: string; active: boolean; onClick: () => void; children: React.ReactNode; [data: `data-${string}`]: boolean | undefined }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} {...tooltip({ keys })} aria-current={active ? 'page' : undefined} {...data}
      className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${active ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40' : 'text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong'}`}>
      {children}
    </button>
  )
}
