// Temporary Agents: which ones are done and fold away in Management › Agents, and their cleanup
// through the ordinary per-Agent deletion route.
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'

type TemporaryState = { temporary?: boolean; archived?: boolean; sessionCount?: number }
type TemporaryAgent = TemporaryState & { id: string; createdBy?: string | null; inherit?: string | null }

/** Done with its work: Main reports it archived, or its child Session was never created. */
export const isFinishedTemporary = (agent: TemporaryState) => agent.temporary === true && (agent.archived === true || agent.sessionCount === 0)

/** The Agents that must be gone before `agent` can be deleted: those it created and those sharing its memory. */
const dependents = <T extends TemporaryAgent>(agent: T, agents: readonly T[]) =>
  agents.filter(other => other.id !== agent.id && (other.createdBy === agent.id || other.inherit === agent.id))

/**
 * The finished temporary Agents that can be cleaned up together, in deletion order: an Agent comes
 * after the Agents that depend on it. One that an Agent outside the set still depends on is left
 * out, so it keeps its place in the creator tree.
 */
export function cleanableAgents<T extends TemporaryAgent>(agents: readonly T[]): T[] {
  let candidates = agents.filter(isFinishedTemporary)
  for (;;) {
    const ids = new Set(candidates.map(agent => agent.id))
    const next = candidates.filter(agent => dependents(agent, agents).every(other => ids.has(other.id)))
    if (next.length === candidates.length) break
    candidates = next
  }
  const ordered: T[] = []
  const seen = new Set<string>()
  const visit = (agent: T) => {
    if (seen.has(agent.id)) return
    seen.add(agent.id)
    dependents(agent, candidates).forEach(visit)
    ordered.push(agent)
  }
  candidates.forEach(visit)
  return ordered
}

/**
 * Deletes one Agent. One that is already gone counts as deleted. With `finishedOnly` Main deletes it
 * only while it is still a finished temporary Agent, deciding and deleting in one step.
 */
export async function deleteAgent(agentId: string, finishedOnly = false): Promise<void> {
  const response = await fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(agentId)}`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmAgentId: agentId, ...(finishedOnly ? { finishedTemporaryOnly: true } : {}) }),
  })
  if (response.ok || response.status === 404) return
  const payload = await response.json().catch(() => ({}))
  throw new Error(payload.code === 'AGENT_NOT_FINISHED' ? t('systemAgents.temporary.inUse') : payload.error || t('system.agents.error.delete'))
}

export type CleanupFailure<T> = { agent: T; reason: string }

/**
 * Deletes the Agents one after another and returns the ones that remain, each with its reason. With
 * `finishedOnly` an Agent that works again by the time its turn comes is kept.
 */
export async function cleanUpAgents<T extends { id: string }>(agents: readonly T[], onProgress: (current: number) => void, finishedOnly = true): Promise<CleanupFailure<T>[]> {
  const failures: CleanupFailure<T>[] = []
  for (const [index, agent] of agents.entries()) {
    onProgress(index + 1)
    try { await deleteAgent(agent.id, finishedOnly) } catch (cause) { failures.push({ agent, reason: cause instanceof Error ? cause.message : String(cause) }) }
  }
  return failures
}
