import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatCount } from '../i18n/format'
import { ThreadCardHeightContext } from './useThreadCardHeightTransition'
import { literalOccurrences, outputPlaceTop } from './renderedMatches'
import { OUTPUT_FULL_ROWS, gapLineCount, lineCount, outputLimits, outputSegments, rowRange, shownOrdinal, wrapRows, type OutputSegment } from './outputWindow'

/** The search match for this output, by its place among the matches in the whole text; a place
 * outside the text is a match elsewhere in the card. */
export interface OutputMatch { query: string; ordinal: number }

/** The match counted from the text that follows `before` in the card's searchable text. */
export const matchAfter = (match: OutputMatch | null | undefined, before: string): OutputMatch | null => (
  match ? { query: match.query, ordinal: match.ordinal - literalOccurrences(before, match.query).length } : null
)

/** The card around an output. It animates its own height when the output opens or closes. */
export const OutputCardContext = createContext<{ prepare: () => void; changed: () => void; key: string | null } | null>(null)

/** The outputs shown whole in a timeline, by call, so that a card rendered anew keeps them open. */
export const OpenOutputsContext = createContext<Set<string> | null>(null)

const isPhone = () => window.matchMedia('(max-width: 767px)').matches

function Gap({ count, onShowAll }: { count: number; onShowAll: (event: MouseEvent) => void }) {
  const { t } = useI18n()
  return <button type="button" data-search-exclude data-output-gap className="foxwarm-output-gap font-sans" onClick={onShowAll}>
    <span className="foxwarm-output-gap-rule w-3" />
    <span>{t('tools.output.omitted', { count, lines: formatCount(count) })}</span>
    <span className="inline-flex shrink-0 items-center gap-1 font-medium text-fw-accent"><ChevronsUpDown aria-hidden="true" size={13} />{t('tools.output.showAll')}</span>
    <span className="foxwarm-output-gap-rule flex-1" />
  </button>
}

function CollapseBar({ onCollapse }: { onCollapse: (event: MouseEvent) => void }) {
  const { t } = useI18n()
  return <div data-search-exclude className="foxwarm-output-collapse">
    <button type="button" data-output-collapse className="font-sans" onClick={onCollapse}><ChevronsDownUp aria-hidden="true" size={13} />{t('tools.output.collapse')}</button>
  </div>
}

const top = (element: Element | null | undefined) => element?.getBoundingClientRect().top ?? 0
const lineHeightOf = (element: Element) => parseFloat(getComputedStyle(element).lineHeight) || 16

/** Shows all of an output or its limited form, keeping the line the reader is at where it is. */
function useShowAll(root: RefObject<HTMLElement>, body: RefObject<HTMLElement>, slot: string, limits: { head: number; tail: number }) {
  const card = useContext(OutputCardContext)
  const chat = useContext(ThreadCardHeightContext)
  const opened = useContext(OpenOutputsContext)
  const key = card?.key ? `${card.key}:${slot}` : null
  const [all, setAll] = useState(() => !!key && !!opened?.has(key))
  const moveFocus = useRef(false)
  useLayoutEffect(() => {
    if (key) opened?.[all ? 'add' : 'delete'](key)
    // The pressed button is gone; from the keyboard, focus goes to the one that undoes it.
    if (moveFocus.current) root.current?.querySelector<HTMLElement>(all ? '[data-output-collapse]' : '[data-output-gap]')?.focus({ preventScroll: true })
    moveFocus.current = false
  }, [all, key, opened, root])
  const animate = (next: boolean) => { card?.prepare(); setAll(next); card?.changed(); chat?.outputChanged() }
  /** `held` gives the viewport position of the line to keep, before and after the change. */
  const change = (next: boolean, before: number, held: () => number) => {
    flushSync(() => setAll(next))
    chat?.moveView(held() - before)
    chat?.outputChanged()
  }
  const collapse = (event: MouseEvent) => {
    moveFocus.current = event.detail === 0
    const element = root.current, text = body.current, view = chat?.view()
    if (!element || !text || !view) { animate(false); return }
    const line = lineHeightOf(element), { bottom } = text.getBoundingClientRect(), end = () => text.getBoundingClientRect().bottom
    // A row that stays and is in view keeps its place: at the start nothing above the change moves,
    // and the rows at the end keep their distance from it. In between, what was read is gone, and
    // the place it was left out goes into the upper part of the view.
    if (top(text) + limits.head * line >= view.top + line) animate(false)
    else if (limits.tail && bottom - limits.tail * line <= view.bottom - line) change(false, bottom, end)
    else if (bottom <= view.bottom + 1) change(false, element.getBoundingClientRect().bottom, () => element.getBoundingClientRect().bottom)
    else change(false, view.top + (view.bottom - view.top) / 3, () => top(element.querySelector('[data-output-gap]')))
  }
  return {
    all,
    expand: (event: MouseEvent, held?: { before: number; after: () => number }) => {
      moveFocus.current = event.detail === 0
      if (held) change(true, held.before, held.after)
      else animate(true)
    },
    collapse,
  }
}

