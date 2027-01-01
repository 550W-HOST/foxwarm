// One export in Setup › Agent transfers: its state, progress, and the actions its state and flags
// allow (download, cancel, discard, retry, export again, unfreeze).
import { useEffect, useState, type ReactNode } from 'react'
import { Download } from 'lucide-react'
import { contentUrl, describeError, describeFailure, formatBytes, isWorking, transfersApi, type TransferCapability, type TransferJob, type TransferState, type useUnfreezeAgent } from '../agentTransfers'
import { useI18n } from '../i18n/react'
import { onDownloadLinkClick } from './downloadShared'
import { useConfirm } from './ConfirmDialog'
import { formatEventTime } from '../i18n/format'
import type { PlainMessageKey } from '../i18n/core'
import AgentTransferReport from './AgentTransferReport'

export const primaryButtonClass = 'inline-flex shrink-0 items-center justify-center rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:cursor-not-allowed disabled:opacity-50'
export const secondaryButtonClass = 'inline-flex shrink-0 items-center justify-center rounded-lg border border-fw-border px-3 py-1.5 text-sm font-medium text-fw-text hover:bg-fw-hover disabled:cursor-not-allowed disabled:opacity-50'

export type TransferAgent = { id: string; displayName?: string | null; frozenForTransfer?: boolean }

const STATE_LABELS: Record<TransferState, PlainMessageKey> = {
  queued: 'agentTransfers.state.queued',
  exporting: 'agentTransfers.state.exporting',
  ready: 'agentTransfers.state.ready',
  failed: 'agentTransfers.state.failed',
  cancelled: 'agentTransfers.state.cancelled',
  expired: 'agentTransfers.state.expired',
  // Import (AgentTransferImportJob.tsx).
  receiving: 'agentTransferImport.state.receiving',
  validating: 'agentTransferImport.state.validating',
  preview: 'agentTransferImport.state.preview',
  confirmed: 'agentTransferImport.state.confirmed',
  applying: 'agentTransferImport.state.applying',
  complete: 'agentTransferImport.state.complete',
}

const PHASE_LABELS: Record<string, PlainMessageKey> = {
  preflight: 'agentTransfers.phase.preflight',
  settling: 'agentTransfers.phase.settling',
  writing: 'agentTransfers.phase.writing',
  checking: 'agentTransfers.phase.checking',
  verifying: 'agentTransfers.phase.verifying',
  cleanup: 'agentTransfers.phase.cleanup',
  // Import.
  uploading: 'agentTransferImport.phase.uploading',
  planning: 'agentTransferImport.phase.planning',
  confirmed: 'agentTransferImport.phase.confirmed',
  preparing: 'agentTransferImport.phase.preparing',
  publishing: 'agentTransferImport.phase.publishing',
}

const TONES: Partial<Record<TransferState, string>> = {
  ready: 'bg-fw-success-surface text-fw-success',
  failed: 'bg-fw-danger-surface text-fw-danger',
  // Import.
  complete: 'bg-fw-success-surface text-fw-success',
  preview: 'bg-fw-accent-surface text-fw-accent',
}

export function StatePill({ state }: { state: TransferState }) {
  const { t } = useI18n()
  return <span data-transfer-state={state} className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium ${TONES[state] ?? 'bg-fw-neutral-surface text-fw-text'}`}>{STATE_LABELS[state] ? t(STATE_LABELS[state]) : state}</span>
}

/** Agent display name, else its ID. */
export const agentLabel = (agents: readonly TransferAgent[], id: string) => agents.find(agent => agent.id === id)?.displayName?.trim() || id

export function ProgressBar({ value, label }: { value: number | null; label: string }) {
  return <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === null ? undefined : Math.round(value * 100)}
    className="relative h-1.5 w-full overflow-hidden rounded-full bg-fw-neutral-surface">
    {value === null
      ? <div className="foxwarm-transfer-indeterminate absolute inset-y-0 w-1/3 rounded-full bg-fw-accent" />
      : <div className="h-full rounded-full bg-fw-accent transition-[width]" style={{ width: `${Math.max(2, Math.min(100, value * 100))}%` }} />}
  </div>
}

export function ServerProgress({ job }: { job: TransferJob }) {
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

/**
 * Sessions a refusal names. `busy` covers running work and queued input alike, so its advice
 * names both; other errors (such as a name collision) list their Sessions without advice. An
 * import's `busy` names the destination's Sessions and passes its own advice.
 */
export function SessionIdList({ code, ids, itemClass, busyAdvice }: { code?: string; ids: readonly string[]; itemClass: string; busyAdvice?: string }) {
  const { t } = useI18n()
  const busy = code === 'busy'
  return <div data-transfer-busy={busy || undefined} data-transfer-sessions={busy ? undefined : code || ''} className="text-sm text-fw-text">
    <p>{busy ? busyAdvice ?? t('agentTransfers.job.busy') : t('agentTransfers.job.sessionsInvolved')}</p>
    <ul className="mt-1 flex flex-wrap gap-1.5">{ids.map(id => <li key={id} className={`break-all rounded px-1.5 py-0.5 font-mono text-xs text-fw-text-strong ${itemClass}`}>{id}</li>)}</ul>
  </div>
}

export type JobCardProps = {
  job: TransferJob
  agents: readonly TransferAgent[]
  capability: TransferCapability
  /** True while polling this job keeps failing (the connection, or a restarting server). */
  reconnecting: boolean
  onJob: (job: TransferJob) => void
  onDiscarded: () => void
  onExportAgain: (agent: string, mode: 'migrate' | 'backup') => void
  unfreeze: ReturnType<typeof useUnfreezeAgent>
}

export default function AgentTransferJob({ job, agents, capability, reconnecting, onJob, onDiscarded, onExportAgain, unfreeze }: JobCardProps) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)
  useEffect(() => setError(null), [job.id, job.state, job.attempt])
  const agent = job.agent || job.report?.sourceAgent || ''
  const name = agent ? agentLabel(agents, agent) : ''
  const frozen = !!agent && agents.some(entry => entry.id === agent && entry.frozenForTransfer)

  const act = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try { await action() } catch (failure) { setError(describeError(failure)) } finally { setBusy(false) }
  }
  const { confirm, dialog } = useConfirm()
  const cancel = async () => {
    if (!await confirm({ title: t('agentTransfers.job.cancelExportConfirm'), confirmLabel: t('agentTransfers.job.cancelExport'), cancelLabel: t('agentTransfers.job.keepExporting') })) return
    void act(async () => {
      // Cancel only the attempt this card shows, if it still can be: while the question was open,
      // it may have finished, or failed and been retried into a new file.
      const current = await transfersApi.get(job.id)
      if (current.attempt !== job.attempt || !current.cancellable) { onJob(current); return }
      onJob(await transfersApi.remove(job.id))
    })
  }
  // A failed or expired card only leaves this page: a retry elsewhere may have made a new file
  // under the same job, which DELETE would remove.
  const dismiss = () => onDiscarded()
  const discard = async () => {
    if (!await confirm({ title: t('agentTransfers.job.discardTitle'), body: t('agentTransfers.job.discardConfirm'), confirmLabel: t('agentTransfers.job.discard') })) return
    void act(async () => {
      // Discard only the file this card shows.
      const current = await transfersApi.get(job.id)
      if (current.attempt !== job.attempt || current.state !== 'ready') { onJob(current); return }
      await transfersApi.remove(job.id)
      onDiscarded()
    })
  }
  const retry = () => void act(async () => onJob(await transfersApi.retry(job.id, job.attempt)))

  const admissions = capability.admissions && !job.cleanupPending
  const terminal = job.state === 'failed' || job.state === 'cancelled' || job.state === 'expired'
  const failure = job.state === 'failed' && job.error ? describeFailure({ code: job.error.code, serverText: job.error.error }) : null
  const listedSessions = job.error?.sessionIds?.filter(Boolean) ?? []

  const actions: ReactNode[] = []
  if (job.state === 'ready') actions.push(
    <a key="download" href={contentUrl(job.id)} download onClick={onDownloadLinkClick} data-transfer-download aria-label={t('agentTransfers.job.downloadLabel', { agent: name })} className={`${primaryButtonClass} gap-1.5`}>
      <Download className="h-4 w-4" aria-hidden="true" />{t('agentTransfers.job.download')}
    </a>)
  if (job.retryable && terminal && admissions) actions.push(<button key="retry" type="button" data-transfer-retry disabled={busy} className={secondaryButtonClass} onClick={retry}>{t('agentTransfers.job.retry')}</button>)
  else if (terminal && admissions && agents.some(entry => entry.id === agent)) actions.push(
    <button key="again" type="button" data-transfer-export-again className={secondaryButtonClass} onClick={() => onExportAgain(agent, job.mode === 'backup' ? 'backup' : 'migrate')}>{t('agentTransfers.job.exportAgain')}</button>)
  if (frozen && !isWorking(job)) actions.push(
    <button key="unfreeze" type="button" data-transfer-unfreeze={agent} disabled={unfreeze.busy === agent} aria-label={t('agentTransfers.unfreezeLabel', { agent: name })} className={secondaryButtonClass}
      onClick={() => void unfreeze.unfreeze(agent, name)}>{unfreeze.busy === agent ? t('agentTransfers.unfreezing') : t('agentTransfers.unfreeze')}</button>)
  if (job.cancellable) actions.push(<button key="cancel" type="button" data-transfer-cancel disabled={busy} className={secondaryButtonClass} onClick={cancel}>{t('agentTransfers.job.cancel')}</button>)
  if (job.state === 'ready' && !job.cleanupPending) actions.push(
    <button key="discard" type="button" data-transfer-discard disabled={busy} className={secondaryButtonClass} onClick={discard}>{t('agentTransfers.job.discard')}</button>)
  else if (job.state === 'failed' || job.state === 'expired') actions.push(
    <button key="dismiss" type="button" data-transfer-dismiss disabled={busy} className={secondaryButtonClass} onClick={dismiss}>{t('agentTransfers.job.dismiss')}</button>)

  return <article data-transfer-job={job.id} data-transfer-operation={job.operation} className="flex flex-col gap-3 rounded-lg border border-fw-border bg-fw-surface p-4">
    <header className="flex flex-wrap items-start gap-x-3 gap-y-1">
      <div className="min-w-0 flex-1 basis-56">
        <h3 className="break-words text-sm font-semibold text-fw-text-strong" data-transfer-job-title>{t('agentTransfers.job.export', { agent: name })}</h3>
        <p className="mt-0.5 text-xs text-fw-text-muted">
          {[job.mode ? t(job.mode === 'backup' ? 'agentTransfers.export.backup' : 'agentTransfers.export.migrate') : '',
            t('agentTransfers.job.started', { time: formatEventTime(job.createdAt) }),
            job.attempt > 1 ? t('agentTransfers.job.attempt', { attempt: job.attempt }) : ''].filter(Boolean).join(' · ')}
        </p>
      </div>
      <StatePill state={job.state} />
    </header>

    {(job.state === 'queued' || job.state === 'exporting') && <>
      <ServerProgress job={job} />
      <p className="text-xs text-fw-text-muted">{t('agentTransfers.job.frozenWhile', { agent: name })}</p>
    </>}
    {reconnecting && isWorking(job) && <p role="status" data-transfer-reconnecting className="text-xs text-fw-text-muted">{t('agentTransfers.job.reconnecting')}</p>}

    {job.state === 'ready' && <p className="text-sm text-fw-text" data-transfer-ready>{t('agentTransfers.job.ready', { size: formatBytes(job.bytes || 0), time: job.expiresAt ? formatEventTime(job.expiresAt) : '—' })}</p>}
    {frozen && !isWorking(job) && job.mode !== 'backup' && <p className="text-sm text-fw-text" data-transfer-still-frozen>{t('agentTransfers.job.stillFrozen', { agent: name })}</p>}
    {failure && <div role="alert" data-transfer-failure={job.error?.code} className="text-sm text-fw-danger">
      <p>{failure.message}</p>
      {failure.detail && <p className="mt-0.5 text-xs">{failure.detail}</p>}
    </div>}
    {listedSessions.length > 0 && <SessionIdList code={job.error?.code} ids={listedSessions} itemClass="bg-fw-neutral-surface" />}
    {job.state === 'expired' && <p className="text-sm text-fw-text">{t('agentTransfers.job.expiredExport')}</p>}
    {job.state === 'cancelled' && !job.cleanupPending && <p className="text-sm text-fw-text">{t('agentTransfers.job.cancelled')}</p>}
    {job.cleanupPending && <p role="status" className="text-sm text-fw-text-muted" data-transfer-cleanup>{t('agentTransfers.job.cleanup')}</p>}

    {actions.length > 0 && <div className="flex flex-wrap items-center gap-2" data-transfer-actions>{actions}</div>}
    {error && <div role="alert" className="text-sm text-fw-danger"><p>{error.message}</p>{error.detail && <p className="mt-0.5 text-xs">{error.detail}</p>}</div>}
    {unfreeze.error?.agent === agent && <p role="alert" className="text-sm text-fw-danger">{unfreeze.error.message}</p>}
    {job.report && job.state === 'ready' && <AgentTransferReport job={job} />}
    {dialog}
  </article>
}
