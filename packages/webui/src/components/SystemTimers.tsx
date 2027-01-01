import { SystemSplit, useSystemSplit } from './SystemSplit'
import {
  SYSTEM_INSPECTOR_HEADING_CLASS, SYSTEM_INSPECTOR_SECTION_CLASS, SystemInspectorField, SystemOutcomeBadge,
  useLiveSystemRows, useSystemRelativeTime,
} from './SystemShared'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlarmClock, Bot, ChevronDown, ChevronRight, Code2, ExternalLink, ListFilter, MessageSquare, Pause, Pencil, Play, Plus, Search, Trash2, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useWebUiMode } from '../webUiMode'
import { useTimeZoneName } from '../timeZoneNames'
import FileViewerDialog from './FileViewerDialog'
import EmptyState from './EmptyState'
import SaveBar from './SaveBar'
import { useConfirm } from './ConfirmDialog'
import { draftInMain } from '../sessionDraft'
import { ManagementSectionActions } from '../management/sectionActions'
import { TIMER_EXAMPLES } from '../timerExamples'
import ContextMenu from './ContextMenu'
import Select from './Select'
import {
  TIMER_OUTCOME_LABELS, TIMER_STATE_OPTIONS, buildTimerUpdate, filterTimers, formatTimerTime, lastTimerRun, orderTimers, timerAction,
  timerOutcomeTone, timerOwnerAgent, timerState, timerSummary, timerTarget, toLocalInput,
  type TimerAction, type TimerEditDraft, type TimerOwner, type TimerRow, type TimerRun, type TimerStateFilter,
} from '../systemTimers'
import { repeatText, timerRepeat } from '../timerRepeat'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'

