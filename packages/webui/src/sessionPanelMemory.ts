// What a Session's panel showed last, kept for this page only: a Chat tab unmounts when it is
// hidden, so its panel comes back with the same lists and scroll position and reads again behind them.
import type { BriefDocument, BriefStamp } from './sessionBrief'
import type { NodePorts } from './nodePreviews'
import type { FileLimits, SessionFiles, SessionTasks } from './sessionPanelData'
import type { LaterPages } from './sessionPanelPaging'
import type { TopicSubtree } from './simpleTopic'
import { SESSION_IDLE_SESSION_DELETED_EVENT } from './sessionIdleAttention'

export interface SessionPanelMemory {
  scrollTop: number
  subtree?: TopicSubtree
  tasks?: SessionTasks
  files?: { key: string; files: SessionFiles }
  briefStamp?: BriefStamp
  brief?: BriefDocument
  ports?: { node: string; data: NodePorts }
  /** Items each list shows, by list. */
  shown: Record<string, number>
  /** How many files each Files group asks for, by scope. */
  filesLimits: Record<string, FileLimits>
  /** Pages read after each list's first window, by list. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  later: Record<string, LaterPages<any>>
}

/** Sessions remembered at once; the least recently opened one goes first. */
export const SESSION_PANEL_MEMORY_LIMIT = 20

const remembered = new Map<string, SessionPanelMemory>()

/** The Session's record, created on first use. */
export function sessionPanelMemory(sessionId: string): SessionPanelMemory {
  const memory = remembered.get(sessionId) ?? { scrollTop: 0, shown: {}, filesLimits: {}, later: {} }
  remembered.delete(sessionId)
  remembered.set(sessionId, memory)
  for (const oldest of remembered.keys()) {
    if (remembered.size <= SESSION_PANEL_MEMORY_LIMIT) break
    remembered.delete(oldest)
  }
  return memory
}

export function forgetSessionPanels(sessionIds: Iterable<string>) {
  for (const id of sessionIds) remembered.delete(id)
}

if (typeof window !== 'undefined') window.addEventListener(SESSION_IDLE_SESSION_DELETED_EVENT, event => {
  forgetSessionPanels((event as CustomEvent<{ sessionIds: string[] }>).detail.sessionIds)
})
