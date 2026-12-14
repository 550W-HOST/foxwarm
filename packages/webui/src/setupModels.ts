import { isMap, isPair, isScalar, isSeq, parseDocument, Scalar, YAMLMap, YAMLSeq } from 'yaml'

/**
 * Surgical YAML editing, service-catalog types, smart paste detection and formatting helpers
 * for the Setup › Models overview, model sheet, add-provider flow and first-run flow.
 *
 * All built-in service and model data comes at runtime from `GET /api/setup/models/services`
 * and `POST /api/setup/models/effective`. Existing YAML files are edited through `yaml`'s
 * document tree so comments, ordering, quoting and unknown fields stay intact.
 */

export type ModelProviderType =
  | 'openai-completions'
  | 'openai-responses'
  | 'openai-ws'
  | 'anthropic'
  | 'google-genai'

export const MODEL_PROVIDER_TYPES: ReadonlyArray<{ value: ModelProviderType; label: string }> = [
  { value: 'openai-completions', label: 'OpenAI-compatible (Chat Completions)' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'openai-ws', label: 'OpenAI Responses (WebSocket)' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'google-genai', label: 'Google Gemini' },
]

export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type EffortLevel = (typeof EFFORT_LEVELS)[number]

/** Standard fallback limits matching HostModels defaults when no built-in or user value is set. */
export const STANDARD_CONTEXT_LIMIT = 200_000
export const STANDARD_MAX_OUTPUT = 32_768

export type KnownServiceGroup = 'popular' | 'more' | 'local'

export type KnownServiceRow = {
  id: string
  name: string
  group: KnownServiceGroup | string
  providerType: string
  baseUrl: string
  alternateProtocols?: string[]
  protocolBaseUrls?: Record<string, string>
  requiresKey: boolean
  keyPrefix: string[]
  keyUrl?: string | null
  listModels: boolean
  supports: string[]
  recommendedModels: string[]
  extraHosts?: string[]
}

export type EffectivePricingTier = {
  above: number
  input: number
  cached: number
  output: number
}

export type EffectivePricing = {
  input: number
  cached: number
  output: number
  longContext?: EffectivePricingTier
}

export type EffectiveEffort = {
  allowed: string[]
  default: string
}

export type KnownModelSettings = {
  contextLimit?: number
  maxOutput?: number
  imageInput?: boolean
  audioInput?: boolean
  effort?: EffectiveEffort
  pricing?: EffectivePricing
  perMessageEffort?: boolean
  historyReasoningField?: string
}

export type KnownModelRow = {
  id: string
  service: string
  name: string
  family?: string
  released?: string
  window?: number
  outputLimit?: number
  recommended: boolean
  deprecated: boolean
  aliases?: string[]
  settings: KnownModelSettings
}

export type ServicesCatalog = {
  version: number
  asOf: string
  services: KnownServiceRow[]
  models: KnownModelRow[]
}

export type FieldSource =
  | 'model'
  | 'provider'
  | 'defaults'
  | 'app'
  | 'builtin'
  | 'family'
  | 'standard'

export type EffectiveFieldProvenance<T = unknown> = {
  value: T
  source: FieldSource
  builtin?: T
  builtinSource?: 'builtin' | 'family' | string
}

export type ModelMatchInfo = {
  step: 'knownAs' | 'exact' | 'normalized' | 'sameModelAs' | 'family' | 'none' | string
  id?: string
  name?: string
  service?: string
  family?: string
  released?: string
  window?: number
  outputLimit?: number
  recommended?: boolean
  deprecated?: boolean
  unknownKnownAs?: boolean
}

export type ModelSuggestion = {
  field: string
  value: unknown
  source: string
}

export type EffectiveProvider =
  | {
      kind: 'concrete'
      service: string | null
      serviceDeclared: string | null
      providerType: string
      baseUrl: string | null
      supports: string[]
      requiresKey: boolean
      hasKey: boolean
      keyPlaceholder: boolean
      missingSecrets: string[]
    }
  | {
      kind: 'alias'
      target: string
    }
  | {
      kind: 'virtual'
      providerType: string
      targets: string[]
    }

export type EffectiveModelLeaf = {
  key: string
  providerKey: string
  modelId: string
  upstreamModelId: string
  displayName: string | null
  match: ModelMatchInfo
  fields: Record<string, EffectiveFieldProvenance>
  suggestions: ModelSuggestion[]
  warnings: string[]
}

export type RedundantSetting = {
  scope: 'model' | 'provider'
  providerKey: string
  modelId?: string
  field: string
  currentValue: unknown
  builtinValue?: unknown
  builtinSource?: string
  reason: string
}

export type PricingNote = {
  scope: 'model' | 'provider'
  providerKey: string
  modelId?: string
  field: string
  note: string
}

export type EffectivePreview = {
  asOf: string
  defaultKey: string | null
  providers: Record<string, EffectiveProvider>
  models: EffectiveModelLeaf[]
  redundant: RedundantSetting[]
  pricingNotes?: PricingNote[]
  defaultsShadowing: string[]
}

