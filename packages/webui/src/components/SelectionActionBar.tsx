import { forwardRef, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { TextQuote } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { clipQuoteText, QUOTE_SELECTION_LIMIT, type QuoteReference } from '../messageQuote'
import { OverlayOwnerVisible } from './menuPositioning'
import { combineQuoteSources, placeSelectionBar, readTimelineRange, type Box } from './timelineSelection'

export interface SelectionAction {
  id: string
  label: string
  icon: ReactNode
  run: () => void
}

/** The small bar of actions beside selected text. Pressing it keeps the selection and the focus. */
export const SelectionActionBar = forwardRef<HTMLDivElement, { label: string; actions: readonly SelectionAction[]; className?: string; style?: CSSProperties }>(function SelectionActionBar({ label, actions, className = '', style }, ref) {
  return (
    <div ref={ref} role="toolbar" aria-label={label} data-selection-action-bar style={style}
      onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}
      className={`fw-popover flex w-max select-none items-center p-0.5 ${className}`}>
      {actions.map(action => (
        <button key={action.id} type="button" data-selection-action={action.id} onClick={action.run}
          className="fw-button fw-button-ghost fw-selection-action">
          {action.icon}{action.label}
        </button>
      ))}
    </div>
  )
})

/** What the owner read from a selection, with its first and last pieces of text for placing the bar. */
export type ReadSelection<T> = { value: T; first: Range; last: Range }
type Selected<T> = ReadSelection<T> & { backward: boolean; touch: boolean }

// A touch selection has no release event while its handles move; it counts once it rests.
const TOUCH_SETTLE_MS = 250

const lineBox = (range: Range, edge: 'first' | 'last'): Box | null => {
  if (!range.startContainer.isConnected) return null
  const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
  return (edge === 'first' ? rects[0] : rects.at(-1)) ?? null
}

/**
 * Watches the document's selection and offers the actions for one that lies in `containerRef`.
 * It never changes the selection. Escape, clearing the selection and `resetKey` take the bar
 * away; while the selection is scrolled out of view the bar isn't shown.
 */
