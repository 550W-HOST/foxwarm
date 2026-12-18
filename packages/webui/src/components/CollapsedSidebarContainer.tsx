import { useBoundedSessionList } from '../boundedSessionList'
import CollapsedSidebar from './CollapsedSidebar'
import type { NodesMenuOptions } from './NodesMenu'

interface CollapsedSidebarContainerProps {
  currentSession: string
  onSelectSession: (sessionId: string) => void
  onCreateSession: () => void
  onOpenSearch: () => void
  onSelectManagement?: () => void
  activeView?: 'management' | 'proposals'
  onSelectSetup: () => void
  onSelectLogs: () => void
  setupActive?: boolean
  onSelectProposals?: () => void
  openProposalCount?: number
  onToggleCollapsed: () => void
  unreadSessionIds?: ReadonlySet<string>
  nodesMenu?: NodesMenuOptions
}

export default function CollapsedSidebarContainer(props: CollapsedSidebarContainerProps) {
  const collapsedSessions = useBoundedSessionList({
    focusIds: props.currentSession ? [props.currentSession] : [],
    rootLimit: 20,
    childLimit: 1,
    includeIdleWatches: false,
  })

  return <CollapsedSidebar {...props} sessions={collapsedSessions.sessions} loadState={collapsedSessions.loadState} onRetryLoad={collapsedSessions.retryLoad} />
}