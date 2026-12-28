import { memo, useCallback, useMemo, useRef } from 'react'
import type { ReactNode, UIEvent } from 'react'
import { Diff } from './chatShared'
import { LimitedText, type OutputMatch } from './LimitedOutput'
import { SyntaxHighlightedText } from './SyntaxHighlightedText'
import { changedParts, diffRuns, splitRows, type DiffRun, type DiffSource, type SplitRow, type SplitSide } from './diffRows'
import { useI18n } from '../i18n/react'

/** The unified renderer shows unchanged context once, not once per input side. */
export const getUnifiedDiffSearchText = (oldText: string, newText: string, oldTextEnd?: string): string => (
  typeof oldTextEnd === 'string' ? [oldText, oldTextEnd, newText].join('\u0000')
    : Diff.diffLines(oldText, newText).map(change => change.value).join('\u0000')
)

const lineClass = {
  removed: 'foxwarm-diff-removed-line bg-fw-diff-removed-surface',
  added: 'foxwarm-diff-added-line bg-fw-diff-added-surface',
} as const
const tokenClass = {
  removed: 'foxwarm-diff-removed-token bg-fw-diff-removed-surface-strong text-fw-diff-removed-text',
  added: 'foxwarm-diff-added-token bg-fw-diff-added-surface-strong text-fw-diff-added-text',
} as const

const Parts = ({ side, start, end, filePath }: { side: SplitSide; start?: number; end?: number; filePath?: string }) => <>{changedParts(side, start, end).map((part, index) => (
  <span key={index} className={part.changed ? tokenClass[side.kind as 'removed' | 'added'] : 'text-fw-text-strong'}><SyntaxHighlightedText text={part.text} filePath={filePath} /></span>
))}</>

function SpanLine({ count }: { count?: number }) {
  const { t } = useI18n()
  return <div data-search-exclude className="foxwarm-diff-span text-fw-text-muted text-center select-none">{count === undefined ? '⋯' : t('tools.editSpan', { count })}</div>
}

/** The unified view's text from `start` to `end`; `base` is where the diff begins in a longer text. */
const UnifiedDiff = memo(function UnifiedDiff({ runs, start, end, base = 0, spanLines, filePath }: { runs: DiffRun[]; start: number; end: number; base?: number; spanLines?: number; filePath?: string }) {
  return <div className="foxwarm-diff-preview font-mono text-xs bg-fw-surface-sunken dark:bg-fw-canvas p-2 rounded border border-fw-border-strong whitespace-pre-wrap break-all cursor-text">
    {runs.map((run, index) => {
      if (run.start > end || run.end <= start) return null
      if (run.kind === 'span') return <SpanLine key={index} count={spanLines} />
      const from = Math.max(start, run.start)
      return <div key={index} data-text-start={base + from} className={`${run.kind === 'same' ? '' : lineClass[run.kind]} pl-2`}>
        <Parts side={run} start={from - run.start} end={Math.min(end, run.textEnd) - run.start} filePath={filePath} />
      </div>
    })}
  </div>
})

/** One side of the split view. Unchanged lines stay together, for syntax that spans lines. */
function splitSide(rows: SplitRow[], side: 'left' | 'right', spanLines: number | undefined, filePath?: string): ReactNode[] {
  const elements: ReactNode[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const item = rows[index][side]
    if (item === undefined) continue
    if (item === null) elements.push(<div key={index} className="bg-fw-neutral-surface dark:bg-fw-surface text-fw-text-muted dark:text-fw-text select-none block">&nbsp;</div>)
    else if (item.kind === 'span') elements.push(<SpanLine key={index} count={spanLines} />)
    else if (item.kind === 'same') {
      const first = index
      let text = item.text + '\n'
      while (rows[index + 1]?.[side]?.kind === 'same') text += rows[++index][side]!.text + '\n'
      elements.push(<div key={first} className="text-fw-text-strong block"><SyntaxHighlightedText text={text} filePath={filePath} /></div>)
    } else elements.push(<div key={index} className={`${lineClass[item.kind]} text-fw-text-strong block`}>{item.text ? <Parts side={item} filePath={filePath} /> : '\u00A0'}</div>)
  }
  return elements
}

