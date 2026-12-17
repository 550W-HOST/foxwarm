// The login page is a standalone HTML document. Like the boot script, it bundles just its own area.
import en from './i18n/en/login.ts'
import zh from './i18n/zh-CN/login.ts'
import { currentLocale, type Locale } from './i18n/locale.ts'

export type LoginKey = keyof typeof en

export function loginText(key: LoginKey, locale: Locale = currentLocale()): string {
  const translated = locale === 'zh-CN' ? zh[key] : undefined
  return typeof translated === 'string' ? translated : en[key]
}

// With scripts disabled the browser preference can't be read. The generated page names both languages.
export const noScriptText = (locale: Locale) => loginText('login.noScript', locale)
