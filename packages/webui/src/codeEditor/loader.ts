// Lazy entry points for the code editor. CodeMirror and the YAML language server stay out of the
// initial bundle and load on first editor use. A rejected load is forgotten, so a later editor
// retries; SimpleCodeEditor falls back to a plain textarea meanwhile.
type Runtime = typeof import('./runtime')
type YamlSupport = typeof import('./yamlLanguageSupport')
type Highlighter = typeof import('./highlight')

let runtimePromise: Promise<Runtime> | null = null
let yamlSupportPromise: Promise<YamlSupport> | null = null
let highlighterPromise: Promise<Highlighter> | null = null

/** Static highlighting for read-only code (Markdown code blocks). */
export function loadCodeHighlighter(): Promise<Highlighter> {
  highlighterPromise ??= import('./highlight').catch((error) => {
    highlighterPromise = null
    throw error
  })
  return highlighterPromise
}

export function loadCodeEditorRuntime(): Promise<Runtime> {
  runtimePromise ??= import('./runtime').catch((error) => {
    runtimePromise = null
    throw error
  })
  return runtimePromise
}

/** The YAML assistance module, with its language server started. */
export function loadYamlEditorSupport(): Promise<YamlSupport> {
  yamlSupportPromise ??= import('./yamlLanguageSupport').then((support) => {
    support.startYamlLanguageServer()
    return support
  }).catch((error) => {
    yamlSupportPromise = null
    throw error
  })
  return yamlSupportPromise
}

/** Starts loading a YAML editor before it mounts, for views that will show one. */
export function preloadYamlEditor() {
  void Promise.all([loadCodeEditorRuntime(), loadYamlEditorSupport()]).catch(() => {})
}
