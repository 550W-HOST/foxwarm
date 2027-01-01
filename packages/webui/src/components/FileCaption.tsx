import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { useThreadCardHeightTransition } from './useThreadCardHeightTransition'

/**
 * The caption a file was sent with: plain text with its line breaks, `lines` high until expanded.
 * With only two lines, a blank one is left out until then. In the timeline (`inline`) it opens like
 * the other cards there, which keeps the reader's place.
 */
export function FileCaption({ text, lines, inline }: { text: string; lines: number; inline?: boolean }) {
  const { t } = useI18n()
  const box = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  const { ref, prepare } = useThreadCardHeightTransition(expanded, 0)
  useLayoutEffect(() => {
    const element = box.current!
    if (expanded) return
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text, expanded, lines])
  return <div ref={ref} className="file-caption" data-file-caption data-expanded={expanded || undefined}>
    <p ref={box} className="file-caption-text" tabIndex={expanded ? 0 : undefined} style={expanded ? undefined : { WebkitLineClamp: lines }}>{expanded || lines > 2 ? text : text.replace(/\n\s*\n/g, '\n')}</p>
    {(overflow || expanded) && <button type="button" className="file-caption-more" aria-expanded={expanded} onClick={() => { if (inline) prepare(); setExpanded(value => !value) }}>
      {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}{t(expanded ? 'timeline.files.captionLess' : 'timeline.files.captionMore')}
    </button>}
  </div>
}

/** The caption under a viewer's title: two lines, or as much as leaves the file most of the screen. */
export function ViewerCaption({ text }: { text: string }) {
  return <div className="viewer-caption"><FileCaption text={text} lines={2} /></div>
}