export type ListedProviderModel = {
  id: string
  contextLimit?: number
  maxOutput?: number
  imageInput?: boolean
  known?: {
    id?: string
    name?: string
    service?: string
    step?: string
    recommended?: boolean
    deprecated?: boolean
    settings?: KnownModelSettings
  } | null
}

export type YamlOtherEntry = {
  kind: 'defaults' | 'virtual' | 'providerExtra' | 'topLevel'
  key: string
  detail?: string
  virtualType?: 'failover' | 'session-hash'
  targetCount?: number
}

export type RawListPrices = boolean | { scale?: number; longContext?: boolean }

export type RawProviderInfo = {
  key: string
  service?: string
  providerType?: string
  baseUrl?: string
  apiKey?: string
  listPrices?: RawListPrices
  contextLimit?: number
  maxOutput?: number
  perMessageEffort?: boolean
  disallowEmptyResponse?: boolean
  historyReasoningField?: string
  providerImageOutputFormat?: string
  asyncCompact?: boolean
  idleCompactMinutes?: number
  idleCompactMinContextPercent?: number
  extraFields: string[]
  modelIds: string[]
}

export type ModelsYamlOutline =
  | {
      ok: true
      rootKey: 'providers' | 'models'
      defaultModel: string
      advisorTarget: string
      aliases: Array<{ key: string; target: string }>
      providers: Record<string, RawProviderInfo>
      providerOrder: string[]
      otherEntries: YamlOtherEntry[]
    }
  | {
      ok: false
      error: string
    }

const PLACEHOLDER_API_KEY =
  /^(your[-_ ].*|.*[-_ ]here|replace[-_ ]?me|replace[-_ ]with[-_ ].*|change[-_ ]?me|placeholder|sk-\.\.\.|sk-x+|x{3,}|<[^>]*>)$/i

export const TEMPLATE_API_KEY = 'your-openai-api-key'

const KNOWN_PROVIDER_FIELDS = new Set([
  'service',
  'providerType',
  'provider',
  'baseUrl',
  'apiKey',
  'models',
  'contextLimit',
  'maxOutput',
  'imageInput',
  'audioInput',
  'effort',
  'pricing',
  'perMessageEffort',
  'listPrices',
  'historyReasoningField',
  'providerImageOutputFormat',
  'asyncCompact',
  'disallowEmptyResponse',
  'idleCompactMinutes',
  'idleCompactMinContextPercent',
  'targets',
])

export function isPlaceholderApiKey(value: string): boolean {
  return PLACEHOLDER_API_KEY.test(value.trim())
}

const SECRET_REFERENCE_RE = /^\$\{secret:([a-z0-9][a-z0-9._-]{0,63})\}$/

export function isSecretReference(value: string | undefined | null): boolean {
  return typeof value === 'string' && SECRET_REFERENCE_RE.test(value.trim())
}

export function secretNameFromReference(value: string | undefined | null): string | null {
  if (typeof value !== 'string') return null
  const match = SECRET_REFERENCE_RE.exec(value.trim())
  return match ? match[1] : null
}

export function secretReference(name: string): string {
  return `\${secret:${name}}`
}

export function secretNameForProvider(providerKey: string): string {
  const cleaned = providerKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${cleaned || 'provider'}-key`
}

export function maskApiKey(value: string | undefined | null): { kind: 'secret' | 'key' | 'placeholder' | 'none'; text: string } {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return { kind: 'none', text: '' }
  const secretName = secretNameFromReference(trimmed)
  if (secretName) return { kind: 'secret', text: secretName }
  if (isPlaceholderApiKey(trimmed)) return { kind: 'placeholder', text: trimmed }
  if (trimmed.length <= 10) return { kind: 'key', text: `${trimmed.slice(0, 3)}…` }
  const prefixLen = trimmed.startsWith('sk-ant-') ? 7 : trimmed.startsWith('sk-or-') ? 6 : trimmed.startsWith('sk-proj-') ? 8 : 5
  return { kind: 'key', text: `${trimmed.slice(0, prefixLen)}…${trimmed.slice(-4)}` }
}

export function formatTokenCount(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  if (value >= 1_000_000) {
    const m = value / 1_000_000
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`
  }
  if (value >= 1_000) {
    const k = value / 1_000
    return `${Number.isInteger(k) ? k : Number(k.toFixed(1))}K`
  }
  return String(value)
}

export function formatMoney(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (value === 0) return '0'
  if (value >= 10 || Number.isInteger(value)) return String(Number(value.toFixed(2)))
  return value.toFixed(2).replace(/0$/, '')
}

export function formatPricingCompact(pricing: EffectivePricing | null | undefined): string {
  if (!pricing || typeof pricing.input !== 'number' || typeof pricing.output !== 'number') {
    return '—'
  }
  return `$${formatMoney(pricing.input)} / $${formatMoney(pricing.output)}`
}

export function formatEffortCompact(effort: EffectiveEffort | null | undefined): string {
  if (!effort || !Array.isArray(effort.allowed) || effort.allowed.length === 0) return '—'
  if (effort.allowed.length === 1) return effort.allowed[0]
  return `${effort.allowed[0]}–${effort.allowed[effort.allowed.length - 1]}`
}

