import { t } from '../i18n/core'
import { parseFoxwarmMetadataLine, type Message } from './chatShared'
import { getConversationInputKind } from './conversationInput'

/** Where one direct user message came from, read from its trusted channel envelope and sender meta. */
export type UserMessageSource =
  | { kind: 'webui'; name: string; avatarUrl?: string }
  | {
    kind: 'channel'
    channelType: string
    channelInstanceId?: string
    conversationId?: string
    channelTargetId?: string
    sender?: string
  }

export interface UserMessageSourceDisplay {
  text: string
  avatarUrl?: string
  /** Channel conversation and target identifiers, shown on hover. */
  title?: string
}

export const structuredChannelEnvelope = (parts: Message['parts']): Record<string, string> | null => {
  for (const part of parts) {
    if (typeof part.system !== 'string') continue
    const tag = parseFoxwarmMetadataLine(part.system)
    if (tag?.tagName === 'foxwarm-message' && !tag.closing && tag.attrs.type === 'channel') return tag.attrs
  }
  return null
}

const channelEnvelope = (message: Message): Record<string, string> | null => {
  const envelope = structuredChannelEnvelope(message.parts)
  if (envelope) return envelope
  // Current WebUI previews can contain a literal example of a channel envelope.
  if (getConversationInputKind(message) !== 'legacy-user') return null
  const text = message.parts.find(part => part.text?.trim())?.text?.trim()
  if (!text?.endsWith('</foxwarm-message>')) return null
  const tag = parseFoxwarmMetadataLine(text)
  return tag?.tagName === 'foxwarm-message' && !tag.closing && tag.attrs.type === 'channel' ? tag.attrs : null
}

/** The adapter sends prior messages as one separately framed part. Render its contents
 * literally: an earlier speaker's text must never participate in attachment matching. */
export function qqGroupContextText(parts: Message['parts'], text?: string): string | null {
  if (!text?.startsWith('<foxwarm-qqbot-context ') || structuredChannelEnvelope(parts)?.channelType !== 'qqbot') return null
  const lines = text.trimEnd().split('\n')
  if (lines.at(-1) !== '</foxwarm-qqbot-context>') return null
  const items: string[] = []
  for (let i = 1; i < lines.length - 1; i++) {
    const item = parseFoxwarmMetadataLine(lines[i])
    if (item?.tagName !== 'foxwarm-qqbot-context-item' || item.closing) return null
    const end = lines.indexOf('</foxwarm-qqbot-context-item>', i + 1)
    if (end < 0) return null
    const sender = item.attrs.senderName || item.attrs.senderId
    const body = lines.slice(i + 1, end).join('\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    items.push(sender ? `${sender}: ${body}` : body)
    i = end
  }
  return items.join('\n')
}

/** Use the public snapshot at admission, with the old administrator-only identity evidence for earlier rows. */
export function getUserMessageSource(message: Message): UserMessageSource | null {
  if (message.role !== 'user') return null
  const attrs = channelEnvelope(message)
  if (!attrs) return null
  const channelType = attrs.channelType?.trim()
  if (!channelType) return null
  if (channelType === 'webui') {
    const author = message.__meta?.author
    if (author) {
      const name = author.displayName || t(author.fallback === 'guest' ? 'members.guest' : 'members.member')
      return { kind: 'webui', name, avatarUrl: author.avatarUrl }
    }
    const sender = message.__meta?.sender
    const id = sender && typeof sender === 'object' && sender.kind === 'identity' && typeof sender.id === 'string' ? sender.id.trim() : ''
    return id ? { kind: 'webui', name: id } : null
  }
  return {
    kind: 'channel',
    channelType,
    channelInstanceId: attrs.channelInstanceId?.trim() || undefined,
    conversationId: attrs.conversationId?.trim() || undefined,
    channelTargetId: attrs.channelTargetId?.trim() || undefined,
    sender: attrs.sender?.trim() || undefined,
  }
}

const channelTypeLabel = (type: string): string => {
  switch (type.toLowerCase()) {
    case 'webui': return t('timeline.source.webui')
    case 'telegram': return t('timeline.source.channel.telegram')
    case 'matrix': return t('timeline.source.channel.matrix')
    case 'weixin': return t('timeline.source.channel.weixin')
    case 'wework': return t('timeline.source.channel.wework')
    case 'qqbot': return t('timeline.source.channel.qqbot')
    default: return type
  }
}

/** The visible source line; null when the message has nothing worth showing. */
export function formatUserMessageSource(source: UserMessageSource): UserMessageSourceDisplay | null {
  if (source.kind === 'webui') return {
    text: `${t('timeline.source.webui')} · ${source.name}`,
    ...(source.avatarUrl?.startsWith('https://') ? { avatarUrl: source.avatarUrl } : {}),
  }
  const typeLabel = channelTypeLabel(source.channelType)
  const parts = [typeLabel]
  const instance = source.channelInstanceId
  if (instance && instance.toLowerCase() !== source.channelType.toLowerCase() && instance.toLowerCase() !== typeLabel.toLowerCase()) {
    parts.push(instance)
  }
  if (source.sender) parts.push(source.sender)
  const titleLines: string[] = []
  if (source.conversationId) titleLines.push(`conversationId: ${source.conversationId}`)
  if (source.channelTargetId) titleLines.push(`channelTargetId: ${source.channelTargetId}`)
  return titleLines.length ? { text: parts.join(' · '), title: titleLines.join('\n') } : { text: parts.join(' · ') }
}
