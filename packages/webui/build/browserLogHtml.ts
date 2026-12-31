import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { Plugin } from 'vite'

const webui = new URL('../', import.meta.url)
const MARKER = '<!-- foxwarm-boot-head -->'

/**
 * The browser log's console capture as its own inline script, ahead of the startup script. Its
 * inline source map marks it ignore-listed, so DevTools keeps showing the callers of console.
 */
export async function renderBrowserLogScript(): Promise<string> {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('src/browserLog/capture.ts', webui))],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    write: false,
    logLevel: 'silent',
  })
  const code = bundle.outputFiles[0].text.trimEnd().replace(/<\/script/gi, '<\\/script')
  // Every line maps to one ignore-listed source; exact positions inside it are never shown.
  const map = {
    version: 3, names: [], sources: ['foxwarm-browser-log.js'], ignoreList: [0], x_google_ignoreList: [0],
    mappings: code.split('\n').map(() => 'AAAA').join(';'),
  }
  return `<script>${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}</script>`
}

export function browserLogHtmlPlugin(): Plugin {
  return {
    name: 'foxwarm-browser-log-html',
    config: () => ({
      define: { __FOXWARM_VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL('../../package.json', webui), 'utf8')).version) },
    }),
    // Runs before the boot plugin, which consumes the marker.
    transformIndexHtml: {
      order: 'post',
      handler: async html => {
        if (!html.includes(MARKER)) return html
        const script = await renderBrowserLogScript()
        return html.replace(MARKER, () => `${script}\n    ${MARKER}`)
      },
    },
  }
}
