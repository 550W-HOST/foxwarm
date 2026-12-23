import { accountLoginId } from '../accountLogin'
import type { Message } from './chatShared'

/** A scoped projection says so on the author; the administrator's own rows are matched by account. */
export function isOwnMessage(message: Message): boolean {
  const sender = message.__meta?.sender
  return message.__meta?.author?.mine ?? (sender?.kind === 'administrator' && (sender.accountId ?? null) === accountLoginId())
}

/** The viewer's own name and avatar as history last showed them, for a send the server has not echoed. */
export function findOwnAuthor(messages: readonly Message[]): NonNullable<Message['__meta']>['author'] {
  const author = messages.findLast(message => message.__meta?.author && !message.__meta.optimistic && isOwnMessage(message))?.__meta?.author
  return author ? { ...author, mine: true } : undefined
}
