import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useI18n } from '../i18n/react'

// Rotating playful captions, as catalog keys (status.fox.*).

export const FOX_THINKING_PHRASES = [
  'status.fox.thinking1',
  'status.fox.thinking2',
  'status.fox.thinking3',
  'status.fox.thinking4',
  'status.fox.thinking5',
  'status.fox.thinking6',
  'status.fox.thinking7',
  'status.fox.thinking8',
  'status.fox.thinking9',
  'status.fox.thinking10',
  'status.fox.thinking11',
  'status.fox.thinking12',
  'status.fox.thinking13',
  'status.fox.thinking14',
  'status.fox.thinking15',
  'status.fox.thinking16',
  'status.fox.thinking17',
  'status.fox.thinking18',
  'status.fox.thinking19',
  'status.fox.thinking20',
  'status.fox.thinking21',
  'status.fox.thinking22',
  'status.fox.thinking23',
  'status.fox.thinking24',
  'status.fox.thinking25',
  'status.fox.thinking26',
  'status.fox.thinking27',
  'status.fox.thinking28',
  'status.fox.thinking29',
  'status.fox.thinking30',
  'status.fox.thinking31',
  'status.fox.thinking32',
] as const

export const FOX_EXEC_PHRASES = [
  'status.fox.exec1',
  'status.fox.exec2',
  'status.fox.exec3',
  'status.fox.exec4',
  'status.fox.exec5',
  'status.fox.exec6',
  'status.fox.exec7',
  'status.fox.exec8',
  'status.fox.exec9',
  'status.fox.exec10',
  'status.fox.exec11',
  'status.fox.exec12',
  'status.fox.exec13',
  'status.fox.exec14',
  'status.fox.exec15',
  'status.fox.exec16',
  'status.fox.exec17',
  'status.fox.exec18',
  'status.fox.exec19',
  'status.fox.exec20',
  'status.fox.exec21',
  'status.fox.exec22',
  'status.fox.exec23',
  'status.fox.exec24',
] as const

const WIPE_MS = 450

/** Decorative thinking copy; the accessible status stays stable during rotation. */
export default function FoxThinkingText({ label, mode = 'thinking', title }: { label?: string; mode?: 'thinking' | 'exec'; title?: string }) {
  const { t } = useI18n()
  const phrases = (mode === 'exec' ? FOX_EXEC_PHRASES : FOX_THINKING_PHRASES).map(key => t(key))
  return <RotatingFoxCopy key={mode} mode={mode} label={label ?? t('status.thinking')} title={title} phrases={phrases} />
}

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

function RotatingFoxCopy({ label, mode, phrases, title }: { label: string; mode: 'thinking' | 'exec'; phrases: readonly string[]; title?: string }) {
  const measureRef = useRef<HTMLSpanElement>(null)
  const [width, setWidth] = useState<number>()
  const [frame, setFrame] = useState(() => ({
    current: Math.floor(Math.random() * phrases.length),
    previous: null as number | null,
    generation: 0,
  }))

  useBrowserLayoutEffect(() => {
    const element = measureRef.current
    if (!element) return
    const measure = () => setWidth(Math.ceil(element.getBoundingClientRect().width))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [frame.current])

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setFrame(previous => ({
        current: (previous.current + 1 + Math.floor(Math.random() * (phrases.length - 1))) % phrases.length,
        previous: previous.current,
        generation: previous.generation + 1,
      }))
    }, 5000 + Math.random() * 2000)
    return () => window.clearTimeout(timeout)
  }, [frame.current])

  useEffect(() => {
    if (frame.previous === null) return
    const timeout = window.setTimeout(() => setFrame(previous => ({ ...previous, previous: null })), WIPE_MS)
    return () => window.clearTimeout(timeout)
  }, [frame.generation, frame.previous])

  return (
    <span className="fw-fox-thinking-copy" data-fox-thinking-copy data-fox-copy-mode={mode} data-thinking-transition={frame.generation > 0 || undefined} style={{ '--fw-fox-copy-width': width === undefined ? undefined : `${width}px` } as CSSProperties}>
      <span className="sr-only">{label}</span>
      <span ref={measureRef} className="fw-fox-thinking-measure" aria-hidden="true">{phrases[frame.current]}</span>
      <span className="fw-fox-thinking-phrases" aria-hidden="true" title={title || phrases[frame.current]} style={{ '--fw-fox-copy-duration': `${WIPE_MS}ms` } as CSSProperties}>
        {frame.previous !== null && <span key={frame.generation - 1} data-thinking-phrase="outgoing">{phrases[frame.previous]}</span>}
        <span key={frame.generation} data-thinking-phrase={frame.generation ? 'incoming' : 'initial'}>{phrases[frame.current]}</span>
      </span>
    </span>
  )
}
