import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, MessageCircleQuestion } from 'lucide-react'
import { getQuestionSectionPlacement, nextQuestionHintAnnouncement, questionHintLabel, shouldShowQuestionHint, type QuestionSectionPlacement } from '../sessionQuestionHint'
import { useI18n } from '../i18n/react'

interface SessionListQuestionHintProps {
  /** The list's scroll container. */
  scroller: HTMLElement | null
  /** The rendered `Needs your answer` section, or null when the list does not show it. */
  section: HTMLElement | null
  /** Sessions in the section. */
  count: number
  currentSession?: string
}

function readPlacement(scroller: HTMLElement | null, section: HTMLElement | null): QuestionSectionPlacement {
  if (!scroller || !section) return 'none'
  // The mobile page header overlays the list and the list pads its content below it.
  const visibleTop = scroller.getBoundingClientRect().top + (parseFloat(getComputedStyle(scroller).paddingTop) || 0)
  return getQuestionSectionPlacement(section.getBoundingClientRect(), visibleTop)
}

/**
 * Floating hint at the top of the list's scroll area while the `Needs your answer` section is
 * scrolled out of view. It overlays the list, so showing it never moves rows; activating it scrolls
 * back to the top and moves focus to the section.
 */
export default function SessionListQuestionHint({ scroller, section, count, currentSession }: SessionListQuestionHintProps) {
  useI18n()
  const [placement, setPlacement] = useState<QuestionSectionPlacement>('none')
  const [announcement, setAnnouncement] = useState('')
  const baselineRef = useRef(0)
  const layer = useRef<HTMLDivElement>(null)
  const visible = shouldShowQuestionHint(count, placement)

  useLayoutEffect(() => {
    if (!scroller || !section) { setPlacement('none'); return }
    const hint = layer.current
    let current: HTMLElement | null = null
    const observer = new ResizeObserver(() => update())
    const measure = () => {
      setPlacement(readPlacement(scroller, section))
      if (!hint) return
      const selected = currentSession ? scroller.querySelector<HTMLElement>('[data-session-current]') : null
      if (selected !== current) {
        if (current) observer.unobserve(current)
        current = selected
        if (current) observer.observe(current)
      }
      if (!current) { hint.style.top = ''; return }
      const row = current.getBoundingClientRect()
      const top = scroller.getBoundingClientRect().top
      // The layer includes the phone header inset. Move it only until the current row clears it.
      const inset = parseFloat(getComputedStyle(hint).paddingTop) || 0
      const overlap = row.top < top + hint.offsetHeight && row.bottom > top + inset
      hint.style.top = overlap ? `${row.bottom - top - inset}px` : ''
    }
    measure()
    let frame = 0
    const update = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; measure() })
    }
    scroller.addEventListener('scroll', update, { passive: true })
    observer.observe(scroller)
    observer.observe(section)
    const rows = new MutationObserver(update)
    if (hint) {
      observer.observe(hint)
      rows.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-session-current'] })
    }
    return () => {
      scroller.removeEventListener('scroll', update)
      observer.disconnect()
      rows.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [scroller, section, visible, currentSession])

  // A changed count resizes the section; read the committed layout rather than a placement that
  // may predate it, so the announcement matches what the list now shows.
  useEffect(() => {
    const current = readPlacement(scroller, section)
    const next = nextQuestionHintAnnouncement(baselineRef.current, count, current)
    baselineRef.current = next.baseline
    if (next.announce) setAnnouncement(questionHintLabel(count))
    else if (!shouldShowQuestionHint(count, current)) setAnnouncement('')
  }, [count, placement, scroller, section])

  const showSection = () => {
    if (!scroller || !section) return
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    scroller.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
    // The hint disappears once the section is back; keep focus with what it pointed to.
    section.focus({ preventScroll: true })
  }

  return (
    <>
      <div role="status" className="sr-only" data-session-question-hint-status>{announcement}</div>
      {visible && (
        <div ref={layer} className="session-question-hint-layer pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center px-3 pt-1.5">
          <button
            type="button"
            onClick={showSection}
            data-session-question-hint={count}
            className="session-question-hint pointer-events-auto inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-fw-accent-border bg-fw-surface-raised px-3 text-xs font-medium text-fw-text-strong shadow-lg transition-colors hover:bg-fw-accent-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/50"
          >
            <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-fw-accent" aria-hidden="true" />
            <span className="min-w-0 truncate">{questionHintLabel(count)}</span>
            <ArrowUp className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  )
}
