// One import in Setup › Agent transfers: the upload and how to continue it, the preview, progress
// while it is prepared and applied, and the receipt. It shares the export card's pieces
// (AgentTransferJob.tsx). Contract: units/agent-transfer.md and units/agent-transfer-import.md.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { formatBytes, isWorking, transfersApi, type TransferDetail, type TransferJob } from '../agentTransfers'
import { describeImportError, describeImportFailure, omittedSecrets, PART_SIZE } from '../agentTransferImport'
import { canContinue, continueUpload, resumeUpload, stopUpload, uploadHint, uploadState, useUploadState } from '../agentTransferUpload'
import { useI18n } from '../i18n/react'
import { useConfirm } from './ConfirmDialog'
import { formatCount, formatEventTime } from '../i18n/format'
import AgentTransferReport, { type ReportExtension } from './AgentTransferReport'
import AgentTransferPreview from './AgentTransferPreview'
import { ProgressBar, ServerProgress, SessionIdList, StatePill, primaryButtonClass, secondaryButtonClass, type JobCardProps } from './AgentTransferJob'

/** Seconds until a time, refreshed every second while the time is in the future. */
function useCountdown(until: number | null) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!until) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [until])
  return until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0
}

function FileButton({ onFile, disabled, label }: { onFile: (file: File) => void; disabled?: boolean; label: string }) {
  const input = useRef<HTMLInputElement>(null)
  return <>
    <input ref={input} type="file" accept=".fwagent" className="sr-only" tabIndex={-1} aria-hidden="true" data-transfer-file-again
      onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) onFile(file) }} />
    <button type="button" disabled={disabled} className={secondaryButtonClass} onClick={() => input.current?.click()}>{label}</button>
  </>
}

/** Whether this page is hashing or sending the parts of `job` right now. */
const uploadingHere = (upload: ReturnType<typeof useUploadState>, job: TransferJob) =>
  upload.jobId === job.id && (upload.phase === 'hashing' || upload.phase === 'uploading' || upload.phase === 'sealing')

/** The upload of an import that is still receiving: this page's own progress, or how to continue it. */
function UploadArea({ job }: { job: TransferJob }) {
  const { t } = useI18n()
  const upload = useUploadState()
  const mine = upload.jobId === job.id
  const seconds = useCountdown(mine ? upload.waitingUntil : null)
  const hint = uploadHint(job.id)
  const percent = (part: number, whole: number) => whole ? Math.floor(part / whole * 100) : 0
  if (mine && upload.phase === 'hashing') return <div className="flex flex-col gap-1.5" data-transfer-upload="hashing">
    <span className="text-sm text-fw-text-strong">{t('agentTransferImport.upload.checking', { name: upload.fileName || '', percent: percent(upload.hashed, upload.bytes) })}</span>
    <ProgressBar value={upload.bytes ? upload.hashed / upload.bytes : null} label={t('agentTransferImport.progress.label')} />
  </div>
  if (mine && (upload.phase === 'uploading' || upload.phase === 'sealing')) return <div className="flex flex-col gap-1.5" data-transfer-upload={upload.phase}>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
      <span className="text-fw-text-strong">{upload.phase === 'sealing' ? t('agentTransferImport.upload.sealing') : t('agentTransferImport.upload.progress', { sent: formatBytes(upload.sent), total: formatBytes(upload.bytes) })}</span>
      <span className="text-xs tabular-nums text-fw-text-muted">{percent(upload.sent, upload.bytes)}%</span>
    </div>
    <ProgressBar value={upload.bytes ? upload.sent / upload.bytes : null} label={t('agentTransferImport.progress.label')} />
    {upload.waitingUntil && <p role="status" data-transfer-upload-waiting className="text-xs text-fw-warning">{t('agentTransferImport.upload.waiting', { seconds })}</p>}
  </div>
  const received = (job.bytes || 0) - (job.missingParts?.length ?? 0) * PART_SIZE
  // Continue upload and Choose file are in the card's actions.
  if (mine && upload.phase === 'mismatch') return <p role="alert" data-transfer-upload="mismatch" className="text-sm text-fw-danger">{t('agentTransferImport.upload.mismatch')}</p>
  if (mine && upload.phase === 'stopped') return <p role="alert" data-transfer-upload="stopped" className="text-sm text-fw-danger">{[t('agentTransferImport.upload.stopped'), describeImportError(upload.error).message].join(' ')}</p>
  return <div className="flex flex-col gap-2" data-transfer-upload="waiting">
    {job.bytes ? <ProgressBar value={Math.max(0, received) / job.bytes} label={t('agentTransferImport.progress.label')} /> : null}
    <p className="text-sm text-fw-text">{hint ? t('agentTransferImport.upload.resume', { name: hint.name, size: formatBytes(hint.size) }) : t('agentTransferImport.upload.waitingForFile')}</p>
  </div>
}

