// Locale-aware formatting. Words come from the catalog; numbers, dates and times use `Intl` with
// the formatting locale: the browser's own English variant (such as en-GB) while the UI is in
// English, otherwise the UI language.
import { getLocale, t } from './core'

const formatters = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat>()

export function formattingLocale(): string {
  const locale = getLocale()
  if (locale !== 'en') return locale
  const languages = typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language]
  return languages.find(language => /^en(?:-|$)/i.test(language || '')) || 'en-US'
}

function cached<T extends Intl.DateTimeFormat | Intl.NumberFormat>(kind: string, options: object, create: (locale: string) => T): T {
  const locale = formattingLocale()
  const key = `${kind}\0${locale}\0${JSON.stringify(options)}`
  let formatter = formatters.get(key) as T | undefined
  if (!formatter) {
    formatter = create(locale)
    formatters.set(key, formatter)
  }
  return formatter
}

const validTime = (timestamp: number) => !!timestamp && Number.isFinite(new Date(timestamp).getTime())

// What `Date.prototype.toLocaleString()` shows: numeric date and time with seconds.
const FULL_DATE_TIME: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }

/** A date or time with `Intl.DateTimeFormat` options; the default is the full numeric date and time. */
export function formatDateTime(timestamp: number | Date, options: Intl.DateTimeFormatOptions = FULL_DATE_TIME): string {
  return cached('date', options, locale => new Intl.DateTimeFormat(locale, options)).format(timestamp)
}

/**
 * When something happened or will happen, as Management pages show it: the medium date and the
 * time to the minute ("Dec 19, 2026, 8:47 AM", "2026年12月19日 08:47"), the same as Timers.
 * `seconds` adds seconds where they matter, such as a position in a log.
 */
export function formatEventTime(timestamp: number | Date, seconds = false): string {
  return formatDateTime(timestamp, { dateStyle: 'medium', timeStyle: seconds ? 'medium' : 'short' })
}

/** A count with the locale's digit grouping. */
export function formatCount(value: number, options: Intl.NumberFormatOptions = {}): string {
  return cached('number', options, locale => new Intl.NumberFormat(locale, options)).format(value)
}

const COMPACT_COUNT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

/**
 * A token count or other large count in short form, the same on every page and in every language:
 * 950, 12.3K, 1.2M, as model specs and prices write token counts. Exact counts belong in tooltips
 * and details.
 */
export function formatCompactCount(value: number): string {
  return COMPACT_COUNT.format(value)
}

/** How long ago a past moment was, as lists show it: Now, 5m ago, 3h ago, 2d ago, then the date. */
export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  if (!validTime(timestamp)) return ''
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000))
  if (minutes < 1) return t('format.relative.now')
  if (minutes < 60) return t('format.relative.minutes', { count: minutes })
  if (minutes < 1440) return t('format.relative.hours', { count: Math.floor(minutes / 60) })
  if (minutes < 10080) return t('format.relative.days', { count: Math.floor(minutes / 1440) })
  return formatDateTime(timestamp, { month: 'short', day: 'numeric' })
}

/** A compact age for dense rows: now, 5m, 3h, 2d. */
export function formatAge(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000)
  if (minutes < 1) return t('format.age.now')
  if (minutes < 60) return t('format.age.minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('format.age.hours', { count: hours })
  return t('format.age.days', { count: Math.floor(hours / 24) })
}

/** A duration inside a sentence: 450ms, 12s, 7m, 5m 3s, 2h, 1h 5m. */
export function formatPhraseDuration(milliseconds: number): string {
  if (milliseconds < 1000) return t('format.duration.milliseconds', { milliseconds: Math.round(Math.max(0, milliseconds)) })
  const totalSeconds = Math.floor(milliseconds / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return minutes > 0 ? t('format.duration.hoursMinutes', { hours, minutes }) : t('format.duration.hours', { hours })
  if (minutes > 0) return seconds > 0 ? t('format.duration.minutesSeconds', { minutes, seconds }) : t('format.duration.minutes', { minutes })
  return t('format.duration.seconds', { seconds })
}

/** A phrase duration followed by its exact milliseconds, for timing tooltips. */
export const formatDetailedPhraseDuration = (milliseconds: number): string => t('format.duration.detailed', { duration: formatPhraseDuration(milliseconds), milliseconds: Math.round(milliseconds) })

/** A running duration: 12s, 5m 3s, 1h 5m. */
export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.floor(Math.max(0, milliseconds) / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return t('format.duration.hoursMinutes', { hours, minutes })
  if (minutes > 0) return t('format.duration.minutesSeconds', { minutes, seconds })
  return t('format.duration.seconds', { seconds })
}
