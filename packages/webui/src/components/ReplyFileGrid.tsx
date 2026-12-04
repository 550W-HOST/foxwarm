import { useEffect, useRef, useState } from 'react'
import { Download, File, Image as ImageIcon } from 'lucide-react'
import { buildAgentFileDownloadUrl, buildPathDownloadUrl, requestAgentFileDownloadUrl, requestPathDownloadUrl, triggerBrowserDownload } from './downloadShared'
import type { ReplyFile } from './replyFiles'
import ImagePreviewDialog, { isSafeImagePreviewMime } from './ImagePreviewDialog'
import type { ImageGalleryEntry } from './imageGallery'
import { useI18n } from '../i18n/react'
import { formatCount } from '../i18n/format'

const sizeLabel = (size?: number) => size === undefined ? '' : size < 1024 ? `${formatCount(size)} B` : size < 1024 * 1024 ? `${formatCount(Math.round(size / 1024))} KB` : `${formatCount(size / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`

/** Key of a delivered image in the Session's image gallery. */
export const replyFileGalleryKey = (file: ReplyFile) => `reply:${file.deliveryId}`

/** Unsigned authenticated preview URL and action-time signed download of a delivered file. */
function replyFileResource(file: ReplyFile) {
  const build = (preview: boolean) => file.location
    ? buildAgentFileDownloadUrl(file.location.agent, file.location.path, { fileName: file.fileName, preview })
    : buildPathDownloadUrl(file.downloadPath, { fileName: file.fileName, preview })
  const url = build(false)
  return {
    previewUrl: build(true),
    sign: (signal?: AbortSignal) => file.location ? requestAgentFileDownloadUrl(url, signal) : requestPathDownloadUrl(url, signal),
  }
}

/** A delivered image as a gallery entry: its preview URL and its own signed download. */
export function replyFileGalleryEntry(file: ReplyFile): ImageGalleryEntry | null {
  if (!isSafeImagePreviewMime(file.mimeType)) return null
  const resource = replyFileResource(file)
  return {
    key: replyFileGalleryKey(file),
    src: resource.previewUrl,
    mimeType: file.mimeType,
    title: file.fileName,
    download: async signal => {
      const signedUrl = await resource.sign(signal)
      if (!signal.aborted) triggerBrowserDownload(signedUrl, file.fileName)
    },
  }
}

function ReplyFileTile({ file }: { file: ReplyFile }) {
  const { t } = useI18n()
  const [preview, setPreview] = useState(false)
  const [previewFailed, setPreviewFailed] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const mounted = useRef(true)
  const request = useRef<AbortController | null>(null)
  const image = isSafeImagePreviewMime(file.mimeType)
  const resource = replyFileResource(file)
  const previewUrl = resource.previewUrl
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort() } }, [])
  const download = async () => {
    if (request.current) return
    const controller = new AbortController(); request.current = controller
    setPending(true); setError('')
    try {
      const signedUrl = await resource.sign(controller.signal)
      if (mounted.current && !controller.signal.aborted) triggerBrowserDownload(signedUrl, file.fileName)
    } catch (err) {
      if (mounted.current && !controller.signal.aborted) setError(err instanceof Error && err.message === t('timeline.files.fileUnavailable') ? err.message : t('timeline.files.downloadUnavailable'))
    } finally {
      if (request.current === controller) request.current = null
      if (mounted.current && !controller.signal.aborted) setPending(false)
    }
  }
  const type = file.fileName.split('.').length > 1 ? file.fileName.split('.').at(-1)!.slice(0, 8).toUpperCase() : t('timeline.files.file')
  const Icon = image ? ImageIcon : File
  return <div role="listitem" className="reply-file-tile" data-delivery-id={file.deliveryId}>
    <button type="button" className="reply-file-main" disabled={!image && pending} title={file.fileName} aria-label={image ? t('timeline.files.preview', { name: file.fileName }) : t('timeline.files.download', { name: file.fileName })} onClick={() => { if (image) setPreview(true); else void download() }}>
      <span className="reply-file-thumbnail">{image && (file.sizeBytes === undefined || file.sizeBytes <= 8 * 1024 * 1024) && !previewFailed ? <img src={previewUrl} alt="" loading="lazy" onError={() => setPreviewFailed(true)} /> : <Icon size={28} className="text-fw-text-muted" />}</span>
      <span className="block truncate px-2 pt-1 text-xs text-fw-text-strong">{file.fileName}</span>
      <span className="block truncate px-2 pb-1.5 pt-0.5 text-[11px] text-fw-text-muted">{[type, sizeLabel(file.sizeBytes)].filter(Boolean).join(' · ')}</span>
    </button>
    {image ? <button type="button" disabled={pending} className="reply-file-download reply-file-icon-button" aria-label={t('timeline.files.download', { name: file.fileName })} onClick={() => { void download() }}><Download size={15} /></button> : <Download size={14} className="pointer-events-none absolute right-2 top-2 text-fw-text-muted" aria-hidden="true" />}
    {error && <div role="alert" className="px-2 pb-2 text-[11px] text-fw-warning">{error}</div>}
    {preview && <ImagePreviewDialog title={file.fileName} mimeType={file.mimeType} src={previewUrl} galleryItem={replyFileGalleryKey(file)} downloadError={error} downloadPending={pending} onDownload={() => { void download() }} onClose={() => setPreview(false)} />}
  </div>
}

export default function ReplyFileGrid({ files }: { files: readonly ReplyFile[] }) {
  const { t } = useI18n()
  if (!files.length) return null
  return <div role="list" aria-label={t('timeline.files.label')} data-reply-files className="reply-file-grid">{files.map(file => <ReplyFileTile key={file.deliveryId} file={file} />)}</div>
}
