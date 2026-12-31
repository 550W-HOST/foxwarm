import { memo, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { MessagePart } from './chatShared'
import { ImageItem, ImageUnavailable, imagePartMimeType, imagePartSource, imagePreviewProps, WebUiImageSessionContext } from './ImageParts'
import ImagePreviewDialog, { isSafeImagePreviewMime } from './ImagePreviewDialog'
import { STRIP_GAP, stripFit, stripTileWidth, UNAVAILABLE_WIDTH } from './imageThumbnail'
import { useI18n } from '../i18n/react'

export type StripImage = { part: MessagePart; title: string }

const HEIGHT = 96
/** A single call's card: a run of screenshots stays short, and every card looks the same live and reloaded. */
const CARD_HEIGHT = 64
/** On a phone, so that a row holds three ordinary screenshots. */
const NARROW_HEIGHT = 52
const NARROW_WIDTH = 480
const MORE_WIDTH = 44

/** Only formats the browser shows inline have a picture; the rest keep the count in the card's header. */
export const hasStripImage = (parts: readonly MessagePart[]) => parts.some(part => (
  !!(part.inlineDataRef || part.inlineData) && isSafeImagePreviewMime(imagePartMimeType(part))
))

// The last measured width, so that most rows are right in their first render.
let lastWidth = 640

/**
 * One row of thumbnails: the images that fit and "+N" for the rest. Its height is fixed, so
 * neither loading, a failure nor another image moves the timeline.
 */
const ImageStrip = memo(function ImageStrip({ images, compact = false, className = '' }: { images: readonly StripImage[]; compact?: boolean; className?: string }) {
  const { t } = useI18n()
  const root = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(lastWidth)
  const [opened, setOpened] = useState<StripImage | null>(null)
  const session = useContext(WebUiImageSessionContext)
  useLayoutEffect(() => {
    const element = root.current!
    // A hidden tab has no width; keep what it had.
    const measure = () => { if (element.clientWidth) setWidth(lastWidth = element.clientWidth) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const height = width < NARROW_WIDTH ? NARROW_HEIGHT : compact ? CARD_HEIGHT : HEIGHT
  const widths = images.map(image => hasStripImage([image.part]) ? stripTileWidth(image.part, height) : UNAVAILABLE_WIDTH)
  const shown = stripFit(widths, width, MORE_WIDTH)
  const hidden = images.length - shown
  const firstHidden = images.slice(shown).find(image => hasStripImage([image.part]))
  const openedSource = opened && imagePartSource(opened.part, session)
  return <div ref={root} role="group" aria-label={t('tools.images', { count: images.length })} data-image-strip={images.length} data-image-strip-compact={compact || undefined}
    data-search-exclude className={`flex min-w-0 max-w-full overflow-hidden ${className}`} style={{ height, gap: STRIP_GAP }}>
    {images.slice(0, shown).map(({ part, title }, index) => {
      const label = t('timeline.attachments.image', { number: index + 1 })
      return hasStripImage([part])
        ? <ImageItem key={`${index}-${part.inlineDataRef?.blobId || ''}`} part={part} label={label} title={title} box={{ width: widths[index], height }} />
        : <span key={index} role="img" aria-label={`${label}: ${t('timeline.files.imageUnavailable')}`} className="flex shrink-0 rounded-fw-md border border-dashed border-fw-border-strong" style={{ width: UNAVAILABLE_WIDTH, height }}><ImageUnavailable /></span>
    })}
    {hidden > 0 && <button type="button" data-image-strip-more={hidden} disabled={!firstHidden} aria-label={t('timeline.images.more', { count: hidden })} data-tooltip
      className="flex shrink-0 items-center justify-center rounded-fw-md border border-fw-border bg-fw-neutral-surface font-sans text-fw-control font-medium tabular-nums text-fw-text-muted transition-colors duration-fw enabled:hover:border-fw-border-strong enabled:hover:text-fw-text-strong focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fw-focus-ring"
      style={{ width: MORE_WIDTH, height }} onClick={event => { event.stopPropagation(); setOpened(firstHidden!) }}>+{hidden}</button>}
    {opened && openedSource && <ImagePreviewDialog {...imagePreviewProps(opened.part, openedSource)} title={opened.title} galleryItem={opened.part} onClose={() => setOpened(null)} />}
  </div>
})

export default ImageStrip
