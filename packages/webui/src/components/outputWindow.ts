/**
 * Which part of a long tool output its card shows: the start and the end, or only the start, with
 * the rows between them left out. Everything is counted in wrapped rows, so one very long line is
 * limited like many short ones.
 */
export interface OutputRow { start: number; end: number; line: number }
export interface OutputLimits { head: number; tail: number }
export type OutputSegment = { kind: 'rows' | 'gap'; from: number; to: number }

/** Content up to this many rows is shown whole. */
export const OUTPUT_FULL_ROWS = 40
/** Rows shown on each side of a search match in the part left out. */
const MATCH_CONTEXT_ROWS = 3
const TAB_WIDTH = 8

/** `end` keeps the start and the end, for results; without it only the start, for files, arguments and diffs. */
export function outputLimits({ phone, end }: { phone: boolean; end: boolean }): OutputLimits {
  const [head, tail] = phone ? [6, 12] : [8, 16]
  return end ? { head, tail } : { head: head + tail, tail: 0 }
}

const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u

/** How many lines a text has; a final newline ends the last one. */
export function lineCount(text: string): number {
  let count = 1
  for (let at = text.indexOf('\n'); at >= 0 && at < text.length - 1; at = text.indexOf('\n', at + 1)) count += 1
  return count
}

/**
 * Splits text into the rows it wraps to at `columns` characters. A row's end leaves out its newline.
 * With `atMost`, it stops soon after that many rows: what only shows its start doesn't need the rest.
 */
export function wrapRows(text: string, columns: number, atMost = Infinity): OutputRow[] {
  const width = Math.max(1, Math.floor(columns))
  const rows: OutputRow[] = []
  // A final newline ends the last line; it doesn't start an empty one.
  const length = text.endsWith('\n') ? text.length - 1 : text.length
  let line = 0
  for (let start = 0; start <= length && rows.length <= atMost; line += 1) {
    const newline = text.indexOf('\n', start)
    const lineEnd = newline < 0 || newline > length ? length : newline
    let rowStart = start, used = 0
    const content = text.slice(start, Math.min(lineEnd, start + width * 2 * (atMost + 1)))
    if (!/[^\x20-\x7e]/.test(content)) {
      for (; lineEnd - rowStart > width && rows.length <= atMost; rowStart += width) rows.push({ start: rowStart, end: rowStart + width, line })
    } else for (let index = start; index < lineEnd && rows.length <= atMost;) {
      const character = String.fromCodePoint(text.codePointAt(index)!)
      const size = character === '\t' ? TAB_WIDTH - used % TAB_WIDTH : wide.test(character) ? 2 : 1
      if (used && used + size > width) {
        rows.push({ start: rowStart, end: index, line })
        rowStart = index
        used = 0
      }
      used += size
      index += character.length
    }
    rows.push({ start: rowStart, end: lineEnd, line })
    start = lineEnd + 1
  }
  return rows
}

/**
 * The rows to show and the gaps between them, in order. `match` is the row range of the current
 * search match: when it lies in a gap, it shows there with three rows on each side.
 */
export function outputSegments(rows: readonly OutputRow[], limits: OutputLimits, match?: { from: number; to: number } | null, full = OUTPUT_FULL_ROWS): OutputSegment[] {
  const count = rows.length
  if (count <= full) return [{ kind: 'rows', from: 0, to: count }]
  const shown = [{ from: 0, to: limits.head }]
  const tail = count - limits.tail
  if (match && match.to > limits.head && match.from < tail) shown.push({ from: match.from - MATCH_CONTEXT_ROWS, to: Math.min(count, match.to + MATCH_CONTEXT_ROWS) })
  if (limits.tail) shown.push({ from: tail, to: count })
  const segments: OutputSegment[] = []
  let at = 0
  for (const { from, to } of shown) {
    const last = segments[segments.length - 1]
    // A gap takes a row itself, so a single row is shown instead of being left out.
    if (last && from - at <= 1) last.to = Math.max(at, to)
    else {
      if (from > at) segments.push({ kind: 'gap', from: at, to: from })
      segments.push({ kind: 'rows', from: Math.max(from, at), to })
    }
    at = Math.max(at, to)
  }
  if (at < count) segments.push({ kind: 'gap', from: at, to: count })
  return segments
}

/** Lines with a part in the gap; a gap inside one long line counts that line. `lines` is the text's
 * own count, for rows that stop before its end. */
export const gapLineCount = (rows: readonly OutputRow[], gap: OutputSegment, lines?: number) => (gap.to === rows.length && lines ? lines - 1 : rows[gap.to - 1].line) - rows[gap.from].line + 1

/** The rows that hold the text from `offset`, `length` characters long. */
export function rowRange(rows: readonly OutputRow[], offset: number, length: number): { from: number; to: number } {
  let low = 0, high = rows.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (rows[middle].start <= offset) low = middle
    else high = middle - 1
  }
  let to = low + 1
  while (to < rows.length && rows[to].start < offset + length) to += 1
  return { from: low, to }
}

/** The text of a shown segment. */
export const segmentText = (text: string, rows: readonly OutputRow[], segment: OutputSegment) => text.slice(rows[segment.from].start, rows[segment.to - 1].end)

/**
 * Where a match at `offset` in the whole text is among the matches in the shown text, which is the
 * shown segments joined without a separator. -1 when it isn't shown.
 */
export function shownOrdinal(text: string, rows: readonly OutputRow[], segments: readonly OutputSegment[], offset: number, occurrences: (text: string) => ReadonlyArray<{ offset: number }>): number {
  let before = 0, shown = '', target = -1
  for (const segment of segments) {
    if (segment.kind === 'gap') continue
    const start = rows[segment.from].start, part = segmentText(text, rows, segment)
    if (offset >= start && offset < start + part.length) target = before + offset - start
    shown += part
    before += part.length
  }
  return target < 0 ? -1 : occurrences(shown).findIndex(match => match.offset === target)
}

const ANSI_STYLE = /\x1b\[[0-9;]+m/g

/** Output without its ANSI styles, and a way to get a part of it with the styles that apply there. */
export function ansiText(raw: string): { text: string; styled: (start: number, end: number) => string } {
  const codes = [...raw.matchAll(ANSI_STYLE)]
  if (!codes.length) return { text: raw, styled: (start, end) => raw.slice(start, end) }
  return {
    text: raw.replace(ANSI_STYLE, ''),
    styled: (start, end) => {
      let removed = 0, from = start, to = end, style = ''
      for (const match of codes) {
        const at = match.index - removed
        if (at <= start) { style = match[0]; from += match[0].length }
        if (at < end) to += match[0].length
        else break
        removed += match[0].length
      }
      return style + raw.slice(from, to)
    },
  }
}
