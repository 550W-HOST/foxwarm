import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { CHAT_MESSAGE_ANCHOR_ATTRIBUTE, CHAT_MESSAGE_ANCHOR_SELECTOR } from '../chatViewportState'
import type { ConversationTurn } from '../conversationTurns'
import { useI18n } from '../i18n/react'
import { formatDateTime } from '../i18n/format'

/**
 * Conversation's turn scrollbar: a track whose unit is turns. Ticks divide the full height
 * evenly among every turn of the Session, so the rail spans the whole Archive while only a
 * window of rows is mounted. The thumb covers the turns in view, including the fractional
 * parts of partly visible ones. The accented current turn is the one at the top of the
 * viewport; a turn just jumped to stays current while its first row is in view (the last
 * turns cannot reach the top), and the latest turn is current while following or at the end. Pointer, touch and keyboard navigation report a turn's seq to the
 * Chat, which mounts or loads it and scrolls its first row to the top.
 */

type Geometry = { current: number; start: number; end: number }

const TRACK_PADDING_PX = 6
const LONG_PRESS_MS = 450
const TOUCH_VISIBLE_MS = 1500
const SEQ_KEY = /^seq-.+-(\d+)$/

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

const tickTop = (position: number, count: number) => `calc(${TRACK_PADDING_PX}px + (100% - ${TRACK_PADDING_PX * 2}px) * ${position / Math.max(1, count)})`

const TurnTicks = memo(function TurnTicks({ turns }: { turns: readonly ConversationTurn[] }) {
  return <>{turns.map((turn, index) => (
    <div key={turn.seq} aria-hidden="true" className="foxwarm-turn-rail-tick" data-turn-kind={turn.kind} style={{ top: tickTop(index + 0.5, turns.length) }} />
  ))}</>
})

