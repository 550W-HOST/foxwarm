import type { Message } from './components/chatShared'
import { mergeHistoryMessages } from './chatHistoryState'

export type HistoryMode = 'active' | 'continuous'
export const CONTINUOUS_HISTORY_PAGE_SIZE = 100
export const CONTINUOUS_HISTORY_WINDOW_SIZE = 200

export function isRawHistoryMessage(message: Message): boolean {
  return !message.__meta?.contextBlock && !message.__meta?.temporary && !message.__meta?.optimistic
    && Number.isSafeInteger(message.__meta?.seq)
}

/** New live rows need the same durable image proof as rows loaded from Archive. */
function withArchiveImageProof(message: Message): Message {
  let changed = false
  const parts = message.parts.map(part => {
    const key = part.inlineDataRef ? 'inlineDataRef' as const : part.audioRef ? 'audioRef' as const : undefined
    const ref = key && part[key]
    if (!key || !ref?.blobId || /[?&]archiveSeq=/.test(ref.apiPath || '')) return part
    changed = true
    const apiPath = ref.apiPath || `/blobs/${encodeURIComponent(ref.blobId)}`
    return { ...part, [key]: { ...ref, apiPath: `${apiPath}${apiPath.includes('?') ? '&' : '?'}archiveSeq=${message.__meta!.seq}` } }
  })
  return changed ? { ...message, parts } : message
}

/** Archive rows remain original even when active context is compacted or pruned. */
export function mergeContinuousHistory(loaded: Message[], incoming: Message[]): Message[] {
  return mergeHistoryMessages(loaded, incoming.filter(isRawHistoryMessage).map(withArchiveImageProof))
}

/** The loaded rows of one conversation: the mounted source window with one page of slack on
 * either side. Rows past an end are read again when the reader gets there. */
export type ChatHistoryWindow = { rows: Message[]; hasEarlier: boolean; hasLater: boolean; latestSeq: number }
/** The messages the reader has in view, which a page never pushes out. One folded run of tools
 * can span more rows than the window. */
export type ReaderRange = { start: number; end: number }
/** False for a reader away from the end; otherwise how many of the newest rows one at the end needs. */
export type Following = false | number
const CACHE_SIZE = CONTINUOUS_HISTORY_WINDOW_SIZE + 2 * CONTINUOUS_HISTORY_PAGE_SIZE

function trimHistory(rows: Message[], from: 'earlier' | 'later', reader?: ReaderRange | null): Message[] {
  const excess = rows.length - CACHE_SIZE
  if (excess <= 0) return rows
  if (from === 'earlier') {
    const kept = reader ? rows.findIndex(row => row.__meta!.seq! >= reader.start) : -1
    return rows.slice(kept < 0 ? excess : Math.min(kept, excess))
  }
  const kept = reader ? rows.filter(row => row.__meta!.seq! <= reader.end).length : 0
  return rows.slice(0, Math.max(kept, CACHE_SIZE))
}

export function pageChatHistory(previous: ChatHistoryWindow | undefined, page: ChatHistoryWindow, direction: 'earlier' | 'later' | 'replace', reader?: ReaderRange | null): ChatHistoryWindow {
  if (!previous || direction === 'replace') {
    const rows = mergeContinuousHistory([], page.rows)
    return { ...page, rows: rows.slice(-CACHE_SIZE), hasEarlier: page.hasEarlier || rows.length > CACHE_SIZE }
  }
  const merged = mergeContinuousHistory(previous.rows, page.rows)
  const earlier = direction === 'earlier'
  const rows = trimHistory(merged, earlier ? 'later' : 'earlier', reader)
  const trimmed = rows.length < merged.length
  return {
    rows,
    latestSeq: earlier ? previous.latestSeq : page.latestSeq,
    hasEarlier: earlier ? page.hasEarlier : previous.hasEarlier || trimmed,
    hasLater: earlier ? previous.hasLater || trimmed : page.hasLater,
  }
}

export function extendChatHistory(window: ChatHistoryWindow, incoming: Message[], following: Following): ChatHistoryWindow {
  if (window.hasLater) return window
  // Deleting the tail leaves a deliberate gap before the next allocated sequence.
  const rows = appendContinuousCommits(window.rows, incoming, window.latestSeq)
  if (rows === window.rows || !rows.length) return window
  // Pin a detached reader before any live row can move the mounted source window.
  // Queue, draft and sequence continue to reconcile in the separate live tail.
  if (!following && window.rows.length) return { ...window, hasLater: true }
  const kept = Math.max(CACHE_SIZE, Number(following))
  return { rows: rows.slice(-kept), hasEarlier: window.hasEarlier || rows.length > kept, hasLater: false, latestSeq: rows.at(-1)!.__meta!.seq! }
}

/** Published canonical deltas cannot replace originals or bridge an unloaded gap. */
export function appendContinuousCommits(loaded: Message[], committed: Message[], through?: number): Message[] {
  if (!loaded.length && through === undefined) return committed.filter(isRawHistoryMessage).map(withArchiveImageProof)
  const lastSeq = through ?? loaded.at(-1)?.__meta?.seq ?? 0
  const newer = committed.filter(message => isRawHistoryMessage(message) && (message.__meta?.seq || 0) > lastSeq)
    .sort((left, right) => left.__meta!.seq! - right.__meta!.seq!)
  const contiguous: Message[] = []
  let nextSeq = lastSeq + 1
  for (const message of newer) {
    if (message.__meta!.seq !== nextSeq) break
    contiguous.push(message)
    nextSeq += 1
  }
  return contiguous.length ? mergeContinuousHistory(loaded, contiguous) : loaded
}
