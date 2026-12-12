import { memo, useContext, useState } from 'react'
import { Download, Music } from 'lucide-react'
import type { MessagePart } from './chatShared'
import { makeApiUrl } from '../config'
import { WebUiImageSessionContext } from './ImageParts'
import { requestImageDownloadUrl, triggerBrowserDownload } from './downloadShared'
import { useI18n } from '../i18n/react'
import { formatAudioDuration } from '../audioInputSupport'

export const isAudioPart = (part: MessagePart) => !!part.audioRef

// Only containers the server serves inline as audio reach the player.
const PLAYABLE = /^audio\/(?:wav|mpeg|mp4|webm|ogg)$/

/** The authenticated route of an audio part, scoped like images under a scoped WebUI identity. */
export function audioPartSource(part: MessagePart, webUiSessionId: string | null): string | null {
  const reference = part.audioRef
  if (!reference?.apiPath) return null
  const url = makeApiUrl(reference.apiPath)
  if (webUiSessionId && reference.blobId) {
    url.pathname = makeApiUrl(`/sessions/${encodeURIComponent(webUiSessionId)}/blobs/${encodeURIComponent(reference.blobId)}`).pathname
  }
  return url.toString()
}

const fileName = (part: MessagePart, fallback: string) => {
  const name = part.audioMeta?.name?.trim()
  if (name) return name
  const extension = part.audioRef?.blobId?.split('.').pop()
  return extension ? `${fallback}.${extension}` : fallback
}

export function AudioCard({ part, number, name: shownName }: { part: MessagePart; number?: number; name?: string }) {
  const { t } = useI18n()
  const webUiSessionId = useContext(WebUiImageSessionContext)
  const [downloadPending, setDownloadPending] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const reference = part.audioRef
  const src = audioPartSource(part, webUiSessionId)
  const name = shownName || fileName(part, t('timeline.audio.fallbackName'))
  const duration = typeof reference?.durationMs === 'number' ? formatAudioDuration(reference.durationMs) : ''
  const playable = !!src && PLAYABLE.test(reference?.mimeType || '')
  const download = async () => {
    if (!src || downloadPending) return
    setDownloadPending(true); setDownloadError('')
    try { triggerBrowserDownload(await requestImageDownloadUrl(src, name), name) }
    catch (err) { setDownloadError(err instanceof Error ? err.message : t('timeline.files.downloadUnavailable')) }
    finally { setDownloadPending(false) }
  }
  return (
    <div data-audio-card={reference?.blobId || ''} role="group" aria-label={t('timeline.audio.label', { name })} className="foxwarm-audio-card">
      <div className="foxwarm-audio-card-header">
        <Music aria-hidden="true" size={14} className="shrink-0 text-fw-text-muted" />
        {number !== undefined && <span className="foxwarm-audio-card-number" aria-hidden="true">{number}</span>}
        <span className="foxwarm-audio-card-name" title={name}>{name}</span>
        {duration && <span className="foxwarm-audio-card-duration">{duration}</span>}
        {src && (
          <button type="button" className="foxwarm-audio-card-download" disabled={downloadPending} onClick={() => { void download() }} title={t('timeline.audio.download')} aria-label={t('timeline.audio.download')}>
            <Download aria-hidden="true" size={13} />
          </button>
        )}
      </div>
      {playable
        ? <audio controls preload="none" src={src!} className="foxwarm-audio-card-player" />
        : <div className="text-xs text-fw-text-muted">{t('timeline.audio.unavailable')}</div>}
      {reference?.omitted && <div data-audio-omitted className="text-xs text-fw-text-muted">{t('timeline.audio.omitted')}</div>}
      {downloadError && <div role="alert" className="text-xs text-fw-warning">{downloadError}</div>}
    </div>
  )
}

const AudioParts = memo(function AudioParts({ parts, keyPrefix, numbers }: { parts: MessagePart[]; keyPrefix: string; numbers?: Map<MessagePart, number> }) {
  if (parts.length === 0) return null
  return (
    <div className="foxwarm-audio-card-list">
      {parts.map((part, index) => (
        <AudioCard key={`${keyPrefix}-${index}-${part.audioRef?.blobId || ''}`} part={part} number={numbers?.get(part)} />
      ))}
    </div>
  )
})

export default AudioParts
