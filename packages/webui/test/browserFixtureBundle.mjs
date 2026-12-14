import { build as esbuild } from 'esbuild'

// Standalone rendering fixtures have no Vite worker/asset pipeline. Editor behavior
// is covered separately by the Vite-backed JSON inspector and Setup fixtures.
export function build(options) {
  return esbuild({
    ...options,
    plugins: [...(options.plugins || []), {
      name: 'standalone-editor-fallback',
      setup(builder) {
        builder.onResolve({ filter: /codeEditor\/loader$/ }, () => ({ path: 'editor-loader', namespace: 'fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: [
            'const unavailable = async () => { throw new Error("This fixture uses the plain-text editor") }',
            'export const loadCodeEditorRuntime = unavailable',
            'export const loadYamlEditorSupport = unavailable',
            'export function preloadYamlEditor() {}',
          ].join("\n"),
        }))
      },
    }],
  })
}
