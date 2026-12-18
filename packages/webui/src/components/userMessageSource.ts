import { t } from '../i18n/core'
import { parseFoxwarmMetadataLine, type Message } from './chatShared'
import { getConversationInputKind } from './conversationInput'

/** Where one direct user message came from, read from its trusted channel envelope and sender meta. */
export type UserMessageSource =
  | { kind: 'webui'; identityId: string }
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
  /** Channel conversation and target identifiers, shown on hover. */
  title?: string
}

const channelEnvelope = (message: Message): Record<string, string> | null => {
  for (const part of message.parts) {
    if (typeof part.system !== 'string') continue
    const tag = parseFoxwarmMetadataLine(part.system)
    if (tag?.tagName === 'foxwarm-message' && !tag.closing && tag.attrs.type === 'channel') return tag.attrs
  }
  // Current WebUI previews can contain a literal example of a channel envelope.
  if (getConversationInputKind(message) !== 'legacy-user') return null
  const text = message.parts.find(part => part.text?.trim())?.text?.trim()
  if (!text?.endsWith('</foxwarm-message>')) return null
  const tag = parseFoxwarmMetadataLine(text)
  return tag?.tagName === 'foxwarm-message' && !tag.closing && tag.attrs.type === 'channel' ? tag.attrs : null
}

/**
 * Reads only the outer channel envelope. WebUI input has a source only when administrator-only
 * `__meta.sender` names a scoped identity; administrator input, older input and scoped
 * projections (which strip the sender) have none.
 */
export function getUserMessageSource(message: Message): UserMessageSource | null {
  if (message.role !== 'user') return null
  const attrs = channelEnvelope(message)
  if (!attrs) return null
  const channelType = attrs.channelType?.trim()
  if (!channelType) return null
  if (channelType === 'webui') {
    const sender = message.__meta?.sender
    const id = sender && typeof sender === 'object' && sender.kind === 'identity' && typeof sender.id === 'string' ? sender.id.trim() : ''
    return id ? { kind: 'webui', identityId: id } : null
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
  if (source.kind === 'webui') return { text: `${t('timeline.source.webui')} · ${source.identityId}` }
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
