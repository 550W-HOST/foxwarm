// One transfer in Setup › Agent transfers: its state, progress, and the actions its state and flags
// allow (download, cancel, discard, retry, unfreeze; for an import the upload and the preview).
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Download } from 'lucide-react'
import { contentUrl, describeError, describeFailure, formatBytes, isWorking, transfersApi, type TransferCapability, type TransferJob, type TransferState, type useUnfreezeAgent } from '../agentTransfers'
import { canContinue, continueUpload, resumeUpload, stopUpload, uploadHint, useUploadState } from '../agentTransferUpload'
import { useI18n } from '../i18n/react'
import { formatCount, formatDateTime } from '../i18n/format'
import type { PlainMessageKey } from '../i18n/core'
import AgentTransferReport, { omittedSecrets } from './AgentTransferReport'
import AgentTransferPreview, { primaryButtonClass, secondaryButtonClass } from './AgentTransferPreview'

export type TransferAgent = { id: string; displayName?: string | null; frozenForTransfer?: boolean }

export const STATE_LABELS: Record<TransferState, PlainMessageKey> = {
  queued: 'agentTransfers.state.queued',
  exporting: 'agentTransfers.state.exporting',
  ready: 'agentTransfers.state.ready',
  receiving: 'agentTransfers.state.receiving',
  validating: 'agentTransfers.state.validating',
  preview: 'agentTransfers.state.preview',
  confirmed: 'agentTransfers.state.confirmed',
  applying: 'agentTransfers.state.applying',
  complete: 'agentTransfers.state.complete',
  failed: 'agentTransfers.state.failed',
  cancelled: 'agentTransfers.state.cancelled',
  expired: 'agentTransfers.state.expired',
}

const PHASE_LABELS: Record<string, PlainMessageKey> = {
  preflight: 'agentTransfers.phase.preflight',
  settling: 'agentTransfers.phase.settling',
  writing: 'agentTransfers.phase.writing',
  checking: 'agentTransfers.phase.checking',
  verifying: 'agentTransfers.phase.verifying',
  uploading: 'agentTransfers.phase.uploading',
  planning: 'agentTransfers.phase.planning',
  confirmed: 'agentTransfers.phase.confirmed',
  preparing: 'agentTransfers.phase.preparing',
  publishing: 'agentTransfers.phase.publishing',
  cleanup: 'agentTransfers.phase.cleanup',
}

const TONES: Partial<Record<TransferState, string>> = {
  ready: 'bg-fw-success-surface text-fw-success',
  complete: 'bg-fw-success-surface text-fw-success',
  preview: 'bg-fw-accent-surface text-fw-accent',
  failed: 'bg-fw-danger-surface text-fw-danger',
}

export function StatePill({ state }: { state: TransferState }) {
  const { t } = useI18n()
  return <span data-transfer-state={state} className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium ${TONES[state] ?? 'bg-fw-neutral-surface text-fw-text'}`}>{STATE_LABELS[state] ? t(STATE_LABELS[state]) : state}</span>
}

/** Agent display name, else its ID. */
export const agentLabel = (agents: readonly TransferAgent[], id: string) => agents.find(agent => agent.id === id)?.displayName?.trim() || id

function ProgressBar({ value, label }: { value: number | null; label: string }) {
  return <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === null ? undefined : Math.round(value * 100)}
    className="relative h-1.5 w-full overflow-hidden rounded-full bg-fw-neutral-surface">
    {value === null
      ? <div className="foxwarm-transfer-indeterminate absolute inset-y-0 w-1/3 rounded-full bg-fw-accent" />
      : <div className="h-full rounded-full bg-fw-accent transition-[width]" style={{ width: `${Math.max(2, Math.min(100, value * 100))}%` }} />}
  </div>
}

function ServerProgress({ job }: { job: TransferJob }) {
  const { t } = useI18n()
  const { phase, bytes, totalBytes, records } = job.progress
  const label = PHASE_LABELS[phase] ? t(PHASE_LABELS[phase]) : STATE_LABELS[job.state] ? t(STATE_LABELS[job.state]) : job.state
  const amount = totalBytes ? t('agentTransfers.progress.bytes', { done: formatBytes(bytes), total: formatBytes(totalBytes) })
    : bytes > 0 ? formatBytes(bytes) : records > 0 ? t('agentTransfers.progress.records', { count: records }) : ''
  return <div data-transfer-progress={phase} className="flex flex-col gap-1.5">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
      <span className="text-fw-text-strong">{label}</span>
      {amount && <span className="text-xs tabular-nums text-fw-text-muted">{amount}</span>}
    </div>
    <ProgressBar value={totalBytes ? bytes / totalBytes : null} label={label} />
  </div>
}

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
    <span className="text-sm text-fw-text-strong">{t('agentTransfers.upload.checking', { name: upload.fileName || '', percent: percent(upload.hashed, upload.bytes) })}</span>
    <ProgressBar value={upload.bytes ? upload.hashed / upload.bytes : null} label={t('agentTransfers.progress.label')} />
  </div>
  if (mine && (upload.phase === 'uploading' || upload.phase === 'sealing')) return <div className="flex flex-col gap-1.5" data-transfer-upload={upload.phase}>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
      <span className="text-fw-text-strong">{upload.phase === 'sealing' ? t('agentTransfers.upload.sealing') : t('agentTransfers.upload.progress', { sent: formatBytes(upload.sent), total: formatBytes(upload.bytes) })}</span>
      <span className="text-xs tabular-nums text-fw-text-muted">{percent(upload.sent, upload.bytes)}%</span>
    </div>
    <ProgressBar value={upload.bytes ? upload.sent / upload.bytes : null} label={t('agentTransfers.progress.label')} />
    {upload.waitingUntil && <p role="status" data-transfer-upload-waiting className="text-xs text-fw-warning">{t('agentTransfers.upload.waiting', { seconds })}</p>}
  </div>
  const received = (job.bytes || 0) - (job.missingParts?.length ?? 0) * 1_048_576
  // Continue upload and Choose file are in the card's actions.
  if (mine && upload.phase === 'mismatch') return <p role="alert" data-transfer-upload="mismatch" className="text-sm text-fw-danger">{t('agentTransfers.upload.mismatch')}</p>
  if (mine && upload.phase === 'stopped') return <p role="alert" data-transfer-upload="stopped" className="text-sm text-fw-danger">{[t('agentTransfers.upload.stopped'), describeError(upload.error).message].join(' ')}</p>
  return <div className="flex flex-col gap-2" data-transfer-upload="waiting">
    {job.bytes ? <ProgressBar value={Math.max(0, received) / job.bytes} label={t('agentTransfers.progress.label')} /> : null}
    <p className="text-sm text-fw-text">{hint ? t('agentTransfers.upload.resume', { name: hint.name, size: formatBytes(hint.size) }) : t('agentTransfers.upload.waitingForFile')}</p>
  </div>
}

export type JobCardProps = {
  job: TransferJob
  agents: readonly TransferAgent[]
  capability: TransferCapability
  /** True while polling this job keeps failing (a restart after an import, or the connection). */
  reconnecting: boolean
  onJob: (job: TransferJob) => void
  onDiscarded: () => void
  onExportAgain: (agent: string, mode: 'migrate' | 'backup') => void
  unfreeze: ReturnType<typeof useUnfreezeAgent>
}

export default function AgentTransferJob({ job, agents, capability, reconnecting, onJob, onDiscarded, onExportAgain, unfreeze }: JobCardProps) {
  const { t } = useI18n()
  const upload = useUploadState()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)
  useEffect(() => setError(null), [job.id, job.state, job.attempt])
  const exporting = job.operation === 'export'
  const agent = job.agent || job.report?.sourceAgent || ''
  // An import names the package's Agent, which a local Agent of the same ID says nothing about.
  const name = !agent ? '' : exporting ? agentLabel(agents, agent) : agent
  const frozen = !!agent && exporting && agents.some(entry => entry.id === agent && entry.frozenForTransfer)
  const title = exporting ? t('agentTransfers.job.export', { agent: name }) : name ? t('agentTransfers.job.import', { agent: name }) : t('agentTransfers.job.importUnnamed')

  const act = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try { await action() } catch (failure) { setError(describeError(failure)) } finally { setBusy(false) }
  }
  const cancel = () => {
    if (!window.confirm(exporting ? t('agentTransfers.job.cancelExportConfirm') : t('agentTransfers.job.cancelImportConfirm'))) return
    void act(async () => { if (!exporting) stopUpload(); onJob(await transfersApi.remove(job.id)) })
  }
  const discard = () => {
    if (job.state === 'ready' && !window.confirm(t('agentTransfers.job.discardConfirm'))) return
    void act(async () => { await transfersApi.remove(job.id); onDiscarded() })
  }
  const retry = () => void act(async () => onJob(await transfersApi.retry(job.id, job.attempt)))

  const admissions = capability.admissions && !job.cleanupPending
  const terminal = job.state === 'failed' || job.state === 'cancelled' || job.state === 'expired'
  const failure = job.state === 'failed' && job.error ? describeFailure({ code: job.error.code, serverText: job.error.error }) : null
  const busySessions = job.error?.sessionIds?.filter(Boolean) ?? []
  // A confirmed import that couldn't start comes back as a preview carrying why; it needs a new review.
  const notStarted = job.state === 'preview' && job.error
    ? job.error.code === 'busy' ? { message: t('agentTransfers.job.notStartedBusy') }
      : describeFailure({ code: job.error.code, serverText: job.error.error })
    : null
  // A completed import keeps up to 100 secret names; `totals.secret` is the full count.
  const secretNames = omittedSecrets(job)
  const secretTotal = Math.max(job.report?.totals?.secret ?? 0, secretNames.length)
  const secrets = secretTotal > secretNames.length ? [...secretNames, t('agentTransfers.report.more', { count: formatCount(secretTotal - secretNames.length) })] : secretNames

  const actions: ReactNode[] = []
  if (job.state === 'receiving' && !uploadingHere(upload, job)) {
    if (upload.jobId === job.id && upload.phase === 'stopped' && canContinue(job.id)) actions.push(
      <button key="continue" type="button" className={primaryButtonClass} data-transfer-upload-continue onClick={() => void continueUpload(job.id)}>{t('agentTransfers.upload.continue')}</button>)
    actions.push(<FileButton key="choose" label={t('agentTransfers.upload.chooseAgain')} onFile={file => void resumeUpload(job, file)} />)
  }
  if (exporting && job.state === 'ready') actions.push(
    <a key="download" href={contentUrl(job.id)} download data-transfer-download aria-label={t('agentTransfers.job.downloadLabel', { agent: name })} className={`${primaryButtonClass} gap-1.5`}>
      <Download className="h-4 w-4" aria-hidden="true" />{t('agentTransfers.job.download')}
    </a>)
  if (job.retryable && terminal && admissions) actions.push(<button key="retry" type="button" data-transfer-retry disabled={busy} className={secondaryButtonClass} onClick={retry}>{t('agentTransfers.job.retry')}</button>)
  else if (exporting && terminal && admissions && agents.some(entry => entry.id === agent)) actions.push(
    <button key="again" type="button" data-transfer-export-again className={secondaryButtonClass} onClick={() => onExportAgain(agent, job.mode === 'backup' ? 'backup' : 'migrate')}>{t('agentTransfers.job.exportAgain')}</button>)
  if (frozen && !isWorking(job)) actions.push(
    <button key="unfreeze" type="button" data-transfer-unfreeze={agent} disabled={unfreeze.busy === agent} aria-label={t('agentTransfers.unfreezeLabel', { agent: name })} className={secondaryButtonClass}
      onClick={() => void unfreeze.unfreeze(agent, name)}>{unfreeze.busy === agent ? t('agentTransfers.unfreezing') : t('agentTransfers.unfreeze')}</button>)
  if (job.cancellable && job.state !== 'preview') actions.push(<button key="cancel" type="button" data-transfer-cancel disabled={busy} className={secondaryButtonClass} onClick={cancel}>{exporting ? t('agentTransfers.job.cancel') : t('agentTransfers.job.cancelImport')}</button>)
  if (job.state === 'preview' && job.cancellable) actions.push(<button key="abandon" type="button" data-transfer-cancel disabled={busy} className={secondaryButtonClass} onClick={cancel}>{t('agentTransfers.job.cancelImport')}</button>)
  if ((job.state === 'ready' || job.state === 'failed' || job.state === 'expired') && !job.cleanupPending) actions.push(
    <button key="discard" type="button" data-transfer-discard disabled={busy} className={secondaryButtonClass} onClick={discard}>{t('agentTransfers.job.discard')}</button>)

  const preview = job.state === 'preview' && !!job.report
  const actionRow = <>
    {!preview && actions.length > 0 && <div className="flex flex-wrap items-center gap-2" data-transfer-actions>{actions}</div>}
    {error && <div role="alert" className="text-sm text-fw-danger"><p>{error.message}</p>{error.detail && <p className="mt-0.5 text-xs">{error.detail}</p>}</div>}
    {unfreeze.error?.agent === agent && <p role="alert" className="text-sm text-fw-danger">{unfreeze.error.message}</p>}
  </>

  return <article data-transfer-job={job.id} data-transfer-operation={job.operation} className="flex flex-col gap-3 rounded-lg border border-fw-border bg-fw-surface p-4">
    <header className="flex flex-wrap items-start gap-x-3 gap-y-1">
      <div className="min-w-0 flex-1 basis-56">
        <h3 className="break-words text-sm font-semibold text-fw-text-strong" data-transfer-job-title>{title}</h3>
        <p className="mt-0.5 text-xs text-fw-text-muted">
          {[exporting && job.mode ? t(job.mode === 'backup' ? 'agentTransfers.export.backup' : 'agentTransfers.export.migrate') : '',
            t('agentTransfers.job.started', { time: formatDateTime(job.createdAt) }),
            job.attempt > 1 ? t('agentTransfers.job.attempt', { attempt: job.attempt }) : ''].filter(Boolean).join(' · ')}
        </p>
      </div>
      <StatePill state={job.state} />
    </header>

    {(job.state === 'queued' || job.state === 'exporting' || job.state === 'validating' || job.state === 'confirmed' || job.state === 'applying') && <ServerProgress job={job} />}
    {exporting && (job.state === 'queued' || job.state === 'exporting') && <p className="text-xs text-fw-text-muted">{t('agentTransfers.job.frozenWhile', { agent: name })}</p>}
    {job.state === 'receiving' && <UploadArea job={job} />}
    {/* Foxwarm keeps serving while a confirmed import prepares its files; it restarts only to apply them. */}
    {job.state === 'applying' && <p role="status" data-transfer-restart-note className="text-sm text-fw-text">{t('agentTransfers.job.applying')}</p>}
    {reconnecting && isWorking(job) && <p role="status" data-transfer-reconnecting className="text-xs text-fw-text-muted">{t('agentTransfers.job.reconnecting')}</p>}

    {exporting && job.state === 'ready' && <p className="text-sm text-fw-text" data-transfer-ready>{t('agentTransfers.job.ready', { size: formatBytes(job.bytes || 0), time: job.expiresAt ? formatDateTime(job.expiresAt) : '—' })}</p>}
    {frozen && !isWorking(job) && job.mode !== 'backup' && <p className="text-sm text-fw-text" data-transfer-still-frozen>{t('agentTransfers.job.stillFrozen', { agent: name })}</p>}
    {job.state === 'complete' && <div role="status" className="text-sm text-fw-success" data-transfer-imported>
      <p>{t('agentTransfers.job.imported', { agent: job.importAs || job.report?.importAs || name })}</p>
      {secrets.length > 0 && <p className="mt-1 text-fw-text">{t('agentTransfers.job.importedSecrets', { names: secrets.join(t('agentTransfers.report.listSeparator')) })}</p>}
    </div>}
    {failure && <div role="alert" data-transfer-failure={job.error?.code} className="text-sm text-fw-danger">
      <p>{failure.message}</p>
      {failure.detail && <p className="mt-0.5 text-xs">{failure.detail}</p>}
    </div>}
    {notStarted && <div role="alert" data-transfer-not-started={job.error?.code} className="text-sm text-fw-warning">
      <p>{notStarted.message}</p>
      {notStarted.detail && <p className="mt-0.5 text-xs">{notStarted.detail}</p>}
    </div>}
    {busySessions.length > 0 && <div data-transfer-busy className="text-sm text-fw-text">
      <p>{t('agentTransfers.job.busy')}</p>
      <ul className="mt-1 flex flex-wrap gap-1.5">{busySessions.map(id => <li key={id} className="break-all rounded bg-fw-neutral-surface px-1.5 py-0.5 font-mono text-xs text-fw-text-strong">{id}</li>)}</ul>
    </div>}
    {job.state === 'expired' && <p className="text-sm text-fw-text">{t(exporting ? 'agentTransfers.job.expiredExport' : 'agentTransfers.job.expiredImport')}</p>}
    {job.state === 'cancelled' && !job.cleanupPending && <p className="text-sm text-fw-text">{t('agentTransfers.job.cancelled')}</p>}
    {job.cleanupPending && <p role="status" className="text-sm text-fw-text-muted" data-transfer-cleanup>{t('agentTransfers.job.cleanup')}</p>}

    {/* The preview's decision comes after the report it is about; elsewhere the actions come first. */}
    {!preview && actionRow}
    {job.report && (job.state === 'ready' || job.state === 'preview') && <AgentTransferReport job={job} />}
    {preview && <AgentTransferPreview job={job} agents={agents} onJob={onJob} actions={actions} />}
    {preview && actionRow}
  </article>
}