const characterWidths = new Map<string, number>()
let canvas: CanvasRenderingContext2D | null | undefined
let lastColumns = 0

/** Characters that fit in a row of the element's own monospace font, `inset` pixels narrower than it. */
function columnsOf(element: HTMLElement, inset: number): number {
  const { font } = getComputedStyle(element)
  let width = characterWidths.get(font)
  if (width === undefined) {
    canvas ??= document.createElement('canvas').getContext('2d')
    if (canvas) canvas.font = font
    width = canvas ? canvas.measureText('0'.repeat(100)).width / 100 : 0
    characterWidths.set(font, width)
  }
  return width && element.clientWidth ? Math.max(10, Math.floor((element.clientWidth - inset) / width + 0.01)) : 0
}

/** Rows the text of an element takes on screen. */
function renderedRows(element: Element, line: number): number {
  const tops: number[] = [], range = document.createRange()
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest('[data-search-exclude]')) continue
    range.selectNodeContents(node)
    for (const rect of range.getClientRects()) if (rect.width) tops.push(rect.top)
  }
  tops.sort((a, b) => a - b)
  return tops.reduce((rows, value, index) => index && value - tops[index - 1] < line / 2 ? rows : rows + 1, 0)
}

/**
 * A long text of a card: whole up to 40 rows, otherwise its start, and with `keepEnd` its end, with
 * the rest one click away. Only what shows is rendered, so the cost doesn't grow with the text and
 * a selection has nothing hidden in it. `render` renders the text from `start` to `end`, inside an
 * element or elements with `data-text-start` where that isn't one run of the same characters.
 */
