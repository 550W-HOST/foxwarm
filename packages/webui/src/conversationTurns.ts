import type { Message } from './components/chatShared'
import { withoutDescriptorHints } from './attachmentRefs'
import { withoutQuotes } from './messageQuote'

/**
 * Turns of the Conversation turn scrollbar: one per committed input that starts work.
 * The server's `/history/turns` pages cover the Archive; rows committed after its
 * `latestSeq` are classified here with the same rules (`WebUiTurnIndex`, which reads
 * `TurnInitiator`): a person's input (WebUI, console or channel sender) is `user`; Task
 * notifications, inter-agent and inbound MCP or webhook input are `incoming`; background
 * notices, timers, triggers, ToolScript self-sends and compaction rows are not turns.
 */
export type ConversationTurnKind = 'user' | 'incoming'
export type ConversationTurn = { seq: number; timestamp: number; kind: ConversationTurnKind; preview: string }

export const TURN_PREVIEW_LENGTH = 160

type Wrapper = { tag: 'foxwarm-message' | 'foxwarm-system'; attributes: Record<string, string>; body: string }

const decode = (value: string) => value
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

export function parseFoxwarmWrapper(text: string): Wrapper | null {
  const trimmed = text.trimStart()
  const tag = trimmed.startsWith('<foxwarm-message') ? 'foxwarm-message' : trimmed.startsWith('<foxwarm-system') ? 'foxwarm-system' : null
  if (!tag) return null
  const end = trimmed.indexOf('>')
  if (end < 0) return null
  const attributes: Record<string, string> = {}
  for (const match of trimmed.slice(0, end).matchAll(/([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*"([^"]*)"/g)) {
    if (!(match[1] in attributes)) attributes[match[1]] = decode(match[2])
  }
  let body = trimmed.slice(end + 1).replace(/^[\r\n]+/, '')
  const close = body.lastIndexOf(`</${tag}>`)
  if (close >= 0) body = body.slice(0, close)
  return { tag, attributes, body: body.trimEnd() }
}

const FRAMING = new Set(['session', 'session-boundary', 'channel-mode'])

function classifyText(text: string): ConversationTurnKind | null | undefined {
  const wrapper = parseFoxwarmWrapper(text)
  if (!wrapper) return 'user'
  const attribute = (name: string) => wrapper.attributes[name]
  if (wrapper.tag === 'foxwarm-system') {
    const kind = attribute('kind')
    // Text written for the model alone, before the prepared welcome.
    if (kind === 'session-boundary' && attribute('event') === 'first-run') return null
    if (FRAMING.has(kind) || kind === 'time' && !wrapper.body) return wrapper.body ? classifyText(wrapper.body) : undefined
    if (kind === 'external-input' && (attribute('webhook') || attribute('externalId') || attribute('server'))) return 'incoming'
    return null
  }
  switch (attribute('type')) {
    case 'channel': return 'user'
    case 'inter-agent': case 'task': return 'incoming'
    default: return null
  }
}

export function getTurnKind(message: Message): ConversationTurnKind | null {
  if (message.role !== 'user' || message.modelVisible === false) return null
  const sender = message.__meta?.sender
  if (sender && typeof sender === 'object') return 'user'
  for (const part of message.parts) {
    const text = typeof part.system === 'string' ? part.system : typeof part.text === 'string' ? part.text : null
    if (text === null) return 'user'
    const kind = classifyText(text)
    if (kind !== undefined) return kind
  }
  return null
}

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter() : null

export function getTurnPreview(message: Message): string {
  const pieces: string[] = []
  for (const part of message.parts) {
    let value = typeof part.text === 'string' ? part.text : null
    if (typeof part.system === 'string') {
      const wrapper = parseFoxwarmWrapper(part.system)
      value = wrapper ? wrapper.body : part.system.trimStart().startsWith('</foxwarm-') ? null : part.system
    }
    if (value && value.trim()) pieces.push(withoutQuotes(withoutDescriptorHints(value)))
    if (pieces.join(' ').length > TURN_PREVIEW_LENGTH * 4) break
  }
  const collapsed = pieces.join(' ').split(/\s+/).filter(Boolean).join(' ')
  const elements = segmenter ? Array.from(segmenter.segment(collapsed), item => item.segment) : Array.from(collapsed)
  return elements.length <= TURN_PREVIEW_LENGTH ? collapsed : `${elements.slice(0, TURN_PREVIEW_LENGTH).join('').trimEnd()}…`
}

const isCommitted = (message: Message) => !message.__meta?.temporary && !message.__meta?.synthetic && !message.__meta?.queuedPreview

export function getConversationTurn(message: Message): ConversationTurn | null {
  const seq = message.__meta?.seq
  if (typeof seq !== 'number' || !isCommitted(message)) return null
  const kind = getTurnKind(message)
  return kind ? { seq, timestamp: Number(message.__meta?.timestamp) || 0, kind, preview: getTurnPreview(message) } : null
}

export const getTurnAnchorKey = (turn: Pick<ConversationTurn, 'seq'>) => `seq-local-${turn.seq}`

/**
 * How the nearby window of the turn scrollbar moves (`nextTurnWindowStart`):
 * - `end`: anchored to the latest turns, while following the live end;
 * - `hold`: unchanged, while a press or drag maps the pointer onto it;
 * - `contain`: unchanged unless the anchor leaves it, while the pointer rests on the rail;
 * - `follow`: recentred on the anchor once it comes within the margin of an edge that has
 *   turns beyond it, while reading or moving the keyboard focus.
 */
export type TurnWindowMode = 'end' | 'hold' | 'contain' | 'follow'

export const TURN_WINDOW_MARGIN = 0.2

export function nextTurnWindowStart(previous: number, count: number, size: number, anchor: number, mode: TurnWindowMode): number {
  const maxStart = Math.max(0, count - size)
  const start = Math.max(0, Math.min(maxStart, previous))
  if (mode === 'end') return maxStart
  if (mode === 'hold') return start
  const centred = Math.max(0, Math.min(maxStart, Math.round(anchor - (size - 1) / 2)))
  if (anchor < start || anchor > start + size - 1) return centred
  if (mode === 'contain') return start
  const margin = Math.max(1, Math.floor(size * TURN_WINDOW_MARGIN))
  const nearTop = start > 0 && anchor < start + margin
  const nearBottom = start < maxStart && anchor > start + size - 1 - margin
  return nearTop || nearBottom ? centred : start
}

export type TurnIndexPage = { turns: ConversationTurn[]; latestSeq: number; hasEarlier: boolean }

/**
 * A newly read tail page with the earlier turns already loaded. A page that doesn't reach back to
 * them stands alone, so no gap is hidden, and earlier ones load on request again.
 */
export function mergeTurnPages(loaded: TurnIndexPage, page: TurnIndexPage): TurnIndexPage {
  const first = page.turns[0]?.seq
  if (first === undefined || page.hasEarlier && !loaded.turns.some(turn => turn.seq >= first)) return page
  const earlier = loaded.turns.filter(turn => turn.seq < first)
  return { ...page, turns: [...earlier, ...page.turns], hasEarlier: earlier.length ? loaded.hasEarlier : page.hasEarlier }
}