export function requiresApiKey(baseUrl: string, services: readonly KnownServiceRow[]): boolean {
  let host: string
  try {
    host = new URL(baseUrl.trim()).hostname.replace(/\.$/, '').toLowerCase()
  } catch {
    return false
  }
  if (!host) return false
  for (const service of services) {
    if (!service.requiresKey) continue
    const hosts: string[] = []
    try {
      const h = new URL(service.baseUrl).hostname.replace(/\.$/, '').toLowerCase()
      if (h) hosts.push(h)
    } catch {
      // ignore
    }
    for (const extra of service.extraHosts ?? []) {
      const h = extra.trim().replace(/\.$/, '').toLowerCase()
      if (h) hosts.push(h)
    }
    if (hosts.some((known) => host === known || host.endsWith(`.${known}`))) return true
  }
  return false
}

export function serviceBaseUrlForProtocol(service: KnownServiceRow, protocol?: string): string {
  if (protocol && service.protocolBaseUrls && service.protocolBaseUrls[protocol]) {
    return service.protocolBaseUrls[protocol]
  }
  return service.baseUrl
}

export function serviceAllProtocols(service: KnownServiceRow): string[] {
  const list = [service.providerType, ...(service.alternateProtocols ?? [])]
  return [...new Set(list.filter(Boolean))]
}

export function defaultModelsYaml(services?: readonly KnownServiceRow[]): string {
  const openai = services?.find((s) => s.id === 'openai')
  const firstModel = openai?.recommendedModels?.[0] || 'gpt-6.2-sol'
  return `default: openai/${firstModel}\nproviders:\n  openai:\n    service: openai\n    apiKey: "${TEMPLATE_API_KEY}"\n    models:\n      - ${firstModel}\n`
}

export function extractHostDisplay(url: string | null | undefined): string {
  if (!url) return ''
  try {
    const parsed = new URL(url)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : ''
    return `${parsed.host}${path}`
  } catch {
    return url
  }
}

export function protocolShortLabel(providerType: string): string {
  switch (providerType) {
    case 'openai-responses':
      return 'Responses'
    case 'openai-ws':
      return 'Responses (WebSocket)'
    case 'openai-completions':
      return 'Chat Completions'
    case 'anthropic':
      return 'Anthropic Messages'
    case 'google-genai':
      return 'Google Gemini'
    default:
      return providerType
  }
}

export function findLikelyKnownModels(modelId: string, models: readonly KnownModelRow[], limit = 6): KnownModelRow[] {
  const q = modelId.trim().toLowerCase()
  if (!q) return models.filter((m) => m.recommended).slice(0, limit)
  const tokens = q.split(/[^a-z0-9]+/).filter((t) => t.length >= 2)
  const scored = models.map((m) => {
    const hay = `${m.id} ${m.name} ${m.family ?? ''} ${(m.aliases ?? []).join(' ')}`.toLowerCase()
    let score = 0
    if (m.id.toLowerCase() === q) score += 100
    if (hay.includes(q)) score += 40
    for (const token of tokens) {
      if (m.id.toLowerCase().includes(token)) score += 12
      else if (hay.includes(token)) score += 6
    }
    if (m.recommended) score += 2
    if (m.deprecated) score -= 3
    return { model: m, score }
  })
  return scored
    .filter((entry) => entry.score > 2)
    .sort((a, b) => b.score - a.score || a.model.name.localeCompare(b.model.name))
    .slice(0, limit)
    .map((entry) => entry.model)
}

export type PastedDetection =
  | {
      kind: 'service-key'
      service: KnownServiceRow
      apiKey: string
      ambiguous?: KnownServiceRow[]
    }
  | {
      kind: 'url'
      service: KnownServiceRow | null
      baseUrl: string
      providerType?: string
      apiKey?: string
      modelHint?: string
    }
  | null

function stripEndpointSuffix(rawUrl: string): { baseUrl: string; inferredProtocol?: string } {
  let url = rawUrl.trim().replace(/\/+$/, '')
  if (/\/chat\/completions$/i.test(url)) {
    return { baseUrl: url.replace(/\/chat\/completions$/i, ''), inferredProtocol: 'openai-completions' }
  }
  if (/\/responses$/i.test(url)) {
    return { baseUrl: url.replace(/\/responses$/i, ''), inferredProtocol: 'openai-responses' }
  }
  if (/\/v1\/messages$/i.test(url)) {
    return { baseUrl: url.replace(/\/v1\/messages$/i, ''), inferredProtocol: 'anthropic' }
  }
  if (/\/messages$/i.test(url)) {
    return { baseUrl: url.replace(/\/messages$/i, ''), inferredProtocol: 'anthropic' }
  }
  if (/\/models$/i.test(url)) {
    return { baseUrl: url.replace(/\/models$/i, '') }
  }
  return { baseUrl: url }
}

