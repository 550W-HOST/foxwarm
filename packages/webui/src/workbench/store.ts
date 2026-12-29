import { isMember, personalKey } from '../memberAccess'
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { ClosedTabBatch, ClosedTabEntry, WorkbenchLayoutNode, WorkbenchPaneNode, WorkbenchPersistedState, WorkbenchTab } from './types'
import {
  createPaneNode,
  createWorkbenchId,
  findPaneContainingTab,
  findPaneNode,
  getPaneIds,
  mapLayoutTree,
  normalizePersistedWorkbenchState,
  normalizeRecentIds,
  removePaneFromLayout,
  replacePaneWithSplit,
} from './utils'

const WORKBENCH_STATE_STORAGE_KEY = 'foxwarm_workbench_state_v4'
const LEGACY_TABS_STORAGE_KEY = 'foxwarm_workbench_tabs_v3'
const LEGACY_ACTIVE_TAB_STORAGE_KEY = 'foxwarm_last_active_tab_v1'
export const CLOSED_TAB_HISTORY_LIMIT = 10

function readJsonStorageItem<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function loadLegacyWorkbenchState(): WorkbenchPersistedState {
  const legacyTabs = readJsonStorageItem<WorkbenchTab[]>(LEGACY_TABS_STORAGE_KEY) || []
  const tabMap = Object.fromEntries(legacyTabs.map((tab) => [tab.id, tab]))
  const legacyActiveTabId = typeof localStorage !== 'undefined' ? localStorage.getItem(LEGACY_ACTIVE_TAB_STORAGE_KEY) : null
  const root = createPaneNode(legacyTabs.map((tab) => tab.id), legacyActiveTabId || legacyTabs[0]?.id || null)
  return normalizePersistedWorkbenchState({
    version: 4,
    tabsById: tabMap,
    root,
    focusedPaneId: root.id,
  })
}

function getDefaultWorkbenchState(): WorkbenchPersistedState {
  if (isMember() || typeof window === 'undefined' || typeof localStorage === 'undefined') {
    const root = createPaneNode()
    return {
      version: 4,
      tabsById: {},
      root,
      focusedPaneId: root.id,
      recentPaneIds: [root.id],
    }
  }

  return loadLegacyWorkbenchState()
}

export type WorkbenchStoreState = WorkbenchPersistedState & {
  /** Recent close operations, newest first, kept only in this window's memory. */
  closedTabBatches: ClosedTabBatch[]
  focusPane: (paneId: string) => void
  setPaneCollapsed: (paneId: string, collapsed: boolean) => void
  activateTab: (tabId: string, options?: { expandPane?: boolean }) => void
  setPaneActiveTab: (paneId: string, tabId: string | null, options?: { expandPane?: boolean }) => void
  upsertTab: (tab: WorkbenchTab, options?: { paneId?: string; activate?: boolean; index?: number }) => void
  updateTab: (tabId: string, updater: (tab: WorkbenchTab) => WorkbenchTab) => void
  removeTab: (tabId: string) => void
  replaceTabId: (oldTabId: string, tab: WorkbenchTab) => void
  reorderTabs: (paneId: string, activeTabId: string, overTabId: string) => void
  moveTabToPane: (tabId: string, targetPaneId: string, options?: { beforeTabId?: string | null; activate?: boolean }) => void
  splitPaneWithTab: (sourcePaneId: string, tabId: string, edge: 'left' | 'right' | 'top' | 'bottom') => string | null
  splitPaneWithNewTab: (sourcePaneId: string, tab: WorkbenchTab, edge: 'left' | 'right' | 'top' | 'bottom', sizes?: [number, number]) => string | null
  dockTabToPaneEdge: (tabId: string, targetPaneId: string, edge: 'left' | 'right' | 'top' | 'bottom', sizes?: [number, number]) => string | null
  movePaneToEdge: (sourcePaneId: string, targetPaneId: string, edge: 'left' | 'right' | 'top' | 'bottom') => void
  mergePaneInto: (sourcePaneId: string, targetPaneId: string) => void
  updateSplitSizes: (splitId: string, sizes: number[]) => void
  reconcileTabs: (updater: (tabsById: Record<string, WorkbenchTab>, root: WorkbenchLayoutNode) => { tabsById: Record<string, WorkbenchTab>; root: WorkbenchLayoutNode }) => void
  recordClosedTabs: (paneId: string, entries: ClosedTabEntry[], activeTabId: string | null) => void
  reopenLastClosedTabs: () => { paneId: string; tabId: string | null; restoredTabIds: string[] } | null
}

function insertIntoArray<T>(items: T[], value: T, index?: number): T[] {
  const next = [...items]
  if (typeof index === 'number' && index >= 0 && index <= next.length) {
    next.splice(index, 0, value)
    return next
  }
  next.push(value)
  return next
}

function removeFromArray<T>(items: T[], predicate: (item: T) => boolean): { next: T[]; removedIndex: number } {
  const index = items.findIndex(predicate)
  if (index < 0) return { next: [...items], removedIndex: -1 }
  const next = [...items]
  next.splice(index, 1)
  return { next, removedIndex: index }
}

function recordRecentTabIds(
  pane: WorkbenchPaneNode,
  nextActiveTabId: string | null,
  validTabIds: readonly string[],
): string[] {
  const candidates = [
    ...(nextActiveTabId ? [nextActiveTabId] : []),
    ...(pane.activeTabId ? [pane.activeTabId] : []),
    ...(pane.recentTabIds || []),
  ]
  return normalizeRecentIds(candidates, nextActiveTabId, validTabIds)
}

function recordRecentPaneIds(
  previousRecent: readonly string[] | undefined,
  previousFocusedPaneId: string | null,
  nextFocusedPaneId: string | null,
  validPaneIds: readonly string[],
): string[] {
  const candidates = [
    ...(nextFocusedPaneId ? [nextFocusedPaneId] : []),
    ...(previousFocusedPaneId ? [previousFocusedPaneId] : []),
    ...(previousRecent || []),
  ]
  return normalizeRecentIds(candidates, nextFocusedPaneId, validPaneIds)
}

function selectFocusedPaneAfterRemoval(
  previousFocusedPaneId: string | null,
  previousRecent: readonly string[] | undefined,
  nextPaneIds: readonly string[],
): string | null {
  if (previousFocusedPaneId && nextPaneIds.includes(previousFocusedPaneId)) {
    return previousFocusedPaneId
  }
  const previousSurviving = Array.isArray(previousRecent)
    ? previousRecent.find((id) => nextPaneIds.includes(id))
    : undefined
  return previousSurviving || nextPaneIds[0] || null
}

function getPaneAfterTabRemoval(pane: WorkbenchPaneNode, tabId: string): WorkbenchPaneNode {
  const { next, removedIndex } = removeFromArray(pane.tabIds, (currentId) => currentId === tabId)
  const remainingRecent = (pane.recentTabIds || []).filter((id) => id !== tabId && next.includes(id))
  const neighborFallback = next[Math.min(Math.max(removedIndex, 0), Math.max(0, next.length - 1))] || next[0] || null
  const nextActiveTabId = pane.activeTabId && pane.activeTabId !== tabId && next.includes(pane.activeTabId)
    ? pane.activeTabId
    : (remainingRecent[0] || neighborFallback)
  return {
    ...pane,
    tabIds: next,
    activeTabId: nextActiveTabId,
    recentTabIds: normalizeRecentIds(remainingRecent, nextActiveTabId, next),
  }
}

