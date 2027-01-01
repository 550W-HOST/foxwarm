import { Share } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { formatCount } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { closeFileShare, readFileShare, shareFile, subscribeFileShare, type FileShare } from '../iosApp'
import { onDialogCancel, useBackdropDismiss } from './backdropDismiss'
import { formatFileSize } from './FileViewerDialog'

/** A file that loads sooner goes to the share sheet without this dialog flashing by. */
const SHOW_AFTER_MS = 500

function Dialog({ share }: { share: FileShare }) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const backdrop = useBackdropDismiss(closeFileShare)
  useLayoutEffect(() => {
    const element = dialog.current!, opener = document.activeElement
    element.showModal()
    return () => { element.close(); if (opener instanceof HTMLElement && opener.isConnected && !opener.matches('input, textarea, [contenteditable]')) opener.focus({ preventScroll: true }) }
  }, [])
  const progress = share.phase === 'loading' && share.total ? Math.min(1, share.received / share.total) : undefined
  return createPortal(<dialog ref={dialog} aria-labelledby="file-share-title" data-file-share={share.phase} {...backdrop} onCancel={onDialogCancel(closeFileShare)}
    className="m-auto w-[min(360px,calc(100vw-32px))] rounded-fw-lg border border-fw-border bg-fw-surface-raised p-5 text-fw-text shadow-fw-float backdrop:bg-fw-overlay/70">
    <h2 id="file-share-title" className="break-words text-fw-title font-semibold text-fw-text-strong [overflow-wrap:anywhere]">{share.name}</h2>
    {share.phase === 'loading' ? <div role="status" className="mt-3">
      <p className="text-fw-ui text-fw-text-muted">{t('fileViewer.share.loading')} {progress !== undefined ? formatCount(progress, { style: 'percent', maximumFractionDigits: 0 }) : share.received ? formatFileSize(share.received) : ''}</p>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-fw-surface-sunken"><div className={`h-full rounded-full bg-fw-accent ${progress === undefined ? 'w-1/3 animate-pulse motion-reduce:animate-none' : ''}`} style={progress === undefined ? undefined : { width: `${progress * 100}%` }} /></div>
    </div> : share.phase === 'ready' ? <p className="mt-2 text-fw-ui text-fw-text-muted">{formatFileSize(share.file.size)}</p>
      : <p role="alert" className="mt-2 text-fw-ui text-fw-text">{t(share.reason === 'tooLarge' ? 'fileViewer.share.tooLarge' : share.reason === 'unsupported' ? 'fileViewer.share.unsupported' : 'timeline.files.downloadUnavailable')}</p>}
    <div className="mt-5 flex flex-wrap justify-end gap-2">
      <button type="button" className="fw-button min-h-11" onClick={closeFileShare}>{t(share.phase === 'failed' ? 'common.close' : 'common.cancel')}</button>
      {share.phase === 'ready' && <button type="button" autoFocus data-file-share-open className="fw-button fw-button-primary min-h-11" onClick={() => { void shareFile(share.file) }}><Share size={16} aria-hidden="true" />{t('fileViewer.share.open')}</button>}
    </div>
  </dialog>, document.body)
}

/** What the iOS app shows while it gets a file for the share sheet; nothing elsewhere. */
export default function FileShareDialog() {
  const share = useSyncExternalStore(subscribeFileShare, readFileShare, () => null)
  const loading = share?.phase === 'loading'
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!loading) { setSlow(false); return }
    const timer = window.setTimeout(() => setSlow(true), SHOW_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [loading])
  return share && (!loading || slow) ? <Dialog share={share} /> : null
}
