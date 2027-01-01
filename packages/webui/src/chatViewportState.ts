import type { HistoryMode } from './continuousHistory'
import type { Message } from './components/chatShared'

export const CHAT_MESSAGE_ANCHOR_ATTRIBUTE = 'data-chat-message-anchor-key'
export const CHAT_MESSAGE_ANCHOR_SELECTOR = `[${CHAT_MESSAGE_ANCHOR_ATTRIBUTE}]`
export const CONTEXT_SCROLLBAR_ANCHOR_ATTRIBUTE = 'data-context-scrollbar-anchor-key'
export const CONTEXT_SCROLLBAR_ANCHOR_SELECTOR = `[${CONTEXT_SCROLLBAR_ANCHOR_ATTRIBUTE}]`
export const PERSISTENT_MEMORY_SNAPSHOT_CONTEXT_SCROLLBAR_ANCHOR_KEY = 'persistent-memory-snapshot'
export const CHAT_VIEWPORT_BOTTOM_THRESHOLD_PX = 200
export const CHAT_BOTTOM_FOLLOW_REJOIN_THRESHOLD_PX = 4
// Leaves room for the row's time separator above an opening message.
const OPENING_MESSAGE_OFFSET_PX = 48

export type ChatViewportState =
  | { kind: 'bottom' }
  | { kind: 'anchor'; messageKey: string; offsetPx: number }

export interface ChatViewportAnchorMeasurement {
  messageKey: string
  top: number
  bottom: number
}

export interface ChatBottomFollowState {
  following: boolean
  pendingUserLeave: boolean
}

export function updateChatBottomFollow(options: ChatBottomFollowState & {
  distanceFromBottom: number
  userIntent?: 'none' | 'leave' | 'toward-bottom'
  rejoinThresholdPx?: number
}): ChatBottomFollowState {
  const threshold = options.rejoinThresholdPx ?? CHAT_BOTTOM_FOLLOW_REJOIN_THRESHOLD_PX
  const distanceFromBottom = Math.max(0, options.distanceFromBottom)

  if (options.userIntent === 'leave') {
    return {
      following: false,
      pendingUserLeave: distanceFromBottom <= threshold,
    }
  }

  if (options.pendingUserLeave && options.userIntent !== 'toward-bottom') {
    return distanceFromBottom > threshold
      ? { following: false, pendingUserLeave: false }
      : { following: false, pendingUserLeave: true }
  }

  if (!options.following && distanceFromBottom <= threshold) {
    return { following: true, pendingUserLeave: false }
  }

  return { following: options.following, pendingUserLeave: false }
}

const viewportStateBySession = new Map<string, ChatViewportState>()

/** The last message a reader had when they left the end, and the reply being written then. */
export interface ReadingBoundary { seq: number; replyId?: string }
const boundaries = new Map<string, ReadingBoundary>()

// iOS drops a page in the background, and a reload forgets the maps above. A phone therefore keeps
// the places in this browser: one message and offset for each of the last Sessions left mid-read.
const READING_PLACES_KEY = 'foxwarm_reading_places_v1'
export const READING_PLACES_LIMIT = 20
const SAVE_DELAY_MS = 500
interface ReadingPlace { session: string; mode: HistoryMode; message: string; offset: number; seen?: ReadingBoundary }

const isPhone = () => typeof window !== 'undefined' && window.innerWidth < 768
const changedPlaces = new Map<string, HistoryMode>()
let saveTimer = 0

function readPlaces(): ReadingPlace[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(READING_PLACES_KEY) || '[]')
    return Array.isArray(value) ? value.filter((place): place is ReadingPlace => typeof place?.session === 'string' && typeof place.message === 'string'
      && (place.mode === 'active' || place.mode === 'continuous') && Number.isFinite(place.offset)) : []
  } catch { return [] }
}

function savePlaces() {
  window.clearTimeout(saveTimer)
  saveTimer = 0
  if (!changedPlaces.size) return
  const places = readPlaces().filter(place => !changedPlaces.has(place.session))
  for (const [session, mode] of changedPlaces) {
    const state = viewportStateBySession.get(`${session}\0${mode}`)
    if (state?.kind === 'anchor') places.unshift({ session, mode, message: state.messageKey, offset: Math.round(state.offsetPx), seen: boundaries.get(session) })
  }
  changedPlaces.clear()
  try { localStorage.setItem(READING_PLACES_KEY, JSON.stringify(places.slice(0, READING_PLACES_LIMIT))) } catch { /* storage unavailable */ }
}

function notePlace(session: string, mode: HistoryMode) {
  if (!isPhone()) return
  // The latest change is the first to keep.
  changedPlaces.delete(session)
  changedPlaces.set(session, mode)
  if (!saveTimer) saveTimer = window.setTimeout(savePlaces, SAVE_DELAY_MS)
}