async function timerRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}${path}`, init ? { ...init, headers: { 'Content-Type': 'application/json' } } : undefined)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || t('systemTimers.error.request', { status: response.status }))
  return payload as T
}

export const updateTimer = (timer: TimerRow, body: Record<string, unknown>) =>
  timerRequest<{ timer: TimerRow }>(`/timers/${encodeURIComponent(timer.id)}`, { method: 'PATCH', body: JSON.stringify({ sessionId: timer.sessionId, ...body }) }).then(payload => payload.timer)

/** `Time zone: UTC−05:00 · New York`, with the IANA name on hover. */
function TimeZoneLabel({ zone, className }: { zone: string; className?: string }) {
  const name = useTimeZoneName(zone)
  return <span className={className} title={zone} data-time-zone={zone}>{t('systemTimers.timeZone', { zone: name?.short ?? zone })}</span>
}

const SCHEDULE_KINDS = [
  { value: 'keep', label: 'systemTimers.schedule.keep' },
  { value: 'cron', label: 'systemTimers.schedule.cron' },
  { value: 'at', label: 'systemTimers.schedule.at' },
  { value: 'after', label: 'systemTimers.schedule.after' },
] as const

const timerActionOptions = () => [
  { value: '', label: t('systemTimers.filter.allActions') },
  { value: 'message', label: t('systemTimers.action.message') },
  { value: 'toolscript', label: 'ToolScript' },
]

const loadTimers = (sessionId?: string) =>
  timerRequest<{ timers: TimerRow[] }>(`/timers${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`).then(payload => payload.timers || [])

export function useTimerList(sessionId?: string) {
  const load = useCallback(() => loadTimers(sessionId), [sessionId])
  const { rows: timers, setRows: setTimers, loaded, error, reload } = useLiveSystemRows(load, 'timers-changed')
  return { timers, setTimers, loaded, error, reload }
}

const ActionIcon = ({ timer }: { timer: TimerRow }) => timerAction(timer) === 'toolscript'
  ? <Code2 aria-label="ToolScript" className="h-4 w-4 shrink-0 text-fw-special" />
  : <MessageSquare aria-label={t('systemTimers.action.message')} className="h-4 w-4 shrink-0 text-fw-accent" />

/** The common repeats read in words; any other schedule shows its cron expression. */
export function scheduleText(timer: TimerRow, now: number) {
  const repeat = timer.mode === 'cron' ? repeatText(timerRepeat(timer)) : null
  if (repeat) return timer.paused ? t('systemTimers.scheduleText.plainPaused', { repeat })
    : timer.nextRunAt ? t('systemTimers.scheduleText.plainNext', { repeat, time: formatTimerTime(timer.nextRunAt, now, timer.timeZone) })
      : t('systemTimers.scheduleText.plainUnscheduled', { repeat })
  if (timer.paused) return timer.mode === 'cron' ? t('systemTimers.scheduleText.repeatsPaused', { cron: timer.cron || '' }) : t('systemTimers.scheduleText.oncePaused', { time: timer.at ? formatTimerTime(timer.at, now, timer.timeZone) : '—' })
  if (timer.mode === 'cron') return timer.nextRunAt ? t('systemTimers.scheduleText.repeatsNext', { cron: timer.cron || '', time: formatTimerTime(timer.nextRunAt, now, timer.timeZone) }) : t('systemTimers.scheduleText.repeatsUnscheduled', { cron: timer.cron || '' })
  return timer.at ? t('systemTimers.scheduleText.onceAt', { time: formatTimerTime(timer.at, now, timer.timeZone) }) : t('systemTimers.scheduleText.once')
}

function StateBadge({ timer }: { timer: TimerRow }) {
  useI18n()
  const state = timerState(timer)
  return state === 'paused' ? <SystemOutcomeBadge tone="warning">{t('systemTimers.state.paused')}</SystemOutcomeBadge> : state === 'scheduled' ? <SystemOutcomeBadge tone="active">{t('systemTimers.state.scheduled')}</SystemOutcomeBadge> : <SystemOutcomeBadge tone="muted">{t('systemTimers.state.notScheduled')}</SystemOutcomeBadge>
}

export function RunBadge({ run }: { run?: TimerRun }) {
  useI18n()
  if (!run) return <SystemOutcomeBadge tone="muted">{t('systemTimers.noRuns')}</SystemOutcomeBadge>
  return <SystemOutcomeBadge tone={timerOutcomeTone(run.outcome)} title={run.error}>{TIMER_OUTCOME_LABELS[run.outcome] ? t(TIMER_OUTCOME_LABELS[run.outcome]) : run.outcome}</SystemOutcomeBadge>
}

function TimerRowCard({ timer, owner, selected, now, onSelect }: { timer: TimerRow; owner?: TimerOwner; selected: boolean; now: number; onSelect: () => void }) {
  useI18n()
  return (
    <button type="button" onClick={onSelect} data-system-timer-id={timer.id} data-system-timer-selected={selected || undefined}
      className={`w-full rounded-fw-md border px-3 py-2.5 text-left outline-none transition-colors duration-fw focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring ${selected ? 'border-fw-accent-border bg-fw-accent-surface' : 'border-fw-border bg-fw-surface hover:bg-fw-hover'}`}>
      <div className="flex min-w-0 items-center gap-2">
        <ActionIcon timer={timer} />
        <span className="min-w-0 flex-1 truncate text-fw-ui font-medium text-fw-text-strong">{timerSummary(timer)}</span>
        <StateBadge timer={timer} />
      </div>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-6 text-fw-small text-fw-text-muted">
        <span className="min-w-0 truncate">{scheduleText(timer, now)}</span>
        <span className="min-w-0 truncate"><Bot className="mr-1 inline h-3 w-3" />{owner?.displayName || timer.sessionId}</span>
        <RunBadge run={lastTimerRun(timer)} />
      </div>
    </button>
  )
}

const buttonClass = 'fw-button fw-button-compact'

function TimerEditor({ timer, onCancel, onSave }: { timer: TimerRow; onCancel: () => void; onSave: (body: Record<string, unknown>) => Promise<void> }) {
  useI18n()
  const [kind, setKind] = useState<'keep' | 'cron' | 'at' | 'after'>('keep')
  const [cron, setCron] = useState(timer.cron || '')
  const [draftTime, setLocal] = useState<string>()
  const local = draftTime ?? toLocalInput(timer.at, timer.timeZone)
  const [seconds, setSeconds] = useState('3600')
  const [message, setMessage] = useState(timer.message || '')
  const [script, setScript] = useState(JSON.stringify(timer.script || {}, null, 2))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const dirty = kind !== 'keep' || (timerAction(timer) === 'message' ? message !== (timer.message || '') : script !== JSON.stringify(timer.script || {}, null, 2))
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const draft: TimerEditDraft = {
      schedule: kind === 'cron' ? { kind, cron } : kind === 'at' ? { kind, local } : kind === 'after' ? { kind, seconds } : { kind },
      ...(timerAction(timer) === 'message' ? { message } : { script }),
    }
    let body: Record<string, unknown>
    try { body = buildTimerUpdate(timer, draft) } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return }
    setSaving(true); setError('')
    try { await onSave(body) } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) } finally { setSaving(false) }
  }
  const input = 'w-full rounded-md border border-fw-border bg-fw-surface px-2.5 py-1.5 text-xs text-fw-text-strong outline-none focus:border-fw-accent-border'
  return (
    <form onSubmit={submit} className={SYSTEM_INSPECTOR_SECTION_CLASS} data-system-timer-editor>
      {timer.timeZone && <p className="mb-2 text-xs text-fw-text-muted"><TimeZoneLabel zone={timer.timeZone} /></p>}
      <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('systemTimers.edit.title')}</h3>
      <label className="mt-2 block text-xs text-fw-text-muted">{t('systemTimers.edit.schedule')}
        <Select aria-label={t('systemTimers.edit.schedule')} value={kind} onChange={value => setKind(value as typeof kind)} className={`${input} mt-1`} options={SCHEDULE_KINDS.map(option => ({ value: option.value, label: t(option.label) }))} />
      </label>
      {kind === 'cron' ? <input aria-label={t('systemTimers.edit.cron')} value={cron} onChange={event => setCron(event.target.value)} placeholder="0 9 * * 1-5" className={`${input} mt-2 font-mono`} /> : null}
      {kind === 'at' ? <input aria-label={t('systemTimers.edit.dateTime')} type="datetime-local" value={local} onChange={event => setLocal(event.target.value)} className={`${input} mt-2`} /> : null}
      {kind === 'after' ? <label className="mt-2 flex items-center gap-2 text-xs text-fw-text-muted"><input aria-label={t('systemTimers.edit.delay')} type="number" min="1" value={seconds} onChange={event => setSeconds(event.target.value)} className={input} />{t('systemTimers.edit.seconds')}</label> : null}
      {timerAction(timer) === 'message' ? (
        <label className="mt-3 block text-xs text-fw-text-muted">{t('systemTimers.action.message')}
          <textarea aria-label={t('systemTimers.action.message')} value={message} onChange={event => setMessage(event.target.value)} rows={4} className={`${input} mt-1`} />
        </label>
      ) : (
        <label className="mt-3 block text-xs text-fw-text-muted">{t('systemTimers.edit.script')}
          <textarea aria-label={t('systemTimers.edit.script')} value={script} onChange={event => setScript(event.target.value)} rows={7} spellCheck={false} className={`${input} mt-1 font-mono`} />
          <span className="mt-1 block text-[11px]">{t('systemTimers.edit.scriptHint')}</span>
        </label>
      )}
      <SaveBar dirty={dirty} saving={saving} submit onCancel={onCancel} cancelWhenClean surface="surface" className="mt-3"
        status={error ? <p role="alert" className="break-words text-fw-danger">{error}</p> : undefined} />
    </form>
  )
}

function TimerInspector({ timer, owner, now, onInspectSession, onOpenSession, onChanged, onDeleted }: {
  timer: TimerRow | null
  owner?: TimerOwner
  now: number
  onInspectSession: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
  onChanged: (timer: TimerRow) => void
  onDeleted: (timerId: string) => void
}) {
  useI18n()
  const [editing, setEditing] = useState(false)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [busy, setBusy] = useState(false)
  const repeat = timer?.mode === 'cron' ? repeatText(timerRepeat(timer)) : null
  const [error, setError] = useState('')
  const [run, setRun] = useState<{ runId: string; text: string; loading: boolean } | null>(null)
  useEffect(() => { setEditing(false); setError('') }, [timer?.id])
  if (!timer) {
    return (
      <aside className="rounded-fw-md border border-dashed border-fw-border-strong">
        <EmptyState variant="detail" icon={<AlarmClock />} title={t('systemTimers.inspector.emptyTitle')} description={t('systemTimers.inspector.emptyText')} />
      </aside>
    )
  }
  const update = async (body: Record<string, unknown>) => {
    onChanged(await updateTimer(timer, body))
  }
  const act = async (work: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await work() } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) } finally { setBusy(false) }
  }
  const remove = () => {
    setEditing(false)
    void confirm({
      title: t('systemTimers.inspector.deleteTitle'),
      body: <><p className="font-medium text-fw-text-strong">{timerSummary(timer)}</p><p className="mt-1 text-fw-text-muted">{t('systemTimers.inspector.deleteConfirm')}</p></>,
      confirmLabel: t('common.delete'),
      onConfirm: async () => {
        await timerRequest(`/timers/${encodeURIComponent(timer.id)}`, { method: 'DELETE', body: JSON.stringify({ sessionId: timer.sessionId }) })
        onDeleted(timer.id)
      },
    })
  }
  const openRun = async (runId: string) => {
    setRun({ runId, text: '', loading: true })
    try {
      const payload = await timerRequest<{ run: unknown }>(`/timers/${encodeURIComponent(timer.id)}/runs/${encodeURIComponent(runId)}?sessionId=${encodeURIComponent(timer.sessionId)}`)
      setRun(current => current?.runId === runId ? { runId, text: JSON.stringify(payload.run, null, 2), loading: false } : current)
    } catch (cause) {
      setRun(current => current?.runId === runId ? { runId, text: JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }, null, 2), loading: false } : current)
    }
  }
  const script = timer.script || {}
  const runs = timer.recentRuns || []
  return (
    <aside className="min-w-0 rounded-fw-md border border-fw-border bg-fw-surface p-4" data-system-timer-inspector={timer.id}>
      <div className="flex items-start gap-2">
        <ActionIcon timer={timer} />
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-fw-title font-semibold text-fw-text-strong">{timerSummary(timer)}</h2>
          <p className="mt-0.5 font-mono text-fw-small text-fw-text-muted">{timer.id}</p>
        </div>
        <StateBadge timer={timer} />
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => act(() => update({ paused: !timer.paused }))} className={buttonClass} data-system-timer-pause>
          {timer.paused ? <><Play className="h-3.5 w-3.5" /> {t('systemTimers.inspector.resume')}</> : <><Pause className="h-3.5 w-3.5" /> {t('systemTimers.inspector.pause')}</>}
        </button>
        <button type="button" disabled={busy} onClick={() => setEditing(true)} className={buttonClass}><Pencil className="h-3.5 w-3.5" /> {t('systemTimers.inspector.edit')}</button>
        <button type="button" disabled={busy} onClick={remove} className={`${buttonClass} fw-button-danger`} data-system-timer-delete><Trash2 className="h-3.5 w-3.5" /> {t('systemTimers.inspector.delete')}</button>
      </div>
      {timer.paused && timer.mode === 'once' && timer.at && timer.at <= now ? <p className="mt-2 text-xs text-fw-text-muted">{t('systemTimers.inspector.passed')}</p> : null}
      {error ? <p role="alert" className="mt-2 text-xs text-fw-danger">{error}</p> : null}
      {editing ? <TimerEditor key={timer.id} timer={timer} onCancel={() => setEditing(false)} onSave={async body => { await update(body); setEditing(false) }} /> : null}

      <section className={SYSTEM_INSPECTOR_SECTION_CLASS}>
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('systemTimers.edit.schedule')}</h3>
        <dl className="mt-1">
          {timer.mode === 'cron' ? <>
            {repeat && <SystemInspectorField label={t('systemTimers.field.repeats')}>{repeat}</SystemInspectorField>}
            <SystemInspectorField label={repeat ? t('systemTimers.edit.cron') : t('systemTimers.field.repeats')} mono>{timer.cron}</SystemInspectorField>
          </> : <SystemInspectorField label={t('systemTimers.field.onceAt')}>{timer.at ? formatTimerTime(timer.at, now, timer.timeZone) : '—'}</SystemInspectorField>}
          <SystemInspectorField label={t('systemTimers.field.nextRun')}>{timer.paused ? t('systemTimers.state.paused') : timer.nextRunAt ? formatTimerTime(timer.nextRunAt, now, timer.timeZone) : t('systemTimers.state.notScheduled')}</SystemInspectorField>
          {timer.lastTriggeredAt ? <SystemInspectorField label={t('systemTimers.field.lastFired')}>{formatTimerTime(timer.lastTriggeredAt, now, timer.timeZone)}</SystemInspectorField> : null}
        </dl>
      </section>

      <section className={SYSTEM_INSPECTOR_SECTION_CLASS}>
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('systemTimers.inspector.ownerAndAction')}</h3>
        <dl className="mt-1">
          <SystemInspectorField label={t('systemTimers.field.owner')}>
            <span className="flex min-w-0 items-center gap-1">
              <button type="button" onClick={() => onInspectSession(timer.sessionId)} className="min-w-0 truncate text-left text-fw-accent hover:underline" data-system-timer-owner={timer.sessionId}>{owner?.displayName || timer.sessionId}</button>
              <button type="button" aria-label={t('systemTimers.inspector.openOwner')} data-tooltip={t('system.sessions.open')} onClick={() => onOpenSession(timer.sessionId)} className="rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text"><ExternalLink className="h-3 w-3" /></button>
            </span>
          </SystemInspectorField>
          <SystemInspectorField label={t('systemTimers.field.agent')}>{timerOwnerAgent(timer, owner)}</SystemInspectorField>
          <SystemInspectorField label={t('systemTimers.field.action')}>{timerAction(timer) === 'toolscript' ? 'ToolScript' : t('systemTimers.action.message')}</SystemInspectorField>
          <SystemInspectorField label={t('systemTimers.field.target')}>{timerTarget(timer)}</SystemInspectorField>
          {timerAction(timer) === 'toolscript' ? <>
            {script.filePath ? <SystemInspectorField label={t('systemTimers.field.scriptFile')} mono>{script.filePath}</SystemInspectorField> : null}
            <SystemInspectorField label={t('systemTimers.field.sourceNode')}>{script.code !== undefined ? t('systemTimers.field.inline') : script.node || t('systemTimers.field.ownerNode')}</SystemInspectorField>
            <SystemInspectorField label={t('systemTimers.field.timeout')}>{t('format.duration.seconds', { seconds: script.timeoutSecs ?? 30 })}</SystemInspectorField>
            {script.code !== undefined ? <SystemInspectorField label={t('systemTimers.field.code')}><pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-fw-surface-sunken p-2 font-mono text-[11px]">{script.code}</pre></SystemInspectorField> : null}
          </> : <SystemInspectorField label={t('systemTimers.action.message')}><span className="whitespace-pre-wrap">{timer.message}</span></SystemInspectorField>}
        </dl>
      </section>

      <section className={SYSTEM_INSPECTOR_SECTION_CLASS}>
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('systemTimers.inspector.recent')}</h3>
        {runs.length ? (
          <ol className="mt-2 space-y-1.5" data-system-timer-runs>
            {runs.map((entry, index) => (
              <li key={`${entry.at}-${index}`} className="rounded-lg border border-fw-border-muted px-2.5 py-1.5 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <RunBadge run={entry} />
                  <span className="min-w-0 flex-1 truncate text-fw-text-muted">{formatTimerTime(entry.at, now, timer.timeZone)}</span>
                  {entry.runId ? <button type="button" onClick={() => { void openRun(entry.runId!) }} className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[11px] text-fw-accent hover:underline" data-system-timer-run={entry.runId}>{entry.runId}<ChevronRight className="h-3 w-3" /></button> : null}
                </div>
                {entry.error ? <p className="mt-1 break-words text-fw-danger">{entry.error}</p> : null}
              </li>
            ))}
          </ol>
        ) : <p className="mt-2 text-xs text-fw-text-muted">{timer.mode === 'cron' ? t('systemTimers.inspector.notFired') : t('systemTimers.inspector.onceRemoved')}</p>}
      </section>
      {run ? <FileViewerDialog title={t('systemTimers.inspector.scriptRun', { run: run.runId })} content={{ kind: 'text', text: run.text, language: 'json', loading: run.loading }} onClose={() => setRun(null)} /> : null}
      {confirmDialog}
    </aside>
  )
}

function useTimerOwners(timers: TimerRow[]) {
  const [owners, setOwners] = useState<Record<string, TimerOwner>>({})
  const ids = useMemo(() => [...new Set(timers.map(timer => timer.sessionId))].sort(), [timers])
  useEffect(() => {
    if (!ids.length) return
    const controller = new AbortController()
    const chunks = Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => ids.slice(index * 100, index * 100 + 100))
    void Promise.all(chunks.map(async chunk => {
      const response = await fetch(`${API_BASE_PATH}/session-list/by-id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: chunk, includePaths: false }), signal: controller.signal })
      if (!response.ok) return []
      const payload = await response.json() as { results?: Array<{ requestedId: string; session?: { displayName?: string; agent?: string } | null }> }
      return (payload.results || []).flatMap(item => item.session ? [[item.requestedId, { displayName: item.session.displayName?.trim() || undefined, agent: item.session.agent }] as const] : [])
    })).then(results => { if (!controller.signal.aborted) setOwners(Object.fromEntries(results.flat())) }).catch(() => {})
    return () => controller.abort()
  }, [ids.join('\0')])
  return owners
}

