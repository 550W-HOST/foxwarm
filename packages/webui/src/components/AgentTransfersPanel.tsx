// Management › Agent transfers (administrators, when Setup's status advertises `agentTransfers`):
// the latest transfer, exporting an Agent (Migrate or Backup), frozen Agents with Unfreeze, and
// earlier transfers. Contract: units/agent-transfer.md.
// Import, where the server offers it, is a layer of its own: AgentTransferImport*.tsx.
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Snowflake } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import {
  AGENTS_CHANGED_EVENT, TransferError, describeError, isWorking, newRequestId, notifyAgentsChanged, retryDelay, transfersApi, useUnfreezeAgent, withRetry,
  type TransferCapability, type TransferJob, type TransferList,
} from '../agentTransfers'
import { useI18n } from '../i18n/react'
import { formatRelativeTime } from '../i18n/format'
import AgentTransferJob, { SessionIdList, StatePill, agentLabel, primaryButtonClass, secondaryButtonClass, type TransferAgent } from './AgentTransferJob'
import Select from './Select'
import { clearUpload } from '../agentTransferUpload'
import AgentTransferImportJob from './AgentTransferImportJob'
import AgentTransferImportSection, { failedUploadHolds, OCCUPIED_HINTS, useImportHashing, usePreviewExpiry } from './AgentTransferImportSection'

const headingClass = 'text-base font-semibold text-fw-text-strong'
const sectionClass = 'border-t border-fw-border pt-5 dark:border-fw-border-muted'
const inputClass = 'w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:opacity-70'
const alertClass = 'rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-sm text-fw-danger'
const POLL_MS = 1500
/** A finished transfer stays on top for this long after its last change. */
const RECENT_MS = 24 * 60 * 60 * 1000

type Failure = { message: string; detail?: string; code?: string; sessionIds?: string[] }

async function loadAgents(): Promise<TransferAgent[]> {
  const response = await fetch(`${API_BASE_PATH}/agents`, { cache: 'no-store' })
  if (!response.ok) throw new TransferError(response.status)
  const payload = await response.json().catch(() => ({}))
  return (Array.isArray(payload.agents) ? payload.agents : []).filter((agent: unknown): agent is TransferAgent => typeof (agent as TransferAgent)?.id === 'string')
}

