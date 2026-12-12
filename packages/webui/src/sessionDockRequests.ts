// Requests from outside a Chat (the Session panel) to open that Chat's question dock. A request
// made before the Chat mounted waits for it.
type DockRequest = { sessionId: string; questionId: string }
const pending = new Map<string, DockRequest>()
const listeners = new Set<(request: DockRequest) => boolean>()

/** Asks the Chat of `sessionId` to expand its dock on `questionId` (a question or an approval). */
export function requestSessionDock(sessionId: string, questionId: string) {
  const request = { sessionId, questionId }
  for (const listener of listeners) if (listener(request)) return
  pending.set(sessionId, request)
}

/**
 * Takes requests for one Session, including one made before the Chat mounted. The handler
 * returns whether it took the request.
 */
export function listenSessionDockRequests(sessionIds: readonly string[], onRequest: (questionId: string) => void): () => void {
  const listener = (request: DockRequest) => {
    if (!sessionIds.includes(request.sessionId)) return false
    onRequest(request.questionId)
    return true
  }
  for (const id of sessionIds) {
    const waiting = pending.get(id)
    if (waiting) { pending.delete(id); onRequest(waiting.questionId) }
  }
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
