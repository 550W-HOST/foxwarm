// The operator console is a standalone page on the operator origin. Like the sign-in page, it
// bundles only its own catalog areas and resolves the language with the WebUI's rules.
import en from '../i18n/en/operator'
import zh from '../i18n/zh-CN/operator'
import languageEn from '../i18n/en/language'
import languageZh from '../i18n/zh-CN/language'
import { standaloneText, LOCALE_STORAGE_KEY } from '../i18n/standalone'
import type { MessageArgs } from '../i18n/types'

const english = { ...en, ...languageEn }
type Catalog = typeof english
export type ConsoleKey = keyof Catalog
/** A key whose message takes no parameters, for label tables. */
export type PlainKey = { [Key in ConsoleKey]: MessageArgs<Catalog[Key]> extends [] ? Key : never }[ConsoleKey]

const page = standaloneText(english, { 'zh-CN': { ...zh, ...languageZh } })

export const text = page.text
export const consoleLocale = page.locale
export const consolePreference = page.preference
export const setConsolePreference = page.setPreference
export const refreshConsoleLocale = page.refresh
export const formattingLocale = page.formattingLocale
export const formatDateTime = page.formatDateTime

const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
/** USD amounts keep the `$` form in every language, as the WebUI's cost figures do. */
export const formatUsd = (value: number) => usdFormat.format(value)

export { LOCALE_STORAGE_KEY }