function matchServiceByUrl(url: string, services: readonly KnownServiceRow[]): KnownServiceRow | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const host = parsed.hostname.replace(/\.$/, '').toLowerCase()
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  let fallback: KnownServiceRow | null = null
  for (const service of services) {
    try {
      const sUrl = new URL(service.baseUrl)
      const sHost = sUrl.hostname.replace(/\.$/, '').toLowerCase()
      const sPort = sUrl.port || (sUrl.protocol === 'https:' ? '443' : '80')
      if (host === sHost) {
        if (port === sPort) return service
        fallback ??= service
      }
    } catch {
      // ignore
    }
    for (const extra of service.extraHosts ?? []) {
      const eHost = extra.trim().replace(/\.$/, '').toLowerCase()
      if (eHost && (host === eHost || host.endsWith(`.${eHost}`))) {
        fallback ??= service
      }
    }
  }
  return fallback
}

/**
 * Inspects free-form user input in the Add Provider search/paste field:
 * - curl commands (URL, Bearer / x-api-key header, JSON model hint)
 * - environment variable snippets (OPENAI_API_KEY=..., BASE_URL=...)
 * - pasted URLs
 * - pasted API keys matching known service prefixes
 */
export function parsePastedInput(rawInput: string, services: readonly KnownServiceRow[]): PastedDetection {
  const text = rawInput.trim()
  if (!text) return null

  // 1. curl command or multiline snippet containing a URL
  const urlMatch = text.match(/https?:\/\/[^\s'"`\\]+/i)
  const isCurl = /\bcurl\b/i.test(text)
  const hasEnvAssign = /^[A-Z0-9_]+\s*=/m.test(text)

  if (isCurl || hasEnvAssign || (urlMatch && urlMatch[0].length >= 10)) {
    let apiKey: string | undefined
    const bearerMatch = text.match(/Authorization:\s*Bearer\s+([^\s'"`\\]+)/i)
    const xApiKeyMatch = text.match(/(?:x-api-key|api-key):\s*([^\s'"`\\]+)/i)
    const envKeyMatch = text.match(/(?:API_KEY|TOKEN)\s*=\s*['"]?([^\s'"`]+)['"]?/i)
    apiKey = bearerMatch?.[1] || xApiKeyMatch?.[1] || envKeyMatch?.[1]

    const modelMatch = text.match(/"model"\s*:\s*"([^"]+)"/)
    const modelHint = modelMatch?.[1]

    if (urlMatch) {
      const { baseUrl, inferredProtocol } = stripEndpointSuffix(urlMatch[0])
      const matched = matchServiceByUrl(baseUrl, services)
      return {
        kind: 'url',
        service: matched,
        baseUrl,
        providerType: inferredProtocol || matched?.providerType,
        apiKey,
        modelHint,
      }
    }
    if (apiKey) {
      return detectApiKeyPrefix(apiKey, services)
    }
  }

  // 2. Single-token pasted API key (no spaces)
  if (!/\s/.test(text) && text.length >= 12) {
    const keyMatch = detectApiKeyPrefix(text, services)
    if (keyMatch) return keyMatch
  }

  return null
}

function detectApiKeyPrefix(token: string, services: readonly KnownServiceRow[]): PastedDetection {
  const candidates: Array<{ service: KnownServiceRow; prefixLength: number }> = []
  for (const service of services) {
    let best = 0
    for (const prefix of service.keyPrefix ?? []) {
      if (prefix && token.startsWith(prefix) && prefix.length > best) {
        best = prefix.length
      }
    }
    if (best > 0) candidates.push({ service, prefixLength: best })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.prefixLength - a.prefixLength)
  const topLen = candidates[0].prefixLength
  const tied = candidates.filter((c) => c.prefixLength === topLen).map((c) => c.service)
  // Prefer OpenAI first if generic `sk-` ties across several OpenAI-compatible services
  const preferred = tied.find((s) => s.id === 'openai') ?? tied[0]
  return {
    kind: 'service-key',
    service: preferred,
    apiKey: token,
    ambiguous: tied.length > 1 ? tied : undefined,
  }
}

// ---------------------------------------------------------------------------
// Surgical YAML Document API
// ---------------------------------------------------------------------------

function parseYamlDoc(raw: string) {
  const doc = parseDocument(raw || '')
  if (doc.errors.length > 0) {
    return { ok: false as const, error: doc.errors[0].message }
  }
  return { ok: true as const, doc }
}

function rootSectionKey(root: YAMLMap): 'providers' | 'models' {
  if (root.has('providers')) return 'providers'
  if (root.has('models')) return 'models'
  return 'providers'
}

function ensureRootMap(doc: ReturnType<typeof parseDocument>): YAMLMap {
  if (isMap(doc.contents)) return doc.contents
  const map = new YAMLMap()
  doc.contents = map
  return map
}

function ensureProvidersMap(doc: ReturnType<typeof parseDocument>): { root: YAMLMap; providers: YAMLMap; key: 'providers' | 'models' } {
  const root = ensureRootMap(doc)
  const key = rootSectionKey(root)
  const rawExisting = root.get(key, true)
  let providers: YAMLMap
  if (isMap(rawExisting)) {
    providers = rawExisting
  } else {
    providers = new YAMLMap()
    root.set(key, providers)
  }
  return { root, providers, key }
}

function scalarString(node: unknown): string | undefined {
  if (isScalar(node) && typeof node.value === 'string') return node.value
  if (typeof node === 'string') return node
  return undefined
}

function scalarNumber(node: unknown): number | undefined {
  if (isScalar(node) && typeof node.value === 'number' && Number.isFinite(node.value)) return node.value
  if (typeof node === 'number' && Number.isFinite(node)) return node
  return undefined
}

function scalarBool(node: unknown): boolean | undefined {
  if (isScalar(node) && typeof node.value === 'boolean') return node.value
  if (typeof node === 'boolean') return node
  return undefined
}

export function inspectModelsYaml(raw: string): ModelsYamlOutline {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return parsed
  const { doc } = parsed
  if (doc.contents !== null && !isMap(doc.contents)) {
    return { ok: false, error: 'Root document must be a YAML mapping.' }
  }
  const root = isMap(doc.contents) ? doc.contents : new YAMLMap()
  const key = rootSectionKey(root)
  const defaultModel = scalarString(root.get('default', true))?.trim() ?? ''
  const aliases: Array<{ key: string; target: string }> = []
  let advisorTarget = ''
  const providers: Record<string, RawProviderInfo> = {}
  const providerOrder: string[] = []
  const otherEntries: YamlOtherEntry[] = []

  // Top-level keys outside default / providers / models
  for (const item of root.items) {
    if (!isPair(item)) continue
    const k = scalarString(item.key)
    if (!k || k === 'default' || k === 'providers' || k === 'models') continue
    if (k === 'defaults') {
      const defMap = isMap(item.value) ? item.value : null
      const subKeys = defMap
        ? defMap.items
            .map((pair) => (isPair(pair) ? scalarString(pair.key) : undefined))
            .filter((v): v is string => !!v)
        : []
      otherEntries.push({
        kind: 'defaults',
        key: 'defaults',
        detail: subKeys.join(', '),
      })
    } else {
      otherEntries.push({ kind: 'topLevel', key: k })
    }
  }

  const providersNode = root.get(key, true)
  if (isMap(providersNode)) {
    for (const pair of providersNode.items) {
      if (!isPair(pair)) continue
      const pKey = scalarString(pair.key)
      if (!pKey) continue
      const val = pair.value
      if (isScalar(val) && typeof val.value === 'string') {
        const target = val.value.trim()
        if (pKey === 'advisor') {
          advisorTarget = target
        } else {
          aliases.push({ key: pKey, target })
        }
        continue
      }
      if (!isMap(val)) continue
      const pType = scalarString(val.get('providerType', true)) ?? scalarString(val.get('provider', true))
      if (pType === 'failover' || pType === 'session-hash') {
        const targetsNode = val.get('targets', true)
        const targets = isSeq(targetsNode)
          ? targetsNode.items.map((t) => scalarString(t)).filter((v): v is string => !!v)
          : []
        otherEntries.push({
          kind: 'virtual',
          key: pKey,
          detail: `${pType}: ${targets.join(' → ')}`,
          virtualType: pType,
          targetCount: targets.length,
        })
        continue
      }
      const extraFields: string[] = []
      for (const pPair of val.items) {
        if (!isPair(pPair)) continue
        const fName = scalarString(pPair.key)
        if (fName && !KNOWN_PROVIDER_FIELDS.has(fName)) {
          extraFields.push(fName)
        }
      }
      if (extraFields.length > 0) {
        otherEntries.push({
          kind: 'providerExtra',
          key: pKey,
          detail: extraFields.join(', '),
        })
      }
      const modelsSeq = val.get('models', true)
      const modelIds: string[] = []
      if (isSeq(modelsSeq)) {
        for (const mNode of modelsSeq.items) {
          if (isScalar(mNode) && typeof mNode.value === 'string') {
            modelIds.push(mNode.value.trim())
          } else if (isMap(mNode)) {
            const id = scalarString(mNode.get('id', true))?.trim()
            if (id) modelIds.push(id)
          }
        }
      }
      const rawListPricesNode = val.get('listPrices', true)
      let rawListPrices: RawListPrices | undefined
      if (isScalar(rawListPricesNode) && typeof rawListPricesNode.value === 'boolean') {
        rawListPrices = rawListPricesNode.value
      } else if (isMap(rawListPricesNode)) {
        const scale = scalarNumber(rawListPricesNode.get('scale', true))
        const longContext = scalarBool(rawListPricesNode.get('longContext', true))
        rawListPrices = {
          ...(scale !== undefined ? { scale } : {}),
          ...(longContext !== undefined ? { longContext } : {}),
        }
      }
      providerOrder.push(pKey)
      providers[pKey] = {
        key: pKey,
        service: scalarString(val.get('service', true))?.trim(),
        providerType: pType?.trim(),
        baseUrl: scalarString(val.get('baseUrl', true))?.trim(),
        apiKey: scalarString(val.get('apiKey', true)),
        listPrices: rawListPrices,
        contextLimit: scalarNumber(val.get('contextLimit', true)),
        maxOutput: scalarNumber(val.get('maxOutput', true)),
        perMessageEffort: scalarBool(val.get('perMessageEffort', true)),
        disallowEmptyResponse: scalarBool(val.get('disallowEmptyResponse', true)),
        historyReasoningField: scalarString(val.get('historyReasoningField', true)),
        providerImageOutputFormat: scalarString(val.get('providerImageOutputFormat', true)),
        asyncCompact: scalarBool(val.get('asyncCompact', true)),
        idleCompactMinutes: scalarNumber(val.get('idleCompactMinutes', true)),
        idleCompactMinContextPercent: scalarNumber(val.get('idleCompactMinContextPercent', true)),
        extraFields,
        modelIds,
      }
    }
  }

  return {
    ok: true,
    rootKey: key,
    defaultModel,
    advisorTarget,
    aliases,
    providers,
    providerOrder,
    otherEntries,
  }
}

function finalizeDoc(doc: ReturnType<typeof parseDocument>): string {
  return doc.toString({ lineWidth: 0 })
}

function findModelItemIndex(modelsSeq: YAMLSeq, modelId: string): number {
  for (let i = 0; i < modelsSeq.items.length; i++) {
    const item = modelsSeq.items[i]
    if (isScalar(item) && typeof item.value === 'string' && item.value.trim() === modelId) return i
    if (isMap(item) && scalarString(item.get('id', true))?.trim() === modelId) return i
  }
  return -1
}

function canCollapseModelMap(map: YAMLMap): string | null {
  if (map.items.length !== 1) return null
  const only = map.items[0]
  if (!isPair(only) || scalarString(only.key) !== 'id') return null
  const id = scalarString(only.value)
  if (!id) return null
  return id
}

export type AddProviderInput = {
  providerKey: string
  serviceId?: string | null
  serviceDefaultProtocol?: string | null
  providerType: string
  baseUrl?: string
  apiKey?: string
  requiresKey?: boolean
  models: Array<
    | string
    | {
        id: string
        contextLimit?: number
        maxOutput?: number
        imageInput?: boolean
      }
  >
  defaultModelId?: string | null
  setAsDefault?: boolean
}

function buildProviderYamlMap(input: AddProviderInput): YAMLMap {
  const map = new YAMLMap()
  if (input.serviceId) {
    map.set('service', input.serviceId)
    if (input.providerType && input.serviceDefaultProtocol && input.providerType !== input.serviceDefaultProtocol) {
      map.set('providerType', input.providerType)
    }
  } else {
    map.set('providerType', input.providerType)
    if (input.baseUrl) map.set('baseUrl', input.baseUrl.trim())
  }
  const keyText = (input.apiKey ?? '').trim()
  if (keyText || input.requiresKey) {
    map.set('apiKey', keyText)
  }
  const seq = new YAMLSeq()
  for (const item of input.models) {
    if (typeof item === 'string') {
      seq.add(item)
    } else if (
      item.contextLimit === undefined &&
      item.maxOutput === undefined &&
      item.imageInput === undefined
    ) {
      seq.add(item.id)
    } else {
      const mMap = new YAMLMap()
      mMap.set('id', item.id)
      if (item.contextLimit !== undefined) mMap.set('contextLimit', item.contextLimit)
      if (item.maxOutput !== undefined) mMap.set('maxOutput', item.maxOutput)
      if (item.imageInput !== undefined) mMap.set('imageInput', item.imageInput)
      seq.add(mMap)
    }
  }
  map.set('models', seq)
  return map
}

export function previewProviderYamlSnippet(input: AddProviderInput): string {
  const doc = parseDocument('')
  const root = ensureRootMap(doc)
  if (input.setAsDefault && input.defaultModelId) {
    root.set('default', `${input.providerKey}/${input.defaultModelId}`)
  }
  const providers = new YAMLMap()
  providers.set(input.providerKey, buildProviderYamlMap(input))
  root.set('providers', providers)
  return finalizeDoc(doc)
}

export function addProviderToYaml(raw: string, input: AddProviderInput): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { root, providers } = ensureProvidersMap(doc)
  providers.set(input.providerKey, buildProviderYamlMap(input))
  const currentDefault = scalarString(root.get('default', true))?.trim() ?? ''
  if (input.defaultModelId && (input.setAsDefault || !currentDefault)) {
    root.set('default', `${input.providerKey}/${input.defaultModelId}`)
  }
  return finalizeDoc(doc)
}

export function removeProviderFromYaml(raw: string, providerKey: string): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  if (!isMap(doc.contents)) return raw
  const { root, providers } = ensureProvidersMap(doc)
  providers.delete(providerKey)
  const currentDefault = scalarString(root.get('default', true))?.trim() ?? ''
  if (currentDefault === providerKey || currentDefault.startsWith(`${providerKey}/`)) {
    // Pick the first remaining concrete provider/model if available
    let replacement = ''
    for (const pair of providers.items) {
      if (!isPair(pair)) continue
      const k = scalarString(pair.key)
      if (!k || !isMap(pair.value)) continue
      const pType = scalarString(pair.value.get('providerType', true))
      if (pType === 'failover' || pType === 'session-hash') continue
      const seq = pair.value.get('models', true)
      if (isSeq(seq) && seq.items.length > 0) {
        const first = seq.items[0]
        const firstId = isScalar(first)
          ? scalarString(first)
          : isMap(first)
            ? scalarString(first.get('id', true))
            : undefined
        if (firstId) {
          replacement = `${k}/${firstId}`
          break
        }
      }
    }
    if (replacement) root.set('default', replacement)
    else root.delete('default')
  }
  return finalizeDoc(doc)
}

export type ProviderSettingsPatch = {
  service?: string | null
  serviceDefaultProtocol?: string | null
  providerType?: string | null
  baseUrl?: string | null
  apiKey?: string | null
  contextLimit?: number | null
  maxOutput?: number | null
  perMessageEffort?: boolean | null
  listPrices?: RawListPrices | null
  disallowEmptyResponse?: boolean | null
  historyReasoningField?: string | null
  asyncCompact?: boolean | null
  idleCompactMinutes?: number | null
  idleCompactMinContextPercent?: number | null
}

export function updateProviderSettingsInYaml(raw: string, providerKey: string, patch: ProviderSettingsPatch): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)
  const pNode = providers.get(providerKey, true)
  if (!isMap(pNode)) return raw

  if (patch.service !== undefined) {
    if (patch.service) {
      pNode.set('service', patch.service)
      pNode.delete('baseUrl')
      if (patch.providerType && patch.serviceDefaultProtocol && patch.providerType !== patch.serviceDefaultProtocol) {
        pNode.set('providerType', patch.providerType)
      } else if (patch.providerType === null || (patch.providerType && patch.providerType === patch.serviceDefaultProtocol)) {
        pNode.delete('providerType')
      }
    } else {
      pNode.delete('service')
      if (patch.providerType) pNode.set('providerType', patch.providerType)
      if (patch.baseUrl !== undefined) {
        if (patch.baseUrl) pNode.set('baseUrl', patch.baseUrl.trim())
        else pNode.delete('baseUrl')
      }
    }
  } else {
    if (patch.providerType !== undefined) {
      if (patch.providerType) pNode.set('providerType', patch.providerType)
      else pNode.delete('providerType')
    }
    if (patch.baseUrl !== undefined) {
      if (patch.baseUrl) pNode.set('baseUrl', patch.baseUrl.trim())
      else pNode.delete('baseUrl')
    }
  }

  const optionalKeys: Array<keyof ProviderSettingsPatch> = [
    'apiKey',
    'contextLimit',
    'maxOutput',
    'perMessageEffort',
    'listPrices',
    'disallowEmptyResponse',
    'historyReasoningField',
    'asyncCompact',
    'idleCompactMinutes',
    'idleCompactMinContextPercent',
  ]
  for (const key of optionalKeys) {
    if (!(key in patch)) continue
    const val = patch[key]
    if (val === null || val === undefined || val === '') {
      pNode.delete(key)
    } else if (typeof val === 'object') {
      pNode.set(key, doc.createNode(val))
    } else {
      pNode.set(key, val)
    }
  }
  return finalizeDoc(doc)
}

export function addModelsToProviderInYaml(
  raw: string,
  providerKey: string,
  models: Array<string | { id: string; contextLimit?: number; maxOutput?: number; imageInput?: boolean }>
): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)
  const pNode = providers.get(providerKey, true)
  if (!isMap(pNode)) return raw
  const rawSeq = pNode.get('models', true)
  let seq: YAMLSeq
  if (isSeq(rawSeq)) {
    seq = rawSeq
  } else {
    seq = new YAMLSeq()
    pNode.set('models', seq)
  }
  for (const item of models) {
    const id = typeof item === 'string' ? item.trim() : item.id.trim()
    if (!id) continue
    if (findModelItemIndex(seq, id) >= 0) continue
    if (
      typeof item === 'string' ||
      (item.contextLimit === undefined && item.maxOutput === undefined && item.imageInput === undefined)
    ) {
      seq.add(id)
    } else {
      const mMap = new YAMLMap()
      mMap.set('id', id)
      if (item.contextLimit !== undefined) mMap.set('contextLimit', item.contextLimit)
      if (item.maxOutput !== undefined) mMap.set('maxOutput', item.maxOutput)
      if (item.imageInput !== undefined) mMap.set('imageInput', item.imageInput)
      seq.add(mMap)
    }
  }
  return finalizeDoc(doc)
}

export function removeModelFromProviderInYaml(raw: string, providerKey: string, modelId: string): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)
  const pNode = providers.get(providerKey, true)
  if (!isMap(pNode)) return raw
  const seq = pNode.get('models', true)
  if (!isSeq(seq)) return raw
  const idx = findModelItemIndex(seq, modelId)
  if (idx >= 0) seq.items.splice(idx, 1)
  return finalizeDoc(doc)
}

