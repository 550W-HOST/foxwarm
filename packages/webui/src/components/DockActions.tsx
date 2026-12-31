import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

/**
 * The buttons of a card in the question dock: an approval, a question or a request for windows. They
 * stay whole at the bottom of the card while the rest scrolls above them, and what is above fades into
 * them while more of it lies below. The dock's body ends in space of the same height as the negative
 * margin here, so the row covers it.
 */
export default function DockActions({ className = '', children }: { className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [covers, setCovers] = useState(false)
  useLayoutEffect(() => {
    const bar = ref.current, form = bar?.parentElement
    if (!bar || !form) return
    let frame = 0
    const measure = () => {
      frame = 0
      // The dock keeps room for the buttons (index.css), and a field scrolled into view stops above them.
      bar.closest<HTMLElement>('[data-question-dock]')?.style.setProperty('--dock-actions-height', `${bar.offsetHeight}px`)
      const above = bar.previousElementSibling
      setCovers(!!above && above.getBoundingClientRect().bottom > bar.getBoundingClientRect().top + 1)
    }
    const schedule = () => { frame ||= requestAnimationFrame(measure) }
    measure()
    const sizes = new ResizeObserver(schedule)
    sizes.observe(form)
    sizes.observe(bar)
    // Whichever ancestor scrolls: the dock's body, or the panel around it.
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    return () => { cancelAnimationFrame(frame); sizes.disconnect(); window.removeEventListener('scroll', schedule, true); window.removeEventListener('resize', schedule) }
  }, [])
  return (
    <div ref={ref} data-dock-actions data-more-above={covers || undefined}
      className={`sticky bottom-0 z-10 -mx-3 -mb-3 flex flex-wrap items-center gap-2 rounded-b-lg border-t bg-fw-surface px-3 py-2.5 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-[calc(100%+1px)] before:h-10 before:bg-gradient-to-t before:from-fw-surface before:to-transparent before:content-[''] ${covers ? 'border-fw-border-strong' : 'border-fw-border-muted before:hidden'} ${className}`}>
      {children}
    </div>
  )
}
