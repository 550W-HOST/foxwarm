import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { MENU_SURFACE_CLASS } from './ContextMenu'

const HEIGHT = 384, ROOM_ABOVE = 8

/**
 * The surface of the menus that open above the composer while its editor keeps the focus: slash
 * commands and @ mentions. It never grows past the visible part of its Chat, so it stays clear of
 * the header and, on a phone, of the on-screen keyboard below the composer.
 */
export default function ComposerMenu({ title, keys, children, ...rest }: { title: ReactNode; keys?: ReactNode; children: ReactNode } & { [data: `data-${string}`]: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(HEIGHT)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => {
      const root = element.closest('.foxwarm-chat-root')
      // The phone's header floats over the top of the Chat.
      const chat = root?.querySelector('[data-mobile-chat-header]')?.getBoundingClientRect().bottom ?? root?.getBoundingClientRect().top ?? 0
      const top = Math.max(chat, window.visualViewport?.offsetTop ?? 0)
      setHeight(Math.max(120, Math.min(HEIGHT, element.getBoundingClientRect().bottom - top - ROOM_ABOVE)))
    }
    measure()
    // The Chat's own height follows the on-screen keyboard, after the window's events.
    const observer = new ResizeObserver(measure)
    for (const box of [element.parentElement, element.closest('.foxwarm-chat-root')]) if (box) observer.observe(box)
    window.visualViewport?.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.visualViewport?.removeEventListener('resize', measure)
    }
  }, [])
  return (
    <div ref={ref} style={{ maxHeight: height }} className={`${MENU_SURFACE_CLASS} absolute inset-x-0 bottom-[calc(100%+0.5rem)] z-10 flex flex-col overflow-hidden`} {...rest}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-fw-border px-3 py-2 text-fw-small font-medium text-fw-text-muted">
        {title}
        {keys}
      </div>
      {children}
    </div>
  )
}
