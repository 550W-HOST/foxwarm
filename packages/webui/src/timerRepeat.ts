// How a cron timer repeats, in words: shared by Simple mode's Reminders and the Timers pages.
import { formatDateTime, t, type MessageKey } from './i18n'
import type { TimerRow } from './systemTimers'

export type CronRepeat =
  | { kind: 'daily' | 'weekdays'; time: string }
  | { kind: 'weekly'; day: number; time: string }
  | { kind: 'monthly'; day: number; time: string }
  | { kind: 'hourly'; minute: number }
  | { kind: 'minutes'; every: number }
  | { kind: 'custom' }

const NUMBER = /^\d+$/
/** A wall-clock time in the page's own style (19:00, 7:00 PM), as the Timers pages write the next run. */
const clock = (hour: number, minute: number) => formatDateTime(Date.UTC(2000, 0, 1, hour, minute), { timeStyle: 'short', timeZone: 'UTC' })

/** The common cron shapes; anything else is `custom`. */
export function cronRepeat(cron: string | undefined): CronRepeat {
  const fields = (cron || '').trim().split(/\s+/)
  if (fields.length !== 5) return { kind: 'custom' }
  const [minute, hour, dom, month, dow] = fields
  if (month !== '*') return { kind: 'custom' }
  const every = /^\*\/(\d+)$/.exec(minute)
  // Every 45 minutes starts over each hour, so only divisors of an hour are that regular.
  if (every && 60 % Number(every[1]) === 0 && hour === '*' && dom === '*' && dow === '*') return { kind: 'minutes', every: Number(every[1]) }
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

const WEEKDAY_KEYS = ['systemTimers.day.0', 'systemTimers.day.1', 'systemTimers.day.2', 'systemTimers.day.3', 'systemTimers.day.4', 'systemTimers.day.5', 'systemTimers.day.6'] as const satisfies readonly MessageKey[]

/** The repeat in words, or null for a schedule without a short phrase. */
export function repeatText(repeat: CronRepeat): string | null {
  switch (repeat.kind) {
    case 'daily': return t('systemTimers.repeat.daily', { time: repeat.time })
    case 'weekdays': return t('systemTimers.repeat.weekdays', { time: repeat.time })
    case 'weekly': return t('systemTimers.repeat.weekly', { day: t(WEEKDAY_KEYS[repeat.day]), time: repeat.time })
    case 'monthly': return t('systemTimers.repeat.monthly', { day: repeat.day, time: repeat.time })
    case 'hourly': return t('systemTimers.repeat.hourly')
    case 'minutes': return t('systemTimers.repeat.minutes', { count: repeat.every })
    default: return null
  }
}

/** The wall-clock fields of an instant on this device. */
function wallClock(epoch: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { hourCycle: 'h23', hour: 'numeric', minute: 'numeric', day: 'numeric', weekday: 'short' }).formatToParts(epoch).map(part => [part.type, part.value]))
  return { hour: Number(parts.hour) % 24, minute: Number(parts.minute), date: Number(parts.day), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday) }
}

/** Whether a cron's own time and day are those of one of its runs on this device. */
function cronMatchesDevice(cron: string | undefined, run: number): boolean {
  const fields = (cron || '').trim().split(/\s+/)
  const shape = cronRepeat(cron)
  if (shape.kind === 'custom' || shape.kind === 'minutes') return shape.kind === 'minutes'
  const local = wallClock(run)
  if (Number(fields[0]) !== local.minute) return false
  if (shape.kind === 'hourly') return true
  if (Number(fields[1]) !== local.hour) return false
  if (shape.kind === 'weekly') return shape.day === local.weekday
  if (shape.kind === 'monthly') return shape.day === local.date
  return true
}

/**
 * How a cron timer repeats, when its time can be stated here. The time is that of the schedule's
 * zone: the space's, or on a server without one (`timeZone` absent) the server's own, which the page
 * isn't told. There it counts only when the next run (the last one while paused) falls at that time
 * on this device too; otherwise the repeat is `custom`.
 */
export function timerRepeat(timer: TimerRow): CronRepeat {
  const run = timer.nextRunAt ?? timer.lastTriggeredAt
  return timer.timeZone || run && cronMatchesDevice(timer.cron, run) ? cronRepeat(timer.cron) : { kind: 'custom' }
}
