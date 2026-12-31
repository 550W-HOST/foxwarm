import { createContext, memo, useContext, useState } from 'react'
import { flushSync } from 'react-dom'
import { ImageOff } from 'lucide-react'
import type { MessagePart } from './chatShared'
import { fillsBox, imageBox, noteThumbnail, thumbnailUrl, UNAVAILABLE_WIDTH, useTurnedImages, type ImageSize } from './imageThumbnail'
import { ImageGalleryContext, type ImageGalleryOpened } from './imageGallery'
import { makeApiUrl } from '../config'
import ImagePreviewDialog, { isSafeImagePreviewMime } from './ImagePreviewDialog'
import { requestImageDownloadUrl, triggerBrowserDownload } from './downloadShared'
import { useI18n } from '../i18n/react'

export const WebUiImageSessionContext = createContext<string | null>(null)

export const isImagePart = (part: MessagePart) => !!(part.inlineData || part.inlineDataRef || part.inlineDataUnavailable)

export const imagePartMimeType = (part: MessagePart): string => part.inlineDataRef?.mimeType
  || part.inlineData?.mimeType
  || part.inlineDataUnavailable?.mimeType
  || part.inlineDataUnavailable?.mime_type
  || 'application/octet-stream'

/** The displayed URL of an image part: a scoped blob URL under a scoped WebUI identity, or inline data. */
export function imagePartSource(part: MessagePart, webUiSessionId: string | null): string | null {
  const imageUrl = part.inlineDataRef?.apiPath ? makeApiUrl(part.inlineDataRef.apiPath) : null
  if (imageUrl && webUiSessionId && part.inlineDataRef?.blobId) {
    imageUrl.pathname = makeApiUrl(`/sessions/${encodeURIComponent(webUiSessionId)}/blobs/${encodeURIComponent(part.inlineDataRef.blobId)}`).pathname
  }
  return imageUrl?.toString() || part.inlineData?.url || (part.inlineData ? `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` : null)
}

/** What the viewer needs to show an image: the original, and the thumbnail that stands in while it loads. */
export const imagePreviewProps = (part: MessagePart, src: string) => {
  const thumbnail = thumbnailUrl(part, src)
  return { src, mimeType: imagePartMimeType(part), ...(thumbnail === src ? {} : { thumbnail, width: part.inlineDataRef?.width, height: part.inlineDataRef?.height }) }
}

/**
 * Opens the full-screen viewer on an image. The timeline's gallery shows the viewer, so that it
 * stays when new images, a narrower row or an opened card replace the thumbnail that was pressed.
 * An image outside a gallery brings its own viewer, which the caller renders.
 */
export function useImageViewer() {
  const gallery = useContext(ImageGalleryContext)
  const session = useContext(WebUiImageSessionContext)
  const [own, setOwn] = useState<ImageGalleryOpened['image'] | null>(null)
  const open = (part: MessagePart, title: string) => {
    const src = imagePartSource(part, session)
    if (!src) return
    const image = { title, ...imagePreviewProps(part, src) }
    const key = gallery?.keyOf(part)
    if (gallery && key !== undefined) gallery.open({ key, image })
    else setOwn(image)
  }
  return { open, viewer: own && <ImagePreviewDialog {...own} onClose={() => setOwn(null)} /> }
}

/** The tile of the timeline's attachment grid, for `fill`. */
const FILL_BOX: ImageSize = { width: 96, height: 96 }

/** Fills the box of an image that can't be shown. */
export function ImageUnavailable() {
  const { t } = useI18n()
  return <span aria-hidden="true" className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 font-sans text-fw-caption text-fw-text-muted"><ImageOff size={16} />{t('common.unavailable')}</span>
}

/**
 * An image of the Chat: its thumbnail in a box that is known before it loads. The original loads
 * only in the viewer, or for the browser's own menu: from the press that opens it, the picture is the
 * original, in the same place, so that Copy and Save don't take a small or cut one. `fill` takes the
 * size of the parent, `box` a given size.
 */
