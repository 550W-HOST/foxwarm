import { useEffect, useMemo, useState } from 'react'
import { API_BASE_PATH } from './config'
import type { Message } from './components/chatShared'
import { getConversationTurn, type ConversationTurn } from './conversationTurns'

type TurnIndex = { sessionId: string; turns: ConversationTurn[]; latestSeq: number }

/**
 * The server index once per Session, extended locally from committed rows after its
 * `latestSeq`, so new turns appear without another request.
 */
export type ConversationTurnsState = { turns: ConversationTurn[] | null; failed: boolean }

export function useConversationTurns(sessionId: string, enabled: boolean, messages: Message[]): ConversationTurnsState {
  const [index, setIndex] = useState<TurnIndex | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setFailed(null)
    fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/turns`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : Promise.reject(new Error(String(response.status))))
      .then(data => setIndex({ sessionId, turns: Array.isArray(data.turns) ? data.turns : [], latestSeq: Number(data.latestSeq) || 0 }))
      .catch(() => { if (!controller.signal.aborted) setFailed(sessionId) })
    return () => controller.abort()
  }, [enabled, sessionId])
  const turns = useMemo(() => {
    if (!enabled || !index || index.sessionId !== sessionId) return null
    const live = messages.flatMap(message => {
      const seq = message.__meta?.seq
      if (typeof seq !== 'number' || seq <= index.latestSeq) return []
      const turn = getConversationTurn(message)
      return turn ? [turn] : []
    })
    if (live.length === 0) return index.turns
    const seen = new Set(index.turns.map(turn => turn.seq))
    return [...index.turns, ...live.filter(turn => !seen.has(turn.seq)).sort((a, b) => a.seq - b.seq)]
  }, [enabled, index, messages, sessionId])
  return { turns, failed: failed === sessionId }
}
