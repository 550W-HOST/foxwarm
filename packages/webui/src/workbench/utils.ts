import { codeTabId, codeTitle } from '../vscodeWeb'
import { isCoreNodeId } from '../../../shared/src/nodeIdentity'
import { LEGACY_TAB_TYPES, MANAGEMENT_TAB_ID, availableCenterSection, detachedTabId, detachedTabSection, readManagementSection } from '../management/sections'
import type { WorkbenchLayoutNode, WorkbenchPaneEdge, WorkbenchPaneNode, WorkbenchPaneRect, WorkbenchPersistedState, WorkbenchSplitNode, WorkbenchTab } from './types'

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

/** Each pane's box in the unit square, divided by the stored split sizes. */
export function getPaneLayoutRects(
  node: WorkbenchLayoutNode,
  rect: WorkbenchPaneRect = { left: 0, top: 0, right: 1, bottom: 1 },
  result: Map<string, WorkbenchPaneRect> = new Map(),
): Map<string, WorkbenchPaneRect> {
  if (isPaneNode(node)) {
    result.set(node.id, rect)
    return result
  }
  const shares = node.children.map((_child, index) => Math.max(0, Number(node.sizes[index]) || 0))
  const total = shares.reduce((sum, share) => sum + share, 0)
  let offset = 0
  node.children.forEach((child, index) => {
    const start = offset
    offset += total > 0 ? shares[index] / total : 1 / node.children.length
    getPaneLayoutRects(child, node.direction === 'row'
      ? { ...rect, left: rect.left + (rect.right - rect.left) * start, right: rect.left + (rect.right - rect.left) * offset }
      : { ...rect, top: rect.top + (rect.bottom - rect.top) * start, bottom: rect.top + (rect.bottom - rect.top) * offset }, result)
  })
  return result
}

const EDGE_SPLIT_DIRECTION: Record<WorkbenchPaneEdge, 'row' | 'column'> = { left: 'row', right: 'row', top: 'column', bottom: 'column' }
const OPPOSITE_EDGE: Record<WorkbenchPaneEdge, WorkbenchPaneEdge> = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' }

/** The panes of a subtree that lie along one of its edges. */
function getPanesAlongEdge(node: WorkbenchLayoutNode, edge: WorkbenchPaneEdge): WorkbenchPaneNode[] {
  if (isPaneNode(node)) return [node]
  if (node.direction !== EDGE_SPLIT_DIRECTION[edge]) return node.children.flatMap((child) => getPanesAlongEdge(child, edge))
  const child = edge === 'left' || edge === 'top' ? node.children[0] : node.children[node.children.length - 1]
  return child ? getPanesAlongEdge(child, edge) : []
}

/**
 * The panes that share an edge with `paneId`, edge by edge (left, right, top, bottom) and in order
 * along that edge (top to bottom, left to right). The split tree decides which panes face the edge;
 * their boxes decide which of them overlap it. `measured` boxes, such as the rendered panes, are used
 * when they cover every pane, since collapsed panes don't take their stored share.
 */
export function findAdjacentPanes(
  root: WorkbenchLayoutNode,
  paneId: string,
  measured?: ReadonlyMap<string, WorkbenchPaneRect>,
): Array<{ paneId: string; edge: WorkbenchPaneEdge }> {
  const path = findPanePath(root, paneId)
  if (!path) return []
  const paneIds = getPaneIds(root)
  const useMeasured = !!measured && paneIds.every((id) => measured.has(id))
  const rects = useMeasured ? measured : getPaneLayoutRects(root)
  // Rendered boxes are pixels with a resize gutter between neighbors; the unit square is exact.
  const minimumOverlap = useMeasured ? 1 : 1e-6
  const source = rects.get(paneId)
  if (!source) return []

  const result: Array<{ paneId: string; edge: WorkbenchPaneEdge }> = []
  for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
    const before = edge === 'left' || edge === 'top'
    let neighbor: WorkbenchLayoutNode | null = null
    for (let index = path.length - 1; index >= 0 && !neighbor; index -= 1) {
      const { split, childIndex } = path[index]
      if (split.direction !== EDGE_SPLIT_DIRECTION[edge]) continue
      neighbor = split.children[before ? childIndex - 1 : childIndex + 1] || null
    }
    if (!neighbor) continue

    const across = edge === 'left' || edge === 'right'
      ? (rect: WorkbenchPaneRect) => [rect.top, rect.bottom] as const
      : (rect: WorkbenchPaneRect) => [rect.left, rect.right] as const
    const [sourceStart, sourceEnd] = across(source)
    const facing = getPanesAlongEdge(neighbor, OPPOSITE_EDGE[edge]).flatMap((pane) => {
      const rect = rects.get(pane.id)
      if (!rect) return []
      const [start, end] = across(rect)
      return Math.min(end, sourceEnd) - Math.max(start, sourceStart) >= minimumOverlap ? [{ paneId: pane.id, start }] : []
    })
    facing.sort((a, b) => a.start - b.start)
    facing.forEach((pane) => result.push({ paneId: pane.paneId, edge }))
  }
  return result
}

/**
 * Where one of `count` panes along an edge sits in screen order (top to bottom, left to right):
 * up to three are named by place, longer runs are numbered from the start.
 */
