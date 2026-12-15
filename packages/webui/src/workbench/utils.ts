import { codeTabId, codeTitle } from '../vscodeWeb'
import { isCoreNodeId } from '../../../shared/src/nodeIdentity'
import type { WorkbenchLayoutNode, WorkbenchPaneNode, WorkbenchPersistedState, WorkbenchSplitNode, WorkbenchTab } from './types'

const DEFAULT_SPLIT_SIZES: [number, number] = [50, 50]

export function createWorkbenchId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}`
}

export function normalizeRecentIds(
  recent: readonly string[] | undefined,
  activeId: string | null,
  validIds: readonly string[],
): string[] {
  const validSet = new Set(validIds)
  const result: string[] = []
  const seen = new Set<string>()
  const push = (id: string | null | undefined) => {
    if (!id || seen.has(id) || !validSet.has(id)) return
    seen.add(id)
    result.push(id)
  }
  push(activeId)
  if (Array.isArray(recent)) {
    for (const id of recent) {
      if (typeof id === 'string') push(id)
    }
  }
  return result
}

export function createPaneNode(
  tabIds: string[] = [],
  activeTabId: string | null = tabIds[0] || null,
  id: string = createWorkbenchId('pane'),
  collapsed = false,
  recentTabIds?: readonly string[],
): WorkbenchPaneNode {
  const uniqueTabIds = Array.from(new Set(tabIds))
  const resolvedActiveTabId = activeTabId && uniqueTabIds.includes(activeTabId) ? activeTabId : (uniqueTabIds[0] || null)
  return {
    id,
    kind: 'pane',
    tabIds: uniqueTabIds,
    activeTabId: resolvedActiveTabId,
    collapsed,
    recentTabIds: normalizeRecentIds(recentTabIds, resolvedActiveTabId, uniqueTabIds),
  }
}

export function createSplitNode(direction: 'row' | 'column', children: WorkbenchLayoutNode[], sizes?: number[], id: string = createWorkbenchId('split')): WorkbenchSplitNode {
  const resolvedSizes = Array.isArray(sizes) && sizes.length === children.length
    ? sizes.map((size) => Math.max(1, Number(size) || 1))
    : Array.from({ length: children.length }, () => Math.floor(100 / Math.max(1, children.length)))

  return {
    id,
    kind: 'split',
    direction,
    sizes: resolvedSizes,
    children,
  }
}

export function isPaneNode(node: WorkbenchLayoutNode): node is WorkbenchPaneNode {
  return node.kind === 'pane'
}

export function isSplitNode(node: WorkbenchLayoutNode): node is WorkbenchSplitNode {
  return node.kind === 'split'
}

export function getPaneIds(node: WorkbenchLayoutNode): string[] {
  if (isPaneNode(node)) return [node.id]
  return node.children.flatMap(getPaneIds)
}

export function getPaneNodes(node: WorkbenchLayoutNode): WorkbenchPaneNode[] {
  if (isPaneNode(node)) return [node]
  return node.children.flatMap(getPaneNodes)
}

export function getFlattenedTabIds(node: WorkbenchLayoutNode): string[] {
  return getPaneNodes(node).flatMap((pane) => pane.tabIds)
}

export function findPaneNode(node: WorkbenchLayoutNode, paneId: string): WorkbenchPaneNode | null {
  if (isPaneNode(node)) {
    return node.id === paneId ? node : null
  }
  for (const child of node.children) {
    const found = findPaneNode(child, paneId)
    if (found) return found
  }
  return null
}

export function findPaneContainingTab(node: WorkbenchLayoutNode, tabId: string): WorkbenchPaneNode | null {
  if (isPaneNode(node)) {
    return node.tabIds.includes(tabId) ? node : null
  }
  for (const child of node.children) {
    const found = findPaneContainingTab(child, tabId)
    if (found) return found
  }
  return null
}

function findFirstPane(node: WorkbenchLayoutNode): WorkbenchPaneNode | null {
  if (isPaneNode(node)) {
    return node
  }

  for (const child of node.children) {
    const found = findFirstPane(child)
    if (found) return found
  }

  return null
}

function findPanePath(node: WorkbenchLayoutNode, paneId: string, path: Array<{ split: WorkbenchSplitNode; childIndex: number }> = []): Array<{ split: WorkbenchSplitNode; childIndex: number }> | null {
  if (isPaneNode(node)) {
    return node.id === paneId ? path : null
  }

  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]
    const found = findPanePath(child, paneId, [...path, { split: node, childIndex: index }])
    if (found) return found
  }

  return null
}

export function findPaneBelow(node: WorkbenchLayoutNode, paneId: string): WorkbenchPaneNode | null {
  const path = findPanePath(node, paneId)
  if (!path) return null

  for (let index = path.length - 1; index >= 0; index -= 1) {
    const step = path[index]
    if (step.split.direction !== 'column') continue
    if (step.childIndex >= step.split.children.length - 1) continue

    const siblingBelow = step.split.children[step.childIndex + 1]
    return findFirstPane(siblingBelow)
  }

  return null
}

export function mapLayoutTree(node: WorkbenchLayoutNode, updater: (node: WorkbenchLayoutNode) => WorkbenchLayoutNode): WorkbenchLayoutNode {
  const nextNode = isSplitNode(node)
    ? updater({
        ...node,
        children: node.children.map((child) => mapLayoutTree(child, updater)),
      })
    : updater(node)

  return normalizeLayoutNode(nextNode)
}

export function normalizeLayoutNode(node: WorkbenchLayoutNode): WorkbenchLayoutNode {
  if (isPaneNode(node)) {
    const uniqueTabIds = Array.from(new Set(node.tabIds))
    const resolvedActiveTabId = node.activeTabId && uniqueTabIds.includes(node.activeTabId)
      ? node.activeTabId
      : (uniqueTabIds[0] || null)
    return {
      ...node,
      tabIds: uniqueTabIds,
      activeTabId: resolvedActiveTabId,
      collapsed: node.collapsed === true,
      recentTabIds: normalizeRecentIds(node.recentTabIds, resolvedActiveTabId, uniqueTabIds),
    }
  }

  const normalizedChildren = node.children.map(normalizeLayoutNode)
  if (normalizedChildren.length === 1) {
    return normalizedChildren[0]
  }

  const normalizedSizes = node.sizes.length === normalizedChildren.length
    ? node.sizes.map((size) => Math.max(1, Number(size) || 1))
    : DEFAULT_SPLIT_SIZES.slice(0, normalizedChildren.length)

  return {
    ...node,
    children: normalizedChildren,
    sizes: normalizedSizes,
  }
}

type RemovePaneResult = {
  node: WorkbenchLayoutNode
  removed: boolean
}

export function removePaneFromLayout(node: WorkbenchLayoutNode, paneId: string): RemovePaneResult {
  if (isPaneNode(node)) {
    return { node, removed: false }
  }

  let removed = false
  const nextChildren: WorkbenchLayoutNode[] = []
  const nextSizes: number[] = []

  node.children.forEach((child, index) => {
    if (isPaneNode(child) && child.id === paneId) {
      removed = true
      return
    }

    const result = removePaneFromLayout(child, paneId)
    removed = removed || result.removed
    nextChildren.push(result.node)
    nextSizes.push(node.sizes[index] ?? 1)
  })

  if (!removed) {
    return { node, removed: false }
  }

  if (nextChildren.length === 0) {
    return { node: createPaneNode(), removed: true }
  }

  if (nextChildren.length === 1) {
    return { node: normalizeLayoutNode(nextChildren[0]), removed: true }
  }

  return {
    node: normalizeLayoutNode({
      ...node,
      children: nextChildren,
      sizes: nextSizes,
    }),
    removed: true,
  }
}

export function replacePaneWithSplit(node: WorkbenchLayoutNode, paneId: string, direction: 'row' | 'column', newSibling: WorkbenchPaneNode, position: 'before' | 'after', sizes: [number, number] = DEFAULT_SPLIT_SIZES): WorkbenchLayoutNode {
  if (isPaneNode(node)) {
    if (node.id !== paneId) return node
    const orderedChildren = position === 'before'
      ? [newSibling, node]
      : [node, newSibling]
    return createSplitNode(direction, orderedChildren, sizes)
  }

  return normalizeLayoutNode({
    ...node,
    children: node.children.map((child) => replacePaneWithSplit(child, paneId, direction, newSibling, position, sizes)),
  })
}

function isSupportedWorkbenchTab(tab: unknown): tab is WorkbenchTab {
  if (!tab || typeof tab !== 'object') return false
  const raw = tab as Record<string, unknown>
  if (typeof raw.id !== 'string' || typeof raw.title !== 'string') return false

  if (raw.type === 'chat') {
    return typeof raw.sessionId === 'string' && raw.sessionId.length > 0
  }

  if (raw.type === 'terminal') {
    return true
  }

  if (raw.type === 'vscode' || raw.type === 'agents' || raw.type === 'setup' || raw.type === 'search' || raw.type === 'logs' || raw.type === 'tasks' || raw.type === 'proposals') {
    return true
  }

  return false
}

function filterLayoutToValidTabs(node: WorkbenchLayoutNode, validTabIds: Set<string>): WorkbenchLayoutNode | null {
  if (isPaneNode(node)) {
    const tabIds = Array.from(new Set(node.tabIds.filter((tabId) => validTabIds.has(tabId))))
    if (tabIds.length === 0) {
      return null
    }
    const survivingRecent = Array.isArray(node.recentTabIds)
      ? node.recentTabIds.filter((tabId) => tabIds.includes(tabId))
      : []
    const nextActiveTabId = node.activeTabId && tabIds.includes(node.activeTabId)
      ? node.activeTabId
      : (survivingRecent[0] || tabIds[0])
    return createPaneNode(tabIds, nextActiveTabId, node.id, node.collapsed, survivingRecent)
  }

  const children: WorkbenchLayoutNode[] = []
  const sizes: number[] = []
  node.children.forEach((child, index) => {
    const filteredChild = filterLayoutToValidTabs(child, validTabIds)
    if (!filteredChild) return
    children.push(filteredChild)
    sizes.push(node.sizes[index] ?? 1)
  })

  if (children.length === 0) {
    return null
  }
  if (children.length === 1) {
    return children[0]
  }

  return createSplitNode(node.direction, children, sizes, node.id)
}

export function sanitizeTabsById(tabsById: Record<string, WorkbenchTab>, root: WorkbenchLayoutNode): Record<string, WorkbenchTab> {
  const referencedIds = new Set<string>()
  const collect = (node: WorkbenchLayoutNode) => {
    if (isPaneNode(node)) {
      node.tabIds.forEach((tabId) => referencedIds.add(tabId))
      return
    }
    node.children.forEach(collect)
  }
  collect(root)

  return Object.fromEntries(Object.entries(tabsById).flatMap(([tabId, tab]) => {
    if (!referencedIds.has(tabId) || !isSupportedWorkbenchTab(tab)) return []

    // Pre-canonical preview IDs cannot identify their Session from the URL.
    // Keep only preview records whose ID names their current Session.
    if (tab.type === 'chat' && tab.preview && tabId !== `chat:${tab.sessionId}`) return []

    // Older workbench state may contain the removed tab-level `pinned` flag.
    // Read it tolerantly, but strip it so all future persisted writes use the
    // current single-row tab model.
    const { pinned: _legacyPinned, ...sanitizedTab } = tab as WorkbenchTab & { pinned?: unknown }
    if (sanitizedTab.type === 'agents') {
      const section = sanitizedTab.section === 'overview' || sanitizedTab.section === 'agents' || sanitizedTab.section === 'sessions' || sanitizedTab.section === 'nodes' || sanitizedTab.section === 'timers' || sanitizedTab.section === 'webhooks' || sanitizedTab.section === 'usage' || sanitizedTab.section === 'activity' ? sanitizedTab.section : undefined
      return [[tabId, { id: sanitizedTab.id, type: 'agents', title: 'System', ...(section ? { section } : {}) } as WorkbenchTab]]
    }
    if (sanitizedTab.type === 'vscode') {
      return [[tabId, { ...sanitizedTab, title: codeTitle(sanitizedTab) } as WorkbenchTab]]
    }
    if (sanitizedTab.type === 'search') {
      const title = [sanitizedTab.searchTitle, sanitizedTab.searchSubmittedQuery].map(value => typeof value === 'string' ? value.trim() : '').find(Boolean)
      return [[tabId, { ...sanitizedTab, title: title || 'Search' } as WorkbenchTab]]
    }
    return [[tabId, sanitizedTab as WorkbenchTab]]
  }))
}

const SYSTEM_TAB_ID = 'system:agents'

function renameLayoutTab(node: WorkbenchLayoutNode, from: string, to: string): WorkbenchLayoutNode {
  if (isPaneNode(node)) {
    if (!node.tabIds.includes(from)) return node
    return {
      ...node,
      tabIds: node.tabIds.map(tabId => tabId === from ? to : tabId),
      activeTabId: node.activeTabId === from ? to : node.activeTabId,
      recentTabIds: Array.isArray(node.recentTabIds)
        ? node.recentTabIds.map(tabId => tabId === from ? to : tabId)
        : undefined,
    }
  }
  return { ...node, children: node.children.map(child => renameLayoutTab(child, from, to)) }
}

/**
 * The former standalone Nodes page is the System page's Nodes section. A saved Nodes tab
 * becomes the System tab in its place, unless a System tab already exists; then it is dropped.
 */
function migrateLegacyNodesTabs(state: WorkbenchPersistedState): WorkbenchPersistedState {
  const legacy = Object.entries(state.tabsById).filter(([, tab]) => (tab as { type?: unknown } | undefined)?.type === 'nodes')
  if (!legacy.length) return state
  const referenced = new Set<string>()
  const collect = (node: WorkbenchLayoutNode) => { if (isPaneNode(node)) node.tabIds.forEach(tabId => referenced.add(tabId)); else node.children.forEach(collect) }
  collect(state.root)
  const tabsById = { ...state.tabsById }
  let root = state.root
  for (const [tabId] of legacy) {
    delete tabsById[tabId]
    if (Object.entries(tabsById).some(([id, tab]) => tab.type === 'agents' && referenced.has(id))) continue
    referenced.add(SYSTEM_TAB_ID)
    root = renameLayoutTab(root, tabId, SYSTEM_TAB_ID)
    tabsById[SYSTEM_TAB_ID] = { id: SYSTEM_TAB_ID, type: 'agents', title: 'System', section: 'nodes' }
  }
  return { ...state, tabsById, root }
}

export function normalizePersistedWorkbenchState(persisted: WorkbenchPersistedState): WorkbenchPersistedState {
  let state = migrateLegacyNodesTabs(persisted)
  for (const [id, tab] of Object.entries(state.tabsById)) {
    if (tab.type !== 'vscode' || tab.agentFiles) continue
    const nodeId = isCoreNodeId(tab.nodeId) ? tab.nodeId : 'master'
    const nextId = codeTabId(nodeId)
    const tabsById = { ...state.tabsById }
    delete tabsById[id]
    tabsById[nextId] = { ...tab, id: nextId, nodeId, path: tab.path || '/', title: `Code · ${nodeId}` }
    state = { ...state, tabsById, root: renameLayoutTab(state.root, id, nextId) }
  }
  const originalRoot = normalizeLayoutNode(state.root)
  const tabsById = sanitizeTabsById(state.tabsById, originalRoot)
  const root = normalizeLayoutNode(filterLayoutToValidTabs(originalRoot, new Set(Object.keys(tabsById))) || createPaneNode())
  const paneIds = getPaneIds(root)
  const focusedPaneId = state.focusedPaneId && paneIds.includes(state.focusedPaneId)
    ? state.focusedPaneId
    : ((Array.isArray(state.recentPaneIds) ? state.recentPaneIds.find((id) => paneIds.includes(id)) : undefined) || paneIds[0] || null)
  return {
    version: 4,
    tabsById,
    root,
    focusedPaneId,
    recentPaneIds: normalizeRecentIds(state.recentPaneIds, focusedPaneId, paneIds),
  }
}