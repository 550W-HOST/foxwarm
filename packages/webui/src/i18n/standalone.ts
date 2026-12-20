// Text for the standalone pages served outside the app (the operator console, the account pages).
// Each bundles only its own catalog areas and resolves the language with the WebUI's rules.
import { LOCALE_STORAGE_KEY, browserLanguages, readStoredPreference, resolveLocale, type Locale, type LocalePreference } from './locale'
import type { Catalog, MessageArgs, Translation } from './types'

export type StandaloneText<Source extends Catalog> = ReturnType<typeof standaloneText<Source>>

export function standaloneText<Source extends Catalog>(english: Source, translations: Record<Exclude<Locale, 'en'>, Translation<Source>>) {
  let preference: LocalePreference = readStoredPreference()
  let locale: Locale = resolveLocale(preference, browserLanguages())

  /** The active language's message with `{name}` placeholders filled; English when a translation is missing. */
  function text<Key extends keyof Source & string>(key: Key, ...[params]: MessageArgs<Source[Key]>): string {
    const translated = locale === 'en' ? undefined : translations[locale][key]
    const message = (typeof translated === 'string' ? translated : english[key]) as string
    if (!params) return message
    return message.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String((params as Record<string, string | number>)[name]) : match)
  }

  /** Re-reads the stored choice and the browser language, as after a change in another window. */
  function refresh(stored = false): Locale {
    if (stored) preference = readStoredPreference()
    locale = resolveLocale(preference, browserLanguages())
    document.documentElement.lang = locale
    return locale
  }

  /** Stores the browser-local choice (`auto` removes it) and returns the language now in effect. */
  function setPreference(choice: LocalePreference): Locale {
    preference = choice
    try {
      if (choice === 'auto') localStorage.removeItem(LOCALE_STORAGE_KEY)
      else localStorage.setItem(LOCALE_STORAGE_KEY, choice)
    } catch {
      /* Storage may be denied; the choice still applies to this page. */
    }
    return refresh()
  }

  /** Numbers and dates: the browser's English variant while the page is English, otherwise the UI language. */
  function formattingLocale(): string {
    if (locale !== 'en') return locale
    return browserLanguages().find((language) => /^en(?:-|$)/i.test(language || '')) || 'en-US'
  }

  const formatDateTime = (value: string | number | Date, options?: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(formattingLocale(), options ?? { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))

  return { text, refresh, setPreference, formattingLocale, formatDateTime, locale: () => locale, preference: () => preference }
}

export { LOCALE_STORAGE_KEY }