export function RangeSelectionBar<T>({ containerRef, bottomEdge, resetKey, read: readSelection, label, actions, className = 'z-40' }: {
  containerRef: RefObject<HTMLElement | null>
  /** Where something overlays the end of the container, in viewport pixels. */
  bottomEdge?: () => number
  resetKey: string
  read: (container: HTMLElement, range: Range) => ReadSelection<T> | null
  label: string
  actions: (value: T, range: Range) => readonly SelectionAction[]
  className?: string
}) {
  const ownerVisible = useContext(OverlayOwnerVisible)
  const [selected, setSelected] = useState<Selected<T> | null>(null)
  const readRef = useRef(readSelection)
  readRef.current = readSelection
  const bottomRef = useRef(bottomEdge)
  bottomRef.current = bottomEdge
  const barRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setSelected(null)
    if (!ownerVisible) return
    let pressed = false
    let touch = window.matchMedia('(pointer: coarse)').matches
    let timer: number | undefined
    let pressedAt: { x: number; y: number } | null = null
    const read = () => {
      const container = containerRef.current
      const selection = document.getSelection()
      if (!container || !selection || selection.isCollapsed || !selection.rangeCount) { setSelected(null); return }
      // Firefox splits a selection around unselectable controls; the quote covers all of it.
      const range = selection.getRangeAt(0).cloneRange()
      const tail = selection.getRangeAt(selection.rangeCount - 1)
      range.setEnd(tail.endContainer, tail.endOffset)
      if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) { setSelected(null); return }
      const found = readRef.current(container, range)
      if (!found) { setSelected(null); return }
      const backward = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset
      setSelected({ ...found, backward, touch })
    }
    const schedule = (delay: number) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(read, delay)
    }
    const onSelectionChange = () => {
      window.clearTimeout(timer)
      if (document.getSelection()?.isCollapsed ?? true) { setSelected(null); return }
      if (pressed) setSelected(null)
      else schedule(touch ? TOUCH_SETTLE_MS : 80)
    }
    const onPointerDown = (event: PointerEvent) => {
      touch = event.pointerType === 'touch'
      if (event.target instanceof Node && barRef.current?.contains(event.target)) return
      pressed = !touch && event.button === 0 && !event.ctrlKey
      pressedAt = pressed ? { x: event.clientX, y: event.clientY } : null
    }
    // Selecting text inside a collapsed card isn't a click on the card, which would expand it and
    // replace the selected text.
    const onClick = (event: MouseEvent) => {
      const start = pressedAt
      pressedAt = null
      if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4 || (document.getSelection()?.isCollapsed ?? true)) return
      if (event.target instanceof Element && containerRef.current?.contains(event.target) && !event.target.closest('a, button, [role="link"]')) event.stopPropagation()
    }
    const onRelease = () => {
      if (!pressed) return
      pressed = false
      // The browser settles the selection after the release (a click inside it clears it).
      schedule(0)
    }
    const onContextMenu = () => { pressed = false }
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onRelease, true)
    document.addEventListener('pointercancel', onRelease, true)
    document.addEventListener('contextmenu', onContextMenu, true)
    document.addEventListener('click', onClick, true)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onRelease, true)
      document.removeEventListener('pointercancel', onRelease, true)
      document.removeEventListener('contextmenu', onContextMenu, true)
      document.removeEventListener('click', onClick, true)
    }
  }, [containerRef, ownerVisible, resetKey])

  // The bar follows its text while the timeline scrolls or streams, without rendering again.
  useLayoutEffect(() => {
    if (!selected) return
    let frame = 0
    const place = () => {
      frame = requestAnimationFrame(place)
      const bar = barRef.current
      const container = containerRef.current
      if (!bar || !container) return
      const start = lineBox(selected.first, 'first')
      const end = lineBox(selected.last, 'last')
      const view = container.getBoundingClientRect()
      const position = start && end ? placeSelectionBar({
        start, end, backward: selected.backward, touch: selected.touch,
        region: {
          left: Math.max(0, view.left), right: Math.min(window.innerWidth, view.right),
          top: view.top + (parseFloat(getComputedStyle(container).scrollPaddingTop) || 0),
          bottom: Math.min(view.bottom, window.innerHeight, bottomRef.current?.() ?? Infinity),
        },
        width: bar.offsetWidth, height: bar.offsetHeight,
      }) : null
      const { style } = bar
      if (position) {
        style.left = `${Math.round(position.left)}px`
        style.top = `${Math.round(position.top)}px`
      }
      style.visibility = position ? 'visible' : 'hidden'
    }
    place()
    return () => cancelAnimationFrame(frame)
  }, [containerRef, selected])

  useEffect(() => {
    if (!selected) return
    const onKeyDown = (event: KeyboardEvent) => {
      const bar = barRef.current
      if (!bar || event.isComposing || bar.style.visibility === 'hidden') return
      if (event.key === 'Escape') { setSelected(null); return }
      // Tab from the selected text goes to its actions first; elsewhere it keeps its own order.
      const active = document.activeElement
      if (event.key !== 'Tab' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || bar.contains(active)) return
      if (active && active !== document.body && !containerRef.current?.contains(active)) return
      event.preventDefault()
      bar.querySelector('button')?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [containerRef, selected])

  if (!selected) return null
  return createPortal(
    <SelectionActionBar ref={barRef} label={label} className={`fixed ${className}`} style={{ left: 0, top: 0, visibility: 'hidden' }}
      actions={actions(selected.value, selected.first).map(action => ({ ...action, run: () => { setSelected(null); action.run() } }))} />,
    document.body,
  )
}

/** Offers Quote for text selected in this Chat's timeline. */
export default function TimelineSelectionBar({ containerRef, composerRootRef, resetKey, onQuote }: {
  containerRef: RefObject<HTMLElement | null>
  /** The Chat root; its composer overlays the end of the timeline. */
  composerRootRef: RefObject<HTMLElement | null>
  resetKey: string
  onQuote: (reference: QuoteReference, text: string) => void
}) {
  const { t } = useI18n()
  const read = (container: HTMLElement, range: Range): ReadSelection<{ reference: QuoteReference; text: string }> | null => {
    const excerpt = readTimelineRange(container, range)
    const reference = combineQuoteSources(excerpt.sources)
    const text = clipQuoteText(excerpt.text, QUOTE_SELECTION_LIMIT)
    return reference && text && excerpt.first && excerpt.last ? { value: { reference, text }, first: excerpt.first, last: excerpt.last } : null
  }
  const composerTop = () => {
    const composer = composerRootRef.current?.querySelector<HTMLElement>('.foxwarm-chat-composer')
    return composer ? composer.getBoundingClientRect().top + (parseFloat(getComputedStyle(composer).paddingTop) || 0) : Infinity
  }
  return <RangeSelectionBar containerRef={containerRef} bottomEdge={composerTop} resetKey={resetKey} read={read} label={t('timeline.quote.selection')}
    actions={({ reference, text }) => [{ id: 'quote', label: t('timeline.quote.action'), icon: <TextQuote size={14} aria-hidden="true" />, run: () => onQuote(reference, text) }]} />
}
