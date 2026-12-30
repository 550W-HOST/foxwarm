import { countsAsWaiting, isSessionRuntimeActive, type SessionRuntimeState } from './sessionRuntimeState'
import { getSessionPlacementNodeId } from './sessionNode'

export type ArchitectureStatusFilter = 'all' | 'active' | 'waiting' | 'queued' | 'archived'

export interface ArchitectureSessionLike {
  id: string
  displayName?: string
  agent?: string
  currentNode?: string | null
  model?: string | null
  modelKey?: string
  defaultModelKey?: string
  archived?: boolean
  busy?: boolean
  queueLength?: number
  runtimeState?: SessionRuntimeState
  lastMessageTime?: number
  questions?: { open?: number } | null
}

/** The Node a Session is on in the Sessions view and its counts (`getSessionPlacementNodeId`). */
export const getArchitectureSessionNodeId = (session: ArchitectureSessionLike, masterOffered: boolean | null): string | null =>
  getSessionPlacementNodeId(session, masterOffered)

export const matchesArchitectureStatus = (session: ArchitectureSessionLike, filter: ArchitectureStatusFilter): boolean => {
  if (filter === 'all') return true
  if (filter === 'archived') return !!session.archived
  if (filter === 'active') return isSessionRuntimeActive(session)
  if (filter === 'waiting') return countsAsWaiting(session)
  return Number(session.runtimeState?.queueLength ?? session.queueLength ?? 0) > 0
}

/** Model the Session is using now, otherwise its configured model. */
export const getArchitectureSessionModel = (session: ArchitectureSessionLike): string | undefined => (
  session.runtimeState?.active?.modelKey || session.modelKey || session.model || session.defaultModelKey || undefined
)

export interface ArchitectureSessionFilters {
  nodeId?: string | null
  model?: string | null
  /** The runtime's master capability, for Sessions without a Node. */
  masterOffered?: boolean | null
}

export const filterArchitectureSessions = <T extends ArchitectureSessionLike>(
  sessions: readonly T[],
  filter: ArchitectureStatusFilter,
  query: string,
  filters: ArchitectureSessionFilters = {},
): T[] => {
  const normalizedQuery = query.trim().toLocaleLowerCase()
  return sessions.filter((session) => {
    if (!matchesArchitectureStatus(session, filter)) return false
    const nodeId = getArchitectureSessionNodeId(session, filters.masterOffered ?? true)
    if (filters.nodeId && nodeId !== filters.nodeId) return false
    if (filters.model && getArchitectureSessionModel(session) !== filters.model) return false
    if (!normalizedQuery) return true
    const fields = [
      session.id,
      session.displayName,
      session.agent || 'main',
      nodeId,
      getArchitectureSessionModel(session),
      session.model,
      session.modelKey,
      session.runtimeState?.tool?.name,
      session.runtimeState?.waiting?.waitingFor,
      session.runtimeState?.waiting?.reason,
    ]
    return fields.some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(normalizedQuery))
  })
}
