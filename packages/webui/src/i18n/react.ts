import { Fragment, createElement, useSyncExternalStore, type ReactNode } from 'react'
import { getLocale, getLocalePreference, getLocaleVersion, setLocalePreference, subscribeLocale, t, type MessageKey } from './core'
import type { EnglishCatalog } from './en'
import type { MessageParams } from './types'

type RichParams<Key extends MessageKey> = { readonly [Name in keyof MessageParams<EnglishCatalog[Key]>]: ReactNode }

/**
 * A message whose placeholders are elements, such as a Session ID in monospace inside a sentence.
 * A numeric `count` still selects the plural form.
 */
function rich<Key extends MessageKey>(key: Key, params: RichParams<Key>): ReactNode[] {
  const values = params as Readonly<Record<string, ReactNode>>
  const tokens: Record<string, string | number> = {}
  for (const [name, value] of Object.entries(values)) tokens[name] = typeof value === 'number' ? value : `\u0000${name}\u0000`
  const text = (t as (key: MessageKey, params: Record<string, string | number>) => string)(key, tokens)
  return text.split(/\u0000(\w+)\u0000/).map((part, index) => index % 2 ? createElement(Fragment, { key: index }, values[part]) : part)
}

/**
 * Subscribes the component to language changes. Every component that renders catalog text,
 * directly or through a helper that calls `t`, uses this so a switch re-renders it.
 */
export function useI18n() {
  useSyncExternalStore(subscribeLocale, getLocaleVersion, getLocaleVersion)
  return { t, rich, locale: getLocale() }
}

/** The stored choice (`auto`, `en` or `zh-CN`) and its setter, for the language setting. */
export function useLocalePreference() {
  useSyncExternalStore(subscribeLocale, getLocaleVersion, getLocaleVersion)
  return [getLocalePreference(), setLocalePreference] as const
}
