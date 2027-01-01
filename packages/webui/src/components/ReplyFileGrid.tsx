import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, File, FileAudio, FileVideo, Image as ImageIcon } from 'lucide-react'
import { buildAgentFileDownloadUrl, buildPathDownloadUrl, requestAgentFileDownloadUrl, requestPathDownloadUrl, triggerBrowserDownload } from './downloadShared'
import type { ReplyFile } from './replyFiles'
import ImagePreviewDialog, { isSafeImagePreviewMime } from './ImagePreviewDialog'
import FileViewerDialog, { fileMediaKind, formatFileSize } from './FileViewerDialog'
import { FileCaption } from './FileCaption'
import type { ImageGalleryEntry } from './imageGallery'
import { useI18n } from '../i18n/react'

/** Key of a delivered image in the Session's image gallery. */
export const replyFileGalleryKey = (file: ReplyFile) => `reply:${file.deliveryId}`

/** Unsigned authenticated preview URL and action-time signed download of a delivered file. */
function replyFileResource(file: ReplyFile) {
  const build = (preview: boolean) => file.location
    ? buildAgentFileDownloadUrl(file.location.agent, file.location.path, { fileName: file.fileName, preview })
    : buildPathDownloadUrl(file.downloadPath, { fileName: file.fileName, preview })
  const url = build(false)
  return {
    url,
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
    caption: file.caption,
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
  // Where the Agent has the file it sent; an Agent-store copy has no path to quote.
  const noteSource = useMemo(() => file.downloadPath ? { file: file.downloadPath, node: file.downloadNodeId ?? 'master' } : undefined, [file.downloadPath, file.downloadNodeId])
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
  const media = image ? null : fileMediaKind(file.fileName, file.mimeType)
  const Icon = image ? ImageIcon : media === 'video' ? FileVideo : media === 'audio' ? FileAudio : File
  const details = [type, formatFileSize(file.sizeBytes)].filter(Boolean).join(' · ')
  const { caption } = file
  const open = () => setPreview(true)
  const downloadButton = <button type="button" disabled={pending} className="reply-file-download reply-file-icon-button" aria-label={t('timeline.files.download', { name: file.fileName })} data-tooltip onClick={() => { void download() }}><Download size={15} /></button>
  return <div role="listitem" className="reply-file-tile" data-delivery-id={file.deliveryId} data-captioned={caption ? '' : undefined}>
    <button type="button" className="reply-file-main" title={file.fileName} aria-label={image ? t('timeline.files.preview', { name: file.fileName }) : t('timeline.files.view', { name: file.fileName })} onClick={open}>
      <span className="reply-file-thumbnail">{image && (file.sizeBytes === undefined || file.sizeBytes <= 8 * 1024 * 1024) && !previewFailed ? <img src={previewUrl} alt="" loading="lazy" onError={() => setPreviewFailed(true)} /> : <Icon size={28} className="text-fw-text-muted" />}</span>
      {!caption && <>
        <span className="block truncate px-2 pt-1 text-fw-small text-fw-text-strong">{file.fileName}</span>
        <span className="block truncate px-2 pb-1.5 pt-0.5 text-fw-caption text-fw-text-muted">{details}</span>
      </>}
    </button>
    {caption ? <div className="reply-file-text">
      <FileCaption text={caption} lines={4} inline />
      <div className="reply-file-details">
        {/* The thumbnail is the same button for the keyboard. */}
        <button type="button" tabIndex={-1} className="reply-file-name" title={file.fileName} onClick={open}>{file.fileName}</button>
        <span className="shrink-0">· {details}</span>
        {downloadButton}
      </div>
      {error && <div role="alert" className="pb-1 text-fw-small text-fw-warning">{error}</div>}
    </div> : <>
      {downloadButton}
      {error && <div role="alert" className="px-2 pb-2 text-fw-caption text-fw-warning">{error}</div>}
    </>}
    {preview && (image
      ? <ImagePreviewDialog title={file.fileName} caption={caption} mimeType={file.mimeType} src={previewUrl} galleryItem={replyFileGalleryKey(file)} downloadError={error} downloadPending={pending} onDownload={() => { void download() }} noteSource={noteSource} onClose={() => setPreview(false)} />
      : <FileViewerDialog title={file.fileName} caption={caption} content={{ kind: 'file', url: resource.url, size: file.sizeBytes, mimeType: file.mimeType, ...(media ? { previewUrl } : {}) }} downloadError={error} downloadPending={pending} onDownload={() => { void download() }} noteSource={noteSource} onClose={() => setPreview(false)} />)}
  </div>
}

export default function ReplyFileGrid({ files }: { files: readonly ReplyFile[] }) {
  const { t } = useI18n()
  if (!files.length) return null
  return <div role="list" aria-label={t('timeline.files.label')} data-reply-files className="reply-file-grid">{files.map(file => <ReplyFileTile key={file.deliveryId} file={file} />)}</div>
}
