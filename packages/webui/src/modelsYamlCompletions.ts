import type { CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete'
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Alias } from 'yaml'
import { KNOWN_PROVIDER_TYPES } from './yamlConfigSchemas'

// The YAML scalar "word" that completion replaces. Scalar values commonly contain model punctuation
// such as `gpt-5.6-sol` or `/`; keep that punctuation in the current word while excluding YAML
// delimiters and comments, so accepting a suggestion replaces the whole token instead of appending.
export const YAML_SCALAR_WORD_PATTERN = /[^\s[\]{},:'"#]+/
/** The scalar token ending at the cursor, for `CompletionContext.matchBefore`. */
export const YAML_SCALAR_BEFORE_CURSOR = /[^\s[\]{},:'"#]*$/
/** Keeps a completion result open while the user types more of the same scalar token. */
export const YAML_SCALAR_VALID_FOR = /^[^\s[\]{},:'"#]*$/

export const PROVIDER_MODEL_CACHE_TTL_MS = 60_000
export const PROVIDER_MODEL_FAILURE_TTL_MS = 5_000

export type ModelsYamlSuggestions = {
  modelKeys: string[]
  concreteKeys: string[]
  /** Keys a virtual's `targets` may name: concrete models and string aliases. */
  targetKeys: string[]
  historyModelKeys: string[]
  providerKeys: string[]
}

export type ProviderModelConnection = {
  providerKey?: string
  service?: string
  providerType?: string
  baseUrl?: string
  apiKey?: string
  extraHeaders?: Record<string, string | number | boolean>
}

export type ProviderModelCompletionContext = {
  providerKey: string
  connection: ProviderModelConnection
  replaceStartOffset: number
  replaceEndOffset: number
}

export type ListProviderModels = (connection: ProviderModelConnection, signal: AbortSignal) => Promise<string[]>

type ParsedProvider = {
  providerType?: unknown
  provider?: unknown
  models?: unknown
  model?: unknown
}

type ProviderModelCacheEntry = {
  connection: ProviderModelConnection
  generation: number
  expiresAt: number
  models?: string[]
  failed?: boolean
  controller?: AbortController
  inflight?: Promise<string[]>
}

const REMOTE_MODEL_PROVIDER_TYPES = new Set([
  'openai',
  'openai-responses',
  'openai-ws',
  'openai-completions',
  'anthropic',
])

function modelId(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') {
    return (value as { id: string }).id.trim()
  }
  return ''
}

// A concrete provider's catalog keys: `provider/model` for each model, including a single-model
// provider's (its bare provider key is only a lookup alias), or the provider key without models.
function getConcreteKeys(providerKey: string, entry: ParsedProvider): string[] {
  const rawModels = entry.models ?? entry.model
  const models = rawModels === undefined || rawModels === null || rawModels === ''
    ? []
    : Array.isArray(rawModels)
      ? rawModels
      : [rawModels]
  const ids = models.map(modelId).filter(Boolean)
  return ids.length ? ids.map((id) => `${providerKey}/${id}`) : [providerKey]
}

export function parseModelsYamlSuggestions(rawYaml: string): ModelsYamlSuggestions | null {
  const document = parseDocument(rawYaml)
  if (document.errors.length > 0) return null
  let root: { providers?: unknown; models?: unknown } | null
  try {
    // Unresolved or excessive aliases throw only when the document is converted.
    root = document.toJS() as { providers?: unknown; models?: unknown } | null
  } catch {
    return null
  }
  if (!root || typeof root !== 'object') return { modelKeys: [], concreteKeys: [], targetKeys: [], historyModelKeys: [], providerKeys: [] }
  const rawProviders = root.providers ?? root.models
  if (!rawProviders || typeof rawProviders !== 'object' || Array.isArray(rawProviders)) {
    return { modelKeys: [], concreteKeys: [], targetKeys: [], historyModelKeys: [], providerKeys: [] }
  }

  const concreteKeys: string[] = []
  const virtualKeys: string[] = []
  const aliasKeys: string[] = []
  const historyModelKeys: string[] = []
  const providerKeys: string[] = []
  for (const [providerKey, rawEntry] of Object.entries(rawProviders as Record<string, unknown>)) {
    if (typeof rawEntry === 'string') {
      if (rawEntry.trim()) {
        aliasKeys.push(providerKey)
        virtualKeys.push(providerKey)
      }
      continue
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = rawEntry as ParsedProvider
    const providerType = String(entry.providerType ?? entry.provider ?? 'openai')
    if (providerType === 'session-hash' || providerType === 'failover') {
      virtualKeys.push(providerKey)
    } else {
      const keys = getConcreteKeys(providerKey, entry)
      concreteKeys.push(...keys)
      historyModelKeys.push(...keys)
      providerKeys.push(providerKey)
    }
  }

  return {
    concreteKeys: [...new Set(concreteKeys)],
    targetKeys: [...new Set([...concreteKeys, ...aliasKeys])],
    modelKeys: [...new Set([...concreteKeys, ...virtualKeys])],
    historyModelKeys: [...new Set(historyModelKeys)],
    providerKeys,
  }
}

function indentation(line: string): number {
  return line.match(/^\s*/)?.[0].length || 0
}

export function getModelsCompletionKind(lines: string[], lineIndex: number): 'default' | 'targets' | 'sameModelAs' | 'sameProviderAs' | null {
  const line = lines[lineIndex] || ''
  if (/^\s*(?:default|defaultChildModel)\s*:/.test(line)) return 'default'
  if (/^\s*sameModelAs\s*:/.test(line)) return 'sameModelAs'
  if (/^\s*sameProviderAs\s*:/.test(line)) return 'sameProviderAs'

  const currentIndent = indentation(line)
  if (/^\s*targets\s*:/.test(line)) return 'targets'
  for (let index = lineIndex - 1; index >= 0; index -= 1) {
    const candidate = lines[index]
    if (!candidate.trim() || /^\s*#/.test(candidate)) continue
    const candidateIndent = indentation(candidate)
    if (candidateIndent >= currentIndent) continue
    if (/^\s*targets\s*:/.test(candidate)) return 'targets'
    break
  }
  return null
}

function nodeContainsOffset(node: any, offset: number): boolean {
  if (!Array.isArray(node?.range)) return false
  const start = node.range[0]
  const end = node.range[2] ?? node.range[1]
  return offset >= start && offset <= end
}

function resolveNode(doc: any, node: any): any {
  let current = node
  const seen = new Set<string>()
  while (isAlias(current)) {
    const name = (current as Alias).source
    if (seen.has(name)) return undefined
    seen.add(name)
    current = (current as Alias).resolve(doc)
  }
  return current
}

function scalarString(doc: any, map: any, key: string, trim = true): string | undefined {
  const node = resolveNode(doc, map?.get?.(key, true))
  if (!isScalar(node) || typeof node.value !== 'string') return undefined
  const value = trim ? node.value.trim() : node.value
  return value || undefined
}

function scalarHeaders(doc: any, map: any): Record<string, string | number | boolean> | undefined | null {
  const node = resolveNode(doc, map?.get?.('extraHeaders', true))
  if (!isMap(node)) return undefined
  const headers: Record<string, string | number | boolean> = {}
  const seen = new Set<string>()
  for (const pair of node.items) {
    const name = isScalar(pair?.key) && typeof pair.key.value === 'string' ? pair.key.value.trim() : ''
    const value = resolveNode(doc, pair?.value)
    if (!name || seen.has(name) || !isScalar(value) || !['string', 'number', 'boolean'].includes(typeof value.value)) return null
    seen.add(name)
    headers[name] = value.value as string | number | boolean
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

function hasInvalidConnectionFields(doc: any, providerNode: any): boolean {
  for (const key of ['service', 'providerType', 'provider', 'baseUrl', 'apiKey']) {
    const raw = providerNode.get?.(key, true)
    if (raw === undefined) continue
    const node = resolveNode(doc, raw)
    if (!isScalar(node) || typeof node.value !== 'string') return true
  }
  const rawHeaders = providerNode.get?.('extraHeaders', true)
  if (rawHeaders !== undefined) {
    const extraHeaders = resolveNode(doc, rawHeaders)
    if (!isMap(extraHeaders)) return true
  }
  return false
}

function modelValuePath(path: Array<string | number>): boolean {
  if (path.length < 3) return false
  const field = path[2]
  const rest = path.slice(3)
  if (field === 'models') {
    return (rest.length === 1 && typeof rest[0] === 'number')
      || (rest.length === 2 && typeof rest[0] === 'number' && rest[1] === 'id')
  }
  if (field !== 'model') return false
  return rest.length === 0
    || (rest.length === 1 && typeof rest[0] === 'number')
    || (rest.length === 2 && typeof rest[0] === 'number' && rest[1] === 'id')
}

function findScalarAtOffset(
  node: any,
  offset: number,
  path: Array<string | number> = [],
  providerNode?: any,
): { node: any; path: Array<string | number>; providerNode?: any } | null {
  if (!node || !nodeContainsOffset(node, offset)) return null
  if (isScalar(node)) return { node, path, providerNode }
  if (isMap(node)) {
    for (const pair of node.items) {
      const key = isScalar(pair?.key) ? pair.key.value : undefined
      if (typeof key !== 'string' || !pair?.value) continue
      const nextPath = [...path, key]
      const nextProviderNode = nextPath.length === 2 && (nextPath[0] === 'providers' || nextPath[0] === 'models')
        ? pair.value
        : providerNode
      const found = findScalarAtOffset(pair.value, offset, nextPath, nextProviderNode)
      if (found) return found
    }
  } else if (isSeq(node)) {
    for (let index = 0; index < node.items.length; index += 1) {
      const found = findScalarAtOffset(node.items[index], offset, [...path, index], providerNode)
      if (found) return found
    }
  }
  return null
}

function hasDuplicateConnectionKeys(providerNode: any): boolean {
  const connectionKeys = new Set(['service', 'providerType', 'provider', 'baseUrl', 'apiKey', 'extraHeaders'])
  const seen = new Set<string>()
  for (const pair of providerNode.items || []) {
    const key = isScalar(pair?.key) && typeof pair.key.value === 'string' ? pair.key.value : ''
    if (!connectionKeys.has(key)) continue
    if (seen.has(key)) return true
    seen.add(key)
  }
  return false
}

function scalarReplacementOffsets(node: any): { start: number; end: number } | null {
  if (!Array.isArray(node?.range)) return null
  let start = node.range[0]
  let end = node.range[1]
  const tokenType = node.srcToken?.type
  if ((tokenType === 'single-quoted-scalar' || tokenType === 'double-quoted-scalar') && end - start >= 2) {
    start += 1
    end -= 1
  }
  return { start, end }
}

export function getProviderModelCompletionContext(rawYaml: string, offset: number): ProviderModelCompletionContext | null {
  let document
  try {
    document = parseDocument(rawYaml, { keepSourceTokens: true })
  } catch {
    return null
  }
  const found = findScalarAtOffset(document.contents, offset)
  if (!found || !modelValuePath(found.path)) return null
  const [rootKey, providerKey] = found.path
  if ((rootKey !== 'providers' && rootKey !== 'models') || typeof providerKey !== 'string' || !providerKey.trim()) return null

  const providerNode = resolveNode(document, found.providerNode)
  if (!isMap(providerNode) || hasDuplicateConnectionKeys(providerNode) || hasInvalidConnectionFields(document, providerNode)) return null
  const service = scalarString(document, providerNode, 'service')
  const declaredProviderType = scalarString(document, providerNode, 'providerType', false)
    || scalarString(document, providerNode, 'provider', false)
  const baseUrl = scalarString(document, providerNode, 'baseUrl')
  if (service && baseUrl) return null
  if (declaredProviderType && !REMOTE_MODEL_PROVIDER_TYPES.has(declaredProviderType)) return null
  const providerType = service ? declaredProviderType : (declaredProviderType || 'openai')
  if (providerType && !REMOTE_MODEL_PROVIDER_TYPES.has(providerType)) return null
  const replacement = scalarReplacementOffsets(found.node)
  if (!replacement) return null
  const extraHeaders = scalarHeaders(document, providerNode)
  if (extraHeaders === null) return null
  const apiKey = scalarString(document, providerNode, 'apiKey')

  // Include `providerKey` only when the connection omits `apiKey` or endpoint (`service`/`baseUrl`),
  // so legacy saved providers relying on `llm.*ApiKey`/`llm.*BaseUrl` can still list models while
  // explicit connections send strictly the provider connection fields.
  const needsSavedFallbackIdentity = !apiKey || (!service && !baseUrl)

  return {
    providerKey,
    connection: {
      ...(needsSavedFallbackIdentity ? { providerKey } : {}),
      ...(service ? { service } : {}),
      ...(providerType ? { providerType } : {}),
      ...(!service && baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(extraHeaders ? { extraHeaders } : {}),
    },
    replaceStartOffset: replacement.start,
    replaceEndOffset: replacement.end,
  }
}

function connectionsEqual(left: ProviderModelConnection, right: ProviderModelConnection): boolean {
  if (
    left.providerKey !== right.providerKey
    || left.service !== right.service
    || left.providerType !== right.providerType
    || left.baseUrl !== right.baseUrl
    || left.apiKey !== right.apiKey
  ) return false
  const leftHeaders = left.extraHeaders || {}
  const rightHeaders = right.extraHeaders || {}
  const leftKeys = Object.keys(leftHeaders).sort()
  const rightKeys = Object.keys(rightHeaders).sort()
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && leftHeaders[key] === rightHeaders[key])
}

function sanitizeListedModels(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean))]
}

/** Characters that open local suggestions without an explicit request, besides typing a word. */
const LOCAL_TRIGGER_CHARACTERS = new Set([' ', '-', ':'])

/**
 * The models editor's own completions: model keys for `default`, `targets`, `sameModelAs` and
 * `sameProviderAs`, and provider model IDs for a concrete provider's models. `source` is a CodeMirror
 * completion source used beside the YAML language server's; `update`/`remove` follow the editor's
 * document.
 */
export function createModelsYamlCompletionSupport(
  modelUri: string,
  listProviderModels?: ListProviderModels,
  /** Asked before every listing; a connection that may not be asked now isn't remembered as empty. */
  mayList: (connection: ProviderModelConnection) => boolean = () => true,
) {
  const suggestionsByModel = new Map<string, ModelsYamlSuggestions>()
  const timersByModel = new Map<string, ReturnType<typeof setTimeout>>()
  const providerModelsByKey = new Map<string, ProviderModelCacheEntry>()
  let nextProviderGeneration = 1

  const abortProviderRequests = () => {
    for (const entry of providerModelsByKey.values()) entry.controller?.abort()
    providerModelsByKey.clear()
  }

  const update = (modelUri: string, rawYaml: string, immediate = false) => {
    const currentTimer = timersByModel.get(modelUri)
    if (currentTimer) clearTimeout(currentTimer)
    const apply = () => {
      timersByModel.delete(modelUri)
      const parsed = parseModelsYamlSuggestions(rawYaml)
      if (parsed) suggestionsByModel.set(modelUri, parsed)
    }
    if (immediate) apply()
    else timersByModel.set(modelUri, setTimeout(apply, 180))
  }

  const getProviderModels = (providerKey: string, connection: ProviderModelConnection): Promise<string[]> => {
    if (!listProviderModels) return Promise.resolve([])
    const now = Date.now()
    const current = providerModelsByKey.get(providerKey)
    if (current && connectionsEqual(current.connection, connection)) {
      if (current.inflight) return current.inflight
      if (current.expiresAt > now) return Promise.resolve(current.failed ? [] : (current.models || []))
    } else if (current) {
      current.controller?.abort()
      providerModelsByKey.delete(providerKey)
    }

    const controller = new AbortController()
    const entry: ProviderModelCacheEntry = {
      connection,
      generation: nextProviderGeneration++,
      expiresAt: 0,
      controller,
    }
    const inflight = listProviderModels(connection, controller.signal)
      .then((models) => {
        const listed = sanitizeListedModels(models)
        if (providerModelsByKey.get(providerKey)?.generation === entry.generation && !controller.signal.aborted) {
          entry.models = listed
          entry.failed = false
          entry.expiresAt = Date.now() + PROVIDER_MODEL_CACHE_TTL_MS
          entry.inflight = undefined
          entry.controller = undefined
        }
        return listed
      })
      .catch(() => {
        if (providerModelsByKey.get(providerKey)?.generation === entry.generation && !controller.signal.aborted) {
          entry.models = []
          entry.failed = true
          entry.expiresAt = Date.now() + PROVIDER_MODEL_FAILURE_TTL_MS
          entry.inflight = undefined
          entry.controller = undefined
        }
        return []
      })
    entry.inflight = inflight
    providerModelsByKey.set(providerKey, entry)
    return inflight
  }

  const source: CompletionSource = async (context: CompletionContext): Promise<CompletionResult | null> => {
    const { state, pos } = context
    const token = context.matchBefore(YAML_SCALAR_BEFORE_CURSOR)
    if (!context.explicit && !token?.text && !LOCAL_TRIGGER_CHARACTERS.has(state.sliceDoc(pos - 1, pos))) return null
    const line = state.doc.lineAt(pos)
    const kind = getModelsCompletionKind(state.doc.toJSON(), line.number - 1)
    if (kind) {
      // A completion can be requested before the edit debounce fires. Parse the current valid
      // document at that interaction boundary; invalid partial YAML still falls back to the last
      // valid debounced snapshot.
      const currentValues = parseModelsYamlSuggestions(state.doc.toString())
      if (currentValues) suggestionsByModel.set(modelUri, currentValues)
      const values = currentValues ?? suggestionsByModel.get(modelUri)
      const keys = kind === 'sameModelAs' ? values?.historyModelKeys
        : kind === 'sameProviderAs' ? values?.providerKeys
          : kind === 'targets' ? values?.targetKeys : values?.modelKeys
      if (!keys?.length) return null
      const detail = kind === 'sameProviderAs' ? 'Configured provider'
        : kind === 'default' ? 'Configured model' : 'Configured concrete model'
      return {
        from: token?.from ?? pos,
        to: pos,
        options: keys.map((key) => ({ label: key, type: 'constant', detail })),
        validFor: YAML_SCALAR_VALID_FOR,
      }
    }

    const remoteContext = getProviderModelCompletionContext(state.doc.toString(), pos)
    if (!remoteContext || !listProviderModels || !mayList(remoteContext.connection)) return null
    const listedModels = await getProviderModels(remoteContext.providerKey, remoteContext.connection)
    // A closed or superseded completion discards the late list; the cache keeps it for the next one.
    if (context.aborted || listedModels.length === 0) return null
    // Typing may have continued while the list loaded. The result stays in the request's
    // coordinates: the completion state maps it through the later edits and filters it by
    // `validFor`. It is dropped only when the cursor is no longer in the same provider's scalar.
    const latestState = context.view?.state ?? state
    const latestContext = latestState.doc === state.doc
      ? remoteContext
      : getProviderModelCompletionContext(latestState.doc.toString(), latestState.selection.main.head)
    if (
      !latestContext
      || latestContext.providerKey !== remoteContext.providerKey
      || !connectionsEqual(latestContext.connection, remoteContext.connection)
      || latestContext.replaceStartOffset !== remoteContext.replaceStartOffset
    ) return null
    return {
      from: remoteContext.replaceStartOffset,
      to: remoteContext.replaceEndOffset,
      options: listedModels.map((modelId) => ({ label: modelId, type: 'constant', detail: 'Provider model' })),
      validFor: YAML_SCALAR_VALID_FOR,
    }
  }

  return {
    source,
    update(rawYaml: string, immediate = false) {
      update(modelUri, rawYaml, immediate)
    },
    dispose() {
      for (const timer of timersByModel.values()) clearTimeout(timer)
      timersByModel.clear()
      suggestionsByModel.clear()
      abortProviderRequests()
    },
  }
}

export const STATIC_PROVIDER_TYPE_SUGGESTIONS = [...KNOWN_PROVIDER_TYPES]
