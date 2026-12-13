import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { Plugin } from 'vite'

const webui = new URL('../', import.meta.url)

/**
 * Lazy modules every standalone start needs: the mode root and the default desktop workbench.
 * Without preloading, each is requested only after the previous step (entry, language catalog,
 * `/api/auth/session`, mode root) has finished. Simple mode, Setup, mobile-only, chart and Code
 * views stay on demand.
 */
const STARTUP_MODULES = ['src/WebUiModeRoot.tsx', 'src/App.tsx']
const CATALOG = /\/src\/i18n\/([^/]+)\/index\.ts$/

type Chunk = { type: 'chunk'; fileName: string; imports: string[]; facadeModuleId: string | null }

/**
 * Adds modulepreload links for the startup chunks to the built index.html, and an inline step
 * that preloads the catalog of the language the page will use. Runs after the boot transform,
 * so these hints are not startup-owned resources: a failed preload surfaces, if at all, when the
 * app imports the module.
 */
export function startupPreloadPlugin(): Plugin {
  let base = './'
  return {
    name: 'foxwarm-startup-preload',
    apply: 'build',
    configResolved(config) { base = config.base },
    transformIndexHtml: {
      order: 'post',
      async handler(html, context) {
        const bundle = context.bundle, entry = context.chunk as Chunk | undefined
        if (!bundle || !entry) return html
        const chunks = Object.values(bundle).filter((output): output is typeof output & Chunk => output.type === 'chunk')
        const byFile = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
        const closure = (start: Chunk, into: Set<string>) => {
          const visit = (chunk: Chunk) => {
            if (into.has(chunk.fileName)) return
            into.add(chunk.fileName)
            for (const name of chunk.imports) { const next = byFile.get(name); if (next) visit(next) }
          }
          visit(start)
          return into
        }
        const loaded = closure(entry, new Set())
        const extra = (start: Chunk) => [...closure(start, new Set())].filter(name => !loaded.has(name))
        const href = (name: string) => base + name

        const startup = new Set<string>()
        for (const module of STARTUP_MODULES) {
          const chunk = chunks.find(candidate => candidate.facadeModuleId?.endsWith('/' + module))
          if (!chunk) throw new Error(`Startup preload: no chunk for ${module}`)
          for (const name of extra(chunk)) startup.add(name)
        }
        const catalogs: Record<string, string[]> = {}
        for (const chunk of chunks) {
          const locale = chunk.facadeModuleId?.match(CATALOG)?.[1]
          if (locale && locale !== 'en') catalogs[locale] = extra(chunk).map(href)
        }
        if (!Object.keys(catalogs).length) throw new Error('Startup preload: no language catalog chunks')

        const script = await build({
          entryPoints: [fileURLToPath(new URL('src/catalogPreload.ts', webui))],
          bundle: true, format: 'iife', platform: 'browser', target: 'es2020', minify: true, write: false, logLevel: 'silent',
          define: { FOXWARM_CATALOG_CHUNKS: JSON.stringify(catalogs) },
        })
        return {
          html,
          tags: [
            { tag: 'script', attrs: { 'data-foxwarm-catalog-preload': true }, children: script.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'), injectTo: 'head' },
            ...[...startup].map(name => ({ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: href(name) }, injectTo: 'head' as const })),
          ],
        }
      },
    },
  }
}
