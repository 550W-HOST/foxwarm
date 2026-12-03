// Text for the startup and recovery screen and its reload confirmation. The app catalogs load
// with the app; this screen must work without them, so it bundles only its own area. The
// language is read again each time, following a choice made in the app.
import { currentLocale } from './locale'
import bootEn from './en/boot'
import bootZh from './zh-CN/boot'

export function bootText(key: keyof typeof bootEn, args: Record<string, string> = {}): string {
  const translated = currentLocale() === 'zh-CN' ? bootZh[key] : undefined
  const message: string = typeof translated === 'string' ? translated : bootEn[key]
  return message.replace(/\{(\w+)\}/g, (whole: string, name: string) => args[name] ?? whole)
}