// Timers are set up in a Session: main opens with the request, or `/timer`, ready in its composer.
const timerPrompt = (example?: typeof TIMER_EXAMPLES[number]) => example ? t(example.prompt) : '/timer '

/** The header's New timer: the examples, or `/timer` to write one's own. */
function NewTimerMenu({ onCreate }: { onCreate: (text: string) => void }) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  // Choosing opens the Session; focus returning to this page would bring it back in front.
  const chosen = useRef(false)
  const create = (text: string) => { chosen.current = true; onCreate(text) }
  return (
    <ManagementSectionActions>
      <button type="button" data-system-timers-new aria-label={t('systemTimers.new')} data-tooltip aria-haspopup="menu" aria-expanded={!!trigger}
        onClick={event => { chosen.current = false; setTrigger(trigger ? null : event.currentTarget) }} className="fw-button fw-button-primary fw-button-compact">
        <Plus className="h-4 w-4" aria-hidden="true" /><span className="management-action-label">{t('systemTimers.new')}</span><ChevronDown className="management-action-label h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <ContextMenu open={!!trigger} anchor={trigger} trigger={trigger} preferredPlacement="bottom-end" title={t('systemTimers.new')} focusOnOpen
        onClose={() => { setTrigger(null); if (!chosen.current) trigger?.focus({ preventScroll: true }) }}
        entries={[
          { key: 'examples', type: 'header', label: t('systemTimers.new.fromExample') },
          ...TIMER_EXAMPLES.map(example => ({ key: example.id, label: t(example.title), detail: t(example.schedule), onSelect: () => create(timerPrompt(example)) })),
          { key: 'separator', type: 'separator' },
          { key: 'own', label: t('systemTimers.new.own'), onSelect: () => create(timerPrompt()) },
        ]} />
    </ManagementSectionActions>
  )
}

