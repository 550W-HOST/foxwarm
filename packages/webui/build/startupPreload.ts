import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { Plugin } from 'vite'

const webui = new URL('../', import.meta.url)

/**
 * Lazy modules of a standalone start: the mode root (workbench and simple mode) and the default
 * desktop workbench. Without preloading, each is requested only after the previous step (entry,
 * language catalog, `/api/auth/session`, mode root) has finished. Simple mode, Setup, mobile-only,
 * chart and Code views stay on demand.
 */
const MODE_ROOT = 'src/WebUiModeRoot.tsx'
const WORKBENCH = 'src/App.tsx'
const CATALOG = /\/src\/i18n\/([^/]+)\/index\.ts$/

type Chunk = { type: 'chunk'; fileName: string; imports: string[]; facadeModuleId: string | null }

/**
 * Adds an inline step to the built index.html that preloads the startup chunks this page will use
 * (src/bootPreload.ts decides which). Runs after the boot transform, so these hints are not
 * startup-owned resources: a failed preload surfaces, if at all, when the app imports the module.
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

        const chunkFor = (path: string) => {
          const chunk = chunks.find(candidate => candidate.facadeModuleId?.endsWith('/' + path))
          if (!chunk) throw new Error(`Startup preload: no chunk for ${path}`)
          return chunk
        }
        const modeRoot = extra(chunkFor(MODE_ROOT))
        const workbench = extra(chunkFor(WORKBENCH)).filter(name => !modeRoot.includes(name))
        const catalogs: Record<string, string[]> = {}
        for (const chunk of chunks) {
          const locale = chunk.facadeModuleId?.match(CATALOG)?.[1]
          if (locale && locale !== 'en') catalogs[locale] = extra(chunk).map(href)
        }
        if (!Object.keys(catalogs).length) throw new Error('Startup preload: no language catalog chunks')

        const script = await build({
          entryPoints: [fileURLToPath(new URL('src/bootPreload.ts', webui))],
          bundle: true, format: 'iife', platform: 'browser', target: 'es2020', minify: true, write: false, logLevel: 'silent',
          define: { FOXWARM_STARTUP_CHUNKS: JSON.stringify({ catalogs, modeRoot: modeRoot.map(href), workbench: workbench.map(href) }) },
        })
        return {
          html,
          tags: [{ tag: 'script', attrs: { 'data-foxwarm-startup-preload': true }, children: script.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'), injectTo: 'head' }],
        }
      },
    },
  }
}
