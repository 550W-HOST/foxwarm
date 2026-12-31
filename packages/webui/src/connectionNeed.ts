// When a conversation shows a connection card (hosted-connections.md): the latest tool result that
// found no usable connection. Kept apart from the card, which loads only where there is one.
import { createContext } from 'react'
import type { FunctionResponse, Message } from './components/chatShared'
import { getTurnKind } from './conversationTurns'
import type { ConnectionProvider } from './connectionReturn'
import type { SendResult } from './sendFailure'

/** What the conversation lends the card. Absent where none is shown, as in nested timelines. */
export interface ConnectionCardHost {
  agent: string | null
  /** Whether this login can manage connections; others are told to ask. */
  admin: boolean
  /** Management › Connected services, where this window has it. */
  onOpenConnections?: () => void
  /** The timeline's messages reach the newest one. */
  atLatest: boolean
  /** The user's next message is already waiting. */
  queued: boolean
  /** Sends the ordinary message that lets the Agent go on. Absent in a read-only view. */
  onContinue?: (provider: ConnectionProvider) => Promise<SendResult>
}
export const ConnectionCardContext = createContext<ConnectionCardHost | null>(null)

const REASONS: readonly unknown[] = ['none', 'reconnect', 'not_allowed', 'paused']

/** Reads the result object only, never text; other failures keep the ordinary tool presentation. */
function readResult(result: FunctionResponse | undefined): 'empty' | 'failed' | 'usable' | null {
  const value = result?.response as Record<string, unknown> | undefined
  if (value?.provider !== 'cloudflare' && value?.provider !== 'github') return null
  const name = result!.name.replace(/^functions\./, '')
  if (name === 'ctl' && Array.isArray(value.connections)) return value.connections.length ? 'usable' : REASONS.includes(value.reason) ? 'empty' : null
  return name === 'exec' && value.code === 'connection_unavailable' && REASONS.includes(value.reason) ? 'failed' : null
}

export interface ConnectionNeed {
  provider: ConnectionProvider
  repositoryId?: string
  key: string
  /** The last message of the turn that needed it: the card follows that turn, below the Agent's reply. */
  endIndex: number
  /** The user has written since, the Agent has found a connection, or newer messages aren't loaded: nothing to continue. */
  answered: boolean
}

/** With `atLatest` false, a turn that reaches the last message isn't known to end there and gets no card. */
export function findConnectionNeed(messages: readonly Message[], atLatest: boolean): ConnectionNeed | null {
  let endIndex = messages.length - 1
  let ended = atLatest
  let answered = !atLatest
  const usable = new Set<ConnectionProvider>()
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    for (let i = message.parts.length - 1; i >= 0; i--) {
      const part = message.parts[i]
      const result = readResult(part.functionResponse)
      if (!result) continue
      const { provider, repositoryId } = part.functionResponse!.response as { provider: ConnectionProvider; repositoryId?: string }
      if (result === 'usable') { usable.add(provider); continue }
      if (!ended || result === 'empty' && usable.has(provider === 'github' ? 'cloudflare' : 'github')) return null
      return {
        key: `connection:${part.functionResponse!.tool_use_id ?? index}`, endIndex, provider, answered: answered || usable.has(provider),
        ...(provider === 'github' && typeof repositoryId === 'string' && { repositoryId }),
      }
    }
    if (getTurnKind(message) === 'user') { endIndex = index - 1; ended = answered = true; usable.clear() }
  }
  return null
}
