import type { Message, MessagePart } from './components/chatShared'

export function getClientMessageId(message: Message): string | null {
  const value = message.__meta?.clientMessageId
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function hasStableHistoryIdentity(message: Message): boolean {
  return getClientMessageId(message) !== null
    || message.__meta?.seq !== undefined
    || message.__meta?.id !== undefined
}

function findStableMessageIndex(messages: Message[], incoming: Message): number {
  const clientMessageId = getClientMessageId(incoming)
  if (clientMessageId) {
    const index = messages.findIndex(message => getClientMessageId(message) === clientMessageId)
    if (index !== -1) return index
  }

  const seq = incoming.__meta?.seq
  if (seq !== undefined) {
    const index = messages.findIndex(message => message.__meta?.seq === seq)
    if (index !== -1) return index
  }

  const id = incoming.__meta?.id
  if (id !== undefined) {
    return messages.findIndex(message => message.__meta?.id === id)
  }

  return -1
}

export function isCommittedHistoryMessage(message: Message): boolean {
  return message.__meta?.temporary !== true && message.__meta?.optimistic !== true
}

export function countCommittedHistoryMessages(messages: Message[]): number {
  return messages.filter(isCommittedHistoryMessage).length
}

export function getLatestCommittedMessageSeq(messages: Message[]): number {
  return messages.reduce((latest, message) => {
    const seq = message.__meta?.seq
    return Number.isSafeInteger(seq) && (seq || 0) > latest ? seq! : latest
  }, 0)
}

export type HistoryReconciliationMode = 'none' | 'after' | 'full'

export function decideHistoryReconciliation(options: {
  fullHistoryLoaded: boolean
  serverMessageCount: number
  representedMessageCount: number
  serverHistoryVersion: number
  representedHistoryVersion: number
  hasTrustedFrontier: boolean
  queueRefreshNeeded: boolean
  gapDetected: boolean
}): HistoryReconciliationMode {
  if (!options.fullHistoryLoaded
    || options.serverHistoryVersion !== options.representedHistoryVersion) return 'full'
  if (options.gapDetected) return options.hasTrustedFrontier ? 'after' : 'full'
  if (options.serverMessageCount < options.representedMessageCount) return 'full'
  if (options.serverMessageCount > options.representedMessageCount || options.queueRefreshNeeded) {
    return options.hasTrustedFrontier ? 'after' : 'full'
  }
  return 'none'
}

export function advanceHistorySeqFrontier(latestSeq: number, incomingSeq: unknown): {
  latestSeq: number
  gapDetected: boolean
} {
  if (!Number.isSafeInteger(incomingSeq) || (incomingSeq as number) <= latestSeq) {
    return { latestSeq, gapDetected: false }
  }
  if (incomingSeq === latestSeq + 1) return { latestSeq: incomingSeq as number, gapDetected: false }
  return { latestSeq, gapDetected: true }
}

function findMessageIndex(messages: Message[], incoming: Message): number {
  const stableIndex = findStableMessageIndex(messages, incoming)
  if (stableIndex !== -1) return stableIndex
  if (hasStableHistoryIdentity(incoming)) return -1
  const timestamp = incoming.__meta?.timestamp
  if (timestamp === undefined) return -1
  return messages.findIndex(message => (
    !hasStableHistoryIdentity(message)
    && message.__meta?.timestamp === timestamp
  ))
}

export function isRetainedBrowserLocalMessage(message: Message): boolean {
  return message.__meta?.temporary === true && message.__meta?.isCommandResponse === true
}

function hasSameBrowserLocalIdentity(messages: Message[], incoming: Message): boolean {
  if (!isRetainedBrowserLocalMessage(incoming)) return false
  return messages.some(message => (
    isRetainedBrowserLocalMessage(message)
    && message.__meta?.timestamp === incoming.__meta?.timestamp
    && message.parts.map(part => part.text || '').join('') === incoming.parts.map(part => part.text || '').join('')
  ))
}

export function reconcileHistoryMessage(messages: Message[], incoming: Message): Message[] {
  const stableIndex = findStableMessageIndex(messages, incoming)
  if (stableIndex !== -1) {
    const next = [...messages]
    next[stableIndex] = incoming
    return next
  }

  if (!hasStableHistoryIdentity(incoming)) {
    const timestamp = incoming.__meta?.timestamp
    if (timestamp !== undefined && messages.some(message => message.__meta?.timestamp === timestamp)) {
      return messages
    }
  }

  const incomingSeq = incoming.__meta?.seq
  if (Number.isSafeInteger(incomingSeq)) {
    const nextSeqIndex = messages.findIndex(message => {
      const seq = message.__meta?.seq
      return Number.isSafeInteger(seq) && (seq || 0) > incomingSeq!
    })
    if (nextSeqIndex !== -1) {
      return [...messages.slice(0, nextSeqIndex), incoming, ...messages.slice(nextSeqIndex)]
    }
  }

  return [...messages, incoming]
}

export function mergeHistoryMessages(messages: Message[], incoming: Message[]): Message[] {
  return incoming.reduce(reconcileHistoryMessage, messages)
}

export function mergeHistorySnapshot(options: {
  snapshot: Message[]
  concurrentMessages: Message[]
  currentMessages: Message[]
  pendingClientMessageIds: ReadonlySet<string>
}): Message[] {
  let merged = [...options.snapshot]

  for (const message of options.concurrentMessages) {
    merged = reconcileHistoryMessage(merged, message)
  }

  const retainedMessages = options.currentMessages.filter(message => {
    const clientMessageId = getClientMessageId(message)
    const retainedPendingOptimistic = message.__meta?.optimistic
      && clientMessageId
      && options.pendingClientMessageIds.has(clientMessageId)
    if (!retainedPendingOptimistic && !isRetainedBrowserLocalMessage(message)) return false
    if (retainedPendingOptimistic) return findMessageIndex(merged, message) === -1
    return !hasSameBrowserLocalIdentity(options.concurrentMessages, message)
  })

  const beforeGroups = new Map<number, Message[]>()
  const afterGroups = new Map<number, Message[]>()
  const trailing: Message[] = []
  for (const message of retainedMessages) {
    const currentIndex = options.currentMessages.indexOf(message)
    let nextAnchor = -1
    for (let index = currentIndex + 1; index < options.currentMessages.length; index += 1) {
      nextAnchor = findMessageIndex(merged, options.currentMessages[index])
      if (nextAnchor !== -1) break
    }
    if (nextAnchor !== -1) {
      beforeGroups.set(nextAnchor, [...(beforeGroups.get(nextAnchor) || []), message])
      continue
    }

    let previousAnchor = -1
    for (let index = currentIndex - 1; index >= 0; index -= 1) {
      previousAnchor = findMessageIndex(merged, options.currentMessages[index])
      if (previousAnchor !== -1) break
    }
    if (previousAnchor !== -1) {
      afterGroups.set(previousAnchor, [...(afterGroups.get(previousAnchor) || []), message])
    } else {
      trailing.push(message)
    }
  }

  return merged.flatMap((message, index) => [
    ...(beforeGroups.get(index) || []),
    message,
    ...(afterGroups.get(index) || []),
  ]).concat(trailing)
}

export function buildOptimisticUserMessage(options: {
  clientMessageId: string
  parts: MessagePart[]
  timestamp: number
  queued?: boolean
  delivery?: string
  author?: NonNullable<Message['__meta']>['author']
  notifiedSessions?: string[]
}): Message {
  return {
    role: 'user',
    parts: options.parts,
    __meta: {
      clientMessageId: options.clientMessageId,
      optimistic: true,
      temporary: true,
      timestamp: options.timestamp,
      ...(options.author ? { author: options.author } : {}),
      ...(options.notifiedSessions?.length ? { notifiedSessions: options.notifiedSessions } : {}),
      ...(options.queued ? { queuedPreview: true, queueType: 'user' } : {}),
      ...(options.delivery ? { delivery: options.delivery } : {}),
    },
  }
}

/** Queued rows the server previews at most (`queuedPreviewLimit`). */
const QUEUED_PREVIEW_LIMIT = 20

/**
 * The visible queue for one Chat. Server preview items owned by a pending committed-lane send are
 * hidden (that row already shows the input); browser rows for busy sends show until the server
 * preview or history carries the same client identity. Items without identity always show.
 */
export function projectPendingSendQueue(options: {
  messages: Message[]
  serverQueue: Message[]
  localQueue: Message[]
  queueLength: number
}): { queuedMessages: Message[]; footerCount: number; omittedCount: number; pendingSendIds: ReadonlySet<string> } {
  const pendingSendIds = new Set<string>()
  for (const message of options.messages) {
    const id = message.__meta?.optimistic ? getClientMessageId(message) : null
    if (id) pendingSendIds.add(id)
  }
  const serverIds = new Set(options.serverQueue.map(getClientMessageId).filter((id): id is string => !!id))
  const own = (message: Message) => {
    const id = getClientMessageId(message)
    return !!id && pendingSendIds.has(id)
  }
  const server = pendingSendIds.size ? options.serverQueue.filter(message => !own(message)) : options.serverQueue
  let local: Message[] = []
  if (options.localQueue.length) {
    const committedIds = new Set(options.messages.filter(message => !message.__meta?.optimistic).map(getClientMessageId).filter(Boolean))
    local = options.localQueue.filter(message => {
      const id = getClientMessageId(message)
      return !!id && !serverIds.has(id) && !committedIds.has(id)
    })
  }
  return {
    queuedMessages: local.length ? [...server, ...local] : server,
    // While a pending send owns part of the queue, only identified foreign preview items are counted.
    footerCount: pendingSendIds.size ? server.length : options.queueLength,
    // Only a full server preview leaves rows out; the length and a shorter preview merely arrive separately.
    omittedCount: options.serverQueue.length >= QUEUED_PREVIEW_LIMIT ? Math.max(0, options.queueLength - options.serverQueue.length) : 0,
    pendingSendIds,
  }
}