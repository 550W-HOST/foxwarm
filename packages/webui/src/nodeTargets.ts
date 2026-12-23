import { t } from './i18n'

// Main's tool errors for a connected Node or a Provider Node that isn't there. Tool results carry
// them as text only, with no code.
const NODE_UNAVAILABLE = /Node is offline|Node is (?:not available|unavailable)|Node '[^']*' is not available|Node disconnected|Node (?:exec|file) capability is unavailable/

/** Whether a tool result says its Node is offline or unavailable. */
export function reportsNodeUnavailable(result: string): boolean {
  return NODE_UNAVAILABLE.test(result)
}

export type WebUiNodeTarget = {
  id: string
  type: string
  displayName: string
  online: boolean
  availability?: 'ready' | 'offline' | 'unavailable' | 'error'
  lastSeenAt?: number
  services: Record<string, number>
  portPublishing?: boolean
  credentialManaged?: boolean
  unavailable?: boolean
  /** Listed before the first directory load has settled: nothing is known about it yet. */
  pending?: boolean
  protocolStatus?: 'compatible' | 'upgrade-required'
  protocolMessage?: string
  /** How the Node reported it was launched, without paths: `app` is the Foxwarm Node desktop app. */
  launch?: { method: string; platform?: string }
}

/** An approved native CLI or Shell Node, including the Foxwarm Node app, whose connection can be replaced. */
export function canReconnectNode(node: WebUiNodeTarget): boolean {
  return !!node.credentialManaged && (node.type === 'cli-node' || node.type === 'shell-node')
}

export type NodeTargetService = 'vscode-fs' | 'vscode-pty'

