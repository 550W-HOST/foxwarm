// Launching Code and terminals on a Node from the Sidebar's Nodes menu and System › Nodes.
import { getNodeTargetAvailability, isEditorWorkspaceNode, normalizeNodeId, preserveSelectedNodeTarget, type NodeTargetService, type WebUiNodeTarget } from './nodeTargets'
import { t } from './i18n'

/** Where the current Session runs: its Node and working directory. */
export interface NodeLaunchContext {
  nodeId?: string | null
  cwd?: string | null
}

/**
 * The path a launch opens at: the current Session's cwd on the current Session's Node, `/` on every
 * other Node. There is no per-Node path memory.
 */
export function nodeLaunchDefaultPath(nodeId: string, context: NodeLaunchContext | null | undefined): string {
  const currentNode = normalizeNodeId(context?.nodeId || 'master')
  if (nodeId !== currentNode) return '/'
  const cwd = typeof context?.cwd === 'string' ? context.cwd.trim() : ''
  return cwd || '/'
}

/** Online Nodes first, then the others; in each group the current Session's Node first, then list order. */
export function orderNodeRows(nodes: readonly WebUiNodeTarget[], currentNodeId: string | null): WebUiNodeTarget[] {
  const rank = (node: WebUiNodeTarget) => (node.online ? 0 : 2) + (node.id === currentNodeId ? 0 : 1)
  return [...nodes].sort((left, right) => rank(left) - rank(right))
}

/**
 * Node rows in menu order (`orderNodeRows`). A
 * current Node missing from the directory stays listed rather than being replaced: as loading until
 * the first directory load has settled (`directoryLoaded`), then as unavailable.
 */
export function orderNodeLaunchTargets(nodes: readonly WebUiNodeTarget[], currentNodeId: string | null | undefined, directoryLoaded = true): WebUiNodeTarget[] {
  if (currentNodeId === null) return orderNodeRows(nodes, null)
  const current = normalizeNodeId(currentNodeId || 'master')
  // Code and Terminal can't open in an editor project, so the menu doesn't list it.
  if (isEditorWorkspaceNode(nodes, current)) return orderNodeRows(nodes, null)
  return orderNodeRows(preserveSelectedNodeTarget(nodes, current, !directoryLoaded), current)
}

/** Case-insensitive match on a Node's display name or ID. */
export function filterNodeLaunchTargets(nodes: readonly WebUiNodeTarget[], query: string): WebUiNodeTarget[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...nodes]
  return nodes.filter(node => node.id.toLowerCase().includes(needle) || node.displayName.toLowerCase().includes(needle))
}

export type NodeLaunchAction = 'code' | 'terminal'

export const NODE_LAUNCH_SERVICE: Record<NodeLaunchAction, NodeTargetService> = { code: 'vscode-fs', terminal: 'vscode-pty' }

/** Tooltip of a launch action: where it opens, and why it can't when it is unavailable. */
export function nodeLaunchTitle(node: WebUiNodeTarget, action: NodeLaunchAction, path: string): string {
  const title = action === 'code' ? t('nodes.launch.code', { path }) : t('nodes.launch.terminal', { path })
  const availability = getNodeTargetAvailability(node, NODE_LAUNCH_SERVICE[action])
  return availability.available ? title : t('nodes.launch.unavailable', { action: title, reason: availability.reason || '' })
}

/**
 * Whether every navigation button fits with its label: the row shows all labels or none, never a
 * truncated one. `widths` are the buttons' natural widths with labels.
 */
export function navLabelsFit(rowWidth: number, widths: readonly number[], gap: number): boolean {
  if (!(rowWidth > 0) || widths.length === 0 || widths.some(width => !(width > 0))) return false
  const needed = widths.reduce((sum, width) => sum + Math.ceil(width), 0) + gap * (widths.length - 1)
  return needed <= Math.floor(rowWidth)
}
