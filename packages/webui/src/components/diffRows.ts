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
  pair?: Pair
}

interface Pair { removed: string; added: string }

/** One row of the split view. A side is null for the filler beside a longer one, undefined past its end. */
export interface SplitRow { left?: SplitSide | null; right?: SplitSide | null }
export interface SplitSide { kind: DiffKind; text: string; pair?: Pair }

/** Beyond this many changed lines a diff is one replacement: aligning them takes seconds. */
const LINE_DIFF_EDITS = 2400

/** A card's header counts and its content ask for the same comparison one after the other. */
let lastDiff: { oldText: string; newText: string; changes: Diff.Change[] } | undefined

/** The lines that stay, go and come. Texts without a common line are one replacement right away. */
export function diffLines(oldText: string, newText: string): Diff.Change[] {
  if (lastDiff?.oldText !== oldText || lastDiff.newText !== newText) lastDiff = { oldText, newText, changes: compareLines(oldText, newText) }
  return lastDiff.changes
}

function compareLines(oldText: string, newText: string): Diff.Change[] {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const before = lines(oldText), known = new Set(before)
  const changes = before.length && newText && !lines(newText).some(line => known.has(line)) ? undefined
    : Diff.diffLines(oldText, newText, { maxEditLength: LINE_DIFF_EDITS })
  return changes ?? [
    { value: oldText, removed: true, added: false, count: before.length },
    { value: newText, removed: false, added: true, count: lines(newText).length },
  ]
}

/** The unified view's runs, in order. Every run ends its last line, so their joined text has the rows shown. */
export function diffRuns({ oldText, oldTextEnd, newText }: DiffSource): DiffRun[] {
  const runs: DiffRun[] = []
  let at = 0
  const add = (kind: DiffKind, value: string, pair?: Pair) => {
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
  const changes = diffLines(oldText, newText)
  // Both sides of a replacement share one pair, whose words are compared once.
  let pair: Pair | undefined
  changes.forEach((change, index) => {
    if (change.removed) pair = changes[index + 1]?.added ? { removed: change.value, added: changes[index + 1].value } : undefined
    else if (!change.added) pair = undefined
    add(change.removed ? 'removed' : change.added ? 'added' : 'same', change.value, pair)
    if (change.added) pair = undefined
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

/** Replacements beyond this are marked by line only: comparing their words is slow, and nobody
 * reads word marks in a text that changed throughout. */
const WORD_DIFF_CHARACTERS = 20_000
const WORD_DIFF_EDITS = 400

type Parts = Array<{ start: number; end: number; changed: boolean }>

/** One side's words, placed in its own text: the comparison ignores spaces and gives both sides the new one's. */
function placeWords(text: string, words: readonly Diff.Change[], other: 'added' | 'removed'): Parts {
  const parts: Parts = []
  let at = 0
  for (const word of words) {
    if (word[other]) continue
    const start = at
    for (const character of word.value) {
      if (/\s/.test(character)) continue
      while (at < text.length && /\s/.test(text[at])) at += 1
      if (!text.startsWith(character, at)) return [{ start: 0, end: text.length, changed: false }]
      at += character.length
    }
    if (/\s$/.test(word.value)) while (at < text.length && /\s/.test(text[at])) at += 1
    if (at > start) parts.push({ start, end: at, changed: !!(word.added || word.removed) })
  }
  if (at < text.length) parts.push({ start: at, end: text.length, changed: false })
  return parts
}

function comparePair({ removed, added }: Pair): { removed: Parts; added: Parts } {
  const words = removed.length + added.length > WORD_DIFF_CHARACTERS ? undefined : Diff.diffWords(removed, added, { maxEditLength: WORD_DIFF_EDITS })
  const whole = (text: string): Parts => [{ start: 0, end: text.length, changed: false }]
  return words ? { removed: placeWords(removed, words, 'added'), added: placeWords(added, words, 'removed') } : { removed: whole(removed), added: whole(added) }
}

const comparedPairs = new WeakMap<Pair, ReturnType<typeof comparePair>>()

/** The part of a run or line from `start` to `end` of its text, split where words differ from the other side. */
export function changedParts(side: { kind: DiffKind; text: string; pair?: Pair }, start = 0, end = side.text.length): Array<{ text: string; changed: boolean }> {
  if (!side.pair || side.kind !== 'removed' && side.kind !== 'added') return [{ text: side.text.slice(start, end), changed: false }]
  let compared = comparedPairs.get(side.pair)
  if (!compared) { compared = comparePair(side.pair); comparedPairs.set(side.pair, compared) }
  return compared[side.kind].filter(part => part.end > start && part.start < end)
    .map(part => ({ text: side.text.slice(Math.max(start, part.start), Math.min(end, part.end)), changed: part.changed }))
}
