// System › Timers: list projection, filters and edit validation.
import { formatDateTime, t, type MessageKey } from './i18n'

export type TimerRunOutcome = 'delivered' | 'failed' | 'completed' | 'paused' | 'skipped' | 'interrupted'

export type TimerRun = {
  at: number
  outcome: TimerRunOutcome
  /** The Session that got the message; absent on results recorded before it was kept. */
  sessionId?: string
  runId?: string
  error?: string
}

export type TimerScript = {
  code?: string
  filePath?: string
  node?: string
  mode?: string
  timeoutSecs?: number
  args?: unknown
  argsJson?: string
}

export type TimerRow = {
  timeZone?: string
  id: string
  sessionId: string
  action?: 'message' | 'toolscript'
  message?: string
  script?: TimerScript
  cron?: string
  at?: number
  mode: 'cron' | 'once'
  nextRunAt: number | null
  paused: boolean
  newSession?: boolean
  sessionPrefix?: string
  agentName?: string
  createdAt?: number
  lastTriggeredAt?: number
  recentRuns?: TimerRun[]
}

export type TimerAction = 'message' | 'toolscript'
export type TimerStateFilter = 'all' | 'scheduled' | 'paused' | 'failing' | 'inactive'
export type TimerOwner = { displayName?: string; agent?: string }

export const TIMER_STATE_OPTIONS = [
  { id: 'all', label: 'systemTimers.state.all' },
  { id: 'scheduled', label: 'systemTimers.state.scheduled' },
  { id: 'paused', label: 'systemTimers.state.paused' },
  { id: 'failing', label: 'systemTimers.state.failing' },
  { id: 'inactive', label: 'systemTimers.state.notScheduled' },
] as const satisfies ReadonlyArray<{ id: TimerStateFilter; label: MessageKey }>

export const timerAction = (timer: TimerRow): TimerAction => timer.action === 'toolscript' ? 'toolscript' : 'message'

/** Agent of the owner Session: the catalog's answer when known, otherwise its ID prefix. */
export const timerOwnerAgent = (timer: TimerRow, owner?: TimerOwner) =>
  owner?.agent || (timer.sessionId.includes('/') ? timer.sessionId.slice(0, timer.sessionId.indexOf('/')) : 'main')

export const lastTimerRun = (timer: TimerRow): TimerRun | undefined => timer.recentRuns?.[0]

export function timerState(timer: TimerRow): Exclude<TimerStateFilter, 'all' | 'failing'> {
  if (timer.paused) return 'paused'
  return timer.nextRunAt ? 'scheduled' : 'inactive'
}

export const timerRunFailed = (timer: TimerRow) => lastTimerRun(timer)?.outcome === 'failed'

/** One-line summary of what the timer does. */
export function timerSummary(timer: TimerRow): string {
  if (timerAction(timer) === 'message') return (timer.message || '').replace(/\s+/g, ' ').trim() || t('systemTimers.summary.emptyMessage')
  const script = timer.script || {}
  if (script.code !== undefined) {
    const first = script.code.split('\n').map(line => line.trim()).find(line => line && !line.startsWith('#'))
    return first ? t('systemTimers.summary.inlineScriptLine', { line: first }) : t('systemTimers.summary.inlineScript')
  }
  return t('systemTimers.summary.scriptFile', { path: script.filePath || '' }).trim()
}

/** Whether the timer starts work in one of this Agent's Sessions. */
export const timerReachesAgent = (timer: TimerRow, agentId: string) =>
  (timer.newSession && timerAction(timer) === 'message' && timer.agentName || timerOwnerAgent(timer)) === agentId

export function timerTarget(timer: TimerRow): string {
  if (timerAction(timer) === 'toolscript') return t('systemTimers.target.script')
  if (!timer.newSession) return t('systemTimers.target.owner')
  return t('systemTimers.target.newSession', { agent: timer.agentName || 'main', prefix: timer.sessionPrefix || 'timer' })
}

export const TIMER_OUTCOME_LABELS = {
  delivered: 'systemTimers.outcome.delivered',
  failed: 'systemTimers.outcome.failed',
  completed: 'systemTimers.outcome.completed',
  paused: 'systemTimers.outcome.paused',
  skipped: 'systemTimers.outcome.skipped',
  interrupted: 'systemTimers.outcome.interrupted',
} as const satisfies Record<TimerRunOutcome, MessageKey>

export const timerOutcomeTone = (outcome: TimerRunOutcome) =>
  outcome === 'failed' ? 'danger'
    : outcome === 'paused' || outcome === 'skipped' || outcome === 'interrupted' ? 'warning' : 'success'

