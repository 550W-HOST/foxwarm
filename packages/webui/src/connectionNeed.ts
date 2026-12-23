// When a conversation shows the Cloudflare card (hosted-connections.md): the latest tool result that
// found no usable connection. Kept apart from the card, which loads only where there is one.
import { createContext } from 'react'
import type { FunctionResponse, Message } from './components/chatShared'
import { getTurnKind } from './conversationTurns'
import type { SendResult } from './sendFailure'

/** What the conversation lends the card. Absent where none is shown, as in nested timelines. */
export interface ConnectionCardHost {
  agent: string | null
  /** Whether this login can manage connections; others are told to ask. */
  admin: boolean
  /** Management › Connected services, where this window has it. */
  onOpenConnections?: () => void
  /** Sends the ordinary message that lets the Agent go on. Absent in a read-only view. */
  onContinue?: () => Promise<SendResult>
}
export const ConnectionCardContext = createContext<ConnectionCardHost | null>(null)

const REASONS: readonly unknown[] = ['none', 'reconnect', 'not_allowed', 'paused']

/** Reads the result object only, never text; other failures keep the ordinary tool presentation. */
function readResult(result: FunctionResponse | undefined): 'missing' | 'usable' | null {
  const value = result?.response as Record<string, unknown> | undefined
  if (value?.provider !== 'cloudflare') return null
  const name = result!.name.replace(/^functions\./, '')
  if (name === 'ctl' && Array.isArray(value.connections)) return value.connections.length ? 'usable' : REASONS.includes(value.reason) ? 'missing' : null
  return name === 'exec' && value.code === 'connection_unavailable' && REASONS.includes(value.reason) ? 'missing' : null
}

export interface ConnectionNeed {
  key: string
  /** The last message of the turn that needed it: the card follows that turn, below the Agent's reply. */
  endIndex: number
  /** The user has written since, or the Agent has found a connection: nothing is left to continue. */
  answered: boolean
}

export function findConnectionNeed(messages: readonly Message[]): ConnectionNeed | null {
  let endIndex = messages.length - 1
  let answered = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    for (const part of message.parts) {
      const result = readResult(part.functionResponse)
      if (result === 'missing') return { key: `connection:${part.functionResponse!.tool_use_id ?? index}`, endIndex, answered }
      if (result === 'usable') answered = true
    }
    if (getTurnKind(message) === 'user') { endIndex = index - 1; answered = true }
  }
  return null
}
