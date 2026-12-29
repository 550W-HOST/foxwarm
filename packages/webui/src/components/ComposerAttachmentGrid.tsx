import { useEffect, useState } from 'react'
import { File, Image, Music, X } from 'lucide-react'
import type { ComposerAttachmentSegment } from '../composerDraft'
import { isSafeImagePreviewMime } from './ImagePreviewDialog'
import { useI18n } from '../i18n/react'
import { formatCount } from '../i18n/format'
import { isAudioMimeType } from '../audioInputSupport'

interface AttachmentTileProps {
  attachment: ComposerAttachmentSegment
  file?: File
  number: number
  disabled: boolean
  onOpen: () => void
  onRemove: () => void
}

function AttachmentTile({ attachment, file, number, disabled, onOpen, onRemove }: AttachmentTileProps) {
  const { t } = useI18n()
  const image = isSafeImagePreviewMime(attachment.mimeType)
  const [preview, setPreview] = useState<{ file: File; url: string }>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    setFailed(false)
    if (!file || !image) { setPreview(undefined); return }
    const url = URL.createObjectURL(file)
    setPreview({ file, url })
    return () => URL.revokeObjectURL(url)
  }, [file, image])
  const src = preview?.file === file ? preview?.url : undefined
  const audio = isAudioMimeType(attachment.mimeType)
  const Icon = image ? Image : audio ? Music : File
  return <div role="listitem" data-attachment-preview-ref={attachment.ref} data-attachment-audio={audio || undefined} className="composer-attachment-tile">
    <button type="button" disabled={disabled} onClick={onOpen}
      aria-label={file ? t('composer.attachment.preview', { number, name: attachment.name }) : t('composer.attachment.previewReattach', { number, name: attachment.name })}
      title={`${attachment.name} · ${attachment.mimeType} · ${formatCount(attachment.size)} B`}
      data-missing={file ? undefined : 'true'}
      className="composer-attachment-preview">
      {src && !failed ? <img src={src} alt="" onError={() => setFailed(true)} />
        : audio ? <span className="composer-attachment-audio"><Icon size={22} aria-hidden="true" /><span className="composer-attachment-kind">{t('composer.attachment.audio')}</span></span>
        : <Icon size={26} aria-hidden="true" className="text-fw-text-muted" />}
      <span aria-hidden="true" data-attachment-number className="composer-attachment-number">{number}</span>
      <span className="composer-attachment-filename">{attachment.name}</span>
      {!file && <span className="composer-attachment-missing">{t('composer.attachment.reattach')}</span>}
    </button>
    <button type="button" disabled={disabled} onClick={onRemove} aria-label={t('composer.attachment.removeNamed', { name: attachment.name })} data-tooltip
      className="composer-attachment-remove"><X size={14} aria-hidden="true" /></button>
  </div>
}

export default function ComposerAttachmentGrid({ attachments, resolveFile, disabled, onOpen, onRemove }: {
  attachments: readonly ComposerAttachmentSegment[]
  resolveFile: (ref: string) => File | undefined
  disabled: boolean
  onOpen: (ref: string) => void
  onRemove: (ref: string) => void
}) {
  const { t } = useI18n()
  if (!attachments.length) return null
  return <div role="list" aria-label={t('composer.attachment.list')} className="composer-attachment-grid">
    {attachments.map((attachment, index) => <AttachmentTile key={attachment.ref}
      attachment={attachment} file={resolveFile(attachment.ref)} number={index + 1} disabled={disabled}
      onOpen={() => onOpen(attachment.ref)} onRemove={() => onRemove(attachment.ref)} />)}
  </div>
}
