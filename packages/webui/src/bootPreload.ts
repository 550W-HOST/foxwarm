// Inline in the built index.html, after the entry module tag: starts the lazy chunks this start
// will need, so they download alongside the entry chunk instead of one dependent round trip after
// another. build/startupPreload.ts supplies the chunk URLs.
//
// - The language catalog: chosen exactly as `initializeLocale` chooses it. English is bundled.
// - The mode root and the full workbench, only for a standalone page (not a popup or embedded
//   root, which main.tsx tells apart by URL), and only as far as the last standalone start in
//   this browser went: a remembered simple-mode start skips the workbench, a remembered scoped
//   identity skips both. A first visit preloads both.
import { currentLocale } from './i18n/locale'
import { parseFoxwarmEmbeddedTarget } from './embeddedWebUi'
import { parseFoxwarmPopupTarget } from './popupWebUi'
import { rememberedBootRoot } from './bootRoot'

declare const FOXWARM_STARTUP_CHUNKS: { catalogs: Record<string, string[]>; modeRoot: string[]; workbench: string[] }

function preload(href: string) {
  const link = document.createElement('link')
  link.rel = 'modulepreload'
  link.crossOrigin = ''
  link.href = href
  document.head.appendChild(link)
}

FOXWARM_STARTUP_CHUNKS.catalogs[currentLocale()]?.forEach(preload)
if (!parseFoxwarmPopupTarget(location.search) && !parseFoxwarmEmbeddedTarget(location.search)) {
  const root = rememberedBootRoot()
  if (root !== 'identity') FOXWARM_STARTUP_CHUNKS.modeRoot.forEach(preload)
  if (root !== 'identity' && root !== 'simple') FOXWARM_STARTUP_CHUNKS.workbench.forEach(preload)
}