export function getEdgeNeighborPosition(index: number, count: number): 'start' | 'middle' | 'end' | number {
  if (count > 3) return index + 1
  return index === 0 ? 'start' : index === count - 1 ? 'end' : 'middle'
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

/**
 * Removes a pane and collapses the splits it leaves with one child. When `receiverPaneId` lies in
 * the removed pane's direct neighbor within the same split, that neighbor takes the removed share.
 */
export function removePaneFromLayout(node: WorkbenchLayoutNode, paneId: string, receiverPaneId?: string): RemovePaneResult {
  if (isPaneNode(node)) {
    return { node, removed: false }
  }

  let removed = false
  let removedShare: { index: number; size: number } | null = null
  const nextChildren: WorkbenchLayoutNode[] = []
  const nextSizes: number[] = []

  node.children.forEach((child, index) => {
    if (isPaneNode(child) && child.id === paneId) {
      removed = true
      removedShare = { index: nextChildren.length, size: node.sizes[index] ?? 1 }
      return
    }

    const result = removePaneFromLayout(child, paneId, receiverPaneId)
    removed = removed || result.removed
    nextChildren.push(result.node)
    nextSizes.push(node.sizes[index] ?? 1)
  })

  if (!removed) {
    return { node, removed: false }
  }

  const share = removedShare as { index: number; size: number } | null
  if (share && receiverPaneId) {
    const receiverIndex = [share.index - 1, share.index]
      .find((index) => index >= 0 && index < nextChildren.length && !!findPaneNode(nextChildren[index], receiverPaneId))
    if (receiverIndex !== undefined) nextSizes[receiverIndex] += share.size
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

  if (raw.type === 'chat' || raw.type === 'brief') {
    return typeof raw.sessionId === 'string' && raw.sessionId.length > 0
  }

  if (raw.type === 'terminal') {
    return true
  }

  if (raw.type === 'vscode' || raw.type === 'agents' || raw.type === 'search') {
    return true
  }

  if (raw.type === 'manage') {
    return detachedTabSection(raw.id) !== null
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
      const section = readManagementSection(sanitizedTab.section)
      return [[tabId, { id: sanitizedTab.id, type: 'agents', title: MANAGEMENT_TAB_TITLE, ...(section ? { section } : {}) } as WorkbenchTab]]
    }
    if (sanitizedTab.type === 'manage') {
      return [[tabId, { id: tabId, type: 'manage', title: MANAGEMENT_TAB_TITLE, section: detachedTabSection(tabId)! } as WorkbenchTab]]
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

const MANAGEMENT_TAB_TITLE = 'Management'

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
 * The former Nodes, Setup, Tasks, Logs and Proposals pages are sections of the Management
 * center. In layout order, the first saved one becomes the Management center tab in its place
 * when there is none yet; each other one becomes that section's own tab in its place, or is
 * dropped when that tab exists already. The former General section was itself a detachable
 * tab; only its section changes, even in layouts where the center has already been closed.
 */
function migrateLegacyManagementTabs(state: WorkbenchPersistedState): WorkbenchPersistedState {
  const legacyType = (tabId: string) => {
    const type = (state.tabsById[tabId] as { type?: unknown } | undefined)?.type
    if (type === 'manage' && tabId === 'manage:general') return 'appearance'
    return typeof type === 'string' && Object.hasOwn(LEGACY_TAB_TYPES, type) ? LEGACY_TAB_TYPES[type] : null
  }
  const order = getFlattenedTabIds(state.root)
  const legacy = Object.keys(state.tabsById).filter(legacyType).sort((left, right) => order.indexOf(left) - order.indexOf(right))
  if (!legacy.length) return state
  const referenced = new Set(order)
  const tabsById = { ...state.tabsById }
  let root = state.root
  for (const tabId of legacy) {
    const section = legacyType(tabId)!
    delete tabsById[tabId]
    if (!referenced.has(tabId)) continue
    const detached = state.tabsById[tabId].type === 'manage'
      || Object.entries(tabsById).some(([id, tab]) => tab.type === 'agents' && referenced.has(id))
    const nextId = detached ? detachedTabId(section) : MANAGEMENT_TAB_ID
    if (referenced.has(nextId)) {
      root = filterLayoutToValidTabs(root, new Set([...referenced].filter(id => id !== tabId))) || root
      referenced.delete(tabId)
      continue
    }
    referenced.delete(tabId)
    referenced.add(nextId)
    root = renameLayoutTab(root, tabId, nextId)
    tabsById[nextId] = detached
      ? { id: nextId, type: 'manage', title: MANAGEMENT_TAB_TITLE, section }
      : { id: nextId, type: 'agents', title: MANAGEMENT_TAB_TITLE, section }
  }
  return { ...state, tabsById, root }
}

export function normalizePersistedWorkbenchState(persisted: WorkbenchPersistedState): WorkbenchPersistedState {
  let state = migrateLegacyManagementTabs(persisted)
  for (const [id, tab] of Object.entries(state.tabsById)) {
    if (tab.type !== 'vscode' || tab.agentFiles) continue
    const nodeId = isCoreNodeId(tab.nodeId) ? tab.nodeId : 'master'
    const nextId = codeTabId(nodeId, tab.workSessionId)
    const tabsById = { ...state.tabsById }
    delete tabsById[id]
    tabsById[nextId] = { ...tab, id: nextId, nodeId, path: tab.path || '/', title: `Code · ${nodeId}` }
    state = { ...state, tabsById, root: renameLayoutTab(state.root, id, nextId) }
  }
  const originalRoot = normalizeLayoutNode(state.root)
  const tabsById = sanitizeTabsById(state.tabsById, originalRoot)
  // An older layout can contain both the System tab on Nodes and the former Nodes tab.
  // Keep the latter in place and give the center a section that has no other host.
  const center = tabsById[MANAGEMENT_TAB_ID]
  if (center?.type === 'agents' && tabsById[detachedTabId(center.section || 'overview')]) {
    const detached = new Set(Object.values(tabsById).flatMap(tab => tab.type === 'manage' ? [tab.section] : []))
    tabsById[MANAGEMENT_TAB_ID] = { ...center, section: availableCenterSection(detached) }
  }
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