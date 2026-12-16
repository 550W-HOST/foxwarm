// Setup › Agent transfers › Import (when the server offers import): choosing a .fwagent file, the
// note while its parts are checked before the import exists, and the errors of starting one. The
// import itself shows as a job card (AgentTransferImportJob.tsx).
import { useEffect, useRef, useState } from 'react'
import { isWorking, transfersApi, type TransferJob } from '../agentTransfers'
import { describeImportError } from '../agentTransferImport'
import { startUpload, useUploadState } from '../agentTransferUpload'
import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n/core'
import { secondaryButtonClass } from './AgentTransferJob'

/** Whether this page is checking a newly chosen file, which holds the transfer slot until the import exists. */
export function useImportHashing() {
  const upload = useUploadState()
  return upload.phase === 'hashing' && !upload.jobId
}

/** A preview expires at a known time; read the job again then (the panel does this for a ready file). */
export function usePreviewExpiry(focus: TransferJob | null, showJob: (job: TransferJob) => void) {
  useEffect(() => {
    if (!focus?.expiresAt || isWorking(focus) || focus.state !== 'preview') return
    const delay = focus.expiresAt - Date.now() + 1000
    if (delay > 2 ** 31 - 1) return
    const timer = window.setTimeout(() => { void transfersApi.get(focus.id).then(showJob).catch(() => {}) }, Math.max(1000, delay))
    return () => window.clearTimeout(timer)
  }, [focus, showJob])
}

/** What holds the slot, for the hints beside Export and Choose file. */
export type OccupiedKind = 'ready' | 'working' | 'failed-upload'
export const OCCUPIED_HINTS: Record<OccupiedKind, PlainMessageKey> = {
  ready: 'agentTransfers.occupiedReady',
  working: 'agentTransfers.occupied',
  'failed-upload': 'agentTransferImport.occupiedFailed',
}

/** A failed import keeps its upload and the slot until it is retried, discarded or expires. */
export const failedUploadHolds = (job: TransferJob | null | undefined): OccupiedKind | null =>
  job?.operation === 'import' && job.state === 'failed' && !job.cleanupPending ? 'failed-upload' : null

type SectionProps = {
  className: string
  headingClass: string
  alertClass: string
  canStart: boolean
  /** Another transfer holds the slot, and what it is. */
  occupied: false | OccupiedKind
  admissions: boolean
  onJob: (job: TransferJob) => void
}

export default function AgentTransferImportSection({ className, headingClass, alertClass, canStart, occupied, admissions, onJob }: SectionProps) {
  const { t } = useI18n()
  const upload = useUploadState()
  const fileInput = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const hashingNew = upload.phase === 'hashing' && !upload.jobId
  const choose = (file: File) => {
    setError(null)
    void startUpload(file, onJob).catch(failure => setError(describeImportError(failure).message))
  }
  return <section className={className} data-transfer-import>
    <h2 className={headingClass}>{t('agentTransferImport.title')}</h2>
    <p className="mt-1 text-sm text-fw-text">{t('agentTransferImport.subtitle')}</p>
    <input ref={fileInput} type="file" accept=".fwagent" className="sr-only" tabIndex={-1} aria-hidden="true" data-transfer-import-file
      onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) choose(file) }} />
    <div className="mt-4 flex flex-wrap items-center gap-3">
      <button type="button" data-transfer-import-choose className={secondaryButtonClass} disabled={!canStart} onClick={() => fileInput.current?.click()}>{t('agentTransferImport.choose')}</button>
      {occupied && admissions && !hashingNew && <span className="text-xs text-fw-text-muted" data-transfer-occupied={occupied}>{t(OCCUPIED_HINTS[occupied])}</span>}
    </div>
    {hashingNew && <p role="status" data-transfer-preparing className="mt-3 text-sm text-fw-text">{t('agentTransferImport.upload.preparing', { name: upload.fileName || '', percent: upload.bytes ? Math.floor(upload.hashed / upload.bytes * 100) : 0 })}</p>}
    {!upload.jobId && upload.phase === 'stopped' && <p role="alert" className={`${alertClass} mt-3`}>{describeImportError(upload.error).message}</p>}
    {error && <p role="alert" className={`${alertClass} mt-3`}>{error}</p>}
  </section>
}
