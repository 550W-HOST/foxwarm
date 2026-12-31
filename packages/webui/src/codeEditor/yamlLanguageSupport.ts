// YAML assistance for the configuration editors: the YAML language server (a Web Worker running
// yaml-language-server with the static configuration schemas) reached through @codemirror/lsp-client,
// plus the models editor's own completions. Completion, hover and diagnostics are advisory; the
// backend validates on Save ([D-editor-local-yaml-assistance]).
import { autocompletion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete'
import { yaml } from '@codemirror/lang-yaml'
import { lintKeymap } from '@codemirror/lint'
import { hoverTooltips, LSPClient, serverCompletionSource, serverDiagnostics, type Transport } from '@codemirror/lsp-client'
import type { Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import DOMPurify from 'dompurify'
import YamlLanguageServerWorker from '../workers/yamlLanguageServer.worker.ts?worker'
import { API_BASE_PATH } from '../config'
import { modelListingGuard } from '../providerKeys'
import {
  createModelsYamlCompletionSupport,
  YAML_SCALAR_BEFORE_CURSOR,
  YAML_SCALAR_VALID_FOR,
  type ProviderModelConnection,
} from '../modelsYamlCompletions'
import { HOSTED_MODELS_YAML_MODEL_URI, MODELS_YAML_MODEL_URI } from '../yamlDocumentUris'

/**
 * Milliseconds before a language-server request is given up. lsp-client applies the same limit to
 * its `initialize` request, which also waits for the worker's script to download and start; a
 * timed-out initialize leaves assistance off for the page, so the limit allows a slow connection.
 * A live server answers in milliseconds.
 */
const REQUEST_TIMEOUT_MS = 60_000

let client: LSPClient | null = null

/** JSON-RPC over the worker's message port, in the string form lsp-client exchanges. */
function workerTransport(worker: Worker): Transport {
  const handlers = new Set<(message: string) => void>()
  worker.addEventListener('message', (event: MessageEvent) => {
    const message = JSON.stringify(event.data)
    for (const handler of handlers) handler(message)
  })
  worker.addEventListener('error', (event) => console.error('YAML language server failed:', event.message || event))
  return {
    send: (message) => worker.postMessage(JSON.parse(message)),
    subscribe: (handler) => { handlers.add(handler) },
    unsubscribe: (handler) => { handlers.delete(handler) },
  }
}

function languageServer(): LSPClient {
  if (client) return client
  client = new LSPClient({
    timeout: REQUEST_TIMEOUT_MS,
    // Hover and completion documentation are Markdown from the bundled schemas.
    sanitizeHTML: (html) => DOMPurify.sanitize(html),
    extensions: [serverDiagnostics()],
  }).connect(workerTransport(new YamlLanguageServerWorker()))
  return client
}

/**
 * The server's completions, replacing the whole YAML scalar token before the cursor. The server
 * computes its own replacement range; for a punctuated value such as `openai-res` or `gpt-5.` that
 * range can start inside the token, and accepting would append to the typed prefix instead.
 */
const yamlServerCompletion: CompletionSource = async (context: CompletionContext) => {
  const result = await serverCompletionSource(context)
  if (!result) return null
  const token = context.matchBefore(YAML_SCALAR_BEFORE_CURSOR)
  const from = token && token.from < result.from && result.from <= context.pos ? token.from : result.from
  return { ...result, from, validFor: result.validFor ? YAML_SCALAR_VALID_FOR : undefined } satisfies CompletionResult
}

async function listProviderModels(connection: ProviderModelConnection, signal: AbortSignal): Promise<string[]> {
  if (!modelListingGuard.allows(connection)) return []
  const response = await fetch(`${API_BASE_PATH}/setup/models/list`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(connection),
    signal,
  })
  if (!response.ok) throw new Error(`Failed to list provider models (${response.status})`)
  const payload = await response.json().catch(() => ({}))
  // Entries are `{ id, ...declared metadata }`; completion needs only the IDs.
  return Array.isArray(payload?.models)
    ? payload.models.flatMap((item: unknown) => {
      const id = typeof item === 'string' ? item : (item as { id?: unknown } | null)?.id
      return typeof id === 'string' ? [id] : []
    })
    : []
}

/** Starts the YAML language server, if it isn't running yet. */
export function startYamlLanguageServer() {
  languageServer()
}

/**
 * Editor extensions for one YAML document: highlighting, the language server's completion, hover
 * and diagnostics for `modelUri` (its file name picks the schema), and for the models document the
 * local model-key and provider-model completions. Call `destroy` when the editor goes away.
 */
export function yamlEditorSupport(modelUri: string, initialValue: string): { extension: Extension; destroy: () => void } {
  const lsp = languageServer()
  const models = modelUri === MODELS_YAML_MODEL_URI || modelUri === HOSTED_MODELS_YAML_MODEL_URI
    ? createModelsYamlCompletionSupport(modelUri, listProviderModels) : null
  models?.update(initialValue, true)
  return {
    extension: [
      yaml(),
      lsp.plugin(modelUri, 'yaml'),
      autocompletion({ override: models ? [yamlServerCompletion, models.source] : [yamlServerCompletion], icons: false }),
      hoverTooltips(),
      keymap.of(lintKeymap),
      // Local suggestions follow the document after a short pause (modelsYamlCompletions.ts).
      models ? EditorView.updateListener.of((update) => {
        if (update.docChanged) models.update(update.state.doc.toString())
      }) : [],
    ],
    destroy() {
      models?.dispose()
    },
  }
}
