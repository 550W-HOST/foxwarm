import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { Plugin } from 'vite'

const webui = new URL('../', import.meta.url)

/**
 * The operator console script: src/operator/console.ts with its two catalog areas, as one
 * self-contained file. The operator serves exactly index.html, console.css and this file.
 */
export async function renderOperatorConsole(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('src/operator/console.ts', webui))],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    legalComments: 'none',
    write: false,
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

/** Emits operator/console.js next to the static console files copied from public/operator. */
export function operatorConsolePlugin(): Plugin {
  return {
    name: 'foxwarm-operator-console',
    apply: 'build',
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'operator/console.js', source: await renderOperatorConsole() })
    },
  }
}
