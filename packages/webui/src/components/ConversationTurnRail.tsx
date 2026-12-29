import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { CHAT_MESSAGE_ANCHOR_ATTRIBUTE, CHAT_MESSAGE_ANCHOR_SELECTOR } from '../chatViewportState'
import { nextTurnWindowStart, type ConversationTurn, type TurnWindowMode } from '../conversationTurns'
import { writeShowTurnRail, writeTurnRailRange, type TurnRailRange } from '../contextScrollbarSettings'
import type { EarlierTurnsRequest } from '../useConversationTurns'
import { useI18n } from '../i18n/react'
import { formatCount, formatDateTime } from '../i18n/format'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'

/**
 * Conversation's turn scrollbar: a track whose unit is turns. By default it covers a window
 * of nearby turns sized so ticks keep a readable pitch; caps at its ends count the turns
 * beyond and open a temporary view of every turn. The `all` range draws every turn of the
 * Session on the track; without a window the ticks keep their pitch and are centred when they
 * fit, otherwise they divide the track evenly. The thumb covers the turns in view, including the fractional parts
 * of partly visible ones. The accented current turn is the one at the top of the viewport; a
 * turn just jumped to stays current while its first row is in view (the last turns cannot
 * reach the top), and the latest turn is current while following or at the end. Pointer,
 * touch and keyboard navigation report a turn's seq to the Chat, which mounts or loads it and
 * scrolls its first row to the top.
 *
 * The Chat may hold only the latest turns (`hasEarlier`). The rail then asks for earlier pages
 * when the window comes near the first loaded turn, and for all of them in the overview, the
 * `all` range or on Home. Until they arrive the top cap counts a lower bound and turns are not
 * numbered. Loaded pages are prepended: index state shifts with them, and a press holds the
 * turns it started with until release.
 */

/** Positions in turn units over the whole Session; `anchor` is the turn the window keeps in view. */
type Geometry = { current: number; anchor: number; start: number; end: number }
/** The turns drawn on the track (`start`, `size`) and the px reserved above and below them. */
type View = { start: number; size: number; top: number; bottom: number; earlier: number; later: number; more: boolean }
type Cap = 'earlier' | 'later'

const TRACK_PADDING_PX = 6
const CAP_PX = 30
const TICK_PITCH_PX = 8
const TOUCH_TICK_PITCH_PX = 12
const MIN_WINDOW = 20
const LONG_PRESS_MS = 450
const TOUCH_VISIBLE_MS = 1500
const OVERVIEW_LEAVE_MS = 300
const OVERVIEW_TOUCH_IDLE_MS = 4000
const SEQ_KEY = /^seq-.+-(\d+)$/
const CAP_COUNT_FORMAT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 2 })

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

/** Index of the last turn starting at or before `seq`, or -1. */
function turnAt(turns: readonly ConversationTurn[], seq: number) {
  let low = 0
  let high = turns.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (turns[middle].seq <= seq) { found = middle; low = middle + 1 } else high = middle - 1
  }
  return found
}

const isCoarsePointer = () => typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches

/** Shell-relative top of a turn position on the track. */
const viewTop = (view: View, position: number) => `calc(${view.top}px + (100% - ${view.top + view.bottom}px) * ${(position - view.start) / view.size})`
/** Top of a turn position inside the tick layer, which spans only the drawn turns. */
const layerTop = (view: View, position: number) => `${(position - view.start) / view.size * 100}%`

// Ticks closer than about 3px read as uniform shading, so a dense track draws one groove.
const TurnTicks = memo(function TurnTicks({ turns, view, dense }: { turns: readonly ConversationTurn[]; view: View; dense: boolean }) {
  if (dense) return <div aria-hidden="true" className="foxwarm-turn-rail-groove" />
  const shown = turns.slice(view.start, view.start + view.size)
  return <>{shown.map((turn, offset) => (
    <div key={turn.seq} aria-hidden="true" className="foxwarm-turn-rail-tick" data-turn-kind={turn.kind} data-turn-index={view.start + offset} style={{ top: layerTop(view, view.start + offset + 0.5) }} />
  ))}</>
})

