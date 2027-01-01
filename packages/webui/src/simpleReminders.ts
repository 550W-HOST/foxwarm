// Simple mode's Reminders: the timers of the topics' Agent in plain words (what, when, repeats).
import { API_BASE_PATH } from './config'
import { formatDateTime, t } from './i18n'
import { timerAction, timerOwnerAgent, type TimerRow } from './systemTimers'
import { repeatText, timerRepeat } from './timerRepeat'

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

/**
 * The row's second line: how it repeats and when it next fires, or that it is paused. A repeat whose
 * time can't be stated here (`timerRepeat`) only says that it repeats, with the next run's full date.
 */
export function reminderSchedule(timer: TimerRow, now = Date.now()): { text: string; paused: boolean } {
  const cron = timer.mode === 'cron'
  const shape = cron ? timerRepeat(timer) : null
  const words = shape && repeatText(shape)
  const repeat = shape && (words ?? t('simple.reminders.repeat.custom'))
  // A repeat that names its time only needs the next day; the others need the time too.
  const dayOnly = shape?.kind === 'daily' || shape?.kind === 'weekdays' || shape?.kind === 'weekly' || shape?.kind === 'monthly'
  if (timer.paused) return { text: words ? t('simple.reminders.pausedRepeat', { repeat: words }) : t('simple.reminders.paused'), paused: true }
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