function getInsertedPane(pane: WorkbenchPaneNode, tabId: string, options?: { beforeTabId?: string | null; activate?: boolean }): WorkbenchPaneNode {
  const withoutDuplicates = pane.tabIds.filter((currentId) => currentId !== tabId)
  let insertIndex = withoutDuplicates.length

  if (options?.beforeTabId) {
    const targetIndex = withoutDuplicates.indexOf(options.beforeTabId)
    if (targetIndex >= 0) {
      insertIndex = targetIndex
    }
  }

  const tabIds = insertIntoArray(withoutDuplicates, tabId, insertIndex)
  const shouldActivate = options?.activate !== false
  const nextActiveTabId = shouldActivate
    ? tabId
    : (pane.activeTabId && tabIds.includes(pane.activeTabId) ? pane.activeTabId : (tabIds[0] || null))
  return {
    ...pane,
    tabIds,
    collapsed: shouldActivate ? false : pane.collapsed,
    activeTabId: nextActiveTabId,
    recentTabIds: shouldActivate
      ? recordRecentTabIds(pane, nextActiveTabId, tabIds)
      : normalizeRecentIds(pane.recentTabIds, nextActiveTabId, tabIds),
  }
}

const initialState = getDefaultWorkbenchState()

export const useWorkbenchStore = create<WorkbenchStoreState>()(persist((set, get) => ({
  ...initialState,
  closedTabBatches: [],

  focusPane: (paneId) => {
    set((state) => {
      const pane = findPaneNode(state.root, paneId)
      if (!pane) return state
      const paneIds = getPaneIds(state.root)
      return {
        focusedPaneId: pane.id,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, pane.id, paneIds),
      }
    })
  },

  setPaneCollapsed: (paneId, collapsed) => {
    set((state) => {
      const pane = findPaneNode(state.root, paneId)
      if (!pane || pane.collapsed === collapsed) return state
      return {
        root: mapLayoutTree(state.root, (node) => {
          if (node.kind !== 'pane' || node.id !== paneId) return node
          return { ...node, collapsed }
        }),
      }
    })
  },

  activateTab: (tabId, options) => {
    set((state) => {
      const pane = findPaneContainingTab(state.root, tabId)
      if (!pane) return state

      const nextRoot = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== pane.id) return node
        return {
          ...node,
          activeTabId: tabId,
          collapsed: options?.expandPane === false ? node.collapsed : false,
          recentTabIds: recordRecentTabIds(node, tabId, node.tabIds),
        }
      })
      return {
        root: nextRoot,
        focusedPaneId: pane.id,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, pane.id, getPaneIds(nextRoot)),
      }
    })
  },

  setPaneActiveTab: (paneId, tabId, options) => {
    set((state) => {
      const nextRoot = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== paneId) return node
        const nextActiveTabId = tabId && node.tabIds.includes(tabId) ? tabId : (node.tabIds[0] || null)
        return {
          ...node,
          activeTabId: nextActiveTabId,
          collapsed: options?.expandPane === false || !tabId || !node.tabIds.includes(tabId) ? node.collapsed : false,
          recentTabIds: recordRecentTabIds(node, nextActiveTabId, node.tabIds),
        }
      })
      return {
        root: nextRoot,
        focusedPaneId: paneId,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, paneId, getPaneIds(nextRoot)),
      }
    })
  },

  upsertTab: (tab, options) => {
    set((state) => {
      const existingPane = findPaneContainingTab(state.root, tab.id)
      const targetPaneId = options?.paneId || existingPane?.id || state.focusedPaneId || getPaneIds(state.root)[0] || null
      if (!targetPaneId) return state

      const activate = options?.activate !== false
      const nextTabsById = {
        ...state.tabsById,
        [tab.id]: tab,
      }

      const nextRoot = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== targetPaneId) return node
        return getInsertedPane(node, tab.id, { activate, beforeTabId: null })
      })
      const nextFocusedPaneId = activate ? targetPaneId : state.focusedPaneId
      return {
        tabsById: nextTabsById,
        root: nextRoot,
        focusedPaneId: nextFocusedPaneId,
        recentPaneIds: activate
          ? recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, nextFocusedPaneId, getPaneIds(nextRoot))
          : normalizeRecentIds(state.recentPaneIds, nextFocusedPaneId, getPaneIds(nextRoot)),
      }
    })
  },

  updateTab: (tabId, updater) => {
    set((state) => {
      const currentTab = state.tabsById[tabId]
      if (!currentTab) return state
      return {
        tabsById: {
          ...state.tabsById,
          [tabId]: updater(currentTab),
        },
      }
    })
  },

  removeTab: (tabId) => {
    set((state) => {
      const pane = findPaneContainingTab(state.root, tabId)
      if (!pane) return state

      let nextRoot = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== pane.id) return node
        return getPaneAfterTabRemoval(node, tabId)
      })

      const updatedPane = findPaneNode(nextRoot, pane.id)
      if (updatedPane && updatedPane.tabIds.length === 0 && getPaneIds(nextRoot).length > 1) {
        nextRoot = removePaneFromLayout(nextRoot, pane.id).node
      }

      const nextPaneIds = getPaneIds(nextRoot)
      const focusedPaneId = selectFocusedPaneAfterRemoval(state.focusedPaneId, state.recentPaneIds, nextPaneIds)

      const nextTabsById = { ...state.tabsById }
      delete nextTabsById[tabId]

      return {
        tabsById: nextTabsById,
        root: nextRoot,
        focusedPaneId,
        recentPaneIds: normalizeRecentIds(state.recentPaneIds, focusedPaneId, nextPaneIds),
      }
    })
  },

  replaceTabId: (oldTabId, tab) => {
    set((state) => {
      const pane = findPaneContainingTab(state.root, oldTabId)
      // Keep the replaced tab's position. Retained tab content renders in this order, and
      // moving a mounted host in the DOM resets its scroll positions and reloads iframes.
      const nextTabsById: Record<string, WorkbenchTab> = {}
      for (const [id, current] of Object.entries(state.tabsById)) {
        if (id === oldTabId) nextTabsById[tab.id] = tab
        else if (id !== tab.id) nextTabsById[id] = current
      }
      if (!(oldTabId in state.tabsById)) nextTabsById[tab.id] = tab

      const nextRoot = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || !node.tabIds.includes(oldTabId)) return node
        const tabIds = node.tabIds.map((currentId) => currentId === oldTabId ? tab.id : currentId)
        const nextActiveTabId = node.activeTabId === oldTabId ? tab.id : node.activeTabId
        const mappedRecent = (node.recentTabIds || (node.activeTabId ? [node.activeTabId] : []))
          .map((currentId) => currentId === oldTabId ? tab.id : currentId)
        return {
          ...node,
          tabIds,
          activeTabId: nextActiveTabId,
          recentTabIds: normalizeRecentIds(mappedRecent, nextActiveTabId, tabIds),
        }
      })
      const nextFocusedPaneId = pane?.id || state.focusedPaneId
      return {
        tabsById: nextTabsById,
        root: nextRoot,
        focusedPaneId: nextFocusedPaneId,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, nextFocusedPaneId, getPaneIds(nextRoot)),
      }
    })
  },

  reorderTabs: (paneId, activeTabId, overTabId) => {
    if (activeTabId === overTabId) return

    set((state) => ({
      root: mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== paneId) return node
        const currentIndex = node.tabIds.indexOf(activeTabId)
        const targetIndex = node.tabIds.indexOf(overTabId)
        if (currentIndex < 0 || targetIndex < 0) return node
        const nextTabIds = [...node.tabIds]
        nextTabIds.splice(currentIndex, 1)
        nextTabIds.splice(targetIndex, 0, activeTabId)
        return {
          ...node,
          tabIds: nextTabIds,
        }
      }),
    }))
  },

  moveTabToPane: (tabId, targetPaneId, options) => {
    set((state) => {
      const sourcePane = findPaneContainingTab(state.root, tabId)
      const targetPane = findPaneNode(state.root, targetPaneId)
      if (!sourcePane || !targetPane) return state

      if (sourcePane.id === targetPaneId) {
        const nextRoot = mapLayoutTree(state.root, (node) => {
          if (node.kind !== 'pane' || node.id !== sourcePane.id) return node
          return getInsertedPane(getPaneAfterTabRemoval(node, tabId), tabId, options)
        })
        const nextFocusedPaneId = options?.activate === false ? state.focusedPaneId : targetPaneId
        return {
          root: nextRoot,
          focusedPaneId: nextFocusedPaneId,
          recentPaneIds: options?.activate === false
            ? normalizeRecentIds(state.recentPaneIds, nextFocusedPaneId, getPaneIds(nextRoot))
            : recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, nextFocusedPaneId, getPaneIds(nextRoot)),
        }
      }

      let nextRoot = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane') return node
        if (node.id === sourcePane.id) {
          return getPaneAfterTabRemoval(node, tabId)
        }
        if (node.id === targetPaneId) {
          return getInsertedPane(node, tabId, options)
        }
        return node
      })

      const updatedSourcePane = findPaneNode(nextRoot, sourcePane.id)
      if (updatedSourcePane && updatedSourcePane.tabIds.length === 0 && getPaneIds(nextRoot).length > 1) {
        nextRoot = removePaneFromLayout(nextRoot, sourcePane.id).node
      }

      const nextPaneIds = getPaneIds(nextRoot)
      const nextFocusedPaneId = options?.activate === false
        ? selectFocusedPaneAfterRemoval(state.focusedPaneId, state.recentPaneIds, nextPaneIds)
        : targetPaneId
      return {
        root: nextRoot,
        focusedPaneId: nextFocusedPaneId,
        recentPaneIds: options?.activate === false
          ? normalizeRecentIds(state.recentPaneIds, nextFocusedPaneId, nextPaneIds)
          : recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, nextFocusedPaneId, nextPaneIds),
      }
    })
  },

  splitPaneWithTab: (sourcePaneId, tabId, edge) => {
    const nextPaneId = createWorkbenchId('pane')

    set((state) => {
      const sourcePane = findPaneNode(state.root, sourcePaneId)
      if (!sourcePane) return state

      const direction = edge === 'left' || edge === 'right' ? 'row' : 'column'
      const position = edge === 'left' || edge === 'top' ? 'before' : 'after'
      const nextPane = createPaneNode([tabId], tabId, nextPaneId)
      const rootWithoutTab = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== sourcePaneId) return node
        return getPaneAfterTabRemoval(node, tabId)
      })
      const nextRoot = replacePaneWithSplit(rootWithoutTab, sourcePaneId, direction, nextPane, position)

      return {
        root: nextRoot,
        focusedPaneId: nextPaneId,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, nextPaneId, getPaneIds(nextRoot)),
      }
    })

    return nextPaneId
  },

  splitPaneWithNewTab: (sourcePaneId, tab, edge, sizes) => {
    const nextPaneId = createWorkbenchId('pane')

    set((state) => {
      const sourcePane = findPaneNode(state.root, sourcePaneId)
      if (!sourcePane) return state

      const direction = edge === 'left' || edge === 'right' ? 'row' : 'column'
      const position = edge === 'left' || edge === 'top' ? 'before' : 'after'
      const nextPane = createPaneNode([tab.id], tab.id, nextPaneId)
      const nextRoot = replacePaneWithSplit(state.root, sourcePaneId, direction, nextPane, position, sizes)

      return {
        tabsById: {
          ...state.tabsById,
          [tab.id]: tab,
        },
        root: nextRoot,
        focusedPaneId: nextPaneId,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, nextPaneId, getPaneIds(nextRoot)),
      }
    })

    return nextPaneId
  },

  dockTabToPaneEdge: (tabId, targetPaneId, edge, sizes) => {
    const nextPaneId = createWorkbenchId('pane')

    set((state) => {
      const sourcePane = findPaneContainingTab(state.root, tabId)
      const targetPane = findPaneNode(state.root, targetPaneId)
      if (!sourcePane || !targetPane) return state

      const direction = edge === 'left' || edge === 'right' ? 'row' : 'column'
      const position = edge === 'left' || edge === 'top' ? 'before' : 'after'
      const nextPane = createPaneNode([tabId], tabId, nextPaneId)

      let nextRoot = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== sourcePane.id) return node
        return getPaneAfterTabRemoval(node, tabId)
      })

      nextRoot = replacePaneWithSplit(nextRoot, targetPaneId, direction, nextPane, position, sizes)

      const updatedSourcePane = findPaneNode(nextRoot, sourcePane.id)
      if (updatedSourcePane && updatedSourcePane.tabIds.length === 0 && getPaneIds(nextRoot).length > 1) {
        nextRoot = removePaneFromLayout(nextRoot, sourcePane.id).node
      }

      return {
        root: nextRoot,
        focusedPaneId: nextPaneId,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, nextPaneId, getPaneIds(nextRoot)),
      }
    })

    return nextPaneId
  },

  movePaneToEdge: (sourcePaneId, targetPaneId, edge) => {
    if (sourcePaneId === targetPaneId) return

    set((state) => {
      const sourcePane = findPaneNode(state.root, sourcePaneId)
      if (!sourcePane || !findPaneNode(state.root, targetPaneId)) return state

      const result = removePaneFromLayout(state.root, sourcePaneId)
      if (!result.removed || !findPaneNode(result.node, targetPaneId)) return state

      const direction = edge === 'left' || edge === 'right' ? 'row' : 'column'
      const position = edge === 'left' || edge === 'top' ? 'before' : 'after'
      const nextRoot = replacePaneWithSplit(result.node, targetPaneId, direction, sourcePane, position)
      return {
        root: nextRoot,
        focusedPaneId: sourcePaneId,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, sourcePaneId, getPaneIds(nextRoot)),
      }
    })
  },

  // Layout only: tab records, preview flags and their contents stay as they are.
  mergePaneInto: (sourcePaneId, targetPaneId) => {
    if (sourcePaneId === targetPaneId) return

    set((state) => {
      const source = findPaneNode(state.root, sourcePaneId)
      const target = findPaneNode(state.root, targetPaneId)
      if (!source || !target) return state

      // The source's tabs follow the destination's in their order, and the tab the source showed
      // stays in view. Closing it returns to what the destination showed before.
      const tabIds = [...target.tabIds, ...source.tabIds.filter((tabId) => !target.tabIds.includes(tabId))]
      const activeTabId = source.activeTabId || target.activeTabId
      const recentTabIds = normalizeRecentIds([
        ...(target.activeTabId ? [target.activeTabId] : []),
        ...(source.recentTabIds || []),
        ...(target.recentTabIds || []),
      ], activeTabId, tabIds)
      const merged = mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'pane' || node.id !== targetPaneId) return node
        return { ...node, tabIds, activeTabId, recentTabIds, collapsed: false }
      })
      const nextRoot = removePaneFromLayout(merged, sourcePaneId, targetPaneId).node

      return {
        root: nextRoot,
        focusedPaneId: targetPaneId,
        recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, targetPaneId, getPaneIds(nextRoot)),
      }
    })
  },

  updateSplitSizes: (splitId, sizes) => {
    set((state) => ({
      root: mapLayoutTree(state.root, (node) => {
        if (node.kind !== 'split' || node.id !== splitId) return node
        if (node.children.some((child) => child.kind === 'pane' && child.collapsed)) return node
        return {
          ...node,
          sizes: sizes.map((size) => Math.max(1, Number(size) || 1)),
        }
      }),
    }))
  },

  reconcileTabs: (updater) => {
    set((state) => normalizePersistedWorkbenchState({
      ...state,
      ...updater(state.tabsById, state.root),
    }))
  },

  // One user close operation is one batch; the window keeps the last ten, newest first.
  recordClosedTabs: (paneId, entries, activeTabId) => {
    if (!entries.length) return
    set((state) => ({
      closedTabBatches: [
        { paneId, entries: entries.map((entry) => ({ tab: entry.tab, index: entry.index })), activeTabId },
        ...state.closedTabBatches,
      ].slice(0, CLOSED_TAB_HISTORY_LIMIT),
    }))
  },

  // Restores the latest batch into its original pane at the tabs' old places. When that pane is
  // gone (closing its last tabs removed it), the batch joins the current pane in its own order.
  reopenLastClosedTabs: () => {
    const state = get()
    const batch = state.closedTabBatches[0]
    if (!batch) return null

    // A Session can have been opened again from the Sidebar in another pane.
    if (batch.entries.every(({ tab }) => state.tabsById[tab.id])) {
      const tabId = batch.entries.find(({ tab }) => tab.id === batch.activeTabId)?.tab.id ?? batch.entries[0].tab.id
      const pane = findPaneContainingTab(state.root, tabId)!
      set({ closedTabBatches: state.closedTabBatches.slice(1) })
      get().activateTab(tabId, { expandPane: true })
      return { paneId: pane.id, tabId, restoredTabIds: [] }
    }
    const originalPane = findPaneNode(state.root, batch.paneId)
    const targetPane = originalPane
      || (state.focusedPaneId ? findPaneNode(state.root, state.focusedPaneId) : null)
      || findPaneNode(state.root, getPaneIds(state.root)[0] || '')
    if (!targetPane) return null

    const restorable = batch.entries
      .filter((entry) => !state.tabsById[entry.tab.id] && !targetPane.tabIds.includes(entry.tab.id))
      .sort((left, right) => left.index - right.index)
    const nextTabsById = { ...state.tabsById }
    for (const entry of restorable) nextTabsById[entry.tab.id] = entry.tab

    const nextTabIds = [...targetPane.tabIds]
    if (originalPane) {
      for (const entry of restorable) {
        const insertAt = Math.min(Math.max(entry.index, 0), nextTabIds.length)
        nextTabIds.splice(insertAt, 0, entry.tab.id)
      }
    } else {
      for (const entry of restorable) nextTabIds.push(entry.tab.id)
    }

    const restoredTabIds = restorable.map((entry) => entry.tab.id)
    const requestedActive = batch.activeTabId && nextTabIds.includes(batch.activeTabId) ? batch.activeTabId : null
    const nextActiveTabId = requestedActive || restoredTabIds[restoredTabIds.length - 1] || targetPane.activeTabId || nextTabIds[0] || null
    const nextRoot = mapLayoutTree(state.root, (node) => {
      if (node.kind !== 'pane' || node.id !== targetPane.id) return node
      return {
        ...node,
        tabIds: nextTabIds,
        activeTabId: nextActiveTabId,
        collapsed: false,
        recentTabIds: normalizeRecentIds([
          ...(nextActiveTabId ? [nextActiveTabId] : []),
          ...restoredTabIds,
          ...(node.recentTabIds || []),
        ], nextActiveTabId, nextTabIds),
      }
    })
    const nextPaneIds = getPaneIds(nextRoot)
    set({
      tabsById: nextTabsById,
      root: nextRoot,
      focusedPaneId: targetPane.id,
      recentPaneIds: recordRecentPaneIds(state.recentPaneIds, state.focusedPaneId, targetPane.id, nextPaneIds),
      closedTabBatches: state.closedTabBatches.slice(1),
    })
    return { paneId: targetPane.id, tabId: nextActiveTabId, restoredTabIds }
  },
}), {
  name: personalKey(WORKBENCH_STATE_STORAGE_KEY),
  version: 1,
  storage: createJSONStorage(() => localStorage),
  partialize: (state) => ({
    version: 4,
    tabsById: state.tabsById,
    root: state.root,
    focusedPaneId: state.focusedPaneId,
    recentPaneIds: state.recentPaneIds,
  }),
  merge: (persistedState, currentState) => {
    if (!persistedState || typeof persistedState !== 'object') {
      return currentState
    }

    return {
      ...currentState,
      ...normalizePersistedWorkbenchState(persistedState as WorkbenchPersistedState),
    }
  },
}))