/** No timers yet: the examples as cards. */
function TimerExamples({ onCreate }: { onCreate: (text: string) => void }) {
  return (
    <div className="mx-auto max-w-[720px]" data-system-timers-examples>
      <EmptyState className="!pb-6" icon={<AlarmClock />} title={t('systemTimers.empty.title')} description={t('systemTimers.empty.text')} />
      <div className="grid gap-3 sm:grid-cols-2">
        {TIMER_EXAMPLES.map(example => {
          const Icon = example.icon
          return (
            <button key={example.id} type="button" data-system-timer-example={example.id} onClick={() => onCreate(timerPrompt(example))}
              className="flex min-w-0 items-start gap-3 rounded-fw-md border border-fw-border bg-fw-surface px-4 py-3 text-left transition-colors duration-fw hover:border-fw-border-strong hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring">
              <Icon className="mt-0.5 h-[18px] w-[18px] shrink-0 text-fw-text-muted" aria-hidden="true" />
              <span className="min-w-0"><span className="block text-fw-ui font-medium text-fw-text-strong">{t(example.title)}</span><span className="mt-0.5 block text-fw-small text-fw-text-muted">{t(example.schedule)} · {t(example.detail)}</span></span>
            </button>
          )
        })}
      </div>
      <div className="mt-4 flex justify-center"><button type="button" className="fw-button fw-button-ghost" onClick={() => onCreate(timerPrompt())} data-system-timers-create>{t('systemTimers.new.own')}</button></div>
    </div>
  )
}

