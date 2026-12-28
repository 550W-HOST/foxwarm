import type { Following, ReaderRange } from '../continuousHistory'
import type { Message } from './chatShared'

export const CONVERSATION_PAGE = 40
export const CONVERSATION_WINDOW = CONVERSATION_PAGE * 2
const budget = CONVERSATION_WINDOW + 2 * CONVERSATION_PAGE
export type Direction = 'initial' | 'earlier' | 'later' | 'latest' | 'around'
export type Window = { rows: Message[]; hasEarlier: boolean; hasLater: boolean; latestSeq: number; version: number }
export type Suffix = Window & { after?: string; baseSeq: number }
export const empty: Window = { rows: [], hasEarlier: false, hasLater: false, latestSeq: 0, version: 0 }

function trimmed(page: Window, keep: 'first' | 'last', reader?: ReaderRange | null): Window {
  const { rows } = page
  if (rows.length <= budget) return page
  if (keep === 'first') {
    let end = budget
    if (reader) while (end < rows.length && rows[end].conversation!.seq <= reader.end) end++
    return { ...page, rows: rows.slice(0, end), hasLater: end < rows.length || page.hasLater }
  }
  let start = rows.length - budget
  if (reader) while (start > 0 && rows[start - 1].conversation!.lastSeq >= reader.start) start--
  return { ...page, rows: rows.slice(start), hasEarlier: start > 0 || page.hasEarlier }
}

const position = (page: Window, key?: string) => page.rows.findIndex(row => row.conversation!.key === key)

// During a read retain one replacement, never an unbounded log of streamed events.
export function extendSuffix(prior: Suffix | undefined, next: Suffix): Suffix {
  if (!prior || !next.after || prior.version !== next.version || prior.latestSeq !== next.baseSeq) return next
  const index = position(prior, next.after)
  if (index < 0) return { ...next, baseSeq: prior.baseSeq }
  const rows = [...prior.rows.slice(0, index + 1), ...next.rows]
  if (rows.length > budget) return { ...next, rows: rows.slice(-budget), hasEarlier: true, after: undefined }
  return { ...next, rows, after: prior.after, baseSeq: prior.baseSeq }
}

// Join against the exact window that issued the cursor, overlay the new tail,
// then trim once. A missing key is a gap; never infer adjacency from seq alone.
export function mergeWindow(base: Window, range: Window | undefined, direction: Direction, live: Suffix | undefined,
  reader: ReaderRange | null, following: Following): Window | undefined {
  let page = base
  if (range) {
    if (range.version !== base.version || !base.rows.length || direction === 'initial' || direction === 'around') page = range
    else if (direction === 'earlier') page = { ...base, rows: [...range.rows, ...base.rows], hasEarlier: range.hasEarlier }
    else if (direction === 'later') page = { ...range, rows: [...base.rows, ...range.rows], hasEarlier: base.hasEarlier }
    else if (base.hasLater && !following) page = { ...base, latestSeq: range.latestSeq }
    else page = joinTail(base, range, following)
  }
  if (live && live.version === page.version && live.latestSeq >= page.latestSeq) {
    if (page.hasLater) page = { ...page, latestSeq: live.latestSeq }
    else if (!live.after) page = joinTail(page, live, following)
    else {
      const index = position(page, live.after)
      if (live.baseSeq > page.latestSeq) return undefined
      if (index < 0) {
        // A late range may start inside the accumulated suffix. Its first key
        // still gives an exact join, without guessing from source sequences.
        const start = position(live, page.rows[0]?.conversation?.key)
        if (start < 0) return undefined
        page = { ...page, rows: live.rows.slice(start), latestSeq: live.latestSeq }
      } else page = { ...page, rows: [...page.rows.slice(0, index + 1), ...live.rows], latestSeq: live.latestSeq }
    }
  }
  const protectTop = !following && reader && page.rows.length > budget && page.rows[page.rows.length - budget].conversation!.seq >= reader.start
  return trimmed(page, direction === 'earlier' || direction !== 'later' && protectTop ? 'first' : 'last', reader)
}

function joinTail(base: Window, page: Window, following: Following): Window {
  if (!page.hasEarlier || !base.rows.length) return page
  const index = position(base, page.rows[0]?.conversation?.key)
  if (index < 0) return following ? page : { ...base, hasLater: true, latestSeq: page.latestSeq }
  return { ...page, hasEarlier: base.hasEarlier, rows: [...base.rows.slice(0, index), ...page.rows] }
}