export function LimitedText({ text, match, slot, keepEnd = false, inset = 0, wrap = true, uncounted = 0, className, style, render }: {
  text: string
  match?: OutputMatch | null
  /** Tells the texts of one card apart. */
  slot: string
  keepEnd?: boolean
  /** Horizontal padding and borders of what `render` returns. */
  inset?: number
  wrap?: boolean
  /** Rows that aren't content, such as file names between diffs. */
  uncounted?: number
  className?: string
  style?: CSSProperties
  render: (start: number, end: number) => ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const chat = useContext(ThreadCardHeightContext)
  const [layout, setLayout] = useState(() => ({ columns: lastColumns || 80, phone: isPhone() }))
  const columns = wrap ? layout.columns : Infinity
  const query = match?.query, ordinal = match?.ordinal
  const occurrences = useMemo(() => query ? literalOccurrences(text, query) : [], [query, text])
  const target = ordinal === undefined ? undefined : occurrences[ordinal]
  const full = OUTPUT_FULL_ROWS + uncounted
  const rows = useMemo(() => wrapRows(text, columns, keepEnd || target ? Infinity : full), [columns, full, keepEnd, target, text])
  const long = rows.length > full
  const lines = useMemo(() => long ? lineCount(text) : 0, [long, text])
  const kept = outputLimits({ phone: layout.phone, end: keepEnd })

  // Words that wrap whole and characters of other widths can take more rows than counted.
  const headEnd = long ? rows[kept.head - 1].end : 0
  const headText = useMemo(() => text.slice(0, headEnd), [headEnd, text])
  const shownKey = `${columns}:${kept.head}:${keepEnd ? text.length : 0}:${headText}`
  const [trim, setTrim] = useState({ key: '', head: 0, tail: 0 })
  const cut = trim.key === shownKey ? trim : { head: 0, tail: 0 }
  const head = kept.head - cut.head, tail = kept.tail - cut.tail

  const { all, expand, collapse } = useShowAll(root, body, slot, kept)
  const segments = useMemo(() => outputSegments(rows, { head, tail }, target && rowRange(rows, target.offset, target.length), full), [full, head, rows, tail, target])
  const limited = long && !all
  const shown = limited && target ? shownOrdinal(text, rows, segments, target.offset, value => literalOccurrences(value, query!)) : undefined

  useLayoutEffect(() => {
    if (!limited || !wrap || !root.current || !body.current) return
    const line = lineHeightOf(root.current)
    const over = (element: Element | null, count: number) => element ? Math.max(0, renderedRows(element, line) - count) : 0
    const last = segments[segments.length - 1]
    const more = {
      head: segments[0].to === head ? over(body.current.firstElementChild, kept.head) : 0,
      tail: tail && last.from === rows.length - tail ? over(body.current.lastElementChild, kept.tail) : 0,
    }
    if (more.head || more.tail) setTrim({ key: shownKey, head: Math.min(kept.head - 1, cut.head + more.head), tail: Math.max(0, Math.min(kept.tail - 1, cut.tail + more.tail)) })
    // The shown rows change only with these; streamed text past them doesn't measure again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [head, limited, segments[0].to, shownKey, tail, wrap])

  const current = { limited, rows, segments, layout, query }
  const latest = useRef(current)
  latest.current = current
  // Through the steps of one drag, every resize holds the same row at the same place, so that rounding
  // doesn't add up over the steps of a drag.
  const lastHeld = useRef<{ offset: number; top: number; scrolls: number; at: number } | null>(null)
  const measure = useCallback((resized: boolean) => {
    const element = root.current, { limited, rows, segments, layout, query } = latest.current
    const columns = element && columnsOf(element, inset)
    if (!element || !columns) return
    lastColumns = columns
    const next = { columns, phone: isPhone() }
    if (next.columns === layout.columns && next.phone === layout.phone) return
    if (resized && limited) chat?.settleResize()
    const view = resized && limited ? chat?.view() : null, area = element.getBoundingClientRect()
    if (!view || area.top >= view.top || !body.current) { setLayout(next); return }
    // Another width keeps other rows at the end. A row that shows before and after stays in place;
    // above the view, the output's end does.
    const held: Array<{ offset: number; top: number }> = [], last = lastHeld.current
    if (last && last.scrolls === view.scrolls && performance.now() - last.at < 1000 && area.bottom > view.top) held.push({ offset: last.offset, top: view.top + last.top })
    if (area.bottom > view.top) for (const segment of segments) if (segment.kind === 'rows') for (const row of rows.slice(segment.from, segment.to)) {
      const at = outputPlaceTop(body.current, row.start)
      if (at !== null && at >= view.top - 1 && at < view.bottom) held.push({ offset: row.start, top: at })
    }
    flushSync(() => setLayout(next))
    if (area.bottom <= view.top) chat!.moveView(element.getBoundingClientRect().bottom - area.bottom)
    else for (const { offset, top } of held) {
      const now = outputPlaceTop(body.current, offset)
      if (now === null) continue
      lastHeld.current = { offset, top: top - view.top, scrolls: view.scrolls, at: performance.now() }
      if (Math.abs(now - top) >= 0.5) chat!.moveView(now - top)
      break
    }
    if (query) chat?.outputChanged()
  }, [chat, inset])
  useLayoutEffect(() => measure(false), [measure])
  useEffect(() => {
    const observer = new ResizeObserver(() => measure(true))
    observer.observe(root.current!)
    return () => observer.disconnect()
  }, [measure])

  const part = (key: string, start: number, end: number) => <div key={key} data-text-start={start}>{render(start, end)}</div>
  const segment = (item: OutputSegment, index: number) => {
    if (item.kind === 'gap') return <Gap key={`gap-${index}`} count={gapLineCount(rows, item, lines)} onShowAll={event => {
      // Below a revealed match the lines above the gap move, so the match is what stays.
      const offset = index > 1 ? rows[segments[index - 1].from].start : 0
      const before = offset && body.current ? outputPlaceTop(body.current, offset) : null
      expand(event, before === null ? undefined : { before, after: () => outputPlaceTop(body.current!, offset) ?? before })
    }} />
    return part(index === 0 ? 'start' : index === segments.length - 1 ? 'end' : 'match', rows[item.from].start, rows[item.to - 1].end)
  }
  return <div ref={root} data-output-text data-output-limited={limited || undefined} data-search-total={limited && query ? occurrences.length : undefined} data-search-shown-ordinal={shown} className={className} style={style}>
    <div ref={body}>{limited ? segments.map(segment) : part('all', 0, text.length)}</div>
    {long && all && <CollapseBar onCollapse={collapse} />}
  </div>
}