export interface SystemTimersProps {
  phone: boolean
  /** A new value opens this timer's details. */
  request?: { id: string } | null
  onRequestShown?: () => void
  /** Shows only this Session's timers when set. */
  sessionFilter: string | null
  onSessionFilterChange: (sessionId: string | null) => void
  onInspectSession: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
}

export default function SystemTimers({ phone, request, onRequestShown, sessionFilter: sessionId, onSessionFilterChange, onInspectSession, onOpenSession }: SystemTimersProps) {
  useI18n()
  const split = useSystemSplit(phone)
  const { timers, loaded, error, reload, setTimers } = useTimerList()
  const owners = useTimerOwners(timers)
  const { timeZone } = useWebUiMode()
  const zone = timers[0]?.timeZone ?? timeZone
  const now = useSystemRelativeTime()
  const [query, setQuery] = useState('')
  const [agent, setAgent] = useState<string | null>(null)
  const [action, setAction] = useState<TimerAction | null>(null)
  const [state, setState] = useState<TimerStateFilter>('all')
  // The requested timer no longer exists.
  const [gone, setGone] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Choosing a Session's timers starts from its complete list.
  useEffect(() => {
    if (!sessionId) return
    setQuery(''); setAgent(null); setAction(null); setState('all')
  }, [sessionId])

  const agents = useMemo(() => [...new Set(timers.map(timer => timerOwnerAgent(timer, owners[timer.sessionId])))].sort(), [timers, owners])
  const visible = useMemo(() => orderTimers(filterTimers(timers, owners, { query, agent, action, state, sessionId })), [timers, owners, query, agent, action, state, sessionId])
  useEffect(() => {
    if (!loaded) return
    if (selectedId && visible.some(timer => timer.id === selectedId)) return
    setSelectedId(visible[0]?.id || null)
  }, [visible, selectedId, loaded])
  // After the default selection, which would otherwise replace it once the list loads.
  useEffect(() => {
    if (!request || !loaded) return
    const found = timers.some(timer => timer.id === request.id)
    clearFilters(); setGone(!found && !error)
    if (found) { setSelectedId(request.id); split.open() }
    onRequestShown?.()
  }, [request, loaded])
  const selected = timers.find(timer => timer.id === selectedId) || null
  const pausedCount = timers.filter(timer => timer.paused).length
  const failingCount = timers.filter(timer => lastTimerRun(timer)?.outcome === 'failed').length
  const select = 'w-full sm:w-auto'
  const summary = [
    t('systemTimers.summary.timers', { count: timers.length }),
    pausedCount ? t('systemTimers.summary.paused', { count: pausedCount }) : '',
    failingCount ? t('systemTimers.summary.failing', { count: failingCount }) : '',
  ].filter(Boolean).join(' · ')
  const filtered = !!(query || agent || action || state !== 'all' || sessionId)
  const clearFilters = () => { setQuery(''); setAgent(null); setAction(null); setState('all'); if (sessionId) onSessionFilterChange(null) }
  const create = (text: string) => { void draftInMain(text, onOpenSession) }
  const empty = loaded && !error && timers.length === 0

  return (
    <div className={split.narrow ? '' : 'h-full'} data-system-timers>
      <NewTimerMenu onCreate={create} />
      <SystemSplit split={split} name="timers" backLabel={t('system.section.timers')} detailWidth="minmax(340px,400px)"
        // Search and filters only help once there is something to filter.
        toolbar={empty ? undefined : <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto sm:flex-1">
          <label className="relative w-full sm:w-64 sm:shrink-0">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fw-text-muted" />
            <input value={query} onChange={event => setQuery(event.target.value)} aria-label={t('systemTimers.filter.search')} placeholder={t('systemTimers.filter.searchPlaceholder')} className="h-fw-control w-full rounded-fw-control border border-fw-border bg-fw-surface py-0 pl-9 pr-3 text-fw-control text-fw-text-strong outline-none hover:bg-fw-hover focus:border-fw-accent-border" />
          </label>
          <div className="grid w-full grid-cols-3 gap-1 sm:flex sm:w-auto sm:items-center">
          <Select variant="toolbar" aria-label={t('systemTimers.filter.agent')} value={agent || ''} onChange={value => setAgent(value || null)} className={select} options={[{ value: '', label: t('systemTimers.filter.allAgents') }, ...agents.map(item => ({ value: item, label: item }))]} />
          <Select variant="toolbar" aria-label={t('systemTimers.filter.action')} value={action || ''} onChange={value => setAction((value || null) as TimerAction | null)} className={select} options={timerActionOptions()} />
          <Select variant="toolbar" aria-label={t('systemTimers.filter.state')} value={state} onChange={value => setState(value as TimerStateFilter)} className={select} options={TIMER_STATE_OPTIONS.map(option => ({ value: option.id, label: t(option.label) }))} />
          </div>
          {sessionId ? (
            <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-fw-accent-surface px-2.5 py-1 text-xs text-fw-accent" data-system-timers-session-filter={sessionId}>
              <ListFilter className="h-3 w-3" /><span className="truncate">{t('systemTimers.filter.session', { session: owners[sessionId]?.displayName || sessionId })}</span>
              <button type="button" aria-label={t('systemTimers.filter.clearSession')} data-tooltip onClick={() => onSessionFilterChange(null)} className="rounded-full p-0.5 hover:bg-fw-hover"><X className="h-3 w-3" /></button>
            </span>
          ) : null}
        </div>
        <div className="text-fw-small tabular-nums text-fw-text-muted" data-system-summary="timers">
          {zone && <TimeZoneLabel zone={zone} />}{zone ? ' · ' : null}{summary}
        </div>
      </div>
      {error ? <div role="alert" className="flex items-center justify-between gap-3 rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-control text-fw-danger"><span>{error}</span><button type="button" onClick={() => { void reload() }} className="font-medium underline">{t('systemTimers.retry')}</button></div> : null}
      {gone ? <p role="status" data-system-gone className="rounded-fw-md border border-fw-border bg-fw-surface-subtle px-3 py-2 text-fw-control text-fw-text-muted">{t('systemTimers.gone')}</p> : null}
        </div>}
        list={<div className="space-y-2" data-system-timer-list>
          {visible.map(timer => <TimerRowCard key={timer.id} timer={timer} owner={owners[timer.sessionId]} selected={!split.narrow && timer.id === selectedId} now={now} onSelect={() => { setGone(false); setSelectedId(timer.id); split.open() }} />)}
          {empty ? (
            <TimerExamples onCreate={create} />
          ) : loaded && visible.length === 0 && !error ? (
            <EmptyState variant="filtered" title={t('systemTimers.noMatches')}
              action={filtered ? <button type="button" className="fw-button fw-button-ghost fw-button-compact" onClick={clearFilters}>{t('common.clearFilters')}</button> : null} />
          ) : null}
        </div>}
        detail={empty || (loaded && visible.length === 0) ? null : <TimerInspector
          timer={selected}
          owner={selected ? owners[selected.sessionId] : undefined}
          now={now}
          onInspectSession={onInspectSession}
          onOpenSession={onOpenSession}
          onChanged={timer => setTimers(current => current.map(item => item.id === timer.id ? timer : item))}
          onDeleted={timerId => setTimers(current => current.filter(item => item.id !== timerId))}
        />}
      />
    </div>
  )
}

