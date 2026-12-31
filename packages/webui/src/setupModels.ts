import modelFields from '../../shared/src/modelFields.json'
import { formatCompactCount, t } from './i18n'
import {
  Alias,
  Document,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  Scalar,
  visit,
  YAMLMap,
  YAMLSeq,
} from 'yaml'

/**
 * Surgical YAML editing, service-catalog types, smart paste detection, YAML anchor/alias
 * awareness, secret-creation helper and formatting utilities for Setup › Models.
 *
 * All built-in service and model data comes at runtime from `GET /api/setup/models/services`
 * and `POST /api/setup/models/effective`. Existing YAML files are edited via source-range
 * splicing whenever possible so one-field edits produce minimal diffs and keep comments,
 * quoting, anchors, aliases, ordering and flow collections untouched.
 */

export type ModelProviderType =
  | 'openai-completions'
  | 'openai-responses'
  | 'openai-ws'
  | 'anthropic'

export const MODEL_PROVIDER_TYPES: ReadonlyArray<{ value: ModelProviderType; label: string }> = [
  { value: 'openai-completions', label: 'OpenAI-compatible (Chat Completions)' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'openai-ws', label: 'OpenAI Responses (WebSocket)' },
  { value: 'anthropic', label: 'Anthropic Messages' },
]

/** Protocols whose request adapter sends hosted web search; `openai` is the Responses default. */
export function supportsWebSearch(providerType: string): boolean {
  return ['openai', 'openai-responses', 'openai-ws', 'anthropic'].includes(providerType)
}

export const EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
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
  protocols?: string[]
  protocolBaseUrls?: Record<string, string>
  requiresKey: boolean
  keyPrefix: string[]
  keyUrl?: string | null
  listModels: boolean
  supports: string[]
  recommendedModels: string[]
  extraHosts?: string[]
  /** Which site this row is, for a service with separate sites. */
  region?: ServiceRegion
  /** The row that owns this site's models, recommendations and key prefixes. */
  regionOf?: string
}

export type ServiceRegion = 'china' | 'global'

/** The service whose built-in models a row offers: itself, or the row it is another site of. */
export function serviceHomeId(service: KnownServiceRow): string {
  return service.regionOf ?? service.id
}

/** Every site of a service, China first; one entry for a service without separate sites. */
export function serviceSites(service: KnownServiceRow, services: readonly KnownServiceRow[]): KnownServiceRow[] {
  const home = serviceHomeId(service)
  return services
    .filter((row) => serviceHomeId(row) === home)
    .sort((a, b) => Number(b.region === 'china') - Number(a.region === 'china'))
}

/** The site to start with; the form shows the choice, so this only saves a click. */
export function defaultServiceSite(service: KnownServiceRow, services: readonly KnownServiceRow[], locale: string): KnownServiceRow {
  const region: ServiceRegion = /^zh\b/i.test(locale) ? 'china' : 'global'
  return serviceSites(service, services).find((row) => row.region === region) ?? service
}

export type EffectivePricingTier = {
  input: number
  cached: number
  output: number
} & ({ above: number } | { aboveInputTokens: number })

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
  | 'account'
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
  /** The model's effective connection: its own `baseUrl`/`apiKey` where set, else the provider's. */
  baseUrl?: string | null
  service?: string | null
  hasKey?: boolean
  requiresKey?: boolean
  keyPlaceholder?: boolean
  missingSecrets?: string[]
  /** The model searches the web itself (hosted web search). */
  webSearch?: boolean
}

/** A model object's own connection fields as written in YAML. */
export type ModelConnectionFields = {
  baseUrl?: string
  apiKey?: string
  extraHeaders?: Record<string, string | number | boolean>
  /** The model, its provider or either's `extraHeaders` uses a `<<` merge key, so the fields above may be incomplete. */
  merged?: true
}

