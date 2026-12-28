import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatCount } from '../i18n/format'
import { ThreadCardHeightContext } from './useThreadCardHeightTransition'
import { findRenderedMatchRanges, literalOccurrences } from './renderedMatches'
import { SplitLinesContext } from './SyntaxHighlightedText'
import { OUTPUT_FULL_ROWS, gapLineCount, outputLimits, outputSegments, rowRange, shownOrdinal, wrapRows, type OutputSegment } from './outputWindow'

/** The search match inside this output, by its place among the matches in the whole text. */
export interface OutputMatch { query: string; ordinal: number }

/** The card around an output, which animates its own height when the output opens or closes. */
export const OutputCardContext = createContext<{ prepare: () => void; changed: () => void } | null>(null)

const isPhone = () => window.matchMedia('(max-width: 767px)').matches

function Gap({ count, about = false, onShowAll, position }: { count: number; about?: boolean; onShowAll: () => void; position?: 'before' | 'after' }) {
  const { t } = useI18n()
  return <button type="button" data-search-exclude data-output-gap={position ?? ''} className="foxwarm-output-gap font-sans" onClick={onShowAll}>
    <span className="foxwarm-output-gap-rule w-3" />
    <span>{t(about ? 'tools.output.omittedAbout' : 'tools.output.omitted', { count, lines: formatCount(count) })}</span>
    <span className="inline-flex shrink-0 items-center gap-1 font-medium text-fw-accent"><ChevronsUpDown aria-hidden="true" size={13} />{t('tools.output.showAll')}</span>
    <span className="foxwarm-output-gap-rule flex-1" />
  </button>
}

function CollapseBar({ onCollapse }: { onCollapse: () => void }) {
  const { t } = useI18n()
  return <div data-search-exclude className="foxwarm-output-collapse">
    <button type="button" data-output-collapse className="font-sans" onClick={onCollapse}><ChevronsDownUp aria-hidden="true" size={13} />{t('tools.output.collapse')}</button>
  </div>
}

const top = (element: Element | null | undefined) => element?.getBoundingClientRect().top ?? 0

/** Shows all of an output or its limited form, keeping the line the reader is at where it is. */
function useShowAll(root: RefObject<HTMLElement>, headHeight: () => number) {
  const [all, setAll] = useState(false)
  const card = useContext(OutputCardContext)
  const chat = useContext(ThreadCardHeightContext)
  const animate = (next: boolean) => { card?.prepare(); setAll(next); card?.changed(); chat?.outputChanged() }
  /** `held` gives the viewport position of the line to keep, before and after the change. */
  const change = (next: boolean, before: number, held: () => number) => {
    flushSync(() => setAll(next))
    chat?.moveView(held() - before)
    chat?.outputChanged()
  }
  const collapse = () => {
    const element = root.current, view = chat?.view()
    if (!element || !view) { animate(false); return }
    const { bottom } = element.getBoundingClientRect()
    // Reading the end: it stays. Reading the start: nothing above the change moves. In between, what
    // was read is gone, and the place it was left out goes into the upper part of the view.
    if (bottom <= view.bottom + 1) change(false, bottom, () => element.getBoundingClientRect().bottom)
    else if (top(element) + headHeight() >= view.top) animate(false)
    else change(false, view.top + (view.bottom - view.top) / 3, () => top([...element.querySelectorAll('[data-output-gap]')].find(gap => gap.getClientRects().length)))
  }
  return { all, expand: () => animate(true), expandHolding: (before: number, held: () => number) => change(true, before, held), collapse }
}

const characterWidths = new Map<string, number>()
let canvas: CanvasRenderingContext2D | null | undefined
let lastColumns = 0

/** Characters that fit in a row of the element's own monospace font. */
function columnsOf(element: HTMLElement): number {
  const { font } = getComputedStyle(element)
  let width = characterWidths.get(font)
  if (width === undefined) {
    canvas ??= document.createElement('canvas').getContext('2d')
    if (canvas) canvas.font = font
    width = canvas ? canvas.measureText('0'.repeat(100)).width / 100 : 0
    characterWidths.set(font, width)
  }
  return width && element.clientWidth ? Math.max(10, Math.floor(element.clientWidth / width + 0.01)) : 0
}

