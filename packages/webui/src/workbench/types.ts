import type { CodeFolderTarget } from '../../../shared/src/codeFileTarget'
import type { ManagementSection } from '../management/sections'

export type WorkbenchTabBase = {
  id: string
  title: string
}

export type WorkbenchTab =
  | (WorkbenchTabBase & { type: 'brief'; sessionId: string })
  | (WorkbenchTabBase & { type: 'chat'; sessionId: string; preview?: boolean })
  | (WorkbenchTabBase & { type: 'terminal'; workSessionId?: string; terminalId?: string; nodeId?: string; cwd?: string; createMode?: 'new' | 'reuse' })
  | (WorkbenchTabBase & { type: 'vscode'; workSessionId?: string } & CodeFolderTarget)
  /** The Management center and its shown section; its ID and type are the earlier System page's. */
  | (WorkbenchTabBase & { type: 'agents'; section?: ManagementSection })
  /** One Management section in its own tab (`manage:<section>`). */
  | (WorkbenchTabBase & { type: 'manage'; section: ManagementSection })
  | (WorkbenchTabBase & {
      type: 'search'
      /** Browser-local draft metadata; archive results remain ephemeral to the tab instance. */
      searchQuery?: string
      searchAgentName?: string
      searchSessionId?: string
      searchStarted?: boolean
      searchSubmittedQuery?: string
      /** The submitted search as its title: the query, or a reference with its Session's name. */
      searchTitle?: string
    })

export type WorkbenchPaneNode = {
  id: string
  kind: 'pane'
  tabIds: string[]
  activeTabId: string | null
  collapsed: boolean
  /** Most-recently-active tab IDs in this pane (newest first), pruned to `tabIds`. */
  recentTabIds?: string[]
}

export type WorkbenchSplitNode = {
  id: string
  kind: 'split'
  direction: 'row' | 'column'
  sizes: number[]
  children: WorkbenchLayoutNode[]
}

export type WorkbenchLayoutNode = WorkbenchPaneNode | WorkbenchSplitNode

export type WorkbenchPaneEdge = 'left' | 'right' | 'top' | 'bottom'

/** A pane's box, either in the layout's unit square or in viewport pixels. */
export type WorkbenchPaneRect = { left: number; top: number; right: number; bottom: number }

export type WorkbenchPersistedState = {
  version: 4
  tabsById: Record<string, WorkbenchTab>
  root: WorkbenchLayoutNode
  focusedPaneId: string | null
  /** Most-recently-focused pane IDs in the workbench (newest first), pruned to existing panes. */
  recentPaneIds?: string[]
}

/** A tab closed in a pane, with the place it held in that pane's tab order. */
export type ClosedTabEntry = {
  tab: WorkbenchTab
  index: number
}

/** One close operation kept in the window's memory so it can be reopened as a batch. */
export type ClosedTabBatch = {
  paneId: string
  entries: ClosedTabEntry[]
  /** The tab the pane shows again when the batch reopens. */
  activeTabId: string | null
}

export type WorkbenchDropTarget =
  | { type: 'tab'; paneId: string; tabId: string }
  | { type: 'pane-center'; paneId: string }
  | { type: 'pane-edge'; paneId: string; edge: 'left' | 'right' | 'top' | 'bottom' }