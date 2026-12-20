// The import preview's confirmation: Import as (required for `main` and on collisions, checked by
// the server, never against the local Agent list), the display name, what guides the Agent, and Import.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { newRequestId, transfersApi, TransferError, type TransferJob } from '../agentTransfers'
import { describeImportError, importApi } from '../agentTransferImport'
import { useI18n } from '../i18n/react'
import { formatCount, formatEventTime } from '../i18n/format'
import type { PlainMessageKey } from '../i18n/core'
import { primaryButtonClass, secondaryButtonClass, SessionIdList, type TransferAgent } from './AgentTransferJob'

const NAME = /^[A-Za-z0-9_-]{1,128}$/
const inputClass = 'w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:opacity-70'

// A confirmation keeps its key across a reload, so a lost reply is recovered, never repeated as a new import.
const COMMIT_KEY = 'foxwarm_agent_transfer_commit_v1'
// The server binds the display name to the key, so another name gets another key.
function commitRequestId(jobId: string, planRevision: string, displayName: string): string {
  try {
    const stored = JSON.parse(localStorage.getItem(COMMIT_KEY) || 'null') as { jobId?: string; planRevision?: string; displayName?: string; requestId?: string } | null
    if (stored?.jobId === jobId && stored.planRevision === planRevision && stored.displayName === displayName && stored.requestId) return stored.requestId
  } catch { /* A fresh key below. */ }
  const requestId = newRequestId()
  try { localStorage.setItem(COMMIT_KEY, JSON.stringify({ jobId, planRevision, displayName, requestId })) } catch { /* Kept in memory for this attempt. */ }
  return requestId
}

const sameDisplayName = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()
/** Whether an Agent here already shows this display name. */
const displayNameTaken = (agents: readonly TransferAgent[], name: string) => !!name.trim() && agents.some(agent => !!agent.displayName && sameDisplayName(agent.displayName, name))
/** The package's display name, with the new ID added when an Agent here already uses it. */
const suggestedDisplayName = (source: string, agentId: string, agents: readonly TransferAgent[]) =>
  source && agentId && displayNameTaken(agents, source) ? `${source} (${agentId})` : source

const CONFLICT_LABELS: Record<string, PlainMessageKey> = {
  name_required: 'agentTransferImport.conflict.nameRequired',
  invalid_agent: 'agentTransferImport.conflict.invalidAgent',
  agent_conflict: 'agentTransferImport.conflict.agent',
  session_conflict: 'agentTransferImport.conflict.session',
  task_conflict: 'agentTransferImport.conflict.task',
  timer_conflict: 'agentTransferImport.conflict.timer',
  reference_conflict: 'agentTransferImport.conflict.reference',
  policy_conflict: 'agentTransferImport.conflict.policy',
  quota_exceeded: 'agentTransferImport.conflict.quota',
}

/** The plan's conflicts, shown with Import as because the name decides most of them. */
function TransferConflicts({ job }: { job: TransferJob }) {
  const { t } = useI18n()
  const conflicts = job.report?.conflicts ?? []
  const total = job.report?.conflictCount ?? conflicts.length
  if (!conflicts.length) return null
  return <section data-transfer-conflicts className="rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2.5">
    <h4 className="text-sm font-semibold text-fw-danger">{t('agentTransferImport.report.conflicts')}</h4>
    <p className="mt-0.5 text-xs text-fw-danger">{t('agentTransferImport.report.conflictsHint')}</p>
    <ul className="mt-2 flex flex-col gap-1.5 text-sm text-fw-text-strong">
      {conflicts.map((conflict, index) => <li key={`${conflict.code}:${conflict.name ?? ''}:${index}`} data-transfer-conflict={conflict.code} className="flex flex-wrap items-baseline gap-x-2">
        <span>{CONFLICT_LABELS[conflict.code] ? t(CONFLICT_LABELS[conflict.code]) : conflict.error}</span>
        {conflict.name && <span className="break-all font-mono text-xs text-fw-text">{conflict.name}</span>}
      </li>)}
    </ul>
    {total > conflicts.length && <p className="mt-2 text-xs text-fw-danger">{t('agentTransferImport.report.conflictsMore', { count: total - conflicts.length })}</p>}
  </section>
}

/** The name the current plan imports under: the chosen one, else the original when it can be kept. */
const plannedName = (job: TransferJob) => job.report?.importAs || job.importAs || (job.report?.requiresName ? '' : job.report?.sourceAgent || '')

export default function AgentTransferPreview({ job, agents, onJob, actions }: { job: TransferJob; agents: readonly TransferAgent[]; onJob: (job: TransferJob) => void; actions?: ReactNode }) {
  const { t } = useI18n()
  const report = job.report!
  const id = useId()
  const [name, setName] = useState(() => plannedName(job))
  const [nameError, setNameError] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  // Until edited, the display name follows the suggestion for the planned name.
  const [displayEdit, setDisplayEdit] = useState<string | null>(null)
  const [busy, setBusy] = useState<'check' | 'commit' | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Sessions here that kept the import from starting (a busy refusal).
  const [busySessions, setBusySessions] = useState<string[]>([])
  const commitInFlight = useRef(false)
  // A new plan (after Check name) shows the name it was made for and needs a new review.
  useEffect(() => { setName(plannedName(job)); setReviewed(false); setError(null); setBusySessions([]) }, [job.id, job.planRevision])
  useEffect(() => setDisplayEdit(null), [job.id])

  const planned = plannedName(job)
  const trimmed = name.trim()
  const changed = trimmed !== planned
  const review = report.review
  const sourceDisplay = report.sourceDisplayName?.trim() || ''
  const displayName = displayEdit ?? suggestedDisplayName(sourceDisplay, planned, agents)
  const showTaken = displayNameTaken(agents, displayName) || (displayEdit === null && displayNameTaken(agents, sourceDisplay))
  const canImport = !changed && !busy && reviewed && !!job.planRevision && !report.conflictCount && !report.requiresName

  const check = async () => {
    if (!NAME.test(trimmed)) { setNameError(true); return }
    setBusy('check')
    setError(null)
    try {
      onJob(await importApi.plan(job.id, trimmed))
    } catch (failure) {
      setError(describeImportError(failure).message)
    } finally {
      setBusy(null)
    }
  }

  const commit = async () => {
    if (!job.planRevision || commitInFlight.current) return
    commitInFlight.current = true
    setBusy('commit')
    setError(null)
    const chosen = displayName.trim()
    const requestId = commitRequestId(job.id, job.planRevision, chosen)
    setBusySessions([])
    try {
      onJob(await importApi.commit(job.id, { requestId, planRevision: job.planRevision, displayName: chosen }))
    } catch (failure) {
      const busy = failure instanceof TransferError && failure.code === 'busy'
      setError(busy ? t('agentTransferImport.job.notStartedBusy') : describeImportError(failure).message)
      setBusySessions(busy ? failure.sessionIds.filter(Boolean) : [])
      // The preview moved on (a new plan, or the import already started): show where it is now.
      if (failure instanceof TransferError && (failure.code === 'stale_plan' || failure.code === 'invalid_state' || failure.status === 0)) {
        try { onJob(await transfersApi.get(job.id)) } catch { /* The page keeps polling. */ }
      }
    } finally {
      commitInFlight.current = false
      setBusy(null)
    }
  }

  return <section data-transfer-preview className="flex flex-col gap-4 rounded-lg border border-fw-border bg-fw-surface-sunken/40 p-3">
    <TransferConflicts job={job} />
    <form noValidate onSubmit={event => { event.preventDefault(); if (changed) void check() }}>
      <label htmlFor={`${id}-name`} className="block text-sm font-medium text-fw-text-strong">{t('agentTransferImport.preview.importAs')}</label>
      <div className="mt-1 flex flex-wrap items-start gap-2">
        <input id={`${id}-name`} data-transfer-import-as value={name} disabled={!!busy} maxLength={128} autoComplete="off" spellCheck={false} autoCapitalize="none"
          aria-invalid={nameError || undefined} aria-describedby={`${id}-name-hint`} className={`${inputClass} min-w-0 flex-1 basis-56 font-mono`}
          onChange={event => { setName(event.target.value); setNameError(false) }} />
        <button type="submit" data-transfer-check-name disabled={!changed || !trimmed || !!busy} className={secondaryButtonClass}>{busy === 'check' ? t('agentTransferImport.preview.checking') : t('agentTransferImport.preview.check')}</button>
      </div>
      {nameError && <p role="alert" className="mt-1 text-xs text-fw-danger">{t('agentTransferImport.preview.invalidName')}</p>}
      <p id={`${id}-name-hint`} className="mt-1 text-xs text-fw-text-muted">
        {report.sourceAgent === 'main' ? t('agentTransferImport.preview.mainNeedsName') : t('agentTransferImport.preview.importAsHint')}
      </p>
      {changed && trimmed && !nameError && <p className="mt-1 text-xs text-fw-warning">{t('agentTransferImport.preview.checkFirst')}</p>}
      {report.renamed && !changed && planned && <p data-transfer-renamed className="mt-1 text-xs text-fw-text">{t('agentTransferImport.preview.renamed', { source: report.sourceAgent, agent: planned })}</p>}
    </form>

    <div>
      <label htmlFor={`${id}-display`} className="block text-sm font-medium text-fw-text-strong">{t('agentTransferImport.preview.displayName')}</label>
      <input id={`${id}-display`} data-transfer-display-name value={displayName} disabled={!!busy} autoComplete="off" placeholder={planned}
        aria-describedby={showTaken ? `${id}-display-taken` : undefined} className={`${inputClass} mt-1`}
        onChange={event => setDisplayEdit(event.target.value)} />
      {showTaken && <p id={`${id}-display-taken`} data-transfer-display-taken className="mt-1 text-xs text-fw-text-muted">{t('agentTransferImport.preview.displayNameTaken')}</p>}
    </div>

    <div data-transfer-review>
      <h4 className="text-sm font-semibold text-fw-text-strong">{t('agentTransferImport.preview.reviewTitle')}</h4>
      <p className="mt-0.5 text-xs text-fw-text">{t('agentTransferImport.preview.reviewBody')}</p>
      {review && (review.memoryCount + review.skillCount + review.localRules > 0 ? <ul className="mt-2 flex flex-col gap-2 text-sm">
        {review.memoryCount > 0 && <li data-transfer-review-memory>
          <div className="font-medium text-fw-text-strong">{t('agentTransferImport.preview.memory', { count: review.memoryCount })}</div>
          <div className="mt-0.5 flex flex-wrap gap-1.5">{review.memory.map(path => <span key={path} className="break-all rounded bg-fw-neutral-surface px-1.5 py-0.5 font-mono text-xs">{path}</span>)}
            {review.memoryCount > review.memory.length && <span className="text-xs text-fw-text-muted">{t('agentTransferImport.report.more', { count: formatCount(review.memoryCount - review.memory.length) })}</span>}</div>
        </li>}
        {review.skillCount > 0 && <li data-transfer-review-skills>
          <div className="font-medium text-fw-text-strong">{t('agentTransferImport.preview.skills', { count: review.skillCount })}</div>
          <div className="mt-0.5 flex flex-wrap gap-1.5">{review.skills.map(skill => <span key={skill} className="break-all rounded bg-fw-neutral-surface px-1.5 py-0.5 font-mono text-xs">{skill}</span>)}
            {review.skillCount > review.skills.length && <span className="text-xs text-fw-text-muted">{t('agentTransferImport.report.more', { count: formatCount(review.skillCount - review.skills.length) })}</span>}</div>
        </li>}
        {review.localRules > 0 && <li data-transfer-review-rules className="font-medium text-fw-text-strong">{t('agentTransferImport.preview.rules', { count: review.localRules })}</li>}
      </ul> : <p className="mt-2 text-sm text-fw-text">{t('agentTransferImport.preview.noInstructions')}</p>)}
      <label className="mt-3 flex items-start gap-2 text-sm text-fw-text-strong">
        <input type="checkbox" data-transfer-reviewed className="mt-0.5 h-4 w-4 shrink-0 accent-fw-accent" checked={reviewed} disabled={!!busy || changed} onChange={event => setReviewed(event.target.checked)} />
        <span>{t('agentTransferImport.preview.reviewed')}</span>
      </label>
    </div>

    <div>
      <p className="text-xs text-fw-text-muted">{t('agentTransferImport.preview.restartNote')}</p>
      {job.expiresAt ? <p className="mt-0.5 text-xs text-fw-text-muted">{t('agentTransferImport.preview.expires', { time: formatEventTime(job.expiresAt) })}</p> : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" data-transfer-commit disabled={!canImport} onClick={() => void commit()} className={primaryButtonClass}>
          {busy === 'commit' ? t('agentTransferImport.preview.submitting') : t('agentTransferImport.preview.submit')}
        </button>
        {actions}
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-fw-danger">{error}</p>}
      {busySessions.length > 0 && <div data-transfer-commit-busy className="mt-1">
        <SessionIdList code="busy" ids={busySessions} itemClass="bg-fw-neutral-surface" busyAdvice={t('agentTransferImport.job.busy')} />
      </div>}
    </div>
  </section>
}