/** Whether a rename follows Import as: `<source>/x → <name>/x` (a `main` Session without a prefix keeps its ID as `x`). */
const followsImportAs = (item: TransferDetail, source: string, name: string) => {
  const rest = item.name.startsWith(`${source}/`) ? item.name.slice(source.length + 1) : item.name
  return item.targetSessionId === `${name}/${rest}`
}

type ImportJobProps = Pick<JobCardProps, 'job' | 'agents' | 'capability' | 'reconnecting' | 'onJob' | 'onDiscarded'>

export default function AgentTransferImportJob({ job, agents, capability, reconnecting, onJob, onDiscarded }: ImportJobProps) {
  const { t } = useI18n()
  const upload = useUploadState()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)
  useEffect(() => setError(null), [job.id, job.state, job.attempt])
  // An import names the package's Agent, which a local Agent of the same ID says nothing about.
  const name = job.agent || job.report?.sourceAgent || ''
  const title = name ? t('agentTransferImport.job.title', { agent: name }) : t('agentTransferImport.job.titleUnnamed')

  const act = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try { await action() } catch (failure) { setError(describeImportError(failure)) } finally { setBusy(false) }
  }
  const { confirm, dialog } = useConfirm()
  const cancel = async () => {
    if (!await confirm({ title: t('agentTransferImport.job.cancelTitle'), body: t('agentTransferImport.job.cancelConfirm'), confirmLabel: t('agentTransferImport.job.cancel'), cancelLabel: t('agentTransferImport.job.keepImporting') })) return
    void act(async () => {
      // Cancel only the attempt and plan this card shows, if it still can be: while the question
      // was open, another page may have planned it again, confirmed it or retried it.
      const current = await transfersApi.get(job.id)
      if (current.attempt !== job.attempt || (current.planRevision ?? null) !== (job.planRevision ?? null) || !current.cancellable) { onJob(current); return }
      if (uploadState().jobId === job.id) stopUpload()
      onJob(await transfersApi.remove(job.id))
    })
  }
  // A failed import keeps its upload and the slot until Retry, Discard upload or expiry.
  const discard = async () => {
    if (!await confirm({ title: t('agentTransferImport.job.discardUploadTitle'), body: t('agentTransferImport.job.discardUploadConfirm'), confirmLabel: t('agentTransferImport.job.discardUpload') })) return
    void act(async () => {
      // Discard only the failed attempt this card shows: a retry elsewhere may have moved it on.
      const current = await transfersApi.get(job.id)
      if (current.attempt !== job.attempt || (current.planRevision ?? null) !== (job.planRevision ?? null) || current.state !== 'failed') { onJob(current); return }
      await transfersApi.remove(job.id)
      onDiscarded()
    })
  }
  // An expired import only leaves this page; the server released its upload and the slot on expiry.
  const dismiss = () => onDiscarded()
  const retry = () => void act(async () => onJob(await transfersApi.retry(job.id, job.attempt)))

  const admissions = capability.admissions && !job.cleanupPending
  const terminal = job.state === 'failed' || job.state === 'cancelled' || job.state === 'expired'
  const failure = job.state === 'failed' && job.error ? describeImportFailure({ code: job.error.code, serverText: job.error.error }) : null
  const listedSessions = job.error?.sessionIds?.filter(Boolean) ?? []
  // A confirmed import that couldn't start comes back as a preview carrying why; it needs a new review.
  const notStarted = job.state === 'preview' && job.error
    ? job.error.code === 'busy' ? { message: t('agentTransferImport.job.notStartedBusy') }
      : describeImportFailure({ code: job.error.code, serverText: job.error.error })
    : null
  // A completed import keeps up to 100 secret names; `totals.secret` is the full count.
  const secretNames = omittedSecrets(job)
  const secretTotal = Math.max(job.report?.totals?.secret ?? 0, secretNames.length)
  const secrets = secretTotal > secretNames.length ? [...secretNames, t('agentTransferImport.report.more', { count: formatCount(secretTotal - secretNames.length) })] : secretNames

  const actions: ReactNode[] = []
  if (job.state === 'receiving' && !uploadingHere(upload, job)) {
    if (upload.jobId === job.id && upload.phase === 'stopped' && canContinue(job.id)) actions.push(
      <button key="continue" type="button" className={primaryButtonClass} data-transfer-upload-continue onClick={() => void continueUpload(job.id)}>{t('agentTransferImport.upload.continue')}</button>)
    actions.push(<FileButton key="choose" label={t('agentTransferImport.upload.chooseAgain')} onFile={file => void resumeUpload(job, file)} />)
  }
  if (job.retryable && terminal && admissions) actions.push(<button key="retry" type="button" data-transfer-retry disabled={busy} className={secondaryButtonClass} onClick={retry}>{t('agentTransfers.job.retry')}</button>)
  if (job.cancellable && job.state !== 'failed') actions.push(<button key="cancel" type="button" data-transfer-cancel disabled={busy} className={secondaryButtonClass} onClick={cancel}>{t('agentTransferImport.job.cancel')}</button>)
  if (job.state === 'failed' && job.cancellable && !job.cleanupPending) actions.push(
    <button key="discard" type="button" data-transfer-discard disabled={busy} className={secondaryButtonClass} onClick={discard}>{t('agentTransferImport.job.discardUpload')}</button>)
  if (job.state === 'expired') actions.push(
    <button key="dismiss" type="button" data-transfer-dismiss disabled={busy} className={secondaryButtonClass} onClick={dismiss}>{t('agentTransfers.job.dismiss')}</button>)

  const report = job.report
  const preview = job.state === 'preview' && !!report
  const importAs = report?.importAs || job.importAs
  const timers = report?.inventory.filter(row => row.kind === 'timer').reduce((total, row) => total + row.count, 0) ?? 0
  const extension: ReportExtension = {
    // Renames that all follow Import as are summarized by the line beside Import as; only exceptions need reading.
    summarized: (kind, items) => kind === 'remap' && !!report?.renamed && !!importAs && items.every(item => followsImportAs(item, report.sourceAgent, importAs)),
    contentsNote: timers > 0 ? t('agentTransferImport.report.timersPaused') : undefined,
    secretsHint: t('agentTransferImport.report.secrets'),
  }
  const actionRow = <>
    {!preview && actions.length > 0 && <div className="flex flex-wrap items-center gap-2" data-transfer-actions>{actions}</div>}
    {error && <div role="alert" className="text-sm text-fw-danger"><p>{error.message}</p>{error.detail && <p className="mt-0.5 text-xs">{error.detail}</p>}</div>}
  </>

  return <article data-transfer-job={job.id} data-transfer-operation={job.operation} className="flex flex-col gap-3 rounded-lg border border-fw-border bg-fw-surface p-4">
    <header className="flex flex-wrap items-start gap-x-3 gap-y-1">
      <div className="min-w-0 flex-1 basis-56">
        <h3 className="break-words text-sm font-semibold text-fw-text-strong" data-transfer-job-title>{title}</h3>
        <p className="mt-0.5 text-xs text-fw-text-muted">
          {[t('agentTransfers.job.started', { time: formatEventTime(job.createdAt) }),
            job.attempt > 1 ? t('agentTransfers.job.attempt', { attempt: job.attempt }) : ''].filter(Boolean).join(' · ')}
        </p>
      </div>
      <StatePill state={job.state} />
    </header>

    {(job.state === 'validating' || job.state === 'confirmed' || job.state === 'applying') && <ServerProgress job={job} />}
    {job.state === 'receiving' && <UploadArea job={job} />}
    {/* Foxwarm keeps serving while a confirmed import prepares its files; it restarts only to apply them. */}
    {job.state === 'applying' && <p role="status" data-transfer-restart-note className="text-sm text-fw-text">{t('agentTransferImport.job.applying')}</p>}
    {reconnecting && isWorking(job) && <p role="status" data-transfer-reconnecting className="text-xs text-fw-text-muted">{t('agentTransfers.job.reconnecting')}</p>}

    {job.state === 'complete' && <div role="status" className="text-sm text-fw-success" data-transfer-imported>
      <p>{t('agentTransferImport.job.imported', { agent: job.importAs || report?.importAs || name })}</p>
      {secrets.length > 0 && <p className="mt-1 text-fw-text">{t('agentTransferImport.job.importedSecrets', { names: secrets.join(t('agentTransfers.report.listSeparator')) })}</p>}
    </div>}
    {failure && <div role="alert" data-transfer-failure={job.error?.code} className="text-sm text-fw-danger">
      <p>{failure.message}</p>
      {failure.detail && <p className="mt-0.5 text-xs">{failure.detail}</p>}
    </div>}
    {notStarted && <div role="alert" data-transfer-not-started={job.error?.code} className="text-sm text-fw-warning">
      <p>{notStarted.message}</p>
      {notStarted.detail && <p className="mt-0.5 text-xs">{notStarted.detail}</p>}
    </div>}
    {listedSessions.length > 0 && <SessionIdList code={job.error?.code} ids={listedSessions} itemClass="bg-fw-neutral-surface" busyAdvice={t('agentTransferImport.job.busy')} />}
    {job.state === 'expired' && <p className="text-sm text-fw-text">{t('agentTransferImport.job.expired')}</p>}
    {job.state === 'cancelled' && !job.cleanupPending && <p className="text-sm text-fw-text">{t('agentTransfers.job.cancelled')}</p>}
    {job.cleanupPending && <p role="status" className="text-sm text-fw-text-muted" data-transfer-cleanup>{t('agentTransfers.job.cleanup')}</p>}

    {/* The preview's decision comes after the report it is about; elsewhere the actions come first. */}
    {!preview && actionRow}
    {preview && <AgentTransferReport job={job} extension={extension} />}
    {preview && <AgentTransferPreview job={job} agents={agents} onJob={onJob} actions={actions} />}
    {preview && actionRow}
    {dialog}
  </article>
}
