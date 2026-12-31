import { parseUserTextSegments } from '../messageQuote'
import { isHeavySystemTextLine, isLightweightStructuredSystem, parseFoxwarmMetadataLine, type Message } from './chatShared'
import { receivedSessionCommunication } from './sessionCommunications'

/** Structured ingress wins; legacy recognition is restricted to whole standalone wrappers. */
export const getConversationInputKind = (message: Message): 'activity' | 'user' | 'legacy-user' => {
  if (receivedSessionCommunication(message)) return 'legacy-user'
  if (message.__meta?.queuedPreview && message.__meta.queueType !== 'user') return 'activity'
  let direct = !!message.__meta?.clientMessageId || message.__meta?.queueType === 'user'
  for (const part of message.parts) {
    if (!part.system) continue
    const tag = parseFoxwarmMetadataLine(part.system)
    if (tag?.tagName === 'foxwarm-message' && !tag.closing) {
      if (tag.attrs.type !== 'channel') return 'activity'
      direct = true
    } else if (!isLightweightStructuredSystem(part.system)) return 'activity'
    if (part.system.startsWith('The following message is a direct user message via channel;')) direct = true
  }
  if (direct) return 'user'
  const textParts = message.parts.filter(part => part.text?.trim())
  if (textParts.length === 0) return message.parts.some(part => part.inlineData || part.inlineDataRef || part.inlineDataUnavailable) ? 'user' : 'activity'
  if (textParts.length !== 1) return 'user'
  const text = textParts[0].text!.trim()
  // Quotes, pasted blocks and inline/fenced/quoted examples are ordinary user content. A reference
  // encloses nothing, so it doesn't decide whose text it is in.
  if (parseUserTextSegments(text).some(segment => segment.kind === 'quote' || segment.kind === 'pasted-text')) return 'user'
  const opening = text.match(/^(<foxwarm-(?:system|message)\b[^>]*>)(?:\r?\n|$)/i)?.[1]
  const tag = opening ? parseFoxwarmMetadataLine(opening) : null
  if (tag && !tag.closing && (text === opening || text.endsWith(`</${tag.tagName}>`))) {
    return tag.tagName === 'foxwarm-message' && tag.attrs.type === 'channel' ? 'legacy-user' : 'activity'
  }
  return /^\[SYSTEM:[\s\S]*\]$/.test(text) && isHeavySystemTextLine(text.split('\n')[0]) ? 'activity' : 'user'
}