/** The viewport top of the text at `offset` among an element's text nodes. */
function textTop(element: Element | null, offset: number): number {
  if (!element) return 0
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let before = 0
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (offset < before + node.length) {
      const range = document.createRange()
      range.setStart(node, offset - before)
      range.setEnd(node, offset - before + 1)
      return range.getBoundingClientRect().top
    }
    before += node.length
  }
  return element.getBoundingClientRect().bottom
}

const rowsStyle = (rows: number, end: boolean): CSSProperties => ({ maxHeight: `${rows}lh`, ...(end ? { display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' } : {}) })

/**
 * A result's text: whole up to 40 rows, otherwise its start and end, with the rest one click away.
 * `render` renders the text from `start` to `end`, which has the same characters as `text`.
 */
export function LimitedText({ text, match, className, style, render }: {
  text: string
  match?: OutputMatch | null
  className?: string
  style?: CSSProperties
  render: (start: number, end: number) => ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const chat = useContext(ThreadCardHeightContext)
  const [columns, setColumns] = useState(() => lastColumns || 80)
  const [phone, setPhone] = useState(isPhone)
  const measure = useCallback(() => {
    const next = root.current && columnsOf(root.current)
    if (next) { lastColumns = next; setColumns(next) }
    setPhone(isPhone())
  }, [])
  useLayoutEffect(() => {
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root.current!)
    return () => observer.disconnect()
  }, [measure])
  const limits = outputLimits({ phone, end: true })
  const rows = useMemo(() => wrapRows(text, columns), [text, columns])
  const long = rows.length > OUTPUT_FULL_ROWS
  const { all, expand, expandHolding, collapse } = useShowAll(root, () => limits.head * (parseFloat(getComputedStyle(root.current!).lineHeight) || 16))
  const query = match?.query, ordinal = match?.ordinal
  const target = useMemo(() => query && ordinal !== undefined && long ? literalOccurrences(text, query)[ordinal] : undefined, [long, ordinal, query, text])
  const segments = useMemo(() => outputSegments(rows, limits, target && rowRange(rows, target.offset, target.length)), [limits.head, limits.tail, rows, target])
  const limited = long && !all
  const shown = limited && target ? shownOrdinal(text, rows, segments, target.offset, value => literalOccurrences(value, query!)) : undefined
  // Find marked nodes that a new width or a new window has replaced.
  const wrapped = useRef(columns)
  useLayoutEffect(() => { if (wrapped.current !== columns) { wrapped.current = columns; if (query) chat?.outputChanged() } }, [chat, columns, query])
  const segment = (item: OutputSegment, index: number) => {
    if (item.kind === 'gap') return <Gap key={`gap-${index}`} count={gapLineCount(rows, item)} onShowAll={() => {
      // Below a revealed match the lines above the gap move, so the match is what stays.
      const above = body.current?.children[index - 1]
      if (index > 1 && above) expandHolding(top(above), () => textTop(body.current, rows[segments[index - 1].from].start))
      else expand()
    }} />
    const last = index > 0 && index === segments.length - 1
    const clip = index === 0 && item.to === limits.head || last && item.to - item.from === limits.tail
    return <div key={index === 0 ? 'start' : last ? 'end' : 'match'} data-output-rows className={clip ? 'overflow-clip' : undefined} style={clip ? rowsStyle(item.to - item.from, last) : undefined}>
      <div>{render(rows[item.from].start, rows[item.to - 1].end)}</div>
    </div>
  }
  return <div ref={root} data-output-limited={limited || undefined} data-search-shown-ordinal={shown} className={className} style={style}>
    <div ref={body}>{limited ? segments.map(segment) : render(0, text.length)}</div>
    {long && all && <CollapseBar onCollapse={collapse} />}
  </div>
}

/** Marks what lies outside the shown part, so copying, focus and assistive technology skip it. */
function markHidden(element: Element, from: number, to: number) {
  for (const child of element.children) {
    const rect = child.getBoundingClientRect()
    if (!rect.height) continue
    if (rect.top >= to - 1 || rect.bottom <= from + 1) child.setAttribute('data-output-hidden', '')
    else if (rect.bottom > to + 1 || rect.top < from - 1) {
      // A line the edge cuts through, below a diff's header, goes whole.
      const [first, ...rest] = child.childElementCount ? [] : child.getClientRects()
      if (first && rest.every(item => Math.abs(item.top - first.top) < 1)) child.setAttribute('data-output-hidden', '')
      else markHidden(child, from, to)
    }
  }
}

/**
 * A file, arguments or a diff: whole up to 40 rows, otherwise only its start, by its real height.
 * A search match further down shows in a second window with three rows on each side.
 * The limit is applied before the card measures itself, so the card animates to the limited height.
 */
export function LimitedBlock({ match, children }: { match?: OutputMatch | null; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null)
  const start = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const lineHeight = useRef(16)
  const windowTop = useRef(0)
  const [hidden, setHidden] = useState({ long: false, before: 0, after: 0 })
  const headRows = () => outputLimits({ phone: isPhone(), end: false }).head
  const { all, expand, expandHolding, collapse } = useShowAll(root, () => headRows() * lineHeight.current)
  const query = match?.query, ordinal = match?.ordinal

  const measure = useCallback(() => {
    const rootElement = root.current, boxElement = box.current, element = content.current
    if (!rootElement || !boxElement || !element) return
    rootElement.querySelectorAll('[data-output-hidden]').forEach(item => item.removeAttribute('data-output-hidden'))
    const line = lineHeight.current = parseFloat(getComputedStyle(element).lineHeight) || 16
    const height = element.offsetHeight, limit = headRows() * line
    const long = height > OUTPUT_FULL_ROWS * line + 1
    let from = 0, to = long && !all ? limit : height
    if (long && !all && query && ordinal !== undefined) {
      const range = findRenderedMatchRanges(element, query, ordinal)[0]?.getBoundingClientRect()
      const origin = element.getBoundingClientRect().top
      if (range && range.bottom - origin > limit) {
        from = Math.max(limit, range.top - origin - 3 * line)
        to = Math.min(height, range.bottom - origin + 3 * line)
      }
    }
    const window = from > 0
    rootElement.dataset.outputLimited = !long || all ? 'none' : window ? 'match' : 'start'
    rootElement.toggleAttribute('data-output-end', to >= height)
    boxElement.style.maxHeight = long && !all ? `${to - from}px` : ''
    element.style.marginTop = window ? `${-from}px` : ''
    windowTop.current = from
    if (long && !all) {
      const view = boxElement.getBoundingClientRect()
      markHidden(element, view.top, view.top + to - from)
      if (window && start.current) {
        start.current.style.maxHeight = `${limit}px`
        markHidden(start.current, top(start.current), top(start.current) + limit)
      }
    }
    const next = { long, before: window ? Math.round((from - limit) / line) : 0, after: Math.round((height - to) / line) }
    setHidden(current => current.long === next.long && current.before === next.before && current.after === next.after ? current : next)
  }, [all, ordinal, query])
  useLayoutEffect(measure)
  useEffect(() => {
    const observer = new ResizeObserver(measure)
    observer.observe(content.current!)
    return () => observer.disconnect()
  }, [measure])

  return <SplitLinesContext.Provider value={true}>
    <div ref={root} className="foxwarm-output-block">
      {match && <div ref={start} data-search-exclude className="foxwarm-output-start">{children}</div>}
      <Gap position="before" about count={hidden.before} onShowAll={expand} />
      <div ref={box} className="foxwarm-output-box"><div ref={content} className="flow-root">{children}</div></div>
      <Gap position="after" about count={hidden.after} onShowAll={() => {
        const from = windowTop.current
        if (from > 0) expandHolding(top(box.current), () => top(content.current) + from)
        else expand()
      }} />
      {hidden.long && all && <CollapseBar onCollapse={collapse} />}
    </div>
  </SplitLinesContext.Provider>
}