if (isPhone()) {
  for (const { session, mode, message, offset, seen } of readPlaces()) {
    viewportStateBySession.set(`${session}\0${mode}`, { kind: 'anchor', messageKey: message, offsetPx: offset })
    if (seen && Number.isSafeInteger(seen.seq)) boundaries.set(session, seen)
  }
}
if (typeof document !== 'undefined') {
  window.addEventListener('pagehide', savePlaces)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') savePlaces() })
}

export const getReadingBoundary = (sessionId: string) => boundaries.get(sessionId)
export function setReadingBoundary(sessionId: string, boundary: ReadingBoundary | null): void {
  if (boundary) boundaries.set(sessionId, boundary)
  else boundaries.delete(sessionId)
  const mode = changedPlaces.get(sessionId) ?? (['continuous', 'active'] as const).find(mode => viewportStateBySession.get(`${sessionId}\0${mode}`)?.kind === 'anchor')
  if (mode) notePlace(sessionId, mode)
}

const hasStableMetaValue = (value: unknown): boolean => (
  (typeof value === 'string' && value.length > 0) ||
  (typeof value === 'number' && Number.isFinite(value))
)

/** The stream ID is the external runtime’s durable reply identity. */
export function modelReplyId(message: Message): string | undefined {
  const meta = message.__meta
  return message.role === 'model' ? meta?.llmRequestId || meta?.runtimeStreamId || (meta?.streaming ? meta.streamId : undefined) : undefined
}

export function getMessageStableKey(message: Message, fallbackIndex: number): string {
  if (message.conversation) return message.conversation.key
  const meta = message.__meta || {}
  const contextBlockId = meta.contextBlock?.id
  if (hasStableMetaValue(contextBlockId)) {
    return `ctx-block-${String(meta.contextBlock?.sourceSessionId || 'local')}-${String(contextBlockId)}`
  }
  // A live model draft and its one canonical provider message share this ID,
  // so the final commit can reuse the mounted timeline row.
  const replyId = modelReplyId(message)
  if (hasStableMetaValue(replyId)) {
    const start = meta.llmSegment?.outputStart
    return typeof start === 'number' && Number.isSafeInteger(start) && start > 0
      ? `llm-request-${String(replyId)}-output-${String(start)}`
      : `llm-request-${String(replyId)}`
  }
  // A browser send keeps one row identity from its pending row through the queue preview into history.
  if (hasStableMetaValue(meta.synthetic) && !(meta.queuedPreview && hasStableMetaValue(meta.clientMessageId))) return `synthetic-${String(meta.synthetic)}`
  if (hasStableMetaValue(meta.clientMessageId)) return `client-${String(meta.clientMessageId)}`
  if (hasStableMetaValue(meta.seq)) {
    return `seq-${String(meta.contextArchiveItem?.sourceSessionId || 'local')}-${String(meta.seq)}`
  }
  if (hasStableMetaValue(meta.id)) return `id-${String(meta.id)}`
  if (hasStableMetaValue(meta.timestamp)) return `ts-${String(meta.timestamp)}`
  return `idx-${fallbackIndex}`
}

export function getMessageViewportAnchorKey(message: Message): string | null {
  const row = message.conversation
  if (row?.secondary) return `seq-${row.key}-${row.seq}`
  const meta = message.__meta || {}
  const contextBlockId = meta.contextBlock?.id
  if (meta.temporary || hasStableMetaValue(meta.synthetic)) return null
  if (hasStableMetaValue(contextBlockId)) {
    return `ctx-block-${String(meta.contextBlock?.sourceSessionId || 'local')}-${String(contextBlockId)}`
  }
  if (hasStableMetaValue(meta.seq)) {
    return `seq-${String(meta.contextArchiveItem?.sourceSessionId || 'local')}-${String(meta.seq)}`
  }
  if (hasStableMetaValue(meta.id)) return `id-${String(meta.id)}`
  if (hasStableMetaValue(meta.timestamp)) return `ts-${String(meta.timestamp)}`
  return null
}

/**
 * First view of a Session without a saved position. A Session whose timeline is only
 * one assistant message, such as the first-run welcome, opens at the start of that
 * message instead of its end; any other Session follows the latest message.
 */
export function getOpeningChatViewportState(timeline: readonly Message[]): ChatViewportState | null {
  if (timeline.length !== 1 || timeline[0].role !== 'model') return null
  const messageKey = getMessageViewportAnchorKey(timeline[0])
  return messageKey ? { kind: 'anchor', messageKey, offsetPx: OPENING_MESSAGE_OFFSET_PX } : null
}