/** A lower bound for the cap: 380+, then floored 1K+, 12K+, 1M+. */
const capLowerBound = (value: number) => `${value < 1000 ? value : value < 1e6 ? `${Math.floor(value / 1000)}K` : `${Math.floor(value / 1e6)}M`}+`

/** Index of `seq` in sorted turns, or -1. */
function indexOfSeq(turns: readonly ConversationTurn[], seq: number) {
  const index = turnAt(turns, seq)
  return index >= 0 && turns[index].seq === seq ? index : -1
}

const ConversationTurnRail = memo(function ConversationTurnRail({ turns: liveTurns, hasEarlier: liveHasEarlier, onNeedEarlier, range, containerRef, timelineRef, firstSeq, following, atLatest, onNavigate }: {
  turns: readonly ConversationTurn[]
  /** Turns before the first of `turns` exist but are not loaded. */
  hasEarlier: boolean
  onNeedEarlier: (request: EarlierTurnsRequest) => void
  range: TurnRailRange
  containerRef: RefObject<HTMLDivElement>
  timelineRef: RefObject<HTMLDivElement>
  /** Equal-sized pages can replace each other without scrolling or resizing. */
  firstSeq: number | undefined
  following: boolean
  /** The mounted window ends at the latest row. */
  atLatest: boolean
  onNavigate: (seq: number) => void
}) {
  const { t } = useI18n()
  // A press keeps the turns it started with, so pages arriving mid-gesture never move the
  // pointer's mapping.
  const [held, setHeld] = useState<{ turns: readonly ConversationTurn[]; hasEarlier: boolean } | null>(null)
  const turns = held?.turns ?? liveTurns
  const hasEarlier = held?.hasEarlier ?? liveHasEarlier
  const count = turns.length
  const [geometry, setGeometry] = useState<Geometry>({ current: count - 1, anchor: count - 1, start: Math.max(0, count - 1), end: count })
  const [hovered, setHovered] = useState<number | null>(null)
  const [hoveredCap, setHoveredCap] = useState<Cap | null>(null)
  const [focused, setFocused] = useState<number | null>(null)
  const [pressed, setPressed] = useState(false)
  const [pointerInside, setPointerInside] = useState(false)
  const [touchActive, setTouchActive] = useState(false)
  const [trackHeight, setTrackHeight] = useState(0)
  // Every turn, shown temporarily from the nearby window until a jump, Escape or leaving.
  const [overview, setOverview] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<number | null>(null)
  const pressRef = useRef<{ index: number; touch: boolean; moved: boolean; preview: boolean; timer: number | null; fromCap: boolean } | null>(null)
  const touchTimerRef = useRef<number | null>(null)
  const overviewTimerRef = useRef<number | null>(null)
  const lastNavigatedRef = useRef<number | null>(null)
  // The turn last jumped to; `reached` once its first row has been in view.
  const targetRef = useRef<{ index: number; reached: boolean; since: number } | null>(null)

  const coarse = isCoarsePointer()
  const pitch = coarse ? TOUCH_TICK_PITCH_PX : TICK_PITCH_PX
  const capacity = Math.max(MIN_WINDOW, Math.floor((trackHeight - TRACK_PADDING_PX * 2 - CAP_PX * 2) / pitch))
  const windowed = range === 'nearby' && (count > capacity || hasEarlier)
  const [windowStart, setWindowStart] = useState(() => Math.max(0, count - capacity))
  const nearby = windowed && !overview
  const windowSize = Math.min(capacity, count)
  const nearbyStart = clamp(windowStart, 0, Math.max(0, count - windowSize))
  const view = useMemo<View>(() => {
    if (!nearby) {
      // Without a window or caps the ticks keep their pitch: a short list is centred with equal
      // space above and below, and only a list that does not fit divides the track evenly.
      const available = trackHeight - TRACK_PADDING_PX * 2
      const drawn = Math.max(1, count) * pitch
      const margin = TRACK_PADDING_PX + (drawn < available ? (available - drawn) / 2 : 0)
      return { start: 0, size: Math.max(1, count), top: margin, bottom: margin, earlier: 0, later: 0, more: false }
    }
    const start = nearbyStart
    const earlier = start
    const later = count - start - windowSize
    return { start, size: Math.max(1, windowSize), top: TRACK_PADDING_PX + (earlier > 0 || hasEarlier ? CAP_PX : 0), bottom: TRACK_PADDING_PX + (later > 0 ? CAP_PX : 0), earlier, later, more: hasEarlier }
  }, [count, hasEarlier, nearby, nearbyStart, pitch, trackHeight, windowSize])
  const complete = !hasEarlier

  // Earlier pages prepend turns: index state moves with them before anything reads it. The
  // render that first sees them still holds unshifted state, which later effects skip.
  const render = {}
  const staleRenderRef = useRef<object | null>(null)
  const firstSeqRef = useRef(turns[0]?.seq)
  const shownStartRef = useRef<number | null>(null)
  // Home waits for every earlier page and then focuses the first turn.
  const homeRef = useRef(false)
  useLayoutEffect(() => {
    const previous = firstSeqRef.current
    firstSeqRef.current = turns[0]?.seq
    if (previous === undefined || previous === turns[0]?.seq) return
    const shift = indexOfSeq(turns, previous)
    if (shift <= 0) return
    staleRenderRef.current = render
    const move = (index: number | null) => index === null ? null : index + shift
    setGeometry(previous => ({ current: previous.current + shift, anchor: previous.anchor + shift, start: previous.start + shift, end: previous.end + shift }))
    setWindowStart(previous => previous + shift)
    setHovered(move)
    const home = homeRef.current
    setFocused(previous => home ? 0 : move(previous))
    if (targetRef.current) targetRef.current.index += shift
    lastNavigatedRef.current = move(lastNavigatedRef.current)
    if (shownStartRef.current !== null) shownStartRef.current += shift
  })
  const stale = () => staleRenderRef.current === render

  // Earlier turns load when the window nears the first loaded one, and all of them for every
  // turn: the overview, the `all` range and Home.
  useEffect(() => {
    if (!liveHasEarlier) { homeRef.current = false; return }
    if (range === 'all' || overview || homeRef.current) onNeedEarlier('all')
    else if (windowed && nearbyStart < capacity / 2) onNeedEarlier('page')
  }, [capacity, liveHasEarlier, nearbyStart, onNeedEarlier, overview, range, windowed, focused])

  const measure = useCallback(() => {
    const container = containerRef.current
    const timeline = timelineRef.current
    if (!container || !timeline || count === 0) return
    const box = container.getBoundingClientRect()
    const anchors = Array.from(timeline.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR)).flatMap(element => {
      const seq = Number(SEQ_KEY.exec(element.getAttribute(CHAT_MESSAGE_ANCHOR_ATTRIBUTE) || '')?.[1])
      if (!Number.isFinite(seq)) return []
      const rect = element.getBoundingClientRect()
      return rect.height > 0 || rect.width > 0 ? [{ seq, top: rect.top, bottom: rect.bottom }] : []
    })
    if (anchors.length === 0) return
    const lastSeq = Math.max(anchors[anchors.length - 1].seq + 1, turns[count - 1].seq + 1)
    // Turn position of a viewport y: the row under it, as a fractional seq, mapped
    // between the starts of the surrounding turns.
    const positionAt = (y: number) => {
      let index = 0
      while (index + 1 < anchors.length && anchors[index + 1].top <= y) index += 1
      const anchor = anchors[index]
      if (y < anchor.top) return clamp(turnAt(turns, anchor.seq), 0, count)
      const nextSeq = anchors[index + 1]?.seq ?? lastSeq
      const nextTop = anchors[index + 1]?.top ?? anchor.bottom
      if (index === anchors.length - 1 && y > anchor.bottom) {
        const turn = turnAt(turns, anchor.seq)
        return turn === count - 1 ? count : turn + 1
      }
      const seq = anchor.seq + clamp((y - anchor.top) / Math.max(1, nextTop - anchor.top), 0, 1) * Math.max(1, nextSeq - anchor.seq)
      const turn = turnAt(turns, Math.floor(seq))
      if (turn < 0) return 0
      const start = turns[turn].seq
      const end = turns[turn + 1]?.seq ?? lastSeq
      return turn + clamp((seq - start) / Math.max(1, end - start), 0, 1)
    }
    const start = positionAt(box.top)
    const end = Math.max(start + 0.05, positionAt(box.bottom))
    const startVisible = (index: number) => {
      const seq = turns[index]?.seq
      if (seq === undefined) return false
      const anchor = anchors.filter(candidate => candidate.seq <= seq).at(-1)
      return !!anchor && anchors.some(candidate => candidate.seq >= seq) && anchor.top >= box.top - 2 && anchor.top < box.bottom
    }
    // A jump may still be loading or mounting its turn: keep it until it has been reached
    // and then left, or until it is evidently abandoned.
    const target = targetRef.current
    if (target) {
      if (startVisible(target.index)) target.reached = true
      else if (target.reached || performance.now() - target.since > 3000) targetRef.current = null
    }
    const reachedTarget = targetRef.current?.reached ? targetRef.current.index : null
    const atEnd = atLatest && container.scrollHeight - container.scrollTop - container.clientHeight < 2
    const current = following || atEnd && reachedTarget === null
      ? count - 1
      : reachedTarget ?? clamp(Math.floor(positionAt(box.top + 16)), 0, count - 1)
    // The window keeps a pending jump in view while its turn loads.
    const anchor = targetRef.current?.index ?? current
    setGeometry(previous => {
      const next = following ? { current, anchor, start: Math.min(start, count - 0.05), end: count } : { current, anchor, start, end: Math.min(end, count) }
      return Math.abs(previous.start - next.start) < 0.005 && Math.abs(previous.end - next.end) < 0.005 && previous.current === next.current && previous.anchor === next.anchor ? previous : next
    })
  }, [atLatest, containerRef, count, following, timelineRef, turns])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const schedule = () => {
      if (frameRef.current !== null) return
      frameRef.current = window.requestAnimationFrame(() => { frameRef.current = null; measure() })
    }
    const onScroll = () => {
      schedule()
      if (!isCoarsePointer()) return
      setTouchActive(true)
      if (touchTimerRef.current !== null) window.clearTimeout(touchTimerRef.current)
      touchTimerRef.current = window.setTimeout(() => { touchTimerRef.current = null; setTouchActive(false) }, TOUCH_VISIBLE_MS)
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    const observer = new ResizeObserver(schedule)
    observer.observe(container)
    if (timelineRef.current) observer.observe(timelineRef.current)
    measure()
    return () => {
      container.removeEventListener('scroll', onScroll)
      observer.disconnect()
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [containerRef, firstSeq, measure, timelineRef])

  useEffect(() => () => {
    if (touchTimerRef.current !== null) window.clearTimeout(touchTimerRef.current)
    if (overviewTimerRef.current !== null) window.clearTimeout(overviewTimerRef.current)
    if (pressRef.current?.timer) window.clearTimeout(pressRef.current.timer)
  }, [])

  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    const update = () => setTrackHeight(track.clientHeight)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(track)
    return () => observer.disconnect()
  }, [])

  // The window follows reading, holds still under a press or drag, and keeps the keyboard
  // focus inside it.
  useLayoutEffect(() => {
    if (!windowed || overview || stale()) return
    let mode: TurnWindowMode
    let anchor = geometry.anchor
    if (pressed) mode = 'hold'
    else if (focused !== null) { mode = 'follow'; anchor = focused }
    else if (following) mode = 'end'
    else mode = pointerInside ? 'contain' : 'follow'
    setWindowStart(previous => nextTurnWindowStart(previous, count, capacity, anchor, mode))
  }, [capacity, count, focused, following, geometry.anchor, overview, pointerInside, pressed, windowed])

  // When the window moves, its ticks slide from where they were.
  useLayoutEffect(() => {
    if (stale()) return
    const previous = shownStartRef.current
    shownStartRef.current = nearby ? view.start : null
    const layer = layerRef.current
    if (!nearby || previous === null || previous === view.start || !layer || !layer.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const shift = (view.start - previous) / view.size * layer.clientHeight
    layer.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' })
  }, [nearby, view.size, view.start])

  const closeOverview = useCallback((centre?: number) => {
    if (overviewTimerRef.current !== null) { window.clearTimeout(overviewTimerRef.current); overviewTimerRef.current = null }
    if (centre !== undefined) setWindowStart(nextTurnWindowStart(0, count, capacity, centre, 'follow'))
    setOverview(false)
  }, [capacity, count])

  useEffect(() => {
    if (!overview) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') closeOverview() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeOverview, overview])

  // Leaving the overview untouched returns to the window.
  const scheduleOverviewClose = useCallback((delay: number) => {
    if (overviewTimerRef.current !== null) window.clearTimeout(overviewTimerRef.current)
    overviewTimerRef.current = window.setTimeout(() => { overviewTimerRef.current = null; if (!pressRef.current) closeOverview() }, delay)
  }, [closeOverview])

  const layerHeight = Math.max(1, trackHeight - view.top - view.bottom)
  const dense = layerHeight / view.size < 3

  /** The turn under a client y, or the cap there. */
  const hitAt = useCallback((clientY: number): number | Cap | null => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || count === 0) return null
    const y = clientY - rect.top
    if ((view.earlier > 0 || view.more) && y < view.top) return 'earlier'
    if (view.later > 0 && y > rect.height - view.bottom) return 'later'
    return clamp(view.start + Math.floor((y - view.top) / Math.max(1, rect.height - view.top - view.bottom) * view.size), view.start, view.start + view.size - 1)
  }, [count, view])

  const indexAt = useCallback((clientY: number) => {
    const hit = hitAt(clientY)
    if (hit === 'earlier') return view.start
    if (hit === 'later') return view.start + view.size - 1
    return hit
  }, [hitAt, view])

  const navigate = useCallback((index: number) => {
    const turn = turns[index]
    if (!turn) return
    lastNavigatedRef.current = index
    targetRef.current = { index, reached: false, since: performance.now() }
    setGeometry(previous => previous.anchor === index ? previous : { ...previous, anchor: index })
    onNavigate(turn.seq)
  }, [onNavigate, turns])

  const endPress = () => {
    const press = pressRef.current
    if (press?.timer) window.clearTimeout(press.timer)
    pressRef.current = null
    setPressed(false)
    setHeld(null)
    lastNavigatedRef.current = null
    return press
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const hit = hitAt(event.clientY)
    if (hit === null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    setHeld({ turns, hasEarlier })
    const touch = event.pointerType === 'touch'
    if (hit === 'earlier' || hit === 'later') {
      // A cap opens every turn; dragging on from it scrubs them, releasing in place keeps
      // them open for a click.
      if (overviewTimerRef.current !== null) { window.clearTimeout(overviewTimerRef.current); overviewTimerRef.current = null }
      setOverview(true)
      setHoveredCap(null)
      pressRef.current = { index: -1, touch, moved: false, preview: false, timer: null, fromCap: true }
      setPressed(true)
      return
    }
    pressRef.current = { index: hit, touch, moved: false, preview: false, timer: null, fromCap: false }
    setPressed(true)
    if (touch) {
      // A tap jumps on release; holding previews the turn instead.
      pressRef.current.timer = window.setTimeout(() => {
        if (!pressRef.current) return
        pressRef.current.preview = true
        pressRef.current.timer = null
        setHovered(pressRef.current.index)
      }, LONG_PRESS_MS)
    } else navigate(hit)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const press = pressRef.current
    if (!press) {
      if (event.pointerType === 'touch') return
      const hit = hitAt(event.clientY)
      if (hit === 'earlier' || hit === 'later') { setHoveredCap(hit); setHovered(null) } else { setHoveredCap(null); setHovered(hit) }
      return
    }
    const index = indexAt(event.clientY)
    if (index === null) return
    if (index === press.index && !press.moved) return
    press.moved = true
    press.index = index
    if (press.timer) { window.clearTimeout(press.timer); press.timer = null }
    if (press.preview) { setHovered(index); return }
    // Dragging scrubs turn by turn.
    setHovered(event.pointerType === 'touch' ? null : index)
    if (lastNavigatedRef.current !== index) navigate(index)
  }

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const lastNavigated = lastNavigatedRef.current
    const press = endPress()
    if (!press) return
    let jumped = press.moved && !press.preview ? lastNavigated : null
    if (press.touch) {
      if (!press.moved && !press.preview && !press.fromCap) { navigate(press.index); jumped = press.index }
      setHovered(null)
    } else if (!press.fromCap) jumped = lastNavigated
    if (overview) {
      // A jump from the overview returns to the window around it.
      if (jumped !== null) closeOverview(jumped)
      else if (press.touch) scheduleOverviewClose(OVERVIEW_TOUCH_IDLE_MS)
    }
    if (!press.touch && jumped === null) setHovered(indexAt(event.clientY))
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const from = focused ?? geometry.current
    const step: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10 }
    let next: number | null = null
    homeRef.current = event.key === 'Home' && hasEarlier
    if (event.key in step) next = clamp(from + step[event.key], 0, count - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = count - 1
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      navigate(from)
      return
    } else return
    event.preventDefault()
    setFocused(next)
  }

  const menuEntries = useMemo<ContextMenuEntry[]>(() => [
    { key: 'nearby', label: t('turnRail.range.nearby'), checked: range === 'nearby', selection: 'radio' as const, onSelect: () => writeTurnRailRange('nearby') },
    { key: 'all', label: t('turnRail.range.all'), checked: range === 'all', selection: 'radio' as const, onSelect: () => writeTurnRailRange('all') },
    { key: 'separator', type: 'separator' as const },
    { key: 'show', label: t('turnRail.show'), checked: true, onSelect: () => writeShowTurnRail(false) },
  ], [range, t])

  const shownIndex = hovered ?? focused
  const shown = shownIndex === null ? null : turns[shownIndex]
  const label = (index: number) => {
    const turn = turns[index]
    const values = { n: index + 1, total: count, preview: turn.preview }
    if (!complete) return turn.kind === 'incoming' ? t('turnRail.markIncomingUnnumbered', values) : t('turnRail.markUnnumbered', values)
    return turn.kind === 'incoming' ? t('turnRail.markIncoming', values) : t('turnRail.mark', values)
  }
  const keyboardIndex = clamp(focused ?? geometry.current, 0, Math.max(0, count - 1))
  const inView = (index: number) => index >= view.start && index < view.start + view.size
  const thumbStart = clamp(geometry.start, view.start, view.start + view.size)
  const thumbEnd = clamp(geometry.end, view.start, view.start + view.size)
  // The cap fits at most four narrow glyphs: exact below 1,000, then 4.9K, 12K, 1.2M in every
  // language (Chinese compact notation leaves thousands unabbreviated); the preview is exact.
  const capCount = (value: number) => value < 1000 ? formatCount(value) : CAP_COUNT_FORMAT.format(value)

  if (count === 0) return null

  return (
    <nav
      className="foxwarm-turn-rail-shell"
      aria-label={t('turnRail.label')}
      data-turn-rail-pressed={pressed || undefined}
      data-turn-rail-touch-active={touchActive || pressed || overview || undefined}
      data-turn-rail-range={nearby ? 'nearby' : 'all'}
      onContextMenu={event => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY }) }}
    >
      <div
        ref={trackRef}
        className="foxwarm-turn-rail"
        data-dense={dense || undefined}
        data-overview={overview || undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => { endPress(); setHovered(null) }}
        onPointerEnter={event => {
          if (event.pointerType === 'touch') return
          setPointerInside(true)
          if (overviewTimerRef.current !== null) { window.clearTimeout(overviewTimerRef.current); overviewTimerRef.current = null }
        }}
        onPointerLeave={event => {
          if (event.pointerType === 'touch' || pressRef.current) return
          setPointerInside(false)
          setHovered(null)
          setHoveredCap(null)
          if (overview) scheduleOverviewClose(OVERVIEW_LEAVE_MS)
        }}
        onDragStart={event => event.preventDefault()}
      >
        {(view.earlier > 0 || view.more) && (
          <div className="foxwarm-turn-rail-cap" data-cap="earlier" data-hovered={hoveredCap === 'earlier' || undefined} aria-hidden="true" style={{ top: TRACK_PADDING_PX, height: CAP_PX }}>
            <span className="foxwarm-turn-rail-cap-chevron" />
            {view.earlier > 0 && <span className="foxwarm-turn-rail-cap-count">{view.more ? capLowerBound(view.earlier) : capCount(view.earlier)}</span>}
          </div>
        )}
        {view.later > 0 && (
          <div className="foxwarm-turn-rail-cap" data-cap="later" data-hovered={hoveredCap === 'later' || undefined} aria-hidden="true" style={{ bottom: TRACK_PADDING_PX, height: CAP_PX }}>
            <span className="foxwarm-turn-rail-cap-count">{capCount(view.later)}</span>
            <span className="foxwarm-turn-rail-cap-chevron" />
          </div>
        )}
        <div ref={layerRef} className="foxwarm-turn-rail-layer" style={{ top: view.top, bottom: view.bottom }}>
          {overview && windowed && (
            <div aria-hidden="true" className="foxwarm-turn-rail-window" style={{ top: layerTop(view, nearbyStart), height: `${windowSize / view.size * 100}%` }} />
          )}
          <div
            className="foxwarm-turn-rail-thumb"
            aria-hidden="true"
            style={{ top: layerTop(view, Math.min(thumbStart, view.start + view.size - 8 / layerHeight * view.size)), height: `max(8px, ${(thumbEnd - thumbStart) / view.size * 100}%)` }}
          />
          {trackHeight > 0 && <TurnTicks turns={turns} view={view} dense={dense} />}
          {inView(geometry.current) && <div aria-hidden="true" className="foxwarm-turn-rail-current" data-turn-kind={turns[geometry.current]?.kind} data-turn-index={geometry.current} style={{ top: layerTop(view, geometry.current + 0.5) }} />}
          {shownIndex !== null && inView(shownIndex) && <div aria-hidden="true" className="foxwarm-turn-rail-hover" style={{ top: layerTop(view, shownIndex + 0.5) }} />}
        </div>
      </div>
      <button
        type="button"
        className="foxwarm-turn-rail-focus"
        aria-current={keyboardIndex === geometry.current ? 'location' : undefined}
        aria-label={label(keyboardIndex)}
        style={{ top: viewTop(view, clamp(keyboardIndex, view.start, view.start + view.size - 1) + 0.5) }}
        onFocus={() => setFocused(geometry.current)}
        onBlur={() => setFocused(null)}
        onKeyDown={handleKeyDown}
      />
      {shown && shownIndex !== null && (
        <div className="foxwarm-turn-rail-preview" aria-hidden="true" style={{ top: viewTop(view, clamp(shownIndex, view.start, view.start + view.size - 1) + 0.5) }}>
          <div className="foxwarm-turn-rail-preview-meta">
            {complete && <span>{t('turnRail.position', { n: shownIndex + 1, total: count })}</span>}
            {shown.timestamp > 0 && <span>{formatDateTime(shown.timestamp, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>}
            {shown.kind === 'incoming' && <span>{t('turnRail.incoming')}</span>}
          </div>
          {shown.preview && <div className="foxwarm-turn-rail-preview-text">{shown.preview}</div>}
        </div>
      )}
      {hoveredCap && !shown && (
        <div className="foxwarm-turn-rail-preview" data-cap-preview={hoveredCap} aria-hidden="true" style={hoveredCap === 'earlier' ? { top: TRACK_PADDING_PX + CAP_PX / 2 } : { top: `calc(100% - ${TRACK_PADDING_PX + CAP_PX / 2}px)` }}>
          {(hoveredCap === 'later' || view.earlier > 0) && (
            <div className="foxwarm-turn-rail-preview-meta">
              <span>{hoveredCap === 'later'
                ? t('turnRail.later', { count: view.later, formatted: formatCount(view.later) })
                : view.more
                  ? t('turnRail.earlier', { count: Math.max(2, view.earlier), formatted: `${formatCount(view.earlier)}+` })
                  : t('turnRail.earlier', { count: view.earlier, formatted: formatCount(view.earlier) })}</span>
            </div>
          )}
          <div className="foxwarm-turn-rail-preview-text">{t('turnRail.showAll')}</div>
        </div>
      )}
      <ContextMenu open={menu !== null} point={menu} entries={menuEntries} onClose={() => setMenu(null)} />
    </nav>
  )
})

export default ConversationTurnRail
