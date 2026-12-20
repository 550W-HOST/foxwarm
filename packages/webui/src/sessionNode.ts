import { AGENT_FILES_WORKSPACE } from '../../shared/src/codeFileTarget'
import type { SessionRuntimeState } from './sessionRuntimeState'

export interface SessionNodeLike {
  currentNode?: string | null
  runtimeState?: Pick<SessionRuntimeState, 'tool'> | null
}

/**
 * The running tool's Node when it places the Session: the Agent folder endpoint never does, and
 * `master` doesn't once the runtime has confirmed it has no master (`masterOffered === false`), where
 * it only marks a builtin or MCP call that runs on no Node. Null when no tool places the Session.
 */
export const getToolPlacementNodeId = (session: SessionNodeLike, masterOffered: boolean | null): string | null => {
  const node = session.runtimeState?.tool?.executionNode
  if (!node || node === AGENT_FILES_WORKSPACE || (node === 'master' && masterOffered === false)) return null
  return node
}

/**
 * Where a Session runs: the Node of a running tool that places it, then the Session's own Node,
 * then `master`, except where the runtime has confirmed it has no master: then it is on no Node
 * (null). While that is unknown, and in file mode, an absent Node is master. This mirrors the
 * placement rule used by the Architecture view.
 */
export const getSessionPlacementNodeId = (session: SessionNodeLike, masterOffered: boolean | null): string | null => (
  getToolPlacementNodeId(session, masterOffered)
  || session.currentNode
  || (masterOffered === false ? null : 'master')
)