/** Two columns that scroll sideways together. */
const SplitDiff = memo(function SplitDiff({ rows, start, end, spanLines, filePath }: { rows: SplitRow[]; start: number; end: number; spanLines?: number; filePath?: string }) {
  const { t } = useI18n()
  const oldScroll = useRef<HTMLDivElement | null>(null)
  const newScroll = useRef<HTMLDivElement | null>(null)
  const lastSide = useRef<'old' | 'new' | null>(null)
  const follow = useCallback((side: 'old' | 'new', other: typeof oldScroll) => (event: UIEvent<HTMLDivElement>) => {
    if (lastSide.current && lastSide.current !== side) return
    lastSide.current = side
    if (other.current) other.current.scrollLeft = event.currentTarget.scrollLeft
    setTimeout(() => { lastSide.current = null }, 50)
  }, [])
  const shown = rows.slice(start, end)
  return (
    <div className="foxwarm-diff-preview font-mono text-xs border border-fw-border-strong rounded overflow-hidden cursor-text">
      <div className="grid grid-cols-2">
        <div className="bg-fw-surface-sunken dark:bg-fw-canvas">
          <div className="foxwarm-diff-removed-header bg-fw-diff-removed-surface text-fw-diff-removed-text font-semibold px-2 py-1 border-b border-fw-border-strong">- {t('timeline.diff.old')}</div>
          <div ref={oldScroll} onScroll={follow('old', newScroll)} className="p-2 whitespace-pre overflow-x-auto overflow-y-hidden">
            <div className="inline-block min-w-full">{splitSide(shown, 'left', spanLines, filePath)}</div>
          </div>
        </div>
        <div className="bg-fw-surface-sunken dark:bg-fw-canvas border-l border-fw-border-strong">
          <div className="foxwarm-diff-added-header bg-fw-diff-added-surface text-fw-diff-added-text font-semibold px-2 py-1 border-b border-fw-border-strong">+ {t('timeline.diff.new')}</div>
          <div ref={newScroll} onScroll={follow('new', oldScroll)} className="p-2 whitespace-pre overflow-x-auto overflow-y-hidden">
            <div className="inline-block min-w-full">{splitSide(shown, 'right', spanLines, filePath)}</div>
          </div>
        </div>
      </div>
    </div>
  )
})

/** A whole diff. */
const DiffPreview = memo(function DiffPreview({ oldText, oldTextEnd, replacedLineCount, newText, diffViewMode, filePath }: DiffSource & { diffViewMode: 'unified' | 'split'; filePath?: string }) {
  const runs = useMemo(() => diffRuns({ oldText, oldTextEnd, newText }), [oldText, oldTextEnd, newText])
  const rows = useMemo(() => diffViewMode === 'split' ? splitRows(runs) : [], [diffViewMode, runs])
  return diffViewMode === 'split' ? <SplitDiff rows={rows} start={0} end={rows.length} spanLines={replacedLineCount} filePath={filePath} />
    : <UnifiedDiff runs={runs} start={0} end={Infinity} spanLines={replacedLineCount} filePath={filePath} />
})

/** A diff, or a line between diffs: a file's name or a hunk's place. `searchText` is what Find counts in that line. */
export type DiffItem = { key: string; className?: string } & (
  | { diff: DiffSource; filePath?: string }
  | { node: ReactNode; searchText: string }
)

/** The diffs of one call, limited together like one long text. */
export const LimitedDiffs = ({ items, diffViewMode, match, slot }: { items: DiffItem[]; diffViewMode: 'unified' | 'split'; match?: OutputMatch | null; slot: string }) => {
  const signature = JSON.stringify(items.map(item => 'diff' in item ? [item.key, item.diff, item.filePath] : [item.key, item.searchText]))
  // The items are made anew on every render of the card; the diffs are computed when their texts change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const { text, blocks } = useMemo(() => {
    let text = ''
    const blocks = items.map(item => {
      const start = text.length, runs = 'diff' in item ? diffRuns(item.diff) : [], rows = diffViewMode === 'split' ? splitRows(runs) : []
      // In the split view a character stands for a row: its rows don't wrap, and Find uses the unified view.
      text += !('diff' in item) ? (diffViewMode === 'split' ? '\n' : item.searchText + '\n') : diffViewMode === 'split' ? '\n'.repeat(rows.length) : runs.map(run => run.text).join('')
      return { start, end: text.length, runs, rows }
    })
    return { text, blocks }
  }, [diffViewMode, signature])
  return <LimitedText text={text} match={match} slot={slot} wrap={diffViewMode === 'unified'} inset={26} uncounted={items.filter(item => !('diff' in item)).length} render={(start, end) => items.map((item, index) => {
    const { start: from, end: to, runs, rows } = blocks[index]
    if (from > end || to <= start || from === to) return null
    return <div key={item.key} className={from >= start && index > 0 ? item.className : undefined}>{!('diff' in item) ? item.node
      : diffViewMode === 'split' ? <SplitDiff rows={rows} start={Math.max(0, start - from)} end={end - from + 1} spanLines={item.diff.replacedLineCount} filePath={item.filePath} />
        : <UnifiedDiff runs={runs} base={from} start={Math.max(0, start - from)} end={end - from} spanLines={item.diff.replacedLineCount} filePath={item.filePath} />}</div>
  })} />
}

export default DiffPreview
