// Readable time zone names: "UTC+08:00 · 中国标准时间 · 上海" for Asia/Shanghai. The offset and the
// localized name come from the browser's Intl data. Browsers don't localize cities, so Chinese
// cities come from a table generated from CLDR (scripts/generate-time-zone-cities.mjs), loaded
// only while the UI is Chinese; otherwise, and until it loads, the city is the last segment of the
// IANA name.
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { foldSearchText } from './components/selectSearch'
import { formattingLocale } from './i18n/format'
import { useI18n } from './i18n/react'

export type TimeZoneCities = Readonly<Record<string, string>>

export type TimeZoneName = {
  /** The IANA name as given. */
  id: string
  /** Offset from UTC at the reference time, in minutes. */
  offsetMinutes: number
  /** `UTC+08:00`, with a minus sign (U+2212) west of UTC. */
  offset: string
  /** The localized generic name, such as `China Standard Time`; absent when the browser only has an offset. */
  name?: string
  /** The city, absent for UTC and when the name already contains it. */
  city?: string
  /** Offset, name and city: `UTC+08:00 · China Standard Time · Shanghai`. */
  label: string
  /** Offset and city (or name): `UTC−05:00 · New York`. */
  short: string
  /** The browser's ID of this zone, when `id` is a saved alias listed in its place. */
  replaces?: string
}

const SEPARATOR = ' · '
const MINUS = '\u2212'
const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(locale: string, timeZone: string, timeZoneName: Intl.DateTimeFormatOptions['timeZoneName']) {
  const key = `${locale}\0${timeZone}\0${timeZoneName}`
  let cached = formatters.get(key)
  if (!cached) {
    cached = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName })
    formatters.set(key, cached)
  }
  return cached
}

const zoneNamePart = (format: Intl.DateTimeFormat, date: Date) => format.formatToParts(date).find(part => part.type === 'timeZoneName')?.value ?? ''

/** Minutes east of UTC at `date`; throws a RangeError for a zone the browser doesn't know. */
export function timeZoneOffsetMinutes(timeZone: string, date = new Date()): number {
  // en-US writes `GMT`, `GMT+8:00` style offsets whatever the UI language.
  const text = zoneNamePart(formatter('en-US', timeZone, 'longOffset'), date)
  const match = /^GMT(?:([+-])(\d{1,2}):?(\d{2})?)?$/.exec(text)
  if (!match) return 0
  const minutes = Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
  return match[1] === '-' ? -minutes : minutes
}

export function formatUtcOffset(minutes: number): string {
  const absolute = Math.abs(minutes)
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0')
  return `UTC${minutes < 0 ? MINUS : '+'}${hours}:${String(absolute % 60).padStart(2, '0')}`
}

/** The last segment of an IANA name, readable: `America/New_York` → `New York`. None for UTC and `Etc/*`. */
export function timeZoneIdCity(id: string): string | undefined {
  if (!id.includes('/') || id.startsWith('Etc/')) return undefined
  return id.slice(id.lastIndexOf('/') + 1).replace(/_/g, ' ')
}

// A name the browser builds from the offset alone (`GMT`, `GMT+05:00`) says nothing the offset doesn't.
const offsetOnly = (name: string) => !name || /^(?:GMT|UTC)(?:[+\-\u2212]\d|$)/.test(name)

/**
 * Names `id` in `locale`, with the offset at `date`. `cities` maps IANA names to the locale's
 * cities. Returns undefined when the browser doesn't know the zone.
 */
export function describeTimeZone(id: string, locale: string, cities?: TimeZoneCities, date = new Date()): TimeZoneName | undefined {
  let offsetMinutes: number
  let name: string | undefined
  try {
    offsetMinutes = timeZoneOffsetMinutes(id, date)
    name = zoneNamePart(formatter(locale, id, 'longGeneric'), date)
    if (offsetOnly(name)) name = zoneNamePart(formatter(locale, id, 'long'), date)
  } catch {
    return undefined
  }
  if (offsetOnly(name)) name = undefined
  let city = timeZoneIdCity(id) && (cities?.[id] ?? timeZoneIdCity(id))
  if (city && name && foldSearchText(name).includes(foldSearchText(city))) city = undefined
  const offset = formatUtcOffset(offsetMinutes)
  return {
    id,
    offsetMinutes,
    offset,
    ...(name ? { name } : {}),
    ...(city ? { city } : {}),
    label: [offset, name, city].filter(Boolean).join(SEPARATOR),
    short: [offset, city ?? name].filter(Boolean).join(SEPARATOR),
  }
}

/** The browser's zone for `id`: its own name for an alias (`Asia/Kolkata` → `Asia/Calcutta` in Chromium). */
export function resolveTimeZone(id: string): string | undefined {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: id }).resolvedOptions().timeZone } catch { return undefined }
}

export function supportedTimeZones(): string[] {
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
  return zones.includes('UTC') ? zones : ['UTC', ...zones]
}

/**
 * Text a search matches besides the label: the IANA name and the offset as people type it. A saved
 * alias also matches as the zone it stands in for: its ID and its city in `cities`.
 */
