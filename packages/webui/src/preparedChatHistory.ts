import { API_BASE_PATH } from './config'
import { getChatViewportAnchorSeq, getStoredChatViewportState } from './chatViewportState'
import type { HistoryResponse } from './components/useChatConversationSync'
import type { ConversationPage } from './components/conversationActivity'
import { pendingConfirmationId } from './composerSubmissions'

export const CHAT_BOOTSTRAP_TAIL_LENGTH = 100
const ready = new Map<string, { data?: HistoryResponse; page?: ConversationPage; query?: string; expires: number }>()

export function conversationQuery(commentary: boolean, communications: boolean, usage: boolean, plain = false, child = false) {
  return new URLSearchParams({ commentary: commentary ? '1' : '0', communications: communications ? 'all' : child ? 'parent' : 'none',
    usage: usage ? '1' : '0', ...(plain ? { plain: '1' } : {}) }).toString()
}

export function conversationOpening(sessionId: string, query: string, anchor?: number) {
  const params = new URLSearchParams(query)
  params.set('tail', '1')
  if (anchor) params.set('aroundSeq', String(anchor))
  const id = pendingConfirmationId(sessionId)
  if (id) params.set('confirm', id)
  return params
}

/** A two-entry, short-lived handoff for explicit navigation. Each view issues just its own request. */
export async function prepareChatHistory(sessionId: string, signal: AbortSignal, projection?: string): Promise<boolean> {
  try {
    const anchor = projection ? getChatViewportAnchorSeq(getStoredChatViewportState(sessionId, 'continuous')) : undefined
    const query = projection ? conversationOpening(sessionId, projection, anchor).toString() : undefined
    const path = query ? `/conversation?${query}` : `?tail=${CHAT_BOOTSTRAP_TAIL_LENGTH}`
    const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history${path}`, { signal })
    if (!response.ok) return false
    const text = await response.text()
    if (signal.aborted || text.length > 8 * 1024 * 1024) return false
    const payload = JSON.parse(text)
    const session = query ? payload.tail?.session : payload.session
    if (!session || session.id !== sessionId && !session.aliases?.includes(sessionId) || !Array.isArray(query ? payload.rows : payload.messages)) return false
    ready.delete(sessionId)
    ready.set(sessionId, { ...(query ? { query, page: payload } : { data: payload }), expires: Date.now() + 30_000 })
    while (ready.size > 2) ready.delete(ready.keys().next().value!)
    return true
  } catch { return false }
}

export function peekPreparedChatHistory(sessionId: string): HistoryResponse | null {
  const entry = ready.get(sessionId)
  if (!entry || entry.expires < Date.now()) { ready.delete(sessionId); return null }
  return entry.data ?? null
}
export function takePreparedConversation(sessionId: string, query: string) {
  const entry = ready.get(sessionId)
  ready.delete(sessionId)
  return entry?.query === query && entry.expires >= Date.now() ? entry.page : undefined
}
export function discardPreparedChatHistory(sessionId: string): void { ready.delete(sessionId) }