export function setModelFieldInYaml(
  raw: string,
  providerKey: string,
  modelId: string,
  field: string,
  value: unknown
): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)
  const pNode = providers.get(providerKey, true)
  if (!isMap(pNode)) return raw
  const seq = pNode.get('models', true)
  if (!isSeq(seq)) return raw
  const idx = findModelItemIndex(seq, modelId)
  if (idx < 0) return raw

  const existing = seq.items[idx]
  let targetMap: YAMLMap
  if (isScalar(existing)) {
    targetMap = new YAMLMap()
    const idNode = new Scalar(modelId)
    if (existing.comment) idNode.comment = existing.comment
    targetMap.set('id', idNode)
    if (existing.commentBefore) targetMap.commentBefore = existing.commentBefore
    seq.items[idx] = targetMap
  } else if (isMap(existing)) {
    targetMap = existing
  } else {
    return raw
  }

  targetMap.set(field, doc.createNode(value))
  return finalizeDoc(doc)
}

export function removeModelFieldInYaml(
  raw: string,
  providerKey: string,
  modelId: string,
  field: string
): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)
  const pNode = providers.get(providerKey, true)
  if (!isMap(pNode)) return raw
  const seq = pNode.get('models', true)
  if (!isSeq(seq)) return raw
  const idx = findModelItemIndex(seq, modelId)
  if (idx < 0) return raw
  const existing = seq.items[idx]
  if (!isMap(existing)) return raw
  existing.delete(field)
  const collapsedId = canCollapseModelMap(existing)
  if (collapsedId !== null) {
    const scalar = new Scalar(collapsedId)
    if (existing.commentBefore) scalar.commentBefore = existing.commentBefore
    const idPair = existing.items[0]
    if (isPair(idPair) && isScalar(idPair.value) && idPair.value.comment) {
      scalar.comment = idPair.value.comment
    } else if (existing.comment) {
      scalar.comment = existing.comment
    }
    seq.items[idx] = scalar
  }
  return finalizeDoc(doc)
}