export function filterTimers(
  timers: TimerRow[],
  owners: Record<string, TimerOwner>,
  filters: { query: string; agent: string | null; action: TimerAction | null; state: TimerStateFilter; sessionId: string | null },
): TimerRow[] {
  const query = filters.query.trim().toLocaleLowerCase()
  return timers.filter(timer => {
    if (filters.sessionId && timer.sessionId !== filters.sessionId) return false
    if (filters.agent && timerOwnerAgent(timer, owners[timer.sessionId]) !== filters.agent) return false
    if (filters.action && timerAction(timer) !== filters.action) return false
    if (filters.state === 'failing' ? !timerRunFailed(timer) : filters.state !== 'all' && timerState(timer) !== filters.state) return false
    if (!query) return true
    const script = timer.script || {}
    return [timer.id, timer.sessionId, owners[timer.sessionId]?.displayName, timer.message, timer.cron, script.code, script.filePath, script.node, timer.agentName, timer.sessionPrefix]
      .some(text => typeof text === 'string' && text.toLocaleLowerCase().includes(query))
  })
}

/** Paused timers last; then by next run, soonest first; unscheduled after scheduled. */
export function orderTimers(timers: TimerRow[]): TimerRow[] {
  const rank = (timer: TimerRow) => timer.paused ? 2 : timer.nextRunAt ? 0 : 1
  return [...timers].sort((left, right) => rank(left) - rank(right)
    || (left.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (right.nextRunAt ?? Number.MAX_SAFE_INTEGER)
    || (left.createdAt ?? 0) - (right.createdAt ?? 0)
    || left.id.localeCompare(right.id))
}

export type TimerScheduleDraft =
  | { kind: 'keep' }
  | { kind: 'cron'; cron: string }
  | { kind: 'at'; local: string }
  | { kind: 'after'; seconds: string }

export type TimerEditDraft = {
  schedule: TimerScheduleDraft
  message?: string
  script?: string
}

/**
 * Builds the update request from an edit draft: only changed fields, with exactly one
 * schedule field when the schedule changes. Throws a user-facing message when invalid.
 */
export function buildTimerUpdate(timer: TimerRow, draft: TimerEditDraft): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  const schedule = draft.schedule
  if (schedule.kind === 'cron') {
    if (!schedule.cron.trim()) throw new Error(t('systemTimers.error.cron'))
    if (schedule.cron.trim() !== timer.cron) body.cron = schedule.cron.trim()
  } else if (schedule.kind === 'at') {
    // Hosted wall times are interpreted by the scheduler, including DST gaps and folds.
    const at = new Date(timer.timeZone ? `${schedule.local}Z` : schedule.local).getTime()
    if (!schedule.local || !Number.isFinite(at)) throw new Error(t('systemTimers.error.dateTime'))
    body.at = timer.timeZone ? schedule.local : at
  } else if (schedule.kind === 'after') {
    const seconds = Number(schedule.seconds)
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(t('systemTimers.error.seconds'))
    body.afterSeconds = seconds
  }
  if (timerAction(timer) === 'message') {
    if (draft.message !== undefined && draft.message !== (timer.message || '')) {
      if (!draft.message.trim()) throw new Error(t('systemTimers.error.message'))
      body.message = draft.message
    }
  } else if (draft.script !== undefined) {
    let script: unknown
    try {
      script = JSON.parse(draft.script)
    } catch {
      throw new Error(t('systemTimers.error.scriptObject'))
    }
    if (!script || typeof script !== 'object' || Array.isArray(script)) throw new Error(t('systemTimers.error.scriptObject'))
    if (JSON.stringify(script) !== JSON.stringify(timer.script || {})) body.script = script
  }
  if (!Object.keys(body).length) throw new Error(t('systemTimers.error.noChanges'))
  return body
}

/** Local `datetime-local` value for an epoch time. */
export function toLocalInput(epoch?: number | null, timeZone?: string): string {
  if (!epoch) return ''
  if (timeZone) {
    const formatter = new Intl.DateTimeFormat('en', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    const parts = Object.fromEntries(formatter.formatToParts(epoch).map(part => [part.type, part.value]))
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`
  }
  const date = new Date(epoch)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatTimerTime(epoch: number, now = Date.now(), timeZone?: string): string {
  const time = formatDateTime(epoch, { dateStyle: 'medium', timeStyle: 'short', timeZone })
  const diff = epoch - now
  const span = Math.abs(diff)
  const unit = span < 60_000 ? t('systemTimers.time.underMinute') : span < 3_600_000 ? t('format.age.minutes', { count: Math.round(span / 60_000) }) : span < 86_400_000 ? t('format.age.hours', { count: Math.round(span / 3_600_000) }) : t('format.age.days', { count: Math.round(span / 86_400_000) })
  return diff >= 0 ? t('systemTimers.time.future', { time, span: unit }) : t('systemTimers.time.past', { time, span: unit })
}