export function getContextScrollbarAnchorKey(message: Message): string | null {
  if (message.__meta?.synthetic === 'persistentMemorySnapshot') return PERSISTENT_MEMORY_SNAPSHOT_CONTEXT_SCROLLBAR_ANCHOR_KEY
  return getMessageViewportAnchorKey(message)
}

export function chooseChatViewportState(options: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  viewportTop: number
  viewportBottom: number
  anchors: ChatViewportAnchorMeasurement[]
  bottomThresholdPx?: number
}): ChatViewportState | null {
  const distanceFromBottom = options.scrollHeight - options.scrollTop - options.clientHeight
  if (distanceFromBottom <= (options.bottomThresholdPx ?? CHAT_VIEWPORT_BOTTOM_THRESHOLD_PX)) {
    return { kind: 'bottom' }
  }

  const anchor = options.anchors.find((candidate) => (
    candidate.bottom > options.viewportTop && candidate.top < options.viewportBottom
  ))
  if (!anchor) return null

  return {
    kind: 'anchor',
    messageKey: anchor.messageKey,
    offsetPx: anchor.top - options.viewportTop,
  }
}

export function getChatViewportAnchorAdjustment(currentOffsetPx: number, savedOffsetPx: number): number {
  return currentOffsetPx - savedOffsetPx
}

/** Continuous history anchors carry their canonical Archive sequence in the row key. */
export function getChatViewportAnchorSeq(state: ChatViewportState | null): number | undefined {
  const match = state?.kind === 'anchor' ? /^seq-.+-(\d+)$/.exec(state.messageKey) : null
  const seq = match ? Number(match[1]) : 0
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined
}

export function getStoredChatViewportState(sessionId: string, historyMode: HistoryMode = 'active'): ChatViewportState | null {
  return viewportStateBySession.get(`${sessionId}\0${historyMode}`) || null
}

export function storeChatViewportState(sessionId: string, state: ChatViewportState, historyMode: HistoryMode = 'active'): void {
  viewportStateBySession.set(`${sessionId}\0${historyMode}`, state)
  notePlace(sessionId, historyMode)
}

/** The old DOM is still intact in HistoryCommit. Prefer a shared question or reply
 * to a folded tool, but keep a visible detail inside an expanded Activity. */
export function readViewSwitchAnchor(timeline: HTMLElement, view: { top: number; bottom: number }, toConversation: boolean, messages: Message[]) {
  let first: ChatViewportState | undefined
  for (const row of timeline.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR)) {
    const { top, bottom } = row.getBoundingClientRect()
    if (bottom <= view.top || top >= view.bottom) continue
    const messageKey = row.dataset.chatMessageAnchorKey!
    const state = { kind: 'anchor' as const, messageKey, offsetPx: top - view.top }
    if (messageKey.startsWith('ctx-block-')) {
      if (!toConversation) return state
      const block = messages.find(message => getMessageViewportAnchorKey(message) === messageKey)?.__meta?.contextBlock
      if (block) return { ...state, messageKey: `seq-local-${block.rawStartSeq}`, offsetPx: 0 }
    }
    if (row.hasAttribute('data-timeline-activity')) {
      for (const detail of row.querySelectorAll<HTMLElement>('[data-detail-seq]')) {
        const rect = detail.getBoundingClientRect()
        if (rect.bottom > view.top && rect.top < view.bottom) return { ...state, messageKey: `seq-local-${detail.dataset.detailSeq}`, offsetPx: rect.top - view.top }
      }
      first ??= state
      continue
    }
    first ??= state
    if (row.hasAttribute('data-conversation-body') || row.querySelector('.foxwarm-user-message-bubble, .foxwarm-assistant-message-card')) return state
  }
  return first
}

export function coveringBlockKey(messages: Message[], seq: number) {
  let size = Infinity, key: string | null = null
  for (const message of messages) {
    const block = message.__meta?.contextBlock
    if (!block || block.sourceSessionId || seq < block.rawStartSeq || seq > block.rawEndSeq) continue
    const span = block.rawEndSeq - block.rawStartSeq
    if (span < size) {
      size = span
      key = getMessageViewportAnchorKey(message)
    }
  }
  return key
}

/** Opens a Session positioned at one of its messages. */
export function openSessionAtSeq(sessionId: string, seq: number | undefined, open: (sessionId: string) => void) {
  if (seq !== undefined && Number.isSafeInteger(seq) && seq > 0) {
    const anchor = { kind: 'anchor' as const, messageKey: `seq-local-${seq}`, offsetPx: 48 }
    storeChatViewportState(sessionId, anchor, 'continuous')
    storeChatViewportState(sessionId, anchor, 'active')
  }
  open(sessionId)
}