const NODE_ID_RE = /^(?:[A-Za-z0-9._:-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/

export const MASTER_NODE_TARGET: WebUiNodeTarget = {
  id: 'master',
  type: 'master',
  displayName: 'master',
  online: true,
  services: { 'vscode-fs': 1, 'vscode-git': 2, 'vscode-pty': 1 },
}

export function normalizeNodeId(value: unknown, fallback = 'master'): string {
  return typeof value === 'string' && NODE_ID_RE.test(value.trim()) ? value.trim() : fallback
}

export function parseWebUiNodeTargets(payload: unknown): WebUiNodeTarget[] {
  const rawNodes = payload && typeof payload === 'object' && Array.isArray((payload as { nodes?: unknown }).nodes)
    ? (payload as { nodes: unknown[] }).nodes
    : []
  const byId = new Map<string, WebUiNodeTarget>()
  // Older directories omit master even on installations that provide it.
  if ((payload as { masterNode?: boolean } | null)?.masterNode !== false) byId.set('master', MASTER_NODE_TARGET)

  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const id = normalizeNodeId(item.id, '')
    if (!id) continue
    const services: Record<string, number> = {}
    if (item.services && typeof item.services === 'object' && !Array.isArray(item.services)) {
      for (const [name, version] of Object.entries(item.services as Record<string, unknown>)) {
        if (Number.isInteger(version) && Number(version) > 0) services[name] = Number(version)
      }
    }
    byId.set(id, {
      id,
      type: typeof item.type === 'string' && item.type.trim() ? item.type.trim() : 'remote',
      displayName: typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : id,
      online: item.online === true,
      credentialManaged: item.credentialManaged === true,
      ...(['ready', 'offline', 'unavailable', 'error'].includes(String(item.availability)) ? { availability: item.availability as WebUiNodeTarget['availability'] } : {}),
      ...(Number.isFinite(item.lastSeenAt) ? { lastSeenAt: Number(item.lastSeenAt) } : {}),
      services,
      ...(item.portPublishing === true ? { portPublishing: true } : {}),
      ...(item.launch && typeof item.launch === 'object' && typeof (item.launch as Record<string, unknown>).method === 'string'
        ? { launch: {
            method: (item.launch as Record<string, string>).method,
            ...(typeof (item.launch as Record<string, unknown>).platform === 'string' ? { platform: (item.launch as Record<string, string>).platform } : {}),
          } }
        : {}),
      ...(
        item.protocolCompatibility && typeof item.protocolCompatibility === 'object'
        && (item.protocolCompatibility as Record<string, unknown>).status === 'upgrade-required'
          ? {
              protocolStatus: 'upgrade-required' as const,
              protocolMessage: typeof (item.protocolCompatibility as Record<string, unknown>).client === 'object'
                && typeof (item.protocolCompatibility as Record<string, unknown>).master === 'object'
                ? 'upgrade required'
                : 'protocol incompatible',
            }
          : { protocolStatus: 'compatible' as const }
      ),
    })
  }

  return [...byId.values()]
}

/** Installation `agentDefaultNode` reported beside the Node directory, or null. */
export function parseAgentDefaultNode(payload: unknown): string | null {
  const value = payload && typeof payload === 'object' ? (payload as { agentDefaultNode?: unknown }).agentDefaultNode : null
  return normalizeNodeId(value, '') || null
}

/**
 * A row for a Node the directory doesn't list. Once the directory has loaded (or failed to) it is
 * unavailable; before that it is pending, because nothing is known about it yet.
 */
export function missingNodeTarget(id: string, pending = false): WebUiNodeTarget {
  return pending
    ? { id, type: '', displayName: id, online: false, services: {}, pending: true }
    : { id, type: 'unavailable', displayName: id, online: false, services: {}, unavailable: true }
}

/** Who starts on a Node: the installation default and the Agents whose own start Node it is. */
export type NodeStartUse = { installation: boolean; agents: string[] }

/**
 * Splits System › Nodes: directory Nodes, then IDs outside the directory that are a start Node, stay in
 * the table; the other IDs Sessions name are folded, most Sessions first. Until the directory has
 * loaded once nothing is known to be missing, so nothing is folded and only start Nodes show.
 */
export function splitNodeRows(nodes: WebUiNodeTarget[], sessionCounts: Map<string, number>, startNodes: Map<string, NodeStartUse>, { loaded, directoryLoaded }: { loaded: boolean; directoryLoaded: boolean }) {
  const known = new Set(nodes.map(node => node.id))
  const outside = (ids: Iterable<string>) => [...ids].filter(id => !known.has(id))
  const kept = outside(startNodes.keys()).sort().map(id => missingNodeTarget(id, !loaded))
  const keptIds = new Set(kept.map(node => node.id))
  // Editor projects are never in the directory, so their absence says nothing about them.
  const folded = directoryLoaded
    ? outside(sessionCounts.keys()).filter(id => !keptIds.has(id) && !isEditorWorkspaceNode(nodes, id))
      .sort((left, right) => (sessionCounts.get(right) || 0) - (sessionCounts.get(left) || 0) || left.localeCompare(right))
      .map(id => missingNodeTarget(id))
    : []
  const foldedSessions = folded.reduce((total, node) => total + (sessionCounts.get(node.id) || 0), 0)
  return { rows: [...nodes, ...kept], folded, foldedSessions }
}

/**
 * A connected editor's project (`acp-workspace/…`). It belongs to its Sessions only, so the page
 * directory never lists it; a configured Provider of that name does list its Nodes.
 */
export function isEditorWorkspaceNode(nodes: readonly WebUiNodeTarget[], nodeId: string): boolean {
  return nodeId.startsWith('acp-workspace/') && !nodes.some(node => node.id === nodeId)
}

export function preserveSelectedNodeTarget(nodes: readonly WebUiNodeTarget[], selectedNodeId: string, pending = false): WebUiNodeTarget[] {
  const normalizedId = normalizeNodeId(selectedNodeId)
  if (nodes.some(node => node.id === normalizedId)) return [...nodes]
  return [...nodes, missingNodeTarget(normalizedId, pending)]
}

export function getNodeTargetAvailability(node: WebUiNodeTarget, service: NodeTargetService): { available: boolean; reason?: string } {
  if (node.pending) return { available: false, reason: t('common.loading') }
  if (node.unavailable) return { available: false, reason: t('nodes.reason.unavailable') }
  if (!node.online) return { available: false, reason: node.protocolStatus === 'upgrade-required' ? t('nodes.reason.offlineUpgrade') : t('nodes.reason.offline') }
  if (node.protocolStatus === 'upgrade-required') {
    return { available: false, reason: node.protocolMessage === 'protocol incompatible' ? t('nodes.reason.protocolIncompatible') : t('nodes.reason.upgradeRequired') }
  }
  if (Number(node.services[service] || 0) < 1) {
    return { available: false, reason: service === 'vscode-pty' ? t('nodes.reason.terminalUnavailable') : t('nodes.reason.filesystemUnavailable') }
  }
  return { available: true }
}

/** Short status for an execution Node that can't run tools right now; null when it can. */
export function describeExecutionNodeProblem(nodes: readonly WebUiNodeTarget[], nodeId: string): string | null {
  const node = nodes.find(candidate => candidate.id === nodeId)
  if (!node || node.unavailable) return t('common.unavailable')
  if (!node.online) return t('common.offline')
  if (node.protocolStatus === 'upgrade-required') return t('composer.node.updateRequired')
  return null
}

export function formatNodeTargetLabel(node: WebUiNodeTarget, service: NodeTargetService): string {
  const name = node.displayName && node.displayName !== node.id
    ? `${node.displayName} (${node.id})`
    : node.id
  if (node.id === 'master') {
    const availability = getNodeTargetAvailability(node, service)
    return availability.available ? t('workbench.nodeTarget.local', { name }) : t('workbench.nodeTarget.localUnavailable', { name, reason: availability.reason || '' })
  }
  const availability = getNodeTargetAvailability(node, service)
  if (!availability.available) return `${name} · ${availability.reason}`
  if (service === 'vscode-fs' && Number(node.services['vscode-git'] || 0) < 1) return t('workbench.nodeTarget.onlineNoGit', { name })
  return t('workbench.nodeTarget.online', { name })
}
/**
 * Whether a listed Node offers the service now or once it is back: an online Node that offers it,
 * or a Node that is offline or needs an update, whose own status explains why it can't yet.
 */
export function nodeMayOffer(node: WebUiNodeTarget, service: NodeTargetService): boolean {
  if (node.pending || node.unavailable) return false
  if (!node.online || node.protocolStatus === 'upgrade-required') return true
  return Number(node.services[service] || 0) >= 1
}

/**
 * The Node a launcher starts from: the Session's Node, else master where the runtime lists it,
 * else the first Node offering the service, else the first that may offer it once it is back.
 * Null when no listed Node can: a runtime without master has no default.
 */
export function defaultNodeTarget(nodes: readonly WebUiNodeTarget[], currentNode: string | null | undefined, service: NodeTargetService): string | null {
  if (currentNode) return currentNode
  if (nodes.some(node => node.id === 'master')) return 'master'
  return (nodes.find(node => getNodeTargetAvailability(node, service).available) ?? nodes.find(node => nodeMayOffer(node, service)))?.id ?? null
}