export default function AgentTransfersPanel({ capability, active, refreshRequest = 0 }: { capability: TransferCapability; active: boolean; refreshRequest?: number }) {
  const { t } = useI18n()
  const [agents, setAgents] = useState<TransferAgent[]>([])
  const [list, setList] = useState<TransferList | null>(null)
  const [jobs, setJobs] = useState<TransferJob[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [focus, setFocus] = useState<TransferJob | null>(null)
  const focusRef = useRef<TransferJob | null>(null)
  focusRef.current = focus
  // Once the page shows a job (its own or one picked from the list), it stays shown while it changes.
  const pinnedFocus = useRef<string | null>(null)
  // Discarded here: not brought back as the latest transfer.
  const dismissed = useRef(new Set<string>())
  const [reconnecting, setReconnecting] = useState(false)
  const unfreeze = useUnfreezeAgent()

  const [exportAgent, setExportAgent] = useState('')
  const [exportMode, setExportMode] = useState<'migrate' | 'backup'>('migrate')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<Failure | null>(null)
  const exportSection = useRef<HTMLElement>(null)
  const [pickError, setPickError] = useState<string | null>(null)

  const refreshAgents = useCallback(async () => {
    try { setAgents(await loadAgents()) } catch { /* The list keeps its last state; jobs report their own failures. */ }
  }, [])

  const latestLoad = useRef(0)
  const load = useCallback(async () => {
    const read = ++latestLoad.current
    setLoading(true)
    try {
      const [nextAgents, nextList] = await Promise.all([loadAgents(), transfersApi.list(0, 20)])
      if (read !== latestLoad.current) return
      setAgents(nextAgents)
      setList(nextList)
      setJobs(nextList.jobs)
      setLoadError(null)
      // The occupied job, else the one this page follows, else a recent one.
      const latest = nextList.jobs[0]
      const recent = latest && !dismissed.current.has(latest.id) && Date.now() - latest.updatedAt < RECENT_MS ? latest.id : null
      const target = nextList.occupiedJobId || pinnedFocus.current || recent
      const job = target ? await transfersApi.get(target) : null
      if (read === latestLoad.current) setFocus(job)
    } catch (error) {
      if (read === latestLoad.current) setLoadError(error)
    } finally {
      if (read === latestLoad.current) setLoading(false)
    }
  }, [])
  // A different administrator can change the occupied slot or freeze while this form is hidden.
  useEffect(() => { if (active) void load() }, [active, load, refreshRequest])
  useEffect(() => {
    const onChanged = () => { void refreshAgents() }
    window.addEventListener(AGENTS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(AGENTS_CHANGED_EVENT, onChanged)
  }, [refreshAgents])

  /** A job as the server returned it after an action or a poll. */
  const showJob = useCallback((job: TransferJob) => {
    const previous = focusRef.current
    pinnedFocus.current = job.id
    setFocus(job)
    setJobs(current => current.some(entry => entry.id === job.id) ? current.map(entry => entry.id === job.id ? { ...entry, ...job } : entry) : [job, ...current])
    // A new state can freeze or unfreeze an Agent, or add one.
    if (previous?.id !== job.id || previous.state !== job.state || previous.cleanupPending !== job.cleanupPending) {
      notifyAgentsChanged()
      void transfersApi.list(0, 20).then(next => setList(next)).catch(() => {})
    }
  }, [])

  // Poll the shown job while the server works on it; transient failures (a restart) back off.
  useEffect(() => {
    if (!focus || !isWorking(focus)) { setReconnecting(false); return }
    let active = true
    let failures = 0
    let timer = 0
    const poll = async () => {
      try {
        const next = await transfersApi.get(focus.id)
        if (!active) return
        failures = 0
        setReconnecting(false)
        if (next.updatedAt !== focus.updatedAt || next.state !== focus.state || next.cleanupPending !== focus.cleanupPending || JSON.stringify(next.progress) !== JSON.stringify(focus.progress) || next.missingParts?.length !== focus.missingParts?.length) showJob(next)
        else timer = window.setTimeout(poll, POLL_MS)
      } catch (error) {
        if (!active) return
        if (error instanceof TransferError && error.status === 404) { pinnedFocus.current = null; void load(); return }
        failures += 1
        setReconnecting(true)
        timer = window.setTimeout(poll, Math.max(POLL_MS, retryDelay(failures - 1, error instanceof TransferError ? error : undefined)))
      }
    }
    timer = window.setTimeout(poll, POLL_MS)
    return () => { active = false; window.clearTimeout(timer) }
  }, [focus, load, showJob])

  // A ready file expires at a known time; read the job again then.
  useEffect(() => {
    if (!focus?.expiresAt || isWorking(focus) || focus.state !== 'ready') return
    const delay = focus.expiresAt - Date.now() + 1000
    if (delay > 2 ** 31 - 1) return
    const timer = window.setTimeout(() => { void transfersApi.get(focus.id).then(showJob).catch(() => {}) }, Math.max(1000, delay))
    return () => window.clearTimeout(timer)
  }, [focus, showJob])
  usePreviewExpiry(focus, showJob)

  // Checking a newly chosen import file holds the slot before the server has a job for it.
  const importHashing = useImportHashing()
  const occupied = !!list?.occupiedJobId || importHashing
  // A ready file keeps the slot after it is downloaded, until it is discarded or expires.
  const occupying = list?.occupiedJobId ? (focus?.id === list.occupiedJobId ? focus : jobs.find(job => job.id === list.occupiedJobId)) : null
  const occupiedByFile = occupying?.state === 'ready' && !occupying.cleanupPending
  const occupiedHint = failedUploadHolds(occupying) ?? (occupiedByFile ? 'ready' : 'working')
  const canStart = capability.admissions && !occupied
  const selected = agents.find(agent => agent.id === exportAgent)
  const backupBlocked = exportMode === 'backup' && !!selected?.frozenForTransfer

  const startExport = async () => {
    if (!exportAgent || backupBlocked) return
    setExporting(true)
    setExportError(null)
    const requestId = newRequestId()
    try {
      showJob(await withRetry(() => transfersApi.createExport({ requestId, agent: exportAgent, mode: exportMode })))
    } catch (error) {
      setExportError({ ...describeError(error), ...(error instanceof TransferError ? { code: error.code, sessionIds: error.sessionIds } : {}) })
      if (error instanceof TransferError && error.code === 'job_occupied') void load()
    } finally {
      setExporting(false)
    }
  }

  const exportAgain = (agent: string, mode: 'migrate' | 'backup') => {
    setExportAgent(agent)
    setExportMode(mode)
    exportSection.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  const discarded = () => {
    if (focus) clearUpload(focus.id)
    if (focus) dismissed.current.add(focus.id)
    pinnedFocus.current = null
    setFocus(null)
    notifyAgentsChanged()
    void load()
  }

  const loadMore = async () => {
    if (list?.nextOffset == null) return
    try {
      const next = await transfersApi.list(list.nextOffset, 20)
      setList(current => current ? { ...current, nextOffset: next.nextOffset } : next)
      setJobs(current => [...current, ...next.jobs.filter(job => !current.some(entry => entry.id === job.id))])
    } catch { /* Show more stays available. */ }
  }

  const pick = async (id: string) => {
    setPickError(null)
    try { pinnedFocus.current = id; setFocus(await transfersApi.get(id)) } catch (error) { setPickError(describeError(error).message) }
  }

  if (loadError instanceof TransferError && loadError.status === 403) return <div data-agent-transfers data-agent-transfers-forbidden className="flex flex-col gap-2">
    <p role="alert" className={alertClass}>{t('agentTransfers.forbidden')}</p>
  </div>

  const frozenAgents = agents.filter(agent => agent.frozenForTransfer)
  // An Agent is unfrozen only after its export snapshot finishes or is cancelled.
  const snapshotAgent = focus?.operation === 'export' && (focus.state === 'queued' || focus.state === 'exporting') ? focus.agent : null
  const history = jobs.filter(job => job.id !== focus?.id)

  return <div className="flex flex-col gap-6" data-agent-transfers>
    <section>
      <p className="text-sm text-fw-text">{t(capability.import ? 'agentTransferImport.panelSubtitle' : 'agentTransfers.subtitle')}</p>
      {!capability.admissions && <p role="status" data-transfer-admissions-closed className="mt-4 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-sm text-fw-warning">{t('agentTransfers.admissionsClosed')}</p>}
      {!list && loading && <p role="status" className="mt-4 text-sm text-fw-text-muted">{t('agentTransfers.loading')}</p>}
      {!loading && loadError !== null && <div role="alert" data-transfers-load-failed className={`${alertClass} mt-4 flex flex-wrap items-center gap-3`}>
        <span>{t('agentTransfers.loadFailed')}</span>
        <button type="button" className="underline" onClick={() => void load()}>{t('agentTransfers.retryLoad')}</button>
      </div>}
      {focus && <div className="mt-4">
        <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-fw-text-muted">{t('agentTransfers.job.current')}</h3>
        {focus.operation === 'import'
          ? <AgentTransferImportJob job={focus} agents={agents} capability={capability} reconnecting={reconnecting} onJob={showJob} onDiscarded={discarded} />
          : <AgentTransferJob job={focus} agents={agents} capability={capability} reconnecting={reconnecting} onJob={showJob} onDiscarded={discarded} onExportAgain={exportAgain} unfreeze={unfreeze} />}
      </div>}
    </section>

    {list && <section ref={exportSection} className={sectionClass} data-transfer-export>
      <h2 className={headingClass}>{t('agentTransfers.export.title')}</h2>
      {!capability.export ? <p className="mt-2 text-sm text-fw-text-muted" data-transfer-export-unavailable>{t('agentTransfers.export.unavailable')}</p> : <form className="mt-4 flex flex-col gap-4" noValidate onSubmit={event => { event.preventDefault(); void startExport() }}>
        <div className="max-w-md">
          <label className="block text-sm font-medium text-fw-text-strong" htmlFor="agent-transfer-export-agent">{t('agentTransfers.export.agent')}</label>
          <Select id="agent-transfer-export-agent" className={`${inputClass} mt-1`} value={exportAgent} disabled={exporting || agents.length === 0}
            onChange={value => { setExportAgent(value); setExportError(null) }}
            options={[{ value: '', label: t('agentTransfers.export.chooseAgent') }, ...agents.map(agent => {
              const label = agent.displayName?.trim() && agent.displayName.trim() !== agent.id ? `${agent.displayName.trim()} (${agent.id})` : agent.id
              return { value: agent.id, label: agent.frozenForTransfer ? t('agentTransfers.export.frozenOption', { name: label }) : label }
            })]} />
          {agents.length === 0 && <p className="mt-1 text-xs text-fw-text-muted">{t('agentTransfers.export.noAgents')}</p>}
        </div>
        <fieldset disabled={exporting}>
          <legend className="text-sm font-medium text-fw-text-strong">{t('agentTransfers.export.type')}</legend>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {(['migrate', 'backup'] as const).map(mode => <label key={mode} data-transfer-mode={mode}
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm ${exportMode === mode ? 'border-fw-accent-border bg-fw-accent-surface/50' : 'border-fw-border hover:bg-fw-hover'}`}>
              <input type="radio" name="agent-transfer-mode" value={mode} checked={exportMode === mode} onChange={() => { setExportMode(mode); setExportError(null) }} className="mt-0.5 h-4 w-4 shrink-0 accent-fw-accent" />
              <span>
                <span className="block font-medium text-fw-text-strong">{t(mode === 'migrate' ? 'agentTransfers.export.migrate' : 'agentTransfers.export.backup')}</span>
                <span className="mt-0.5 block text-xs text-fw-text">{t(mode === 'migrate' ? 'agentTransfers.export.migrateHint' : 'agentTransfers.export.backupHint')}</span>
              </span>
            </label>)}
          </div>
          {backupBlocked && <p className="mt-2 text-xs text-fw-warning" data-transfer-backup-frozen>{t('agentTransfers.export.backupFrozen')}</p>}
        </fieldset>
        <div role="note" data-transfer-credentials className="flex gap-2.5 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2.5 text-sm text-fw-text-strong">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-fw-warning" aria-hidden="true" />
          <div>
            <p className="font-medium">{t('agentTransfers.export.credentialsTitle')}</p>
            <p className="mt-0.5 text-fw-text">{t('agentTransfers.export.credentialsBody')}</p>
          </div>
        </div>
        <p className="text-xs text-fw-text-muted">{t('agentTransfers.export.freezeNote')}</p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" data-transfer-export-submit className={primaryButtonClass} disabled={!canStart || !exportAgent || exporting || backupBlocked}>
            {exporting ? t('agentTransfers.export.submitting') : t('agentTransfers.export.submit')}
          </button>
          {occupied && capability.admissions && <span className="text-xs text-fw-text-muted" data-transfer-occupied={occupiedHint}>{t(OCCUPIED_HINTS[occupiedHint])}</span>}
        </div>
        {exportError && <div role="alert" data-transfer-export-error className={alertClass}>
          <p>{exportError.message}</p>
          {exportError.detail && <p className="mt-0.5 text-xs">{exportError.detail}</p>}
          {!!exportError.sessionIds?.length && <div className="mt-1"><SessionIdList code={exportError.code} ids={exportError.sessionIds} itemClass="bg-fw-surface" /></div>}
        </div>}
      </form>}
    </section>}

    {list && capability.import && <AgentTransferImportSection className={sectionClass} headingClass={headingClass} alertClass={alertClass} canStart={canStart}
      occupied={occupied && occupiedHint} admissions={capability.admissions} onJob={showJob} />}

    {frozenAgents.length > 0 && <section className={sectionClass} data-transfer-frozen>
      <h2 className={headingClass}>{t('agentTransfers.frozen.title')}</h2>
      <p className="mt-1 text-sm text-fw-text">{t('agentTransfers.frozen.body')}</p>
      <ul className="mt-3 overflow-hidden rounded-lg border border-fw-border bg-fw-surface">
        {frozenAgents.map(agent => {
          const name = agentLabel(agents, agent.id)
          return <li key={agent.id} data-transfer-frozen-agent={agent.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-fw-border px-4 py-3 first:border-t-0">
            <Snowflake className="h-4 w-4 shrink-0 text-fw-info" aria-hidden="true" />
            <div className="min-w-0 flex-1 basis-40">
              <div className="truncate text-sm font-medium text-fw-text-strong">{name}</div>
              {name !== agent.id && <div className="truncate font-mono text-xs text-fw-text-muted">{agent.id}</div>}
            </div>
            {agent.id !== snapshotAgent && <button type="button" className={secondaryButtonClass} disabled={unfreeze.busy === agent.id} aria-label={t('agentTransfers.unfreezeLabel', { agent: name })}
              onClick={() => void unfreeze.unfreeze(agent.id, name)}>{unfreeze.busy === agent.id ? t('agentTransfers.unfreezing') : t('agentTransfers.unfreeze')}</button>}
            {unfreeze.error?.agent === agent.id && <p role="alert" className="basis-full text-sm text-fw-danger">{unfreeze.error.message}</p>}
          </li>
        })}
      </ul>
    </section>}

    {history.length > 0 && <section className={sectionClass} data-transfer-history>
      <h2 className={headingClass}>{t('agentTransfers.history.title')}</h2>
      <ul className="mt-3 overflow-hidden rounded-lg border border-fw-border bg-fw-surface" aria-label={t('agentTransfers.history.title')}>
        {history.map(job => {
          // Exports name the local Agent; imports the name they arrive under, else the package's.
          const agent = job.operation === 'import' ? job.importAs || job.agent || '' : job.agent ? agentLabel(agents, job.agent) : ''
          return <li key={job.id} className="border-t border-fw-border first:border-t-0">
            <button type="button" data-transfer-history-job={job.id} title={t('agentTransfers.history.show')} onClick={() => void pick(job.id)}
              className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-fw-hover">
              <span className="text-sm font-medium text-fw-text-strong">{t(job.operation === 'import' ? 'agentTransferImport.history.label' : 'agentTransfers.history.export')}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-fw-text">{agent}</span>
              <StatePill state={job.state} />
              <span className="shrink-0 text-xs tabular-nums text-fw-text-muted">{formatRelativeTime(job.updatedAt)}</span>
            </button>
          </li>
        })}
      </ul>
      {list?.nextOffset != null && <button type="button" className="mt-2 text-sm font-medium text-fw-accent hover:underline" onClick={() => void loadMore()}>{t('agentTransfers.history.more')}</button>}
      {pickError && <p role="alert" className={`${alertClass} mt-3`}>{pickError}</p>}
    </section>}
  </div>
}
