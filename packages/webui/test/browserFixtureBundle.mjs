import { build as esbuild } from 'esbuild'

const highlightModule = new URL('../src/codeEditor/highlight.ts', import.meta.url).pathname

// Standalone rendering fixtures have no Vite worker/asset pipeline. Editor behavior
// is covered separately by the Vite-backed JSON inspector and Setup fixtures.
// `highlighter: true` keeps static code highlighting, which needs no worker.
export function build(options, { highlighter = false } = {}) {
  return esbuild({
    ...options,
    // Component stylesheets are already bundled into the built WebUI CSS that fixtures serve.
    loader: { '.css': 'empty', ...options.loader },
    plugins: [...(options.plugins || []), {
      name: 'standalone-editor-fallback',
      setup(builder) {
        builder.onResolve({ filter: /codeEditor\/loader$/ }, () => ({ path: 'editor-loader', namespace: 'fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          resolveDir: options.stdin?.resolveDir,
          contents: [
            'const unavailable = async () => { throw new Error("This fixture uses the plain-text editor") }',
            'export const loadCodeEditorRuntime = unavailable',
            'export const loadYamlEditorSupport = unavailable',
            highlighter
              ? `export const loadCodeHighlighter = () => import(${JSON.stringify(highlightModule)})`
              : 'export const loadCodeHighlighter = unavailable',
            'export function preloadYamlEditor() {}',
          ].join("\n"),
        }))
      },
    }],
  })
}