export function removeProviderFieldInYaml(raw: string, providerKey: string, field: string): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)
  const pNode = providers.get(providerKey, true)
  if (!isMap(pNode)) return raw
  pNode.delete(field)
  return finalizeDoc(doc)
}

export function applyRedundantCleanupInYaml(raw: string, items: readonly RedundantSetting[]): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)

  const deleteField = (target: YAMLMap, fieldPath: string) => {
    const dot = fieldPath.indexOf('.')
    if (dot < 0) {
      target.delete(fieldPath)
      return
    }
    const parentKey = fieldPath.slice(0, dot)
    const childKey = fieldPath.slice(dot + 1)
    const parent = target.get(parentKey, true)
    if (isMap(parent)) {
      parent.delete(childKey)
      if (parent.items.length === 0) target.delete(parentKey)
    }
  }

  for (const item of items) {
    const pNode = providers.get(item.providerKey, true)
    if (!isMap(pNode)) continue
    if (item.scope === 'provider') {
      deleteField(pNode, item.field)
      continue
    }
    if (!item.modelId) continue
    const seq = pNode.get('models', true)
    if (!isSeq(seq)) continue
    const idx = findModelItemIndex(seq, item.modelId)
    if (idx < 0) continue
    const existing = seq.items[idx]
    if (!isMap(existing)) continue
    deleteField(existing, item.field)
    const collapsedId = canCollapseModelMap(existing)
    if (collapsedId !== null) {
      const scalar = new Scalar(collapsedId)
      if (existing.commentBefore) scalar.commentBefore = existing.commentBefore
      const idPair = existing.items[0]
      if (isPair(idPair) && isScalar(idPair.value) && idPair.value.comment) {
        scalar.comment = idPair.value.comment
      } else if (existing.comment) {
        scalar.comment = existing.comment
      }
      seq.items[idx] = scalar
    }
  }
  return finalizeDoc(doc)
}