export function timeZoneSearchText(zone: TimeZoneName, cities?: TimeZoneCities): string {
  const hours = Math.trunc(Math.abs(zone.offsetMinutes) / 60)
  const minutes = Math.abs(zone.offsetMinutes) % 60
  const sign = zone.offsetMinutes < 0 ? '-' : '+'
  const compact = `${sign}${hours}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`
  const ids = zone.replaces ? [zone.id, zone.replaces] : [zone.id]
  const replacedCity = zone.replaces && (cities?.[zone.replaces] ?? timeZoneIdCity(zone.replaces))
  return [...ids, ...ids.map(id => id.replace(/[/_]/g, ' ')), replacedCity, `UTC${compact}`, `GMT${compact}`, `GMT${zone.offset.slice(3)}`].filter(Boolean).join(' ')
}

export type TimeZoneChoices = {
  /** The device's zone first, then by offset and label. */
  zones: TimeZoneName[]
  /** ID of the entry that is this device's zone. */
  device?: string
  /** The saved value when the browser can't name it; listed after the device's zone. */
  unknown?: string
}

/**
 * Every zone the browser lists, named in `locale`, with this `device`'s zone first, also when the
 * browser resolves it without listing it (`Etc/GMT-8` in Chromium). The saved `value` stands in
 * for the browser's entry of the same zone when it is an alias the browser doesn't list
 * (`Asia/Calcutta` in Firefox, which lists `Asia/Kolkata`), so the current choice shows and is
 * selected as saved; the entry keeps the replaced ID for search (`replaces`).
 */
export function timeZoneChoices({ value, device, locale, cities, date = new Date(), zones = supportedTimeZones() }: {
  value?: string
  device?: string
  locale: string
  cities?: TimeZoneCities
  date?: Date
  zones?: readonly string[]
}): TimeZoneChoices {
  const ids = [...zones]
  let unknown: string | undefined
  let replaced: string | undefined
  if (value && !ids.includes(value)) {
    const resolved = resolveTimeZone(value)
    const index = resolved ? ids.indexOf(resolved) : -1
    if (index >= 0) {
      ids[index] = value
      replaced = resolved
    } else if (resolved) ids.push(value)
    else unknown = value
  }
  // The browser's own name for the device's zone, added when it resolves but isn't listed and the
  // saved value doesn't already stand for it.
  const deviceId = device ? resolveTimeZone(device) : undefined
  const valueIsDevice = !!value && !!deviceId && value !== deviceId && resolveTimeZone(value) === deviceId
  if (deviceId && !ids.includes(deviceId) && !(valueIsDevice && ids.includes(value))) ids.push(deviceId)
  const named = ids.flatMap(id => {
    const zone = describeTimeZone(id, locale, cities, date)
    return !zone ? [] : id === value && replaced ? [{ ...zone, replaces: replaced }] : [zone]
  })
  const collator = new Intl.Collator(locale)
  named.sort((a, b) => a.offsetMinutes - b.offsetMinutes || collator.compare(a.label, b.label))
  const deviceIndex = !deviceId ? -1 : named.findIndex(zone => zone.id === (valueIsDevice ? value : deviceId))
  if (deviceIndex > 0) named.unshift(...named.splice(deviceIndex, 1))
  return { zones: named, ...(deviceIndex >= 0 ? { device: named[0].id } : {}), ...(unknown ? { unknown } : {}) }
}

// The Chinese city table: one chunk, requested by the first Chinese time zone name. A failed load
// leaves the IANA cities and is requested again by the next name that needs it.
let chineseCities: TimeZoneCities | undefined
let chineseCitiesLoad: Promise<void> | undefined
const cityListeners = new Set<() => void>()

function subscribeCities(listener: () => void) {
  cityListeners.add(listener)
  return () => { cityListeners.delete(listener) }
}

function loadChineseCities() {
  chineseCitiesLoad ??= import('./i18n/zh-CN/timeZoneCities.json').then(module => {
    chineseCities = module.default as TimeZoneCities
    for (const listener of [...cityListeners]) listener()
  }, error => {
    console.error('Failed to load the time zone cities', error)
    chineseCitiesLoad = undefined
  })
}

/** The UI language's formatting locale and its city table, if it has one. */
export function useTimeZoneLocale(): { locale: string; cities?: TimeZoneCities } {
  const { locale } = useI18n()
  const cities = useSyncExternalStore(subscribeCities, () => chineseCities, () => undefined)
  const chinese = locale === 'zh-CN'
  useEffect(() => { if (chinese && !chineseCities) loadChineseCities() }, [chinese])
  return { locale: formattingLocale(), cities: chinese ? cities : undefined }
}

/** `id` named in the UI language, or undefined when the browser doesn't know it. */
export function useTimeZoneName(id: string | undefined): TimeZoneName | undefined {
  const { locale, cities } = useTimeZoneLocale()
  return useMemo(() => id ? describeTimeZone(id, locale, cities) : undefined, [id, locale, cities])
}
