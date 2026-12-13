// Inline in the built index.html, ahead of the entry module: starts the language catalog the app
// is about to load, so it downloads alongside the entry chunk instead of after it. The language is
// chosen exactly as `initializeLocale` chooses it; English is bundled and has no catalog chunk.
// build/startupPreload.ts supplies the chunk URLs per language.
import { currentLocale } from './i18n/locale'

declare const FOXWARM_CATALOG_CHUNKS: Record<string, string[]>

for (const href of FOXWARM_CATALOG_CHUNKS[currentLocale()] ?? []) {
  const link = document.createElement('link')
  link.rel = 'modulepreload'
  link.crossOrigin = ''
  link.href = href
  document.head.appendChild(link)
}
