import { createContext, memo, useContext, useState } from 'react'
import type { MessagePart } from './chatShared'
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

export function ImageItem({ part, label, imageClassName = 'max-w-[300px] max-h-[200px]' }: { part: MessagePart; label: string; imageClassName?: string }) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const [preview, setPreview] = useState(false)
  const [downloadPending, setDownloadPending] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const webUiSessionId = useContext(WebUiImageSessionContext)
  const mimeType = imagePartMimeType(part)
  const src = imagePartSource(part, webUiSessionId)

  if (!src || failed) {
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

  return (
    <>
      <button
        type="button"
        className="foxwarm-image-item relative cursor-pointer text-left"
        aria-label={t('timeline.files.open', { name: label })}
        onClick={() => setPreview(true)}
      >
        <img
          src={src}
          alt={label}
          loading="lazy"
          onError={() => setFailed(true)}
          className={`${imageClassName} rounded-lg border border-fw-border-strong hover:opacity-90 transition`}
        />
        <div className="foxwarm-image-hover-overlay absolute inset-0 bg-fw-overlay/0 transition rounded-lg pointer-events-none" />
      </button>
      {preview && <ImagePreviewDialog src={src} mimeType={mimeType} title={label} galleryItem={part} onClose={() => setPreview(false)} />}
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
