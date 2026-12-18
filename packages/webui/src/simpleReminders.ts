// Simple mode's Reminders: the timers of the topics' Agent in plain words (what, when, repeats).
import { API_BASE_PATH } from './config'
import { formatDateTime, t, type MessageKey } from './i18n'
import { timerAction, timerOwnerAgent, type TimerRow } from './systemTimers'

/** The Agent whose top-level Sessions are the topics. */
const TOPIC_AGENT = 'main'

/** Timers owned by a topic or its background work, or that start a new topic. */
export const isTopicReminder = (timer: TimerRow) => timerOwnerAgent(timer) === TOPIC_AGENT

export async function loadReminders(): Promise<TimerRow[]> {
  const response = await fetch(`${API_BASE_PATH}/timers`)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
  const rows: TimerRow[] = Array.isArray(data?.timers) ? data.timers : []
  return orderReminders(rows.filter(isTopicReminder))
}

/** Soonest first, paused ones last. */
export function orderReminders(timers: readonly TimerRow[]): TimerRow[] {
  const rank = (timer: TimerRow) => timer.paused ? 2 : timer.nextRunAt ? 0 : 1
  return [...timers].sort((a, b) => rank(a) - rank(b) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.id.localeCompare(b.id))
}

/** What the reminder is: its message's first line, or a plain phrase for a scheduled script. */
export function reminderText(timer: TimerRow): string {
  if (timerAction(timer) !== 'message') return t('simple.reminders.scheduledCheck')
  const line = (timer.message || '').split('\n').map(part => part.trim()).find(Boolean)
  return line || t('simple.reminders.untitled')
}

export type CronRepeat =
  | { kind: 'daily' | 'weekdays'; time: string }
  | { kind: 'weekly'; day: number; time: string }
  | { kind: 'monthly'; day: number; time: string }
  | { kind: 'hourly'; minute: number }
  | { kind: 'minutes'; every: number }
  | { kind: 'custom' }

const NUMBER = /^\d+$/
/** A wall-clock time in the page's own style (19:00, 7:00 PM). */
const clock = (hour: number, minute: number) => formatDateTime(Date.UTC(2000, 0, 1, hour, minute), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })

/** The common cron shapes in words; anything else is a plain "repeats". */
export function cronRepeat(cron: string | undefined): CronRepeat {
  const fields = (cron || '').trim().split(/\s+/)
  if (fields.length !== 5) return { kind: 'custom' }
  const [minute, hour, dom, month, dow] = fields
  if (month !== '*') return { kind: 'custom' }
  const every = /^\*\/(\d+)$/.exec(minute)
  if (every && hour === '*' && dom === '*' && dow === '*') return { kind: 'minutes', every: Number(every[1]) }
  if (!NUMBER.test(minute)) return { kind: 'custom' }
  if (hour === '*' && dom === '*' && dow === '*') return { kind: 'hourly', minute: Number(minute) }
  if (!NUMBER.test(hour)) return { kind: 'custom' }
  const time = clock(Number(hour), Number(minute))
  if (dom === '*' && dow === '*') return { kind: 'daily', time }
  if (dom === '*' && (dow === '1-5' || dow === 'MON-FRI')) return { kind: 'weekdays', time }
  if (dom === '*' && NUMBER.test(dow)) return { kind: 'weekly', day: Number(dow) % 7, time }
  if (dow === '*' && NUMBER.test(dom)) return { kind: 'monthly', day: Number(dom), time }
  return { kind: 'custom' }
}

const WEEKDAY_KEYS = ['simple.reminders.day.0', 'simple.reminders.day.1', 'simple.reminders.day.2', 'simple.reminders.day.3', 'simple.reminders.day.4', 'simple.reminders.day.5', 'simple.reminders.day.6'] as const satisfies readonly MessageKey[]

export function repeatText(repeat: CronRepeat): string {
  switch (repeat.kind) {
    case 'daily': return t('simple.reminders.repeat.daily', { time: repeat.time })
    case 'weekdays': return t('simple.reminders.repeat.weekdays', { time: repeat.time })
    case 'weekly': return t('simple.reminders.repeat.weekly', { day: t(WEEKDAY_KEYS[repeat.day]), time: repeat.time })
    case 'monthly': return t('simple.reminders.repeat.monthly', { day: repeat.day, time: repeat.time })
    case 'hourly': return t('simple.reminders.repeat.hourly')
    case 'minutes': return t('simple.reminders.repeat.minutes', { count: repeat.every })
    default: return t('simple.reminders.repeat.custom')
  }
}

