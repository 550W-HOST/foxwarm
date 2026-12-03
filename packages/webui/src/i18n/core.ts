// WebUI language: the browser-local choice, otherwise the browser language, otherwise English.
// English is bundled; other catalogs load on demand. A message missing from the active catalog
// falls back to English. Nothing here touches the DOM until `initializeLocale` runs, so helpers
// that call `t` also work in Node tests (always English there).
import en, { type EnglishCatalog } from './en'
import type { Message, MessageArgs, Translation } from './types'

export const LOCALES = ['en', 'zh-CN'] as const
export type Locale = (typeof LOCALES)[number]
export type LocalePreference = 'auto' | Locale
export type MessageKey = keyof EnglishCatalog
/** A key whose message takes no parameters, for label maps indexed at run time. */
export type PlainMessageKey = { [Key in MessageKey]: MessageArgs<EnglishCatalog[Key]> extends [] ? Key : never }[MessageKey]

/** Each language named in its own language, as the language setting lists them. */
export const LOCALE_NAMES: Readonly<Record<Locale, string>> = { en: 'English', 'zh-CN': '简体中文' }

export const LOCALE_STORAGE_KEY = 'foxwarm_locale_v1'

type LoadedCatalog = Translation<EnglishCatalog>

const loaders: Record<Exclude<Locale, 'en'>, () => Promise<LoadedCatalog>> = {
  'zh-CN': () => import('./zh-CN').then(module => module.default),
}

let activeLocale: Locale = 'en'
let activeCatalog: LoadedCatalog | null = null
let preference: LocalePreference = 'auto'
let version = 0
let activation = 0
let initialized: Promise<void> | null = null
const loaded = new Map<Locale, LoadedCatalog>()
const listeners = new Set<() => void>()
const pluralRules = new Map<string, Intl.PluralRules>()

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

function browserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  return navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : []
}

function readStoredPreference(): LocalePreference {
  try { return parseLocalePreference(localStorage.getItem(LOCALE_STORAGE_KEY)) } catch { return 'auto' }
}

function notify() {
  version += 1
  for (const listener of [...listeners]) listener()
}

async function activate(locale: Locale): Promise<void> {
  const current = ++activation
  let catalog: LoadedCatalog | null = null
  if (locale !== 'en') {
    catalog = loaded.get(locale) ?? null
    if (!catalog) {
      try {
        catalog = await loaders[locale]()
        loaded.set(locale, catalog)
      } catch (error) {
        console.error(`Failed to load the ${locale} catalog`, error)
      }
    }
  }
  if (current !== activation) return
  // Without its catalog the language can't show, so the UI stays in English.
  activeLocale = catalog || locale === 'en' ? locale : 'en'
  activeCatalog = catalog
  if (typeof document !== 'undefined') document.documentElement.lang = activeLocale
  notify()
}

/**
 * Resolves and loads the language before the first render and follows later changes from other
 * windows (storage events) and of the browser language. Repeated calls share the first result.
 */
export function initializeLocale(): Promise<void> {
  if (initialized) return initialized
  preference = readStoredPreference()
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', event => {
      if (event.key !== null && event.key !== LOCALE_STORAGE_KEY) return
      preference = readStoredPreference()
      void activate(resolveLocale(preference, browserLanguages()))
    })
    window.addEventListener('languagechange', () => {
      if (preference === 'auto') void activate(resolveLocale(preference, browserLanguages()))
    })
  }
  initialized = activate(resolveLocale(preference, browserLanguages()))
  return initialized
}

/** Stores the browser-local choice and switches the language live. */
export function setLocalePreference(choice: LocalePreference): Promise<void> {
  preference = choice
  try {
    if (choice === 'auto') localStorage.removeItem(LOCALE_STORAGE_KEY)
    else localStorage.setItem(LOCALE_STORAGE_KEY, choice)
  } catch { /* The choice still applies to this page. */ }
  const done = activate(resolveLocale(choice, browserLanguages()))
  notify()
  return done
}

export function getLocalePreference(): LocalePreference { return preference }
export function getLocale(): Locale { return activeLocale }
/** Changes whenever the language, its catalog or the stored choice changes. */
export function getLocaleVersion(): number { return version }

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function selectPlural(locale: string, count: number): Intl.LDMLPluralRule {
  let rules = pluralRules.get(locale)
  if (!rules) {
    rules = new Intl.PluralRules(locale)
    pluralRules.set(locale, rules)
  }
  return rules.select(count)
}

function render(message: Message, locale: string, params: Readonly<Record<string, string | number>> | undefined): string {
  const template = typeof message === 'string'
    ? message
    : message[selectPlural(locale, Number(params?.count))] ?? message.other
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (placeholder, name: string) => name in params ? String(params[name]) : placeholder)
}

/**
 * The active language's message for `key`, with its `{name}` placeholders filled in. A message
 * with plural forms picks one by `count`. Components call it through `useI18n` so they re-render
 * when the language changes.
 */
export function t<Key extends MessageKey>(key: Key, ...args: MessageArgs<EnglishCatalog[Key]>): string {
  const params = args[0] as Readonly<Record<string, string | number>> | undefined
  const translated = activeCatalog?.[key]
  return translated === undefined
    ? render(en[key], 'en', params)
    : render(translated, activeLocale, params)
}
