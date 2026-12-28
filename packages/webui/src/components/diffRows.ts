import * as Diff from 'diff'

export interface DiffSource { oldText: string; oldTextEnd?: string; replacedLineCount?: number; newText: string }
export type DiffKind = 'same' | 'removed' | 'added' | 'span'

/** A run of lines of one kind in the unified view, with its place in that view's text. */
export interface DiffRun {
  kind: DiffKind
  text: string
  start: number
  end: number
  /** Where its own text ends: before the newline that a text without one was given. */
  textEnd: number
  /** The other side of a change, for marking the words that differ. */
  pair?: { removed: string; added: string }
}

/** One row of the split view. A side is null for the filler beside a longer one, undefined past its end. */
export interface SplitRow { left?: SplitSide | null; right?: SplitSide | null }
export interface SplitSide { kind: DiffKind; text: string; pair?: { removed: string; added: string } }

/** The unified view's runs, in order. Every run ends its last line, so their joined text has the rows shown. */
export function diffRuns({ oldText, oldTextEnd, newText }: DiffSource): DiffRun[] {
  const runs: DiffRun[] = []
  let at = 0
  const add = (kind: DiffKind, value: string, pair?: DiffRun['pair']) => {
    const text = value.endsWith('\n') ? value : value + '\n'
    runs.push({ kind, text, start: at, end: at + text.length, textEnd: at + value.length, pair })
    at += text.length
  }
  // A span supplies only the two anchors, so a diff against the start would invent context.
  if (typeof oldTextEnd === 'string') {
    add('removed', oldText); add('span', ''); add('removed', oldTextEnd)
    if (newText) add('added', newText)
    return runs
  }
  const changes = Diff.diffLines(oldText, newText)
  changes.forEach((change, index) => {
    const removed = change.removed ? change : change.added && changes[index - 1]?.removed ? changes[index - 1] : undefined
    const added = change.added ? change : change.removed && changes[index + 1]?.added ? changes[index + 1] : undefined
    add(change.removed ? 'removed' : change.added ? 'added' : 'same', change.value, removed && added ? { removed: removed.value, added: added.value } : undefined)
  })
  return runs
}

const linesOf = (text: string) => (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n')

/** The split view's rows: the lines of a change side by side. */
export function splitRows(runs: readonly DiffRun[]): SplitRow[] {
  const rows: SplitRow[] = []
  if (runs.some(run => run.kind === 'span')) {
    const side = (kinds: DiffKind[]) => runs.filter(run => kinds.includes(run.kind)).flatMap(run => linesOf(run.text).map((text): SplitSide => ({ kind: run.kind, text })))
    const left = side(['removed', 'span']), right = side(['added'])
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) rows.push({ left: left[index], right: right[index] })
    return rows
  }
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]
    if (run.kind === 'same') { for (const text of linesOf(run.text)) rows.push({ left: { kind: 'same', text }, right: { kind: 'same', text } }); continue }
    const removed = run.kind === 'removed' ? linesOf(run.text) : []
    const added = run.kind === 'added' ? linesOf(run.text) : run.pair ? linesOf(runs[++index].text) : []
    for (let line = 0; line < Math.max(removed.length, added.length); line += 1) {
      const pair = line < removed.length && line < added.length ? { removed: removed[line], added: added[line] } : undefined
      rows.push({
        left: line < removed.length ? { kind: 'removed', text: removed[line], pair } : null,
        right: line < added.length ? { kind: 'added', text: added[line], pair } : null,
      })
    }
  }
  return rows
}

const wordDiffs = new WeakMap<object, Diff.Change[]>()

/** The part of a run or line from `start` to `end`, split where words differ from the other side. */
export function changedParts(side: { kind: DiffKind; text: string; pair?: { removed: string; added: string } }, start = 0, end = side.text.length): Array<{ text: string; changed: boolean }> {
  if (!side.pair) return [{ text: side.text.slice(start, end), changed: false }]
  let words = wordDiffs.get(side.pair)
  if (!words) { words = Diff.diffWords(side.pair.removed, side.pair.added); wordDiffs.set(side.pair, words) }
  const parts: Array<{ text: string; changed: boolean }> = []
  let at = 0
  for (const word of words) {
    if (side.kind === 'removed' ? word.added : word.removed) continue
    const text = word.value.slice(Math.max(0, start - at), Math.max(0, end - at))
    at += word.value.length
    if (text) parts.push({ text, changed: !!(word.added || word.removed) })
  }
  return parts
}