/** Mirrors Main's `AppConfigurationRules.HttpUrl`: absolute http(s) without credentials, query or fragment. */
export function isConfigHttpUrl(value: string): boolean {
  const text = value.trim()
  // eslint-disable-next-line no-control-regex
  if (!text || /[\u0000-\u001f\u007f-\u009f\\?#]/.test(text)) return false
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return false
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return false
  const authority = text.slice(text.indexOf('//') + 2).split('/')[0]
  return !authority.includes('@')
}

/** Hands out tokens; only the latest one is current until the next `begin` or `invalidate`. */
export function createLatestGuard() {
  let current = 0
  return {
    begin: () => ++current,
    invalidate: () => {
      current++
    },
    isCurrent: (token: number) => token === current,
  }
}

/** True when a model sets its own endpoint or key instead of using its provider's. */
export function hasConnectionOverride(conn: ModelConnectionFields | undefined): boolean {
  return conn?.baseUrl !== undefined || conn?.apiKey !== undefined
}

export type RedundantSetting = {
  scope: 'model' | 'provider'
  providerKey: string
  modelId?: string
  field: string
  value: unknown
  fallback?: unknown
  fallbackSource: FieldSource | string
}

export type PricingNote = {
  scope: 'model' | 'provider'
  providerKey: string
  modelId?: string
  field: string
  value?: unknown
  fallback?: unknown
  fallbackSource?: FieldSource | string
  note: string
}

export type SessionDefaultField = 'default' | 'defaultChildModel' | 'defaultEffort' | 'defaultChildEffort'

export type EffectivePreview = {
  options: import('./components/ModelPicker').ModelOption[]
  asOf: string
  defaultKey: string | null
  ignoredDefaultModel?: string
  ignoredDefaultChildModel?: string
  ignoredPlatformContextLimits?: string[]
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

export type ModelsFormKind = 'seq' | 'alias' | 'scalar' | 'compat-model' | 'missing'

export type EditabilityInfo = {
  editable: boolean
  reason?: 'alias' | 'shared-anchor' | 'merge-key' | 'non-seq'
}

export type RawProviderInfo = {
  key: string
  service?: string
  providerType?: string
  baseUrl?: string
  apiKey?: string
  extraHeaders?: Record<string, string | number | boolean>
  listPrices?: RawListPrices
  contextLimit?: number
  maxOutput?: number
  perMessageEffort?: boolean
  disallowEmptyResponse?: boolean
  /** Whether the provider turns web search on; an options object is on unless it says `enabled: false`. */
  webSearch?: boolean
  historyReasoningField?: string
  providerImageOutputFormat?: string
  asyncCompact?: boolean
  compactPrewarm?: string
  idleCompactMinutes?: number
  idleCompactMinContextPercent?: number
  idleCompactSessions?: string[]
  extraFields: string[]
  modelIds: string[]
  modelsForm: ModelsFormKind
  providerEditability: EditabilityInfo
  /** Whether the `models:` or `model:` sequence can be extended. */
  modelsEditability: EditabilityInfo
  /** Per-field editability on this provider (false when a field is an alias, carries a referenced anchor, or merges). */
  fieldEditability: Record<string, EditabilityInfo>
  declaredFields: string[]
}

export type ModelsYamlOutline =
  | {
      ok: true
      rootKey: 'providers' | 'models'
      sessionDefaults: Record<SessionDefaultField, { value: string | null; editable: boolean }>
      /** Null when the platform mapping cannot be edited safely in the form. */
      platformContextLimits: Map<string, number> | null
      providersEditability: EditabilityInfo
      advisorTarget: string
      /** True when `advisor` exists as a non-string provider or virtual route (must not be overwritten). */
      advisorConflict: boolean
      advisorEditability: EditabilityInfo
      aliases: Array<{ key: string; target: string }>
      aliasEditability: Record<string, EditabilityInfo>
      providers: Record<string, RawProviderInfo>
      providerOrder: string[]
      /** Every top-level key under `providers`/`models` (concrete, alias, virtual, or unknown). */
      allEntryKeys: string[]
      /** Per concrete leaf (`provider/model`) editability considering YAML anchors, aliases and merges. */
      modelEditability: Record<string, EditabilityInfo>
      /** Per concrete leaf per-field editability (e.g. `contextLimit: &window`, `pricing: &rates`). */
      modelFieldEditability: Record<string, Record<string, EditabilityInfo>>
      /** False when removing a model row would drop a referenced anchor or touch a non-editable sequence. */
      modelRemovable: Record<string, boolean>
      /** Per concrete leaf: connection fields its model object declares (absent for a bare ID). */
      modelConnections: Record<string, ModelConnectionFields>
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
  'model',
  ...Object.keys(modelFields.inputs),
  ...Object.keys(modelFields.behavior),
  'effort',
  'pricing',
  'perMessageEffort',
  'listPrices',
  'historyReasoningField',
  'webSearch',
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

/** A saved key gets its new value in the secret store; otherwise the provider's `apiKey` must be editable here. */
export function canReplaceProviderKey(raw: RawProviderInfo): boolean {
  return isSecretReference(raw.apiKey) || (raw.providerEditability.editable && raw.fieldEditability.apiKey?.editable !== false)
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

export type CreateSecretResult =
  | { ok: true; name: string; reference: string }
  | { ok: false; locked: boolean; error: string; detail?: string }

/**
 * Stores a new secret without overwriting any existing secret. Uses `createOnly: true` on
 * `PUT /api/setup/secrets/{name}` and steps through `<base>-2`, `<base>-3`, ... on 409 `secret_exists`.
 * Only an explicit 409 `secret_store_locked` sets `locked: true`.
 */
export async function createUniqueSecret(
  apiBasePath: string,
  baseName: string,
  value: string
): Promise<CreateSecretResult> {
  const safeBase = baseName.replace(/[^a-z0-9._-]+/gi, '-').toLowerCase().replace(/^[^a-z0-9]+/, '') || 'provider-key'
  for (let suffix = 1; suffix <= 50; suffix++) {
    // Trim the base, not the suffix, so long names still step to distinct candidates.
    const tail = suffix === 1 ? '' : `-${suffix}`
    const candidate = safeBase.slice(0, 64 - tail.length) + tail
    try {
      const res = await fetch(`${apiBasePath}/setup/secrets/${encodeURIComponent(candidate)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value, createOnly: true }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        return { ok: true, name: candidate, reference: secretReference(candidate) }
      }
      if (res.status === 409 && data?.code === 'secret_exists') {
        continue
      }
      if (res.status === 409 && data?.code === 'secret_store_locked') {
        return {
          ok: false,
          locked: true,
          error: t('setup.secret.locked'),
          detail: serverText(data),
        }
      }
      return { ok: false, locked: false, error: t('setup.secret.saveFailed', { status: res.status }), detail: serverText(data) }
    } catch (err) {
      return { ok: false, locked: false, error: t('setup.failure.offline'), detail: err instanceof Error ? err.message : String(err) }
    }
  }
  return { ok: false, locked: false, error: t('setup.secret.noFreeName') }
}

const serverText = (data: { error?: unknown } | null) => (typeof data?.error === 'string' ? data.error : undefined)

/** Gives an existing secret a new value. Everything that references it uses the new value. */
export async function replaceSecretValue(apiBasePath: string, name: string, value: string): Promise<CreateSecretResult> {
  try {
    const res = await fetch(`${apiBasePath}/setup/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value }),
    })
    if (res.ok) return { ok: true, name, reference: secretReference(name) }
    const data = await res.json().catch(() => ({}))
    const locked = data?.code === 'secret_store_locked'
    return {
      ok: false,
      locked,
      error: locked ? t('setup.secret.locked') : t('setup.secret.saveFailed', { status: res.status }),
      detail: serverText(data),
    }
  } catch (err) {
    return { ok: false, locked: false, error: t('setup.failure.offline'), detail: err instanceof Error ? err.message : String(err) }
  }
}

export type SecretUsage = { kind: string; id: string }

/** What else references a secret besides one provider; null when the list can't be read. */
export async function otherSecretUsages(apiBasePath: string, name: string, providerKey: string): Promise<SecretUsage[] | null> {
  try {
    const res = await fetch(`${apiBasePath}/setup/secrets`)
    const data = await res.json()
    if (!res.ok || !Array.isArray(data.secrets)) return null
    const secret = (data.secrets as Array<{ name: string; usages?: SecretUsage[] }>).find((item) => item.name === name)
    const seen = new Set<string>()
    return (secret?.usages ?? []).filter((usage) => {
      const id = `${usage.kind}:${usage.id}`
      if (id === `provider:${providerKey}` || seen.has(id)) return false
      seen.add(id)
      return true
    })
  } catch {
    return null
  }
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
  return formatCompactCount(value)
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
  const list = [service.providerType, ...(service.protocols ?? [])]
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

export type PastedSingleDetection =
  | {
      kind: 'service-key'
      service: KnownServiceRow
      apiKey: string
    }
  | {
      kind: 'url'
      service: KnownServiceRow | null
      baseUrl: string
      providerType?: string
      apiKey?: string
      modelHint?: string
    }

/** A key whose prefix several services share, so only the user knows whose it is. */
export type PastedKeyChoice = { kind: 'key-choice'; services: KnownServiceRow[]; apiKey: string }

export type PastedDetection =
  | PastedSingleDetection
  | PastedKeyChoice
  | {
      kind: 'env-ambiguous'
      choices: PastedSingleDetection[]
    }
  | null

function stripEndpointSuffix(rawUrl: string): { baseUrl: string; inferredProtocol?: string } {
  const url = rawUrl.trim().replace(/\/+$/, '')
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

function normalizedUrlParts(raw: string): { scheme: string; host: string; port: string; path: string } | null {
  try {
    const parsed = new URL(raw.trim())
    const scheme = parsed.protocol.toLowerCase()
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase()
    const port = parsed.port || (scheme === 'https:' ? '443' : scheme === 'http:' ? '80' : '')
    const path = parsed.pathname.replace(/\/+$/, '') || ''
    return { scheme, host, port, path }
  } catch {
    return null
  }
}

/**
 * Matches a pasted URL to a built-in service ONLY when scheme, host, port and path agree
 * with the service's `baseUrl` or one of its `protocolBaseUrls`, so each site of a service matches
 * its own row. Any other difference (for example `localhost:8080` vs Ollama `:11434`) stays as
 * Other service with the exact URL the user pasted.
 */
export function matchServiceExactByUrl(
  url: string,
  services: readonly KnownServiceRow[]
): { service: KnownServiceRow; matchedProtocol?: string } | null {
  const candidate = normalizedUrlParts(url)
  if (!candidate) return null
  for (const service of services) {
    const base = normalizedUrlParts(service.baseUrl)
    if (
      base &&
      base.scheme === candidate.scheme &&
      base.host === candidate.host &&
      base.port === candidate.port &&
      base.path === candidate.path
    ) {
      return { service }
    }
    if (service.protocolBaseUrls) {
      for (const [proto, protoUrl] of Object.entries(service.protocolBaseUrls)) {
        const pParts = normalizedUrlParts(protoUrl)
        if (
          pParts &&
          pParts.scheme === candidate.scheme &&
          pParts.host === candidate.host &&
          pParts.port === candidate.port &&
          pParts.path === candidate.path
        ) {
          return { service, matchedProtocol: proto }
        }
      }
    }
  }
  return null
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim().replace(/;$/, '').trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed.split(/\s+#/)[0].trim()
}

type EnvGroupEntry = {
  group: string
  apiKey?: string
  baseUrl?: string
  serviceHint?: string
}

function envPrefixToService(prefix: string): string | undefined {
  if (prefix === 'OPENAI') return 'openai'
  if (prefix === 'ANTHROPIC' || prefix === 'CLAUDE') return 'anthropic'
  if (prefix === 'DEEPSEEK') return 'deepseek'
  if (prefix === 'OPENROUTER') return 'openrouter'
  if (prefix === 'XAI') return 'xai'
  if (prefix === 'MOONSHOT' || prefix === 'KIMI') return 'kimi'
  if (prefix === 'ZHIPU' || prefix === 'GLM') return 'zhipu'
  if (prefix === 'ZAI') return 'zai'
  if (prefix === 'DASHSCOPE' || prefix === 'QWEN') return 'qwen'
  if (prefix === 'MINIMAX') return 'minimax'
  if (prefix === 'MISTRAL') return 'mistral'
  if (prefix === 'GROQ') return 'groq'
  if (prefix === 'GEMINI' || prefix === 'GOOGLE') return 'google'
  if (prefix === 'SILICONFLOW') return 'siliconflow'
  if (prefix === 'OLLAMA') return 'ollama'
  if (prefix === 'TOGETHER') return 'together'
  if (prefix === 'FIREWORKS') return 'fireworks'
  if (prefix === 'PERPLEXITY') return 'perplexity'
  return undefined
}

function parseEnvGroups(text: string): { foundAny: boolean; groups: EnvGroupEntry[] } {
  const lines = text.split(/\r?\n/)
  let foundAny = false
  const byGroup = new Map<string, EnvGroupEntry>()
  const groupOrder: string[] = []

  const getGroup = (rawPrefix: string): EnvGroupEntry => {
    const svc = envPrefixToService(rawPrefix)
    const canonical = svc ? svc.toUpperCase() : rawPrefix
    let entry = byGroup.get(canonical)
    if (!entry) {
      entry = { group: canonical, serviceHint: svc }
      byGroup.set(canonical, entry)
      groupOrder.push(canonical)
    }
    return entry
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line)
    if (!match) continue
    foundAny = true
    const name = match[1].toUpperCase()
    const val = unquoteEnvValue(match[2])
    if (!val) continue

    const urlMatch = /^(.*?)(?:^|_)(?:BASE_URL|API_BASE|API_URL|ENDPOINT)$/.exec(name)
    if (urlMatch && /^https?:\/\//i.test(val)) {
      const prefix = urlMatch[1].replace(/_+$/, '')
      const entry = getGroup(prefix)
      entry.baseUrl = val
      continue
    }
    const keyMatch = /^(.*?)(?:^|_)(?:API_KEY|TOKEN|KEY)$/.exec(name)
    if (keyMatch) {
      const prefix = keyMatch[1].replace(/_+$/, '')
      const entry = getGroup(prefix)
      entry.apiKey = val
    }
  }

  const groups = groupOrder
    .map((k) => byGroup.get(k)!)
    .filter((g) => Boolean(g.baseUrl || g.apiKey))
  return { foundAny, groups }
}

function resolveEnvGroup(entry: EnvGroupEntry, services: readonly KnownServiceRow[]): PastedSingleDetection | PastedKeyChoice | null {
  if (entry.baseUrl) {
    const { baseUrl, inferredProtocol } = stripEndpointSuffix(entry.baseUrl)
    const exact = matchServiceExactByUrl(baseUrl, services)
    return {
      kind: 'url',
      service: exact?.service ?? null,
      baseUrl,
      providerType: inferredProtocol || exact?.matchedProtocol || exact?.service?.providerType,
      apiKey: entry.apiKey,
    }
  }
  if (entry.apiKey) {
    // Variable name decides the service before generic key prefixes (e.g. DEEPSEEK_API_KEY=sk-...).
    // If a known service prefix was named in the variable but isn't in the catalog, never
    // mis-attribute it to another service via a generic key prefix.
    if (entry.serviceHint) {
      const hinted = services.find((s) => s.id === entry.serviceHint)
      return hinted ? { kind: 'service-key', service: hinted, apiKey: entry.apiKey } : null
    }
    const byPrefix = detectApiKeyPrefix(entry.apiKey, services)
    if (byPrefix) return byPrefix
  }
  return null
}

/**
 * Inspects free-form user input in the Add Provider search/paste field:
 * - multi-line `.env` / `export VAR=...` snippets (grouped per service prefix so URLs and keys
 *   from different services are never combined, and variable names beat generic key prefixes)
 * - curl commands (URL, Bearer / x-api-key header, JSON model hint)
 * - pasted URLs (exact scheme+host+port+path matching against known services)
 * - pasted API keys matching known service prefixes; a prefix several services share is a
 *   `key-choice` for the user to answer, and the key is never tried against them
 */
export function parsePastedInput(rawInput: string, services: readonly KnownServiceRow[]): PastedDetection {
  const text = rawInput.trim()
  if (!text) return null

  const isCurl = /\bcurl\b/i.test(text)

  // 1. Env lines (`export DEEPSEEK_API_KEY=...`, multi-line `.env`)
  if (!isCurl) {
    const { foundAny, groups } = parseEnvGroups(text)
    if (foundAny) {
      const choices = groups
        .map((g) => resolveEnvGroup(g, services))
        .filter((item): item is PastedSingleDetection | PastedKeyChoice => item !== null)
      if (choices.length === 1) return choices[0]
      if (choices.length > 1) {
        return {
          kind: 'env-ambiguous',
          choices: choices.flatMap((choice): PastedSingleDetection[] =>
            choice.kind === 'key-choice'
              ? choice.services.map((service) => ({ kind: 'service-key', service, apiKey: choice.apiKey }))
              : [choice]
          ),
        }
      }
      return null
    }
  }

  // 2. curl command or snippet containing a URL
  const urlMatch = text.match(/https?:\/\/[^\s'"`\\]+/i)
  if (isCurl || (urlMatch && urlMatch[0].length >= 10)) {
    const bearerMatch = text.match(/Authorization:\s*Bearer\s+([^\s'"`\\]+)/i)
    const xApiKeyMatch = text.match(/(?:x-api-key|api-key):\s*([^\s'"`\\]+)/i)
    const apiKey = bearerMatch?.[1] || xApiKeyMatch?.[1]
    const modelMatch = text.match(/"model"\s*:\s*"([^"]+)"/)
    const modelHint = modelMatch?.[1]

    if (urlMatch) {
      const { baseUrl, inferredProtocol } = stripEndpointSuffix(urlMatch[0])
      const exact = matchServiceExactByUrl(baseUrl, services)
      return {
        kind: 'url',
        service: exact?.service ?? null,
        baseUrl,
        providerType: inferredProtocol || exact?.matchedProtocol || exact?.service?.providerType,
        apiKey,
        modelHint,
      }
    }
    if (apiKey) {
      return detectApiKeyPrefix(apiKey, services)
    }
  }

  // 3. Single-token pasted API key (no whitespace)
  if (!/\s/.test(text) && text.length >= 12) {
    const keyMatch = detectApiKeyPrefix(text, services)
    if (keyMatch) return keyMatch
  }

  return null
}

function detectApiKeyPrefix(token: string, services: readonly KnownServiceRow[]): PastedSingleDetection | PastedKeyChoice | null {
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
  return tied.length > 1
    ? { kind: 'key-choice', services: tied, apiKey: token }
    : { kind: 'service-key', service: tied[0], apiKey: token }
}

// ---------------------------------------------------------------------------
// YAML Reference Graph & Minimal-Diff Surgical Editing
// ---------------------------------------------------------------------------

function parseYamlDoc(raw: string) {
  const doc = parseDocument(raw || '', { keepSourceTokens: true })
  if (doc.errors.length > 0) {
    return { ok: false as const, error: doc.errors[0].message }
  }
  return { ok: true as const, doc }
}

// Match HostModels' root, Members and ExplicitProviderType precedence. Keep the
// original nodes for editability checks; resolving a YAML alias here would let
// writes through a shared path.
function rootSectionKey(root: YAMLMap): 'providers' | 'models' {
  return root.get('providers') == null && root.has('models') ? 'models' : 'providers'
}

function providerMembers(provider: YAMLMap): unknown {
  const key = provider.get('models') == null && provider.has('model') ? 'model' : 'models'
  return provider.get(key, true)
}

function protocolKey(doc: ReturnType<typeof parseDocument>, provider: YAMLMap): 'providerType' | 'provider' {
  const primary = scalarString(resolveYamlAlias(doc, provider.get('providerType', true)))
  return !primary && provider.has('provider') ? 'provider' : 'providerType'
}

function ensureRootMap(doc: ReturnType<typeof parseDocument>): YAMLMap {
  if (isMap(doc.contents)) return doc.contents
  const map = new YAMLMap()
  doc.contents = map
  return map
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

function collectAliasCounts(doc: ReturnType<typeof parseDocument>): Map<string, number> {
  const counts = new Map<string, number>()
  visit(doc, {
    Alias(_key, node) {
      counts.set(node.source, (counts.get(node.source) ?? 0) + 1)
    },
  })
  return counts
}

function mapHasMergeKey(map: YAMLMap): boolean {
  return map.items.some((item) => isPair(item) && scalarString(item.key) === '<<')
}

function nodeAnchorName(node: unknown): string | undefined {
  if (isScalar(node) || isMap(node) || isSeq(node)) {
    return typeof node.anchor === 'string' && node.anchor ? node.anchor : undefined
  }
  return undefined
}

function hasReferencedAnchor(node: unknown, aliasCounts: Map<string, number>): boolean {
  const anchor = nodeAnchorName(node)
  return Boolean(anchor && (aliasCounts.get(anchor) ?? 0) > 0)
}

function nodeOrDescendantHasReferencedAnchor(node: unknown, aliasCounts: Map<string, number>): boolean {
  if (hasReferencedAnchor(node, aliasCounts)) return true
  if (isMap(node)) {
    return node.items.some((pair) => isPair(pair) && nodeOrDescendantHasReferencedAnchor(pair.value, aliasCounts))
  }
  if (isSeq(node)) {
    return node.items.some((item) => nodeOrDescendantHasReferencedAnchor(item, aliasCounts))
  }
  return false
}

function nodeEditability(
  node: unknown,
  aliasCounts: Map<string, number>,
  checkDescendants = false
): EditabilityInfo {
  if (isAlias(node)) return { editable: false, reason: 'alias' }
  if (checkDescendants ? nodeOrDescendantHasReferencedAnchor(node, aliasCounts) : hasReferencedAnchor(node, aliasCounts)) {
    return { editable: false, reason: 'shared-anchor' }
  }
  if (isMap(node) && mapHasMergeKey(node)) return { editable: false, reason: 'merge-key' }
  return { editable: true }
}

function getEditableProvidersContext(
  doc: ReturnType<typeof parseDocument>,
  aliasCounts: Map<string, number>,
  createIfMissing = false
): { root: YAMLMap; providers: YAMLMap; key: 'providers' | 'models' } | null {
  if (doc.contents !== null && doc.contents !== undefined) {
    if (!isMap(doc.contents)) return null
    if (!nodeEditability(doc.contents, aliasCounts).editable) return null
  } else if (!createIfMissing) {
    return null
  }
  const root = ensureRootMap(doc)
  const key = rootSectionKey(root)
  const rawProviders = root.get(key, true)
  if (rawProviders === undefined || rawProviders === null) {
    if (!createIfMissing) return null
    const map = new YAMLMap()
    root.set(key, map)
    return { root, providers: map, key }
  }
  if (!isMap(rawProviders) || !nodeEditability(rawProviders, aliasCounts).editable) {
    return null
  }
  return { root, providers: rawProviders, key }
}

function isMapFieldEditable(map: YAMLMap, field: string, aliasCounts: Map<string, number>): boolean {
  const pair = map.items.find((item) => isPair(item) && scalarString(item.key) === field)
  if (!pair || !isPair(pair)) return true
  return nodeEditability(pair.value, aliasCounts, true).editable
}

function resolveYamlAlias(doc: ReturnType<typeof parseDocument>, node: unknown): unknown {
  let current = node
  const seen = new Set<string>()
  while (isAlias(current)) {
    const name = (current as Alias).source
    if (seen.has(name)) return null
    seen.add(name)
    current = (current as Alias).resolve(doc)
  }
  return current
}

function hasMergeKey(doc: ReturnType<typeof parseDocument>, node: unknown): boolean {
  const map = resolveYamlAlias(doc, node)
  return isMap(map) && map.items.some((pair) => scalarString(pair.key) === '<<')
}

function readExtraHeaders(
  doc: ReturnType<typeof parseDocument>,
  map: YAMLMap
): Record<string, string | number | boolean> | undefined {
  const node = resolveYamlAlias(doc, map.get('extraHeaders', true))
  if (!isMap(node)) return undefined
  const out: Record<string, string | number | boolean> = {}
  for (const pair of node.items) {
    if (!isPair(pair)) continue
    const k = scalarString(pair.key)
    const vNode = resolveYamlAlias(doc, pair.value)
    if (!k || !isScalar(vNode)) continue
    const val = vNode.value
    if (typeof val === 'string' || (typeof val === 'number' && Number.isFinite(val)) || typeof val === 'boolean') {
      out[k] = val
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function platformLimits(root: YAMLMap, aliasCounts: Map<string, number>) {
  if (!nodeEditability(root, aliasCounts).editable) return null
  const map = root.get('platformContextLimits', true)
  const values = new Map<string, number>()
  if (map === undefined) return { map, values }
  if (!isMap(map) || !nodeEditability(map, aliasCounts, true).editable) return null
  for (const pair of map.items) {
    const key = scalarString(pair.key)
    if (!key || !isScalar(pair.value) || typeof pair.value.value !== 'number') return null
    values.set(key, pair.value.value)
  }
  return { map, values }
}

export function inspectModelsYaml(raw: string, hasPlatform = false): ModelsYamlOutline {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return parsed
  const { doc } = parsed
  if (doc.contents !== null && !isMap(doc.contents)) {
    return { ok: false, error: 'Root document must be a YAML mapping.' }
  }
  const aliasCounts = collectAliasCounts(doc)
  const root = isMap(doc.contents) ? doc.contents : new YAMLMap()
  const rootEditability = isMap(doc.contents) ? nodeEditability(doc.contents, aliasCounts) : { editable: true }
  const key = rootSectionKey(root)
  const preference = (field: SessionDefaultField) => ({
    value: scalarString(resolveYamlAlias(doc, root.get(field, true)))?.trim() || null,
    editable: rootEditability.editable && isMapFieldEditable(root, field, aliasCounts),
  })

  const rawProvidersNode = root.get(key, true)
  const resolvedProvidersNode = resolveYamlAlias(doc, rawProvidersNode)
  const providersEditability: EditabilityInfo = !rootEditability.editable
    ? rootEditability
    : rawProvidersNode === undefined || rawProvidersNode === null
      ? { editable: true }
      : isAlias(rawProvidersNode)
        ? { editable: false, reason: 'alias' }
        : hasReferencedAnchor(rawProvidersNode, aliasCounts)
          ? { editable: false, reason: 'shared-anchor' }
          : isMap(resolvedProvidersNode) && mapHasMergeKey(resolvedProvidersNode)
            ? { editable: false, reason: 'merge-key' }
            : !isMap(resolvedProvidersNode)
              ? { editable: false, reason: 'non-seq' }
              : { editable: true }

  const aliases: Array<{ key: string; target: string }> = []
  const aliasEditability: Record<string, EditabilityInfo> = {}
  let advisorTarget = ''
  let advisorConflict = false
  let advisorEditability: EditabilityInfo = providersEditability
  const providers: Record<string, RawProviderInfo> = {}
  const providerOrder: string[] = []
  const allEntryKeys: string[] = []
  const modelEditability: Record<string, EditabilityInfo> = {}
  const modelFieldEditability: Record<string, Record<string, EditabilityInfo>> = {}
  const modelRemovable: Record<string, boolean> = {}
  const modelConnections: Record<string, ModelConnectionFields> = {}
  const otherEntries: YamlOtherEntry[] = []

  // Offer YAML links only for settings outside the form.
  for (const item of root.items) {
    if (!isPair(item)) continue
    const k = scalarString(item.key)
    if (!k || ['default', 'defaultEffort', 'defaultChildModel', 'defaultChildEffort'].includes(k) || k === 'providers' || k === 'models' || (hasPlatform && k === 'platformContextLimits')) continue
    if (k === 'defaults') {
      const defMap = resolveYamlAlias(doc, item.value)
      const subKeys = isMap(defMap)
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

  if (isMap(resolvedProvidersNode)) {
    for (const pair of resolvedProvidersNode.items) {
      if (!isPair(pair)) continue
      const pKey = scalarString(pair.key)
      if (!pKey) continue
      allEntryKeys.push(pKey)
      const rawVal = pair.value
      const viaProviderAlias = isAlias(rawVal)
      const resolvedVal = viaProviderAlias ? resolveYamlAlias(doc, rawVal) : rawVal

      if (isScalar(resolvedVal) && typeof resolvedVal.value === 'string') {
        const target = resolvedVal.value.trim()
        const entryEdit = !providersEditability.editable
          ? providersEditability
          : nodeEditability(rawVal, aliasCounts, true)
        if (pKey === 'advisor') {
          advisorTarget = target
          advisorEditability = entryEdit
        } else {
          aliases.push({ key: pKey, target })
          aliasEditability[pKey] = entryEdit
        }
        continue
      }
      if (pKey === 'advisor') {
        advisorConflict = true
        advisorEditability = { editable: false, reason: 'non-seq' }
      }
      if (!isMap(resolvedVal)) continue

      const pType = scalarString(resolveYamlAlias(doc, resolvedVal.get(protocolKey(doc, resolvedVal), true)))
      if (pType === 'failover' || pType === 'session-hash') {
        const targetsNode = resolveYamlAlias(doc, resolvedVal.get('targets', true))
        const targets = isSeq(targetsNode)
          ? targetsNode.items.map((t) => scalarString(resolveYamlAlias(doc, t))).filter((v): v is string => !!v)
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

      const providerEditability: EditabilityInfo = !providersEditability.editable
        ? providersEditability
        : viaProviderAlias
          ? { editable: false, reason: 'alias' }
          : hasReferencedAnchor(rawVal, aliasCounts)
            ? { editable: false, reason: 'shared-anchor' }
            : mapHasMergeKey(resolvedVal)
              ? { editable: false, reason: 'merge-key' }
              : { editable: true }

      const extraFields: string[] = []
      const declaredFields: string[] = []
      const fieldEditability: Record<string, EditabilityInfo> = {}
      for (const pPair of resolvedVal.items) {
        if (!isPair(pPair)) continue
        const fName = scalarString(pPair.key)
        if (!fName) continue
        declaredFields.push(fName)
        fieldEditability[fName] = !providerEditability.editable
          ? providerEditability
          : nodeEditability(pPair.value, aliasCounts, true)
        if (fName !== '<<' && !KNOWN_PROVIDER_FIELDS.has(fName)) {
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

      const rawMembers = providerMembers(resolvedVal)
      const members = resolveYamlAlias(doc, rawMembers)
      const modelIds: string[] = []
      let modelsForm: ModelsFormKind = 'missing'
      let modelsEditability = providerEditability
      if (rawMembers != null) {
        modelsForm = isAlias(rawMembers) ? 'alias' : isSeq(members) ? 'seq'
          : resolvedVal.has('models') ? 'scalar' : 'compat-model'
        if (providerEditability.editable) modelsEditability = nodeEditability(rawMembers, aliasCounts)
        if (!isSeq(members) && modelsEditability.editable) {
          modelsEditability = { editable: false, reason: 'non-seq' }
        }
        // A scalar compatibility declaration can be displayed, never promoted to a sequence.
        for (const item of isSeq(members) ? members.items : [members]) {
          const row = resolveYamlAlias(doc, item)
          const idNode = isMap(row) ? row.get('id', true) : row
          const id = scalarString(resolveYamlAlias(doc, idNode))?.trim()
          if (!id) continue
          modelIds.push(id)
          const leafKey = `${pKey}/${id}`
          const rowEdit = !modelsEditability.editable ? modelsEditability
            : isAlias(idNode) ? { editable: false, reason: 'alias' as const }
            : nodeEditability(item, aliasCounts)
          modelEditability[leafKey] = rowEdit
          modelRemovable[leafKey] = rowEdit.editable && !nodeOrDescendantHasReferencedAnchor(item, aliasCounts)
          if (isMap(row)) {
            const fields: Record<string, EditabilityInfo> = {}
            for (const pair of row.items) {
              const name = scalarString(pair.key)
              if (name) fields[name] = rowEdit.editable ? nodeEditability(pair.value, aliasCounts, true) : rowEdit
            }
            modelFieldEditability[leafKey] = fields
            const conn: ModelConnectionFields = {}
            const leafUrl = scalarString(resolveYamlAlias(doc, row.get('baseUrl', true)))?.trim()
            const leafKeyValue = scalarString(resolveYamlAlias(doc, row.get('apiKey', true)))
            const leafHeaders = readExtraHeaders(doc, row)
            if (leafUrl) conn.baseUrl = leafUrl
            if (leafKeyValue !== undefined) conn.apiKey = leafKeyValue
            if (leafHeaders) conn.extraHeaders = leafHeaders
            if (hasMergeKey(doc, row) || hasMergeKey(doc, row.get('extraHeaders', true))) conn.merged = true
            if (Object.keys(conn).length > 0) modelConnections[leafKey] = conn
          }
          if (hasMergeKey(doc, resolvedVal) || hasMergeKey(doc, resolvedVal.get('extraHeaders', true))) {
            modelConnections[leafKey] = { ...modelConnections[leafKey], merged: true }
          }
        }
      }

      const rawListPricesNode = resolveYamlAlias(doc, resolvedVal.get('listPrices', true))
      let rawListPrices: RawListPrices | undefined
      if (isScalar(rawListPricesNode) && typeof rawListPricesNode.value === 'boolean') {
        rawListPrices = rawListPricesNode.value
      } else if (isMap(rawListPricesNode)) {
        const scale = scalarNumber(resolveYamlAlias(doc, rawListPricesNode.get('scale', true)))
        const longContext = scalarBool(resolveYamlAlias(doc, rawListPricesNode.get('longContext', true)))
        rawListPrices = {
          ...(scale !== undefined ? { scale } : {}),
          ...(longContext !== undefined ? { longContext } : {}),
        }
      }

      const search = resolveYamlAlias(doc, resolvedVal.get('webSearch', true))
      const webSearch = isMap(search)
        ? scalarBool(resolveYamlAlias(doc, search.get('enabled', true))) !== false
        : scalarBool(search)
      const sessions = resolveYamlAlias(doc, resolvedVal.get('idleCompactSessions', true))
      const selectors = isSeq(sessions) ? sessions.items.map((item) => scalarString(resolveYamlAlias(doc, item))) : undefined
      providerOrder.push(pKey)
      providers[pKey] = {
        key: pKey,
        service: scalarString(resolveYamlAlias(doc, resolvedVal.get('service', true)))?.trim(),
        providerType: pType?.trim(),
        baseUrl: scalarString(resolveYamlAlias(doc, resolvedVal.get('baseUrl', true)))?.trim(),
        apiKey: scalarString(resolveYamlAlias(doc, resolvedVal.get('apiKey', true))),
        extraHeaders: readExtraHeaders(doc, resolvedVal),
        listPrices: rawListPrices,
        contextLimit: scalarNumber(resolveYamlAlias(doc, resolvedVal.get('contextLimit', true))),
        maxOutput: scalarNumber(resolveYamlAlias(doc, resolvedVal.get('maxOutput', true))),
        perMessageEffort: scalarBool(resolveYamlAlias(doc, resolvedVal.get('perMessageEffort', true))),
        disallowEmptyResponse: scalarBool(resolveYamlAlias(doc, resolvedVal.get('disallowEmptyResponse', true))),
        webSearch,
        historyReasoningField: scalarString(resolveYamlAlias(doc, resolvedVal.get('historyReasoningField', true))),
        providerImageOutputFormat: scalarString(resolveYamlAlias(doc, resolvedVal.get('providerImageOutputFormat', true))),
        asyncCompact: scalarBool(resolveYamlAlias(doc, resolvedVal.get('asyncCompact', true))),
        compactPrewarm: scalarString(resolveYamlAlias(doc, resolvedVal.get('compactPrewarm', true))),
        idleCompactMinutes: scalarNumber(resolveYamlAlias(doc, resolvedVal.get('idleCompactMinutes', true))),
        idleCompactMinContextPercent: scalarNumber(resolveYamlAlias(doc, resolvedVal.get('idleCompactMinContextPercent', true))),
        idleCompactSessions: selectors?.every((s): s is string => s !== undefined) ? selectors : undefined,
        extraFields,
        modelIds,
        modelsForm,
        providerEditability,
        modelsEditability,
        fieldEditability,
        declaredFields,
      }
    }
  }

  return {
    ok: true,
    rootKey: key,
    sessionDefaults: {
      default: preference('default'),
      defaultEffort: preference('defaultEffort'),
      defaultChildModel: preference('defaultChildModel'),
      defaultChildEffort: preference('defaultChildEffort'),
    },
    platformContextLimits: hasPlatform && rawProvidersNode ? platformLimits(root, aliasCounts)?.values ?? null : null,
    providersEditability,
    advisorTarget,
    advisorConflict,
    advisorEditability,
    aliases,
    aliasEditability,
    providers,
    providerOrder,
    allEntryKeys,
    modelEditability,
    modelFieldEditability,
    modelRemovable,
    modelConnections,
    otherEntries,
  }
}

// ---------------------------------------------------------------------------
// Minimal-diff source-range splicing helpers
// ---------------------------------------------------------------------------

function lineStartOf(text: string, offset: number): number {
  const idx = text.lastIndexOf('\n', Math.max(0, offset - 1))
  return idx < 0 ? 0 : idx + 1
}

function lineEndOf(text: string, offset: number): number {
  const idx = text.indexOf('\n', offset)
  return idx < 0 ? text.length : idx + 1
}

function indentOfLine(text: string, lineStart: number): string {
  let i = lineStart
  while (i < text.length && text[i] === ' ') i++
  return text.slice(lineStart, i)
}

function formatYamlScalar(value: unknown, existingScalar?: Scalar): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return 'null'
  const str = String(value)
  const existingType = existingScalar?.type
  const needsQuotes =
    str.length === 0 ||
    /^\s|\s$/.test(str) ||
    /[:#[\]{},&*?|>!%@`'"\\]/.test(str) ||
    /^(?:true|false|null|yes|no|on|off|~|[-+]?\d+(?:\.\d+)?)$/i.test(str) ||
    str.includes('\n')
  if (existingType === Scalar.QUOTE_DOUBLE) return JSON.stringify(str)
  if (existingType === Scalar.QUOTE_SINGLE && !str.includes('\n')) {
    return `'${str.replace(/'/g, "''")}'`
  }
  return needsQuotes ? JSON.stringify(str) : str
}

function formatYamlKey(key: string): string {
  return /^[A-Za-z0-9._-]+$/.test(key) ? key : JSON.stringify(key)
}

function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

function verifySplicedYaml(candidate: string | null): string | null {
  if (candidate === null) return null
  try {
    const check = parseDocument(candidate)
    if (check.errors.length > 0) return null
    return candidate
  } catch {
    return null
  }
}

function isBlockOrMultilineScalar(raw: string, scalar: Scalar): boolean {
  if (scalar.type === Scalar.BLOCK_LITERAL || scalar.type === Scalar.BLOCK_FOLDED) return true
  if (nodeAnchorName(scalar) || scalar.tag) return true
  if (!scalar.range) return true
  const [start, valueEnd] = scalar.range
  if (start < 0 || valueEnd < start || valueEnd > raw.length) return true
  const slice = raw.slice(start, valueEnd)
  return slice.includes('\n') || slice.includes('\r')
}

function formatYamlBlockEntry(key: string, value: unknown, indent: string, eol: '\r\n' | '\n' = '\n'): string {
  const keyStr = formatYamlKey(key)
  if (value === null || typeof value !== 'object') {
    return `${indent}${keyStr}: ${formatYamlScalar(value)}`
  }
  const dumped = new Document(value).toString({ lineWidth: 0 }).trimEnd()
  const lines = dumped.split('\n').map((line) => `${indent}  ${line}`)
  return `${indent}${keyStr}:${eol}${lines.join(eol)}`
}

/**
 * Splices an existing block-map key's scalar value in-place, preserving the original
 * quote style, trailing `# comment`, and every other byte of the YAML file.
 * Block scalars (`|`, `>`, `>-`, `|+`), multi-line scalars, anchored/tagged scalars,
 * and anything that does not re-parse cleanly fall back to the safe YAML AST path.
 */
function trySpliceUpdateMapField(raw: string, map: YAMLMap, field: string, value: unknown): string | null {
  if (map.flow) return null
  const pair = map.items.find((item) => isPair(item) && scalarString(item.key) === field)
  if (!pair || !isPair(pair)) return null
  const eol = detectEol(raw)

  // Replacing single-line scalar with single-line scalar: splice ONLY the value range [start, valueEnd]
  if (isScalar(pair.value) && (typeof value !== 'object' || value === null) && pair.value.range) {
    if (isBlockOrMultilineScalar(raw, pair.value)) return null
    const [start, valueEnd] = pair.value.range
    if (start >= 0 && valueEnd >= start && valueEnd <= raw.length) {
      const nextChar = valueEnd < raw.length ? raw[valueEnd] : ''
      if (nextChar && !/[\s#]/.test(nextChar)) return null
      const replacement = formatYamlScalar(value, pair.value)
      if (replacement.includes('\n') || replacement.includes('\r')) return null
      return verifySplicedYaml(raw.slice(0, start) + replacement + raw.slice(valueEnd))
    }
  }

  // Replacing existing block key (object or scalar) with object value: replace the pair's lines
  if (isScalar(pair.key) && pair.key.range && pair.value && typeof pair.value === 'object' && 'range' in pair.value) {
    if (isScalar(pair.value) && isBlockOrMultilineScalar(raw, pair.value)) return null
    const valRange = (pair.value as { range?: [number, number, number] }).range
    if (!valRange) return null
    const kStart = pair.key.range[0]
    const kLineStart = lineStartOf(raw, kStart)
    // Don't splice if this pair starts on a `- key:` sequence bullet line
    const prefix = raw.slice(kLineStart, kStart)
    if (prefix.includes('-')) return null
    const indent = indentOfLine(raw, kLineStart)
    const endOffset = lineEndOf(raw, Math.max(valRange[1] - 1, kStart))
    const hadNewline = endOffset <= raw.length && raw[endOffset - 1] === '\n'
    const formatted = formatYamlBlockEntry(field, value, indent, eol) + (hadNewline ? eol : '')
    return verifySplicedYaml(raw.slice(0, kLineStart) + formatted + raw.slice(endOffset))
  }

  return null
}

/**
 * Inserts a new key into an existing non-empty block map without re-serializing the file.
 */
function trySpliceInsertMapField(raw: string, map: YAMLMap, field: string, value: unknown): string | null {
  if (map.flow || map.items.length === 0) return null
  const eol = detectEol(raw)
  // Find indentation from an existing pair (prefer a non-bullet line; else derive from bullet line)
  let indent: string | null = null
  let lastEnd = -1
  for (const item of map.items) {
    if (!isPair(item) || !isScalar(item.key) || !item.key.range) return null
    const kStart = item.key.range[0]
    const kLineStart = lineStartOf(raw, kStart)
    const beforeKey = raw.slice(kLineStart, kStart)
    if (!beforeKey.includes('-')) {
      indent = beforeKey
    } else if (indent === null) {
      // Bullet line like `      - id: foo` -> key starts at column `kStart - kLineStart`
      indent = ' '.repeat(kStart - kLineStart)
    }
    const valNode = item.value as { range?: [number, number, number] } | null
    const itemEnd = valNode?.range ? valNode.range[1] : item.key.range[1]
    if (itemEnd > lastEnd) lastEnd = itemEnd
  }
  if (indent === null || lastEnd < 0) return null
  const insertAt = lineEndOf(raw, Math.max(0, lastEnd - 1))
  const needsLeadingNewline = insertAt === raw.length && raw.length > 0 && !raw.endsWith('\n')
  const entry = formatYamlBlockEntry(field, value, indent, eol)
  return verifySplicedYaml(
    raw.slice(0, insertAt) +
      (needsLeadingNewline ? eol : '') +
      entry +
      eol +
      raw.slice(insertAt)
  )
}

/**
 * Deletes a key from an existing block map by removing only its line(s) from `raw`.
 */
function trySpliceDeleteMapField(raw: string, map: YAMLMap, field: string): string | null {
  if (map.flow) return null
  const pairIndex = map.items.findIndex((item) => isPair(item) && scalarString(item.key) === field)
  if (pairIndex < 0) return null
  const pair = map.items[pairIndex]
  if (!isPair(pair) || !isScalar(pair.key) || !pair.key.range) return null
  const kStart = pair.key.range[0]
  const kLineStart = lineStartOf(raw, kStart)
  const beforeKey = raw.slice(kLineStart, kStart)
  // If key is on a `- field:` line, let fallback or collapse handle it safely.
  if (beforeKey.includes('-')) return null
  const valNode = pair.value as { range?: [number, number, number] } | null
  const endPos = valNode?.range ? valNode.range[1] : pair.key.range[1]
  const deleteEnd = lineEndOf(raw, Math.max(kStart, endPos - 1))
  // An emptied nested block map would read as null, which the models document doesn't accept
  // where it expects a mapping (`providers:` with its last alias removed): keep an explicit `{}`.
  if (map.items.length === 1 && beforeKey.length > 0) {
    const before = raw.slice(0, kLineStart)
    const parentLine = /:[ \t]*(\r?\n)$/.exec(before)
    if (parentLine) return verifySplicedYaml(`${before.slice(0, parentLine.index)}: {}${parentLine[1]}${raw.slice(deleteEnd)}`)
    // Comments between the parent key and the entry stay; the value moves onto the entry's line.
    const eol = raw.slice(Math.max(kStart, deleteEnd - 2), deleteEnd).match(/\r?\n$/)?.[0] ?? ''
    return verifySplicedYaml(`${raw.slice(0, kStart)}{}${eol}${raw.slice(deleteEnd)}`)
  }
  return verifySplicedYaml(raw.slice(0, kLineStart) + raw.slice(deleteEnd))
}

/**
 * Promotes a scalar model sequence item `- "gpt-6" # comment` to a block mapping
 * `- id: "gpt-6" # comment\n  field: value` using range splicing so the rest of the file
 * stays byte-identical and the original quotes and inline comment on the ID are preserved.
 */
function trySplicePromoteScalarModel(
  raw: string,
  scalar: Scalar,
  field: string,
  value: unknown
): string | null {
  if (!scalar.range || isBlockOrMultilineScalar(raw, scalar)) return null
  const eol = detectEol(raw)
  const [start, valueEnd] = scalar.range
  const lineStart = lineStartOf(raw, start)
  const lineEnd = lineEndOf(raw, start)
  const prefix = raw.slice(lineStart, start)
  const dashIdx = prefix.indexOf('-')
  if (dashIdx < 0) return null
  // Reject flow sequences like `[a, b]`
  if (prefix.includes('[')) return null
  const idSlice = raw.slice(start, valueEnd)
  const restOfLine = raw.slice(valueEnd, lineEnd)
  const hasNewline = restOfLine.endsWith('\n')
  const trailing = hasNewline ? restOfLine.replace(/\r?\n$/, '') : restOfLine
  const fieldIndent = ' '.repeat(start - lineStart)
  const fieldBlock = formatYamlBlockEntry(field, value, fieldIndent, eol)
  const replacement = `${prefix}id: ${idSlice}${trailing}${eol}${fieldBlock}${hasNewline ? eol : ''}`
  return verifySplicedYaml(raw.slice(0, lineStart) + replacement + raw.slice(lineEnd))
}

/**
 * Collapses a block model map whose ONLY remaining key is `id` back to `- <original id slice>`,
 * keeping quotes and inline comment, only when neither the map nor its `id` value carries an
 * anchor/alias that could be lost.
 */
function trySpliceCollapseModelMap(
  raw: string,
  map: YAMLMap,
  aliasCounts: Map<string, number>
): string | null {
  if (map.flow || nodeAnchorName(map) || map.items.length !== 1) return null
  const only = map.items[0]
  if (!isPair(only) || scalarString(only.key) !== 'id' || !isScalar(only.key) || !only.key.range) return null
  if (!isScalar(only.value) || !only.value.range) return null
  if (isAlias(only.value) || nodeAnchorName(only.value) || nodeOrDescendantHasReferencedAnchor(only.value, aliasCounts)) {
    return null
  }
  if (isBlockOrMultilineScalar(raw, only.value)) return null
  const kStart = only.key.range[0]
  const lineStart = lineStartOf(raw, kStart)
  const lineEnd = lineEndOf(raw, kStart)
  const prefix = raw.slice(lineStart, kStart)
  if (!prefix.includes('-')) return null
  const [vStart, vEnd] = only.value.range
  const idSlice = raw.slice(vStart, vEnd)
  const restOfLine = raw.slice(vEnd, lineEnd)
  return verifySplicedYaml(raw.slice(0, lineStart) + `${prefix}${idSlice}${restOfLine}` + raw.slice(lineEnd))
}

function finalizeDoc(doc: ReturnType<typeof parseDocument>): string {
  return doc.toString({ lineWidth: 0 })
}

function findDirectModelItemIndex(modelsSeq: YAMLSeq, modelId: string): number {
  for (let i = 0; i < modelsSeq.items.length; i++) {
    const item = modelsSeq.items[i]
    if (isAlias(item)) continue
    if (isScalar(item) && typeof item.value === 'string' && item.value.trim() === modelId) return i
    if (isMap(item) && scalarString(item.get('id', true))?.trim() === modelId) return i
  }
  return -1
}

function canCollapseModelMap(map: YAMLMap, aliasCounts: Map<string, number>): string | null {
  if (nodeAnchorName(map)) return null
  if (map.items.length !== 1) return null
  const only = map.items[0]
  if (!isPair(only) || scalarString(only.key) !== 'id') return null
  if (isAlias(only.value) || nodeAnchorName(only.value) || nodeOrDescendantHasReferencedAnchor(only.value, aliasCounts)) {
    return null
  }
  const id = scalarString(only.value)
  if (!id) return null
  return id
}

function setScalarOrNodeInMap(doc: ReturnType<typeof parseDocument>, map: YAMLMap, field: string, value: unknown): void {
  const existingPair = map.items.find((item) => isPair(item) && scalarString(item.key) === field)
  if (existingPair && isPair(existingPair) && isScalar(existingPair.value) && (typeof value !== 'object' || value === null)) {
    existingPair.value.value = value
    if (
      (existingPair.value.type === Scalar.BLOCK_LITERAL || existingPair.value.type === Scalar.BLOCK_FOLDED) &&
      (typeof value !== 'string' || !value.includes('\n'))
    ) {
      existingPair.value.type = undefined
    }
    return
  }
  map.set(field, doc.createNode(value))
}

export type AddProviderInput = {
  providerKey: string
  serviceId?: string | null
  serviceDefaultProtocol?: string | null
  providerType: string
  baseUrl?: string
  apiKey?: string
  requiresKey?: boolean
  /** Writes `webSearch: true` on the new provider. */
  webSearch?: boolean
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
  if (input.webSearch) map.set('webSearch', true)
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
  const aliasCounts = collectAliasCounts(doc)
  // Refuse if root or `providers:`/`models:` is an alias (e.g. `providers: *t`), shared anchor,
  // merge key, or non-map: never replace an aliased providers map.
  const ctx = getEditableProvidersContext(doc, aliasCounts, true)
  if (!ctx) return raw
  const { root, providers } = ctx

  // Refuse to overwrite an existing provider, alias or virtual route.
  if (providers.has(input.providerKey)) {
    return raw
  }

  // Minimal-diff splice when inserting into an existing non-empty providers block map.
  if (!providers.flow && providers.items.length > 0) {
    const providerObj = buildProviderYamlMap(input).toJSON()
    let next = trySpliceInsertMapField(raw, providers, input.providerKey, providerObj)
    if (next !== null) {
      const currentDefault = scalarString(resolveYamlAlias(doc, root.get('default', true)))?.trim() ?? ''
      if (input.defaultModelId && (input.setAsDefault || !currentDefault)) {
        next = setSessionDefaultInYaml(next, 'default', `${input.providerKey}/${input.defaultModelId}`)
      }
      return next
    }
  }

  providers.set(input.providerKey, buildProviderYamlMap(input))
  const currentDefault = scalarString(resolveYamlAlias(doc, root.get('default', true)))?.trim() ?? ''
  if (input.defaultModelId && (input.setAsDefault || !currentDefault) && isMapFieldEditable(root, 'default', aliasCounts)) {
    root.set('default', `${input.providerKey}/${input.defaultModelId}`)
  }
  return finalizeDoc(doc)
}

export function removeProviderFromYaml(raw: string, providerKey: string): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const aliasCounts = collectAliasCounts(doc)
  const ctx = getEditableProvidersContext(doc, aliasCounts, false)
  if (!ctx) return raw
  const { root, providers } = ctx
  const target = providers.get(providerKey, true)
  if (!target || !nodeEditability(target, aliasCounts, true).editable) {
    return raw
  }

  const pointsToProvider = (field: 'default' | 'defaultChildModel') => {
    const key = scalarString(resolveYamlAlias(doc, root.get(field, true)))?.trim()
    return key === providerKey || key?.startsWith(`${providerKey}/`)
  }
  const spliced = trySpliceDeleteMapField(raw, providers, providerKey)
  if (spliced === null) providers.delete(providerKey)
  let next = spliced ?? finalizeDoc(doc)
  if (pointsToProvider('defaultChildModel')) next = setSessionDefaultInYaml(next, 'defaultChildModel', null)
  if (pointsToProvider('default')) {
    const outline = inspectModelsYaml(next)
    if (!outline.ok) return raw
    const first = outline.providerOrder.find((k) => outline.providers[k].modelIds.length > 0)
    return setSessionDefaultInYaml(next, 'default', first ? `${first}/${outline.providers[first].modelIds[0]}` : '')
  }
  return next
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
  /** Turns hosted web search on or off; an options object keeps its options. */
  webSearch?: boolean
  historyReasoningField?: string | null
  asyncCompact?: boolean | null
  compactPrewarm?: string | null
  idleCompactMinutes?: number | null
  idleCompactMinContextPercent?: number | null
  idleCompactSessions?: string[] | null
}

/**
 * Applies ONLY the keys present in `patch` to the provider mapping, using minimal-diff
 * range splicing per field so untouched fields (including undeclared `providerType`,
 * comments and flow collections elsewhere) stay completely intact.
 */
export function updateProviderSettingsInYaml(raw: string, providerKey: string, patch: ProviderSettingsPatch): string {
  const ops: Array<{ field: string; value: unknown | undefined }> = []

  if (patch.service !== undefined) {
    ops.push({ field: 'service', value: patch.service || undefined })
  }
  if (patch.service || patch.baseUrl !== undefined) {
    ops.push({ field: 'baseUrl', value: patch.service ? undefined : patch.baseUrl?.trim() || undefined })
  }
  if (patch.providerType !== undefined) {
    const useServiceDefault = patch.service && (!patch.serviceDefaultProtocol || patch.providerType === patch.serviceDefaultProtocol)
    const value = useServiceDefault ? undefined : patch.providerType || undefined
    ops.push({ field: 'providerType', value })
    // Clearing an explicit protocol must not uncover a second declaration.
    if (!value) ops.push({ field: 'provider', value: undefined })
  }

  const optionalKeys: Array<keyof ProviderSettingsPatch> = [
    'apiKey',
    'contextLimit',
    'maxOutput',
    'perMessageEffort',
    'listPrices',
    'disallowEmptyResponse',
    'webSearch',
    'historyReasoningField',
    'asyncCompact',
    'compactPrewarm',
    'idleCompactMinutes',
    'idleCompactMinContextPercent',
    'idleCompactSessions',
  ]
  for (const key of optionalKeys) {
    if (!(key in patch)) continue
    const val = patch[key]
    ops.push({ field: key, value: val === null || val === undefined || val === '' ? undefined : val })
  }

  if (ops.length === 0) return raw

  let current = raw
  for (const op of ops) {
    const parsed = parseYamlDoc(current)
    if (!parsed.ok) return raw
    const { doc } = parsed
    const aliasCounts = collectAliasCounts(doc)
    const ctx = getEditableProvidersContext(doc, aliasCounts, false)
    if (!ctx) return raw
    const pNode = ctx.providers.get(providerKey, true)
    if (!isMap(pNode) || !nodeEditability(pNode, aliasCounts).editable) return raw
    let field = op.field === 'providerType' && op.value !== undefined ? protocolKey(doc, pNode) : op.field
    // Refuse if the touched field itself is an alias, carries a referenced anchor, or merges.
    if (!isMapFieldEditable(pNode, field, aliasCounts)) return raw
    // A web search options object is switched by its `enabled` key, so its options stay.
    let target = pNode
    const options = field === 'webSearch' ? pNode.get(field, true) : undefined
    if (isMap(options)) {
      target = options
      field = 'enabled'
      if (!isMapFieldEditable(target, field, aliasCounts)) return raw
    }

    if (op.value === undefined) {
      if (!target.has(field)) continue
      const spliced = trySpliceDeleteMapField(current, target, field)
      if (spliced !== null) {
        current = spliced
      } else {
        target.delete(field)
        current = finalizeDoc(doc)
      }
    } else if (target.has(field)) {
      const spliced = trySpliceUpdateMapField(current, target, field, op.value)
      if (spliced !== null) {
        current = spliced
      } else {
        setScalarOrNodeInMap(doc, target, field, op.value)
        current = finalizeDoc(doc)
      }
    } else {
      const spliced = trySpliceInsertMapField(current, target, field, op.value)
      if (spliced !== null) {
        current = spliced
      } else {
        target.set(field, doc.createNode(op.value))
        current = finalizeDoc(doc)
      }
    }
  }
  return current
}

export function addModelsToProviderInYaml(
  raw: string,
  providerKey: string,
  models: Array<string | { id: string; contextLimit?: number; maxOutput?: number; imageInput?: boolean }>
): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const aliasCounts = collectAliasCounts(doc)
  const ctx = getEditableProvidersContext(doc, aliasCounts, false)
  if (!ctx) return raw
  const pNode = ctx.providers.get(providerKey, true)
  if (!isMap(pNode) || !nodeEditability(pNode, aliasCounts).editable) return raw

  const rawSeq = providerMembers(pNode)
  // Never rebuild `models: *rows`, scalar `models: legacy`, `model: foo`, or shared anchored sequences.
  if (rawSeq !== undefined && rawSeq !== null) {
    if (!isSeq(rawSeq) || !nodeEditability(rawSeq, aliasCounts).editable) return raw
  }

  let seq: YAMLSeq
  if (isSeq(rawSeq)) {
    seq = rawSeq
  } else {
    seq = new YAMLSeq()
    pNode.set('models', seq)
  }

  const toAppend: Array<string | { id: string; contextLimit?: number; maxOutput?: number; imageInput?: boolean }> = []
  for (const item of models) {
    const id = typeof item === 'string' ? item.trim() : item.id.trim()
    if (!id) continue
    if (findDirectModelItemIndex(seq, id) >= 0) continue
    toAppend.push(item)
  }
  if (toAppend.length === 0) return raw

  // Minimal-diff splice when appending to an existing non-empty block sequence
  if (isSeq(rawSeq) && !rawSeq.flow && rawSeq.items.length > 0) {
    const eol = detectEol(raw)
    const lastItem = rawSeq.items[rawSeq.items.length - 1] as { range?: [number, number, number] } | null
    const firstItem = rawSeq.items[0] as { range?: [number, number, number] } | null
    if (lastItem?.range && firstItem?.range) {
      const firstLineStart = lineStartOf(raw, firstItem.range[0])
      const firstPrefix = raw.slice(firstLineStart, firstItem.range[0])
      const dashIdx = firstPrefix.indexOf('-')
      if (dashIdx >= 0 && !firstPrefix.includes('[')) {
        const bulletIndent = firstPrefix.slice(0, dashIdx)
        const fieldIndent = `${bulletIndent}  `
        const blocks: string[] = []
        for (const item of toAppend) {
          if (
            typeof item === 'string' ||
            (item.contextLimit === undefined && item.maxOutput === undefined && item.imageInput === undefined)
          ) {
            const id = typeof item === 'string' ? item.trim() : item.id.trim()
            blocks.push(`${bulletIndent}- ${formatYamlScalar(id)}`)
          } else {
            const lines = [`${bulletIndent}- id: ${formatYamlScalar(item.id.trim())}`]
            if (item.contextLimit !== undefined) lines.push(`${fieldIndent}contextLimit: ${item.contextLimit}`)
            if (item.maxOutput !== undefined) lines.push(`${fieldIndent}maxOutput: ${item.maxOutput}`)
            if (item.imageInput !== undefined) lines.push(`${fieldIndent}imageInput: ${item.imageInput}`)
            blocks.push(lines.join(eol))
          }
        }
        const insertAt = lineEndOf(raw, Math.max(0, lastItem.range[1] - 1))
        const needsNewline = insertAt === raw.length && raw.length > 0 && !raw.endsWith('\n')
        const spliced = verifySplicedYaml(
          raw.slice(0, insertAt) + (needsNewline ? eol : '') + blocks.join(eol) + eol + raw.slice(insertAt)
        )
        if (spliced !== null) return spliced
      }
    }
  }

  for (const item of toAppend) {
    const id = typeof item === 'string' ? item.trim() : item.id.trim()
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
  const aliasCounts = collectAliasCounts(doc)
  const ctx = getEditableProvidersContext(doc, aliasCounts, false)
  if (!ctx) return raw
  const pNode = ctx.providers.get(providerKey, true)
  if (!isMap(pNode) || !nodeEditability(pNode, aliasCounts).editable) return raw
  const seq = providerMembers(pNode)
  if (!isSeq(seq) || !nodeEditability(seq, aliasCounts).editable) return raw

  const idx = findDirectModelItemIndex(seq, modelId)
  if (idx < 0) return raw
  const existing = seq.items[idx]
  if (!nodeEditability(existing, aliasCounts, true).editable) return raw

  if (!seq.flow && existing && typeof existing === 'object' && 'range' in existing) {
    const range = (existing as { range?: [number, number, number] }).range
    if (range) {
      const delStart = lineStartOf(raw, range[0])
      const delEnd = lineEndOf(raw, Math.max(range[0], range[1] - 1))
      const spliced = verifySplicedYaml(raw.slice(0, delStart) + raw.slice(delEnd))
      if (spliced !== null) return spliced
    }
  }

  seq.items.splice(idx, 1)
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
  const aliasCounts = collectAliasCounts(doc)
  const ctx = getEditableProvidersContext(doc, aliasCounts, false)
  if (!ctx) return raw
  const pNode = ctx.providers.get(providerKey, true)
  if (!isMap(pNode) || !nodeEditability(pNode, aliasCounts).editable) return raw

  const seq = providerMembers(pNode)
  if (!isSeq(seq) || !nodeEditability(seq, aliasCounts).editable) return raw

  const idx = findDirectModelItemIndex(seq, modelId)
  if (idx < 0) return raw
  const existing = seq.items[idx]
  if (!nodeEditability(existing, aliasCounts).editable) return raw

  if (isScalar(existing)) {
    const spliced = trySplicePromoteScalarModel(raw, existing, field, value)
    if (spliced !== null) return spliced
    const targetMap = new YAMLMap()
    const idNode = new Scalar(modelId)
    idNode.type = existing.type
    if (existing.comment) idNode.comment = existing.comment
    targetMap.set('id', idNode)
    if (existing.commentBefore) targetMap.commentBefore = existing.commentBefore
    if (existing.anchor) targetMap.anchor = existing.anchor
    targetMap.set(field, doc.createNode(value))
    seq.items[idx] = targetMap
    return finalizeDoc(doc)
  }

  if (isMap(existing)) {
    if (!isMapFieldEditable(existing, field, aliasCounts)) return raw
    if (existing.has(field)) {
      const spliced = trySpliceUpdateMapField(raw, existing, field, value)
      if (spliced !== null) return spliced
      setScalarOrNodeInMap(doc, existing, field, value)
      return finalizeDoc(doc)
    }
    const spliced = trySpliceInsertMapField(raw, existing, field, value)
    if (spliced !== null) return spliced
    existing.set(field, doc.createNode(value))
    return finalizeDoc(doc)
  }

  return raw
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
  const aliasCounts = collectAliasCounts(doc)
  const ctx = getEditableProvidersContext(doc, aliasCounts, false)
  if (!ctx) return raw
  const pNode = ctx.providers.get(providerKey, true)
  if (!isMap(pNode) || !nodeEditability(pNode, aliasCounts).editable) return raw
  const seq = providerMembers(pNode)
  if (!isSeq(seq) || !nodeEditability(seq, aliasCounts).editable) return raw

  const idx = findDirectModelItemIndex(seq, modelId)
  if (idx < 0) return raw
  const existing = seq.items[idx]
  if (!isMap(existing) || !nodeEditability(existing, aliasCounts).editable) return raw

  const dot = field.indexOf('.')
  if (dot > 0) {
    const parentKey = field.slice(0, dot)
    const childKey = field.slice(dot + 1)
    const parent = existing.get(parentKey, true)
    if (!isMap(parent) || !nodeEditability(parent, aliasCounts).editable) return raw
    if (!isMapFieldEditable(parent, childKey, aliasCounts)) return raw
    if (parent.items.length === 1 && parent.has(childKey)) {
      return removeModelFieldInYaml(raw, providerKey, modelId, parentKey)
    }
    const spliced = trySpliceDeleteMapField(raw, parent, childKey)
    if (spliced !== null) return spliced
    parent.delete(childKey)
    return finalizeDoc(doc)
  }

  if (!existing.has(field)) return raw
  if (!isMapFieldEditable(existing, field, aliasCounts)) return raw

  const splicedDelete = trySpliceDeleteMapField(raw, existing, field)
  if (splicedDelete !== null) {
    // Re-parse to see if only `id` remains and can be collapsed safely without dropping any anchor.
    const after = parseYamlDoc(splicedDelete)
    if (after.ok) {
      const afterAliases = collectAliasCounts(after.doc)
      const afterCtx = getEditableProvidersContext(after.doc, afterAliases, false)
      const afterP = afterCtx?.providers.get(providerKey, true)
      const afterSeq = isMap(afterP) ? providerMembers(afterP) : null
      if (isSeq(afterSeq)) {
        const afterIdx = findDirectModelItemIndex(afterSeq, modelId)
        const afterItem = afterIdx >= 0 ? afterSeq.items[afterIdx] : null
        if (isMap(afterItem)) {
          const collapsed = trySpliceCollapseModelMap(splicedDelete, afterItem, afterAliases)
          if (collapsed !== null) return collapsed
        }
      }
    }
    return splicedDelete
  }

  existing.delete(field)
  const collapsedId = canCollapseModelMap(existing, aliasCounts)
  if (collapsedId !== null) {
    const scalar = new Scalar(collapsedId)
    const idPair = existing.items[0]
    if (isPair(idPair) && isScalar(idPair.value)) {
      scalar.type = idPair.value.type
      if (idPair.value.comment) scalar.comment = idPair.value.comment
    }
    if (existing.commentBefore) scalar.commentBefore = existing.commentBefore
    if (!scalar.comment && existing.comment) scalar.comment = existing.comment
    seq.items[idx] = scalar
  }
  return finalizeDoc(doc)
}

/** `null` removes the model's own value so it uses the provider's again; `undefined` leaves it as is. */
export type ModelConnectionPatch = {
  baseUrl?: string | null
  apiKey?: string | null
}

export function setModelConnectionInYaml(
  raw: string,
  providerKey: string,
  modelId: string,
  patch: ModelConnectionPatch
): string {
  let next = raw
  // Writes go first so a removal never collapses the model object while another field is still to be set.
  for (const field of ['baseUrl', 'apiKey'] as const) {
    const value = patch[field]
    if (typeof value === 'string' && value) next = setModelFieldInYaml(next, providerKey, modelId, field, value)
  }
  for (const field of ['baseUrl', 'apiKey'] as const) {
    const value = patch[field]
    if (value === null || value === '') next = removeModelFieldInYaml(next, providerKey, modelId, field)
  }
  return next
}

export function secretNameForModel(providerKey: string, modelId: string): string {
  return secretNameForProvider(`${providerKey}-${modelId}`)
}

export type ModelTestInput = {
  providerKey: string
  modelId: string
  upstreamModelId: string
  rawProvider: Pick<RawProviderInfo, 'baseUrl' | 'apiKey' | 'extraHeaders'>
  effectiveProvider: { serviceDeclared: string | null; providerType: string; baseUrl: string | null }
  connection: ModelConnectionFields | undefined
}

/**
 * The `/setup/models/test` body for one model of the current draft: the provider's connection with the
 * model's own URL, key and headers merged over it. A model URL replaces the provider's `service`.
 */
export function buildModelTestRequest(input: ModelTestInput): Record<string, unknown> {
  const { connection: conn, effectiveProvider: eff, rawProvider: raw } = input
  const body: Record<string, unknown> = {
    providerKey: input.providerKey,
    modelId: input.modelId,
    model: input.upstreamModelId || input.modelId,
  }
  if (conn?.baseUrl) {
    body.providerType = eff.providerType || 'openai-responses'
    body.baseUrl = conn.baseUrl
  } else if (eff.serviceDeclared) {
    body.service = eff.serviceDeclared
    if (eff.providerType) body.providerType = eff.providerType
  } else {
    body.providerType = eff.providerType || 'openai-responses'
    // The configured URL is exact; the preview's URL is for display and may be decoded.
    const providerUrl = raw.baseUrl || eff.baseUrl
    if (providerUrl) body.baseUrl = providerUrl
  }
  const apiKey = conn?.apiKey !== undefined ? conn.apiKey : raw.apiKey
  if (apiKey) body.apiKey = apiKey
  const headers = { ...(raw.extraHeaders ?? {}), ...(conn?.extraHeaders ?? {}) }
  if (Object.keys(headers).length > 0) body.extraHeaders = headers
  return body
}

export function removeProviderFieldInYaml(raw: string, providerKey: string, field: string): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const aliasCounts = collectAliasCounts(doc)
  const ctx = getEditableProvidersContext(doc, aliasCounts, false)
  if (!ctx) return raw
  const pNode = ctx.providers.get(providerKey, true)
  if (!isMap(pNode) || !nodeEditability(pNode, aliasCounts).editable) return raw

  const dot = field.indexOf('.')
  if (dot > 0) {
    const parentKey = field.slice(0, dot)
    const childKey = field.slice(dot + 1)
    const parent = pNode.get(parentKey, true)
    if (!isMap(parent) || !nodeEditability(parent, aliasCounts).editable) return raw
    if (!isMapFieldEditable(parent, childKey, aliasCounts)) return raw
    if (parent.items.length === 1 && parent.has(childKey)) {
      return removeProviderFieldInYaml(raw, providerKey, parentKey)
    }
    const spliced = trySpliceDeleteMapField(raw, parent, childKey)
    if (spliced !== null) return spliced
    parent.delete(childKey)
    return finalizeDoc(doc)
  }

  if (!pNode.has(field)) return raw
  if (!isMapFieldEditable(pNode, field, aliasCounts)) return raw
  const spliced = trySpliceDeleteMapField(raw, pNode, field)
  if (spliced !== null) return spliced
  pNode.delete(field)
  return finalizeDoc(doc)
}

export function applyRedundantCleanupInYaml(raw: string, items: readonly RedundantSetting[]): string {
  let current = raw
  for (const item of items) {
    if (item.scope === 'provider') {
      current = removeProviderFieldInYaml(current, item.providerKey, item.field)
    } else if (item.modelId) {
      current = removeModelFieldInYaml(current, item.providerKey, item.modelId, item.field)
    }
  }
  return current
}

/**
 * Verifies that every concrete leaf in `before` still exists in `after` with identical effective
 * values for every field. Used before applying redundant cleanup to guard against YAML anchors
 * or indirect dependencies causing an unintended change on another model.
 */
/**
 * Concrete model keys the default, advisor and alias pickers offer: the tenant's own models, then
 * the read-only platform keys. A `/effective` preview only labels own models while it was
 * computed from exactly `yaml`; otherwise the members come from `yaml` itself, so a renamed or
 * removed model is never offered.
 */
export function modelKeyChoices(
  outline: Extract<ModelsYamlOutline, { ok: true }>,
  preview: { yaml: string; data: EffectivePreview } | null,
  yaml: string,
  platformKeys: readonly string[],
): Array<{ value: string; label: string }> {
  const leaves = new Map<string, EffectiveModelLeaf[]>()
  if (preview && preview.yaml === yaml) {
    for (const leaf of preview.data.models) leaves.set(leaf.providerKey, [...(leaves.get(leaf.providerKey) ?? []), leaf])
  }
  const own = outline.providerOrder.flatMap((key) => {
    const current = leaves.get(key)
    if (current?.length) {
      return current.map((leaf) => ({
        value: leaf.key,
        label: leaf.displayName && leaf.displayName !== leaf.modelId ? `${leaf.key} · ${leaf.displayName}` : leaf.key,
      }))
    }
    return outline.providers[key].modelIds.map((id) => ({ value: `${key}/${id}`, label: `${key}/${id}` }))
  })
  return own.concat(platformKeys.map((key) => ({ value: key, label: key })))
}

export function effectiveValuesIdentical(before: EffectivePreview, after: EffectivePreview): boolean {
  if (before.defaultKey !== after.defaultKey) return false
  if (before.models.length !== after.models.length) return false
  const afterByKey = new Map(after.models.map((m) => [m.key, m]))
  for (const bLeaf of before.models) {
    const aLeaf = afterByKey.get(bLeaf.key)
    if (!aLeaf) return false
    if (bLeaf.upstreamModelId !== aLeaf.upstreamModelId) return false
    const fieldKeys = new Set([...Object.keys(bLeaf.fields), ...Object.keys(aLeaf.fields)])
    for (const fKey of fieldKeys) {
      if (JSON.stringify(bLeaf.fields[fKey]?.value ?? null) !== JSON.stringify(aLeaf.fields[fKey]?.value ?? null)) {
        return false
      }
    }
  }
  return true
}

export function setSessionDefaultInYaml(raw: string, field: SessionDefaultField, value: string | null): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const aliasCounts = collectAliasCounts(doc)
  if (doc.contents !== null && doc.contents !== undefined) {
    if (!isMap(doc.contents) || !nodeEditability(doc.contents, aliasCounts).editable) return raw
    if (!isMapFieldEditable(doc.contents, field, aliasCounts)) return raw
  }
  const trimmed = value?.trim() || ''
  if (isMap(doc.contents)) {
    if (!trimmed) {
      if (!doc.contents.has(field)) return raw
      const spliced = trySpliceDeleteMapField(raw, doc.contents, field)
      if (spliced !== null) return spliced
    } else if (doc.contents.has(field)) {
      const spliced = trySpliceUpdateMapField(raw, doc.contents, field, trimmed)
      if (spliced !== null) return spliced
    } else {
      const eol = detectEol(raw)
      const line = `${field}: ${formatYamlScalar(trimmed)}${eol}`
      const spliced = verifySplicedYaml(line + raw)
      if (spliced !== null) return spliced
    }
  }
  const root = ensureRootMap(doc)
  if (trimmed) setScalarOrNodeInMap(doc, root, field, trimmed)
  else root.delete(field)
  return finalizeDoc(doc)
}

export function setPlatformContextLimitInYaml(raw: string, key: string, value: number | null): string {
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok || !isMap(parsed.doc.contents)) return raw
  const { doc } = parsed
  const root: YAMLMap = parsed.doc.contents
  const limits = platformLimits(root, collectAliasCounts(doc))
  if (!limits) return raw
  const { map } = limits
  const field = 'platformContextLimits'
  if (value === null) {
    if (!map?.has(key)) return raw
    const last = map.items.length === 1
    const parent = last ? root : map
    const target = last ? field : key
    const spliced = trySpliceDeleteMapField(raw, parent, target)
    if (spliced !== null) return spliced
    parent.delete(target)
  } else if (!map) {
    const entry = { [key]: value }
    const spliced = trySpliceInsertMapField(raw, root, field, entry)
    if (spliced !== null) return spliced
    root.set(field, doc.createNode(entry))
  } else {
    const splice = map.has(key) ? trySpliceUpdateMapField : trySpliceInsertMapField
    const spliced = splice(raw, map, key, value)
    if (spliced !== null) return spliced
    map.set(key, value)
  }
  return finalizeDoc(doc)
}

export function setAliasInYaml(raw: string, aliasKey: string, targetKey: string | null): string {
  const key = aliasKey.trim()
  if (!key) return raw
  const parsed = parseYamlDoc(raw)
  if (!parsed.ok) return raw
  const { doc } = parsed
  const aliasCounts = collectAliasCounts(doc)
  const ctx = getEditableProvidersContext(doc, aliasCounts, true)
  if (!ctx) return raw
  const { providers } = ctx
  const existing = providers.get(key, true)
  // Never overwrite a non-string provider, virtual route, alias, or anchored entry.
  if (existing !== undefined && existing !== null) {
    if (!isScalar(existing) || !nodeEditability(existing, aliasCounts, true).editable) {
      return raw
    }
  }

  const trimmedTarget = targetKey?.trim() ?? ''
  if (!trimmedTarget) {
    if (existing === undefined) return raw
    const spliced = trySpliceDeleteMapField(raw, providers, key)
    if (spliced !== null) return spliced
    providers.delete(key)
    return finalizeDoc(doc)
  }

  if (existing !== undefined) {
    const spliced = trySpliceUpdateMapField(raw, providers, key, trimmedTarget)
    if (spliced !== null) return spliced
    setScalarOrNodeInMap(doc, providers, key, trimmedTarget)
    return finalizeDoc(doc)
  }

  const spliced = trySpliceInsertMapField(raw, providers, key, trimmedTarget)
  if (spliced !== null) return spliced
  providers.set(key, trimmedTarget)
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
