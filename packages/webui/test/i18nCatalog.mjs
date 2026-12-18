// Message catalogs for browser tests that check which language a page shows. Expected text comes
// from the catalogs themselves, so copy edits don't break tests that are about language choice.
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const i18nRoot = new URL('../src/i18n/', import.meta.url)

async function load(locale, area) {
  const result = await build({ entryPoints: [fileURLToPath(new URL(`${locale}/${area}.ts`, i18nRoot))], bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent' })
  return (await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)).default
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * One area in one language. `text(key, params)` fills placeholders like the WebUI does (a missing
 * translation falls back to English); `pattern(key, params)` matches the message with any value
 * for placeholders left out of `params`. A plural message takes its form from `params.count`.
 */
export async function catalog(area, locale = 'en') {
  const english = await load('en', area)
  const messages = locale === 'en' ? english : { ...english, ...(await load(locale, area)) }
  const message = (key, params) => {
    const value = messages[key]
    if (value && typeof value === 'object' && 'count' in params) {
      // A message missing from the translation falls back to English with English plural rules.
      const rules = new Intl.PluralRules(value === english[key] ? 'en' : locale)
      return value[rules.select(Number(params.count))] ?? value.other
    }
    if (typeof value !== 'string') throw new Error(`No plain message ${key} in ${locale}/${area}`)
    return value
  }
  // Literal parts and given values pass through `literal`; an omitted placeholder becomes `missing`.
  const fill = (key, params, literal, missing) =>
    message(key, params)
      .split(/(\{\w+\})/)
      .map((part) => {
        const name = /^\{(\w+)\}$/.exec(part)?.[1]
        if (!name) return literal(part)
        return name in params ? literal(String(params[name])) : missing(name)
      })
      .join('')
  return {
    text: (key, params = {}) =>
      fill(key, params, (part) => part, (name) => {
        throw new Error(`${key} needs {${name}}`)
      }),
    pattern: (key, params = {}) => new RegExp(`^${fill(key, params, escape, () => '.+')}$`),
  }
}