const ConversationTurnRail = memo(function ConversationTurnRail({ turns, containerRef, timelineRef, following, atLatest, onNavigate }: {
  turns: readonly ConversationTurn[]
  containerRef: RefObject<HTMLDivElement>
  timelineRef: RefObject<HTMLDivElement>
  following: boolean
  /** The mounted window ends at the latest row. */
  atLatest: boolean
  onNavigate: (seq: number) => void
}) {
  const { t } = useI18n()
  const count = turns.length
  const [geometry, setGeometry] = useState<Geometry>({ current: count - 1, start: Math.max(0, count - 1), end: count })
  const [hovered, setHovered] = useState<number | null>(null)
  const [focused, setFocused] = useState<number | null>(null)
  const [pressed, setPressed] = useState(false)
  const [touchActive, setTouchActive] = useState(false)
  const [dense, setDense] = useState(false)
  const trackRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<number | null>(null)
  const pressRef = useRef<{ index: number; touch: boolean; moved: boolean; preview: boolean; timer: number | null } | null>(null)
  const touchTimerRef = useRef<number | null>(null)
  const lastNavigatedRef = useRef<number | null>(null)
  // The turn last jumped to; `reached` once its first row has been in view.
  const targetRef = useRef<{ index: number; reached: boolean; since: number } | null>(null)

  const measure = useCallback(() => {
    const container = containerRef.current
    const timeline = timelineRef.current
    if (!container || !timeline || count === 0) return
    const view = container.getBoundingClientRect()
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
    const start = positionAt(view.top)
    const end = Math.max(start + 0.05, positionAt(view.bottom))
    const startVisible = (index: number) => {
      const seq = turns[index]?.seq
      if (seq === undefined) return false
      const anchor = anchors.filter(candidate => candidate.seq <= seq).at(-1)
      return !!anchor && anchors.some(candidate => candidate.seq >= seq) && anchor.top >= view.top - 2 && anchor.top < view.bottom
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
      : reachedTarget ?? clamp(Math.floor(positionAt(view.top + 16)), 0, count - 1)
    setGeometry(previous => {
      const next = following ? { current, start: Math.min(start, count - 0.05), end: count } : { current, start, end: Math.min(end, count) }
      return Math.abs(previous.start - next.start) < 0.005 && Math.abs(previous.end - next.end) < 0.005 && previous.current === next.current ? previous : next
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
  }, [containerRef, measure, timelineRef])

  useEffect(() => () => {
    if (touchTimerRef.current !== null) window.clearTimeout(touchTimerRef.current)
    if (pressRef.current?.timer) window.clearTimeout(pressRef.current.timer)
  }, [])

  useEffect(() => {
    const track = trackRef.current
    if (!track) return
    const update = () => setDense(track.clientHeight / Math.max(1, count) < 3)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(track)
    return () => observer.disconnect()
  }, [count])

  const indexAt = useCallback((clientY: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || count === 0) return null
    return clamp(Math.floor((clientY - rect.top - TRACK_PADDING_PX) / Math.max(1, rect.height - TRACK_PADDING_PX * 2) * count), 0, count - 1)
  }, [count])

  const navigate = useCallback((index: number) => {
    const turn = turns[index]
    if (!turn) return
    lastNavigatedRef.current = index
    targetRef.current = { index, reached: false, since: performance.now() }
    onNavigate(turn.seq)
  }, [onNavigate, turns])

  const endPress = () => {
    const press = pressRef.current
    if (press?.timer) window.clearTimeout(press.timer)
    pressRef.current = null
    setPressed(false)
    lastNavigatedRef.current = null
    return press
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const index = indexAt(event.clientY)
    if (index === null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    const touch = event.pointerType === 'touch'
    pressRef.current = { index, touch, moved: false, preview: false, timer: null }
    setPressed(true)
    if (touch) {
      // A tap jumps on release; holding previews the turn instead.
      pressRef.current.timer = window.setTimeout(() => {
        if (!pressRef.current) return
        pressRef.current.preview = true
        pressRef.current.timer = null
        setHovered(pressRef.current.index)
      }, LONG_PRESS_MS)
    } else navigate(index)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const index = indexAt(event.clientY)
    if (index === null) return
    const press = pressRef.current
    if (!press) {
      if (event.pointerType !== 'touch') setHovered(index)
      return
    }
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
    const press = endPress()
    if (!press) return
    if (press.touch) {
      if (!press.moved && !press.preview) navigate(press.index)
      setHovered(null)
    } else setHovered(indexAt(event.clientY))
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const from = focused ?? geometry.current
    const step: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10 }
    let next: number | null = null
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

  const shownIndex = hovered ?? focused
  const shown = shownIndex === null ? null : turns[shownIndex]
  const label = (index: number) => {
    const turn = turns[index]
    const values = { n: index + 1, total: count, preview: turn.preview }
    return turn.kind === 'incoming' ? t('turnRail.markIncoming', values) : t('turnRail.mark', values)
  }
  const keyboardIndex = clamp(focused ?? geometry.current, 0, Math.max(0, count - 1))

  if (count === 0) return null

  return (
    <nav
      className="foxwarm-turn-rail-shell"
      aria-label={t('turnRail.label')}
      data-turn-rail-pressed={pressed || undefined}
      data-turn-rail-touch-active={touchActive || pressed || undefined}
    >
      <div
        ref={trackRef}
        className="foxwarm-turn-rail"
        data-dense={dense || undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => { endPress(); setHovered(null) }}
        onPointerLeave={() => { if (!pressRef.current) setHovered(null) }}
        onDragStart={event => event.preventDefault()}
      >
        <div
          className="foxwarm-turn-rail-thumb"
          aria-hidden="true"
          style={{ top: tickTop(geometry.start, count), height: `max(8px, calc((100% - ${TRACK_PADDING_PX * 2}px) * ${(geometry.end - geometry.start) / count}))` }}
        />
        <TurnTicks turns={turns} />
        <div aria-hidden="true" className="foxwarm-turn-rail-current" data-turn-kind={turns[geometry.current]?.kind} style={{ top: tickTop(geometry.current + 0.5, count) }} />
        {shownIndex !== null && <div aria-hidden="true" className="foxwarm-turn-rail-hover" style={{ top: tickTop(shownIndex + 0.5, count) }} />}
      </div>
      <button
        type="button"
        className="foxwarm-turn-rail-focus"
        aria-current={keyboardIndex === geometry.current ? 'location' : undefined}
        aria-label={label(keyboardIndex)}
        style={{ top: tickTop(keyboardIndex + 0.5, count) }}
        onFocus={() => setFocused(geometry.current)}
        onBlur={() => setFocused(null)}
        onKeyDown={handleKeyDown}
      />
      {shown && shownIndex !== null && (
        <div className="foxwarm-turn-rail-preview" aria-hidden="true" style={{ top: tickTop(shownIndex + 0.5, count) }}>
          <div className="foxwarm-turn-rail-preview-meta">
            <span>{t('turnRail.position', { n: shownIndex + 1, total: count })}</span>
            {shown.timestamp > 0 && <span>{formatDateTime(shown.timestamp, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>}
            {shown.kind === 'incoming' && <span>{t('turnRail.incoming')}</span>}
          </div>
          {shown.preview && <div className="foxwarm-turn-rail-preview-text">{shown.preview}</div>}
        </div>
      )}
    </nav>
  )
})

export default ConversationTurnRail
