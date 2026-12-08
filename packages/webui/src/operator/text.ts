// The operator console is a standalone page on the operator origin. Like the sign-in page, it
// bundles only its own catalog areas and resolves the language with the WebUI's rules.
import en from '../i18n/en/operator'
import zh from '../i18n/zh-CN/operator'
import languageEn from '../i18n/en/language'
import languageZh from '../i18n/zh-CN/language'
import { LOCALE_STORAGE_KEY, browserLanguages, readStoredPreference, resolveLocale, type Locale, type LocalePreference } from '../i18n/locale'
import type { MessageArgs, Translation } from '../i18n/types'

const english = { ...en, ...languageEn }
type Catalog = typeof english
export type ConsoleKey = keyof Catalog
/** A key whose message takes no parameters, for label tables. */
export type PlainKey = { [Key in ConsoleKey]: MessageArgs<Catalog[Key]> extends [] ? Key : never }[ConsoleKey]
const translations: Record<Exclude<Locale, 'en'>, Translation<Catalog>> = { 'zh-CN': { ...zh, ...languageZh } }

let preference: LocalePreference = readStoredPreference()
let locale: Locale = resolveLocale(preference, browserLanguages())

export const consoleLocale = () => locale
export const consolePreference = () => preference

/** The active language's message with `{name}` placeholders filled; English when a translation is missing. */
export function text<Key extends ConsoleKey>(key: Key, ...[params]: MessageArgs<Catalog[Key]>): string {
  const translated = locale === 'en' ? undefined : translations[locale][key]
  const message = (typeof translated === 'string' ? translated : english[key]) as string
  if (!params) return message
  return message.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String((params as Record<string, string | number>)[name]) : match)
}

/** Stores the browser-local choice (`auto` removes it) and returns the language now in effect. */
export function setConsolePreference(choice: LocalePreference): Locale {
  preference = choice
  try {
    if (choice === 'auto') localStorage.removeItem(LOCALE_STORAGE_KEY)
    else localStorage.setItem(LOCALE_STORAGE_KEY, choice)
  } catch {
    /* Storage may be denied; the choice still applies to this page. */
  }
  return refreshConsoleLocale()
}

/** Re-reads the stored choice and the browser language, as after a change in another window. */
export function refreshConsoleLocale(stored = false): Locale {
  if (stored) preference = readStoredPreference()
  locale = resolveLocale(preference, browserLanguages())
  document.documentElement.lang = locale
  return locale
}

/** Numbers and dates: the browser's English variant while the console is English, otherwise the UI language. */
export function formattingLocale(): string {
  if (locale !== 'en') return locale
  return browserLanguages().find((language) => /^en(?:-|$)/i.test(language || '')) || 'en-US'
}

const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
/** USD amounts keep the `$` form in every language, as the WebUI's cost figures do. */
export const formatUsd = (value: number) => usdFormat.format(value)

export const formatDateTime = (value: string | number | Date, options?: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(formattingLocale(), options ?? { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))

export { LOCALE_STORAGE_KEY }
