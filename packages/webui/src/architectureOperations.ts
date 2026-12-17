import { getSessionRuntimeStateName, isSessionRuntimeActive, type SessionRuntimeState } from './sessionRuntimeState'
import { getResolvedSessionNodeId } from './sessionNode'

export type ArchitectureStatusFilter = 'all' | 'active' | 'waiting' | 'queued'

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
}

/**
 * The Node a Session is on in the Sessions view and its counts. A Session without a Node is on
 * master, except where the runtime has confirmed it has none (`masterOffered === false`): then it
 * is on no Node (null).
 */
export const getArchitectureSessionNodeId = (session: ArchitectureSessionLike, masterOffered: boolean | null): string | null => {
  const nodeId = getResolvedSessionNodeId(session)
  return nodeId === 'master' && masterOffered === false ? null : nodeId
}

export const matchesArchitectureStatus = (session: ArchitectureSessionLike, filter: ArchitectureStatusFilter): boolean => {
  if (filter === 'all') return true
  if (filter === 'active') return isSessionRuntimeActive(session)
  if (filter === 'waiting') return getSessionRuntimeStateName(session) === 'waiting'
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
