import { createContext, useCallback, useContext, useLayoutEffect, useRef, type RefObject } from 'react'

type ReadingView = { top: number; bottom: number; scrolls: number }

/** Chat owns viewport follow; cards only report the measured height change. */
export const ThreadCardHeightContext = createContext<{
  settleDetails: () => void
  before: () => () => void
  begin: (card: HTMLElement, startHeight: number, targetHeight: number) => void
  /** The part of the page where the conversation can be read: below its top, above the composer.
   * `scrolls` changes whenever the reader scrolls. */
  view: () => ReadingView | null
  /** Settle a pending resize and report the reading area only when detached. */
  settleResize: () => ReadingView | null
  /** Absorbs a change above the reading line in the virtual spacer before paint. */
  moveView: (distance: number) => void
  /** Text that Find may have marked was rendered anew. */
  outputChanged: () => void
} | null>(null)

/** Cards rendered inside start open, for a view that was opened to read them. */
export const ThreadCardsStartOpenContext = createContext(false)

const DURATION_MS = 240

/** `expanded` is any value that changes with the card's contents after `prepare`. */
export function useThreadCardHeightTransition(expanded: boolean | string, clipMargin = 24): {
  ref: RefObject<HTMLDivElement>
  prepare: () => void
} {
  const ref = useRef<HTMLDivElement>(null)
  const startRef = useRef<number | null>(null)
  const cancelRef = useRef<(() => void) | null>(null)
  const releaseBeforeRef = useRef<(() => void) | null>(null)
  const releaseSlotRef = useRef<(() => void) | null>(null)
  const notifyChat = useContext(ThreadCardHeightContext)

  const prepare = useCallback(() => {
    const element = ref.current
    if (!element) return
    releaseSlotRef.current?.()
    releaseSlotRef.current = null
    startRef.current = element.getBoundingClientRect().height
    const slot = element.parentElement
    if (slot) {
      const oldMinHeight = slot.style.minHeight
      slot.style.minHeight = `${slot.getBoundingClientRect().height}px`
      releaseSlotRef.current = () => { slot.style.minHeight = oldMinHeight }
    }
    // Keep the existing card in flow while React changes its contents. The local
    // slot above then remains the same size while its natural target is measured.
    element.style.boxSizing = 'border-box'
    element.style.transition = 'none'
    element.style.height = `${startRef.current}px`
    releaseBeforeRef.current?.()
    releaseBeforeRef.current = notifyChat?.before() ?? null
  }, [notifyChat])

  useLayoutEffect(() => {
    const element = ref.current
    const start = startRef.current
    startRef.current = null
    if (!element || start === null) return
    const releaseBefore = releaseBeforeRef.current
    releaseBeforeRef.current = null
    const releaseSlot = releaseSlotRef.current
    releaseSlotRef.current = null

    // React has committed the new card contents, but the browser has not painted them.
    // Remove the prior target height before reading the new natural height (also handles reversal).
    const previousCancel = cancelRef.current
    previousCancel?.()
    // Clear any prior transition before measuring natural layout: changing an
    // animating pixel height straight to auto can otherwise report the old
    // interpolated height as the target during a rapid reversal.
    element.style.removeProperty('transition')
    element.style.removeProperty('height')
    const target = element.getBoundingClientRect().height
    cancelRef.current = null
    notifyChat?.begin(element, start, target)
    if (Math.abs(target - start) < 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      element.style.removeProperty('height')
      element.style.removeProperty('transition')
      element.style.removeProperty('box-sizing')
      releaseSlot?.()
      releaseBefore?.()
      return
    }
    let frame = 0
    let fallback = 0
    let finished = false
    let started = false
    const finish = () => {
      if (finished) return
      finished = true
      window.cancelAnimationFrame(frame)
      window.clearTimeout(fallback)
      element.removeEventListener('transitionend', onEnd)
      element.removeEventListener('transitioncancel', onEnd)
      element.style.removeProperty('height')
      element.style.removeProperty('transition')
      element.style.removeProperty('overflow')
      element.style.removeProperty('overflow-clip-margin')
      element.style.removeProperty('box-sizing')
      releaseBefore?.()
      cancelRef.current = null
    }
    const onEnd = (event: TransitionEvent) => {
      // A cancelled *previous* transition can dispatch after the new listener
      // is installed. It must not finish the new transition before it starts.
      if (started && event.target === element && event.propertyName === 'height') finish()
    }
    cancelRef.current = finish
    element.style.boxSizing = 'border-box'
    element.style.transition = 'none'
    element.style.height = `${start}px`
    // Thread cards have a disclosure gutter. A Conversation activity has no
    // gutter: even one extra line of paint can cover the following activity.
    element.style.overflow = 'clip'
    element.style.overflowClipMargin = `${clipMargin}px`
    void element.offsetHeight
    releaseSlot?.()
    element.addEventListener('transitionend', onEnd)
    element.addEventListener('transitioncancel', onEnd)
    frame = window.requestAnimationFrame(() => {
      element.style.transition = `height ${DURATION_MS}ms ease-in-out`
      element.style.height = `${target}px`
      started = true
    })
    fallback = window.setTimeout(finish, DURATION_MS + 120)
  }, [clipMargin, expanded, notifyChat])

  useLayoutEffect(() => () => {
    cancelRef.current?.()
    releaseSlotRef.current?.()
    releaseBeforeRef.current?.()
  }, [])

  return { ref, prepare }
}