/** Session inspector section: this Session's timers, with a link to System › Timers. */
export function SessionTimersSection({ sessionId, onShowTimers }: { sessionId: string; onShowTimers: (sessionId: string) => void }) {
  useI18n()
  const { timers, loaded, error } = useTimerList(sessionId)
  const now = useSystemRelativeTime()
  const ordered = useMemo(() => orderTimers(timers), [timers])
  return (
    <section className="mt-4 border-t border-fw-border-muted pt-4" data-session-timers={sessionId}>
      <div className="flex items-center justify-between gap-2">
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('system.section.timers')}</h3>
        <button type="button" onClick={() => onShowTimers(sessionId)} className="inline-flex items-center gap-0.5 text-xs font-medium text-fw-accent hover:underline" data-session-timers-open>
          {t('systemTimers.session.viewAll')}<ChevronRight className="h-3 w-3" />
        </button>
      </div>
      {error ? <p className="mt-2 text-xs text-fw-danger">{error}</p> : !loaded ? null : ordered.length === 0 ? <p className="mt-2 text-xs text-fw-text-muted">{t('systemTimers.session.none')}</p> : (
        <ul className="mt-2 space-y-1.5">
          {ordered.slice(0, 5).map(timer => (
            <li key={timer.id} className="rounded-lg border border-fw-border px-2.5 py-1.5 text-xs" data-session-timer-id={timer.id}>
              <div className="flex min-w-0 items-center gap-2"><ActionIcon timer={timer} /><span className="min-w-0 flex-1 truncate text-fw-text-strong">{timerSummary(timer)}</span>{timer.paused ? <SystemOutcomeBadge tone="warning">{t('systemTimers.state.paused')}</SystemOutcomeBadge> : null}</div>
              <div className="mt-0.5 truncate pl-6 text-fw-text-muted">{scheduleText(timer, now)}</div>
            </li>
          ))}
          {ordered.length > 5 ? <li className="text-xs text-fw-text-muted">{t('systemTimers.session.more', { count: ordered.length - 5 })}</li> : null}
        </ul>
      )}
    </section>
  )
}
