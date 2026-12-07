// Which WebUI language applies, without any catalog: the app's i18n core and the inline boot
// script (src/boot.ts, which must stay small and network-independent) share these rules.

export const LOCALES = ['en', 'zh-CN'] as const
export type Locale = (typeof LOCALES)[number]
export type LocalePreference = 'auto' | Locale

export const LOCALE_STORAGE_KEY = 'foxwarm_locale_v1'

/** Any `zh*` browser language is Simplified Chinese; everything else is English. */
export function localeForLanguage(language: string | undefined): Locale {
  return /^zh(?:-|_|$)/i.test(language?.trim() || '') ? 'zh-CN' : 'en'
}

export function resolveLocale(choice: LocalePreference, browserLanguages: readonly string[]): Locale {
  return choice === 'auto' ? localeForLanguage(browserLanguages[0]) : choice
}

export function parseLocalePreference(value: unknown): LocalePreference {
  return value === 'en' || value === 'zh-CN' ? value : 'auto'
}

export function browserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  return navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : []
}

export function readStoredPreference(): LocalePreference {
  try { return parseLocalePreference(localStorage.getItem(LOCALE_STORAGE_KEY)) } catch { return 'auto' }
}

/** The language the WebUI uses now: the stored choice, otherwise the browser language. */
export function currentLocale(): Locale {
  return resolveLocale(readStoredPreference(), browserLanguages())
}