/** The calendar day of an instant in a zone, as a comparable number. */
function dayNumber(epoch: number, timeZone?: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(epoch).map(part => [part.type, part.value]))
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86_400_000
}

/** Today 18:00, Tomorrow 09:30, otherwise the short date with weekday: "Sat 20 Dec, 19:30". Without `withTime`, only the day. */
export function reminderWhen(epoch: number, now = Date.now(), timeZone?: string, withTime = true): string {
  const time = formatDateTime(epoch, { hour: 'numeric', minute: '2-digit', timeZone })
  const days = dayNumber(epoch, timeZone) - dayNumber(now, timeZone)
  if (days === 0) return withTime ? t('simple.reminders.today', { time }) : t('simple.reminders.todayDay')
  if (days === 1) return withTime ? t('simple.reminders.tomorrow', { time }) : t('simple.reminders.tomorrowDay')
  const date = formatDateTime(epoch, { month: 'short', day: 'numeric', weekday: 'short', timeZone })
  return withTime ? t('simple.reminders.onDate', { date, time }) : date
}

/** The wall-clock fields of an instant in a zone (the device's when absent). */
function wallClock(epoch: number, timeZone?: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: 'numeric', minute: 'numeric', day: 'numeric', weekday: 'short' }).formatToParts(epoch).map(part => [part.type, part.value]))
  return { hour: Number(parts.hour) % 24, minute: Number(parts.minute), date: Number(parts.day), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday) }
}

/** Whether a cron's own time and day are those of its next run on this device. */
function cronMatchesDevice(cron: string | undefined, next: number): boolean {
  const fields = (cron || '').trim().split(/\s+/)
  const shape = cronRepeat(cron)
  if (shape.kind === 'custom' || shape.kind === 'minutes') return shape.kind === 'minutes'
  const local = wallClock(next)
  if (Number(fields[0]) !== local.minute) return false
  if (shape.kind === 'hourly') return true
  if (Number(fields[1]) !== local.hour) return false
  if (shape.kind === 'weekly') return shape.day === local.weekday
  if (shape.kind === 'monthly') return shape.day === local.date
  return true
}

/**
 * The row's second line: how it repeats and when it next fires, or that it is paused. A cron's
 * time is its schedule's zone's: the space's, or on a server without one (`timeZone` absent) the
 * server's own. There it is shown only when the next run falls at that time on this device too;
 * otherwise the line says it repeats, with the next run's full local date and time.
 */
export function reminderSchedule(timer: TimerRow, now = Date.now()): { text: string; paused: boolean } {
  const cron = timer.mode === 'cron'
  const known = !cron || !!timer.timeZone || (!!timer.nextRunAt && cronMatchesDevice(timer.cron, timer.nextRunAt))
  const shape = cron ? (known ? cronRepeat(timer.cron) : { kind: 'custom' as const }) : null
  const repeat = shape ? repeatText(shape) : null
  if (cron && !known && timer.paused) return { text: t('simple.reminders.paused'), paused: true }
  // A repeat that names its time only needs the next day; the others need the time too.
  const dayOnly = shape?.kind === 'daily' || shape?.kind === 'weekdays' || shape?.kind === 'weekly' || shape?.kind === 'monthly'
  if (timer.paused) return { text: repeat ? t('simple.reminders.pausedRepeat', { repeat }) : t('simple.reminders.paused'), paused: true }
  if (!timer.nextRunAt) return { text: repeat ?? t('simple.reminders.notScheduled'), paused: false }
  const when = reminderWhen(timer.nextRunAt, now, timer.timeZone, !dayOnly)
  return { text: repeat ? t('simple.reminders.repeatNext', { repeat, when }) : when, paused: false }
}

/** Pause or resume, through the owner's ordinary update. */
export async function setReminderPaused(timer: TimerRow, paused: boolean) {
  const response = await fetch(`${API_BASE_PATH}/timers/${encodeURIComponent(timer.id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: timer.sessionId, paused }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
}

export async function deleteReminder(timer: TimerRow) {
  const response = await fetch(`${API_BASE_PATH}/timers/${encodeURIComponent(timer.id)}`, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: timer.sessionId }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
}