export function setDefaultModelInYaml(raw: string, modelKey: string): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const root = ensureRootMap(doc)
  if (modelKey.trim()) root.set('default', modelKey.trim())
  else root.delete('default')
  return finalizeDoc(doc)
}

export function setAliasInYaml(raw: string, aliasKey: string, targetKey: string | null): string {
  const key = aliasKey.trim()
  if (!key) return raw
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const { providers } = ensureProvidersMap(doc)
  if (!targetKey || !targetKey.trim()) {
    providers.delete(key)
  } else {
    providers.set(key, targetKey.trim())
  }
  return finalizeDoc(doc)
}

export function uniqueProviderKey(base: string, existingKeys: Iterable<string>): string {
  const used = new Set(existingKeys)
  const clean =
    base
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'provider'
  if (!used.has(clean)) return clean
  for (let i = 2; i < 100; i++) {
    const candidate = `${clean}-${i}`
    if (!used.has(candidate)) return candidate
  }
  return `${clean}-${Date.now()}`
}

export function suggestProviderKeyFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '').replace(/^api\./, '')
    const first = host.split('.')[0]
    if (first && first !== 'localhost' && !/^\d+$/.test(first)) return first
    if (host === 'localhost' || host === '127.0.0.1') return 'local'
  } catch {
    // ignore
  }
  return 'custom'
}