export function ImageItem({ part, label, title = label, fill = false, box }: { part: MessagePart; label: string; title?: string; fill?: boolean; box?: ImageSize }) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const [original, setOriginal] = useState(false)
  const { open, viewer } = useImageViewer()
  useTurnedImages()
  const [downloadPending, setDownloadPending] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const webUiSessionId = useContext(WebUiImageSessionContext)
  const mimeType = imagePartMimeType(part)
  const src = imagePartSource(part, webUiSessionId)

  if (!src) {
    return <div className="text-xs text-fw-text-muted">{t('timeline.files.imageUnavailable')}</div>
  }
  if (!isSafeImagePreviewMime(mimeType)) {
    const download = async () => {
      if (downloadPending) return
      setDownloadPending(true); setDownloadError('')
      try { triggerBrowserDownload(await requestImageDownloadUrl(src, label), label) }
      catch (err) { setDownloadError(err instanceof Error ? err.message : t('timeline.files.downloadUnavailable')) }
      finally { setDownloadPending(false) }
    }
    return (
      <span>
        <button type="button" className="text-xs text-fw-accent dark:text-fw-accent underline" disabled={downloadPending} onClick={() => { void download() }}>
          {t('timeline.files.downloadImage')}
        </button>
        {downloadError && <span role="alert" className="ml-2 text-xs text-fw-warning">{downloadError}</span>}
      </span>
    )
  }

  const size = fill ? undefined : box ?? imageBox(part)
  const cut = fillsBox(part, size ?? FILL_BOX)
  const frame = fill ? 'h-full w-full' : `shrink-0 rounded-fw-md border ${failed ? 'border-dashed border-fw-border-strong' : 'border-fw-border bg-fw-neutral-surface'}`
  const { thumbnail = src } = imagePreviewProps(part, src)
  // Before the browser looks at what is under the pointer.
  const showOriginal = () => { if (thumbnail !== src && !original) flushSync(() => setOriginal(true)) }
  return (
    <>
      <button
        type="button"
        data-image-failed={failed || undefined}
        className={`foxwarm-image-item relative block max-w-full overflow-hidden cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fw-focus-ring ${frame}`}
        style={failed && size ? { width: Math.min(size.width, UNAVAILABLE_WIDTH), height: size.height } : size}
        aria-label={failed ? `${label}: ${t('timeline.files.imageUnavailable')}` : t('timeline.files.open', { name: label })}
        onClick={event => { event.stopPropagation(); open(part, title) }}
        onPointerDown={event => { if (event.pointerType === 'mouse' && (event.button === 2 || event.button === 0 && event.ctrlKey)) showOriginal() }}
        onContextMenu={showOriginal}
      >
        {failed ? <ImageUnavailable /> : <img
          loading={original ? 'eager' : 'lazy'}
          decoding={original ? 'sync' : 'async'}
          src={original ? src : thumbnail}
          alt={label}
          draggable={false}
          onLoad={event => { if (!original) noteThumbnail(part, event.currentTarget) }}
          onError={() => { if (original) setOriginal(false); else setFailed(true) }}
          className={`h-full w-full ${cut ? 'object-cover object-left-top' : 'object-scale-down'}`}
        />}
        <div className="foxwarm-image-hover-overlay absolute inset-0 bg-fw-overlay/0 transition pointer-events-none" />
      </button>
      {viewer}
    </>
  )
}

const ImageParts = memo(function ImageParts({ imageParts, keyPrefix }: { imageParts: MessagePart[]; keyPrefix: string }) {
  const { t } = useI18n()
  if (imageParts.length === 0) return null

  return (
    <div className="flex flex-wrap gap-2 mt-2">
      {imageParts.map((part, idx) => {
        return (
          // A result may return the same content-addressed blob more than once.
          <ImageItem key={`${keyPrefix}-${idx}-${part.inlineDataRef?.blobId || ''}`} part={part} label={t('timeline.attachments.image', { number: idx + 1 })} />
        )
      })}
    </div>
  )
})

export default ImageParts
