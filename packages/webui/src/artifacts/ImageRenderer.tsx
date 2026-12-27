import { useMemo, useState } from 'react'
import type { StoredArtifact } from '../../../shared/src/artifacts/types'
import { validateImageDocument } from '../../../shared/src/artifacts/image'
import ImagePreviewDialog from '../components/ImagePreviewDialog'
import { useI18n } from '../i18n/react'
import { artifactResourceUrl, downloadImageArtifact } from './downloads'
export default function ImageRenderer({ artifact }: { artifact: StoredArtifact }) {
  const { t } = useI18n()
  const doc = useMemo(() => validateImageDocument(artifact.document), [artifact.document])
  const [open, setOpen] = useState(false), [failed, setFailed] = useState(false), [downloadFailed, setDownloadFailed] = useState(false), [pending, setPending] = useState(false)
  const src = artifactResourceUrl(artifact.receipt, 'image')
  const download = async () => {
    setDownloadFailed(false); setPending(true)
    try { await downloadImageArtifact(artifact) } catch { setDownloadFailed(true) } finally { setPending(false) }
  }
  return <div className="artifact-image">
    {failed ? <p role="alert">{t('timeline.files.imageUnavailable')}</p> : <button className="artifact-image-preview" onClick={() => setOpen(true)} aria-label={t('timeline.files.preview', { name: doc.title })}><img src={src} alt={doc.alt || doc.title} width={doc.width} height={doc.height} onError={() => setFailed(true)} /></button>}
    {open && <ImagePreviewDialog title={doc.title} mimeType={doc.mimeType} src={src} onClose={() => setOpen(false)} onDownload={() => { void download() }} downloadPending={pending} downloadError={downloadFailed ? t('timeline.artifact.imageDownloadFailed') : ''} />}
  </div>
}
