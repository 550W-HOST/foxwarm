// Where the keys of model connections are used and may go. A key belongs to the addresses the saved
// file uses it at and those the user confirmed; nothing sends it anywhere else.
import { useEffect, useState } from 'react'
import { parse } from 'yaml'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'
import {
  createUniqueSecret,
  isSecretReference,
  setModelConnectionInYaml,
  updateProviderSettingsInYaml,
  type CreateSecretResult,
  type ModelsYamlOutline,
} from './setupModels'

/** The provider's key, or with `modelId` the model's own. */
export type KeyTarget = { providerKey: string; modelId?: string }

export type KeyConnection = {
  service?: string
  providerType?: string
  baseUrl?: string
  apiKey?: string
  extraHeaders?: Record<string, string | number | boolean>
}

export const targetId = ({ providerKey, modelId }: KeyTarget) => (modelId === undefined ? providerKey : `${providerKey}/${modelId}`)

/** The connection as written: a model's own fields over its provider's. */
export function targetConnection(outline: ModelsYamlOutline | null, target: KeyTarget): KeyConnection | null {
  if (!outline?.ok) return null
  const provider = outline.providers[target.providerKey]
  if (!provider) return null
  const own = target.modelId === undefined ? undefined : outline.modelConnections[targetId(target)]
  return {
    ...(own?.baseUrl ? { baseUrl: own.baseUrl } : { service: provider.service, baseUrl: provider.baseUrl }),
    providerType: provider.providerType,
    apiKey: own?.apiKey ?? provider.apiKey,
    extraHeaders: { ...provider.extraHeaders, ...own?.extraHeaders },
  }
}

type Fields = Record<string, unknown>
const isFields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value)

/** The models file as Main reads it (merge keys and anchors resolved), or null while it can't be read. */
function parseModels(yaml: string): { root: Fields; providers: Array<{ id: string; fields: Fields; models: Array<{ id: string; fields: Fields }> }> } | null {
  let root: unknown
  try {
    root = parse(yaml, { merge: true, logLevel: 'silent' })
  } catch {
    return null
  }
  if (!isFields(root)) return null
  const providers = root.providers ?? root.models
  return {
    root,
    providers: Object.entries(isFields(providers) ? providers : {}).flatMap(([id, fields]) => (isFields(fields)
      ? [{ id, fields, models: [fields.models, fields.model].flatMap((list) => (Array.isArray(list) ? list : [])).filter(isFields).map((model) => ({ id: String(model.id ?? ''), fields: model })) }]
      : [])),
  }
}

function connectionOf(provider: Fields, own: Fields = {}): KeyConnection {
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined)
  const headers = (value: unknown) => (isFields(value) ? value as KeyConnection['extraHeaders'] : undefined)
  return {
    ...(text(own.baseUrl) ? { baseUrl: text(own.baseUrl) } : { service: text(provider.service), baseUrl: text(provider.baseUrl) }),
    providerType: text(provider.providerType) ?? text(provider.provider),
    apiKey: text(own.apiKey ?? provider.apiKey),
    extraHeaders: { ...headers(provider.extraHeaders), ...headers(own.extraHeaders) },
  }
}

/** One comparable name for where a connection's requests go. */
export function destination({ service, baseUrl, providerType }: KeyConnection): string {
  if (service) return `service:${service}`
  const url = baseUrl?.trim().replace(/\/+$/, '')
  return url ? `url:${url}` : `default:${providerType === 'anthropic' ? 'anthropic' : 'openai'}`
}

const SECRET_NAMES = /\$\{secret:([a-z0-9][a-z0-9._-]*)\}/g
// A header can have any name, so every other one counts as a key. Main masks the same way
// (`ModelCredentialRedactor`).
const HARMLESS_HEADERS = new Set(['accept', 'accept-encoding', 'accept-language', 'anthropic-beta', 'anthropic-version', 'cache-control',
  'content-type', 'http-referer', 'openai-beta', 'referer', 'user-agent', 'x-title'])

const secretNamesIn = (value: unknown) => [...String(value ?? '').matchAll(SECRET_NAMES)].map((match) => match[1])

function headerCredentials(headers: KeyConnection['extraHeaders']): string[] {
  return Object.entries(headers ?? {}).flatMap(([name, value]) => {
    const names = secretNamesIn(value)
    // `Bearer sk-…` is the same key as `sk-…`.
    return names.length > 0 ? names : HARMLESS_HEADERS.has(name.toLowerCase()) ? [] : [String(value).trim().replace(/^[A-Za-z]+\s+(?=\S+$)/, '')]
  })
}

function credentials({ apiKey, extraHeaders }: KeyConnection): string[] {
  const names = secretNamesIn(apiKey)
  return [...(names.length > 0 ? names : apiKey?.trim() ? [apiKey.trim()] : []), ...headerCredentials(extraHeaders)]
}

/** The addresses each key is known to belong to. */
export type KeyAddresses = ReadonlyMap<string, ReadonlySet<string>>

/** From every provider and model of the saved file, and the connections the user entered or confirmed. */
export function keyAddresses(savedYaml: string | null, confirmed: readonly KeyConnection[] = []): KeyAddresses {
  const saved = (parseModels(savedYaml ?? '')?.providers ?? []).flatMap(({ fields, models }) =>
    [connectionOf(fields), ...models.map((model) => connectionOf(fields, model.fields))])
  const addresses = new Map<string, Set<string>>()
  for (const connection of [...saved, ...confirmed]) for (const key of credentials(connection)) {
    addresses.set(key, (addresses.get(key) ?? new Set()).add(destination(connection)))
  }
  return addresses
}

/**
 * The one rule for every request Setup makes with a draft: each key it carries is already used at that
 * address. A key without any known address was just written into the draft beside it.
 */
export function keysStay(connection: KeyConnection, addresses: KeyAddresses): boolean {
  return credentials(connection).every((key) => addresses.get(key)?.has(destination(connection)) ?? true)
}

/** The keys a provider's address receives besides its own: in headers, or of single models. */
export function otherKeys(outline: ModelsYamlOutline, providerKey: string): KeyConnection[] {
  if (!outline.ok) return []
  return [
    { extraHeaders: outline.providers[providerKey]?.extraHeaders },
    ...Object.entries(outline.modelConnections)
      .filter(([key, own]) => key.startsWith(`${providerKey}/`) && !own.baseUrl)
      .map(([, own]) => ({ apiKey: own.apiKey, extraHeaders: own.extraHeaders })),
  ].filter((keys) => credentials(keys).length > 0)
}

/** The headers as they are once a secret has its new value. */
export function headersWithKey(headers: KeyConnection['extraHeaders'], secret: string | null, value: string): KeyConnection['extraHeaders'] {
  return secret === null ? headers : Object.fromEntries(Object.entries(headers ?? {}).map(([name, header]) =>
    [name, typeof header === 'string' ? header.split(`\${secret:${secret}}`).join(value) : header]))
}

/**
 * How a new key is stored. `draftOnly`: the saved file still uses another address, so only the draft
 * gets the key. `inPlace`: the secret may take the new value, unless the saved file uses the old one
 * only at other addresses.
 */
export function keyReplacementPlan(draft: KeyConnection, saved: KeyConnection | null, savedAddresses: KeyAddresses): { draftOnly: boolean; inPlace: boolean } {
  return {
    draftOnly: !!saved && destination(saved) !== destination(draft),
    inPlace: isSecretReference(draft.apiKey) && keysStay({ ...draft, extraHeaders: undefined }, savedAddresses),
  }
}

/** Writes only the key field; the text comes back unchanged when shared YAML prevents that. */
export function writeKeyInYaml(yaml: string, target: KeyTarget, apiKey: string): string {
  return target.modelId === undefined
    ? updateProviderSettingsInYaml(yaml, target.providerKey, { apiKey })
    : setModelConnectionInYaml(yaml, target.providerKey, target.modelId, { apiKey })
}

export const canWriteKeyInYaml = (yaml: string, target: KeyTarget) => writeKeyInYaml(yaml, target, '${secret:foxwarm-probe}') !== yaml

/**
 * The free request that checks a new key, or null when the address isn't certain: a guess would send
 * the key to another company.
 */
export function keyCheckRequest({ target, connection, resolved, apiKey }: {
  target: KeyTarget
  connection: KeyConnection
  /** What Main resolved for this exact draft, if it has. */
  resolved: { baseUrl?: string | null; providerType?: string } | null
  apiKey: string
}): Record<string, unknown> | null {
  const serviceId = connection.service
  const baseUrl = connection.baseUrl?.trim() || resolved?.baseUrl
  if (!serviceId && !baseUrl) return null
  const headers = connection.extraHeaders ?? {}
  return {
    providerKey: target.providerKey,
    ...(target.modelId === undefined ? {} : { modelId: target.modelId }),
    ...(serviceId
      ? { service: serviceId, ...(connection.providerType ? { providerType: connection.providerType } : {}) }
      : { providerType: connection.providerType || resolved?.providerType || 'openai-responses', baseUrl }),
    apiKey,
    ...(Object.keys(headers).length > 0 ? { extraHeaders: headers } : {}),
  }
}

/** The models YAML editor lists a provider's models while typing; Setup decides which connections it may ask. */
export const modelListingGuard: { allows: (connection: KeyConnection) => boolean } = { allows: () => true }

export type SecretUsage = { kind: string; id: string; at?: Array<{ field: string; model?: string }> }

/** One place that uses a secret: a provider's or model's field, another setting, or the Agent that owns it. */
export type SecretPlace = { kind: string; id: string; field?: string }

const usagePlaces = (usages: readonly SecretUsage[] = []): SecretPlace[] => usages.flatMap(({ kind, id, at }) =>
  at?.length
    ? at.map(({ field, model }) => (model === undefined ? { kind, id, field } : { kind: 'model', id: `${id}/${model}`, field }))
    : [{ kind, id }])

export type SecretRow = { name: string; usages?: SecretUsage[]; owner?: { kind: string; agent?: string } }

/** Every secret that is stored or only named; the HTTP status when they can't be read, 0 without an answer. */
async function fetchSecretRows(): Promise<SecretRow[] | number> {
  try {
    const res = await fetch(`${API_BASE_PATH}/setup/secrets`)
    const data = (await res.json()) as { secrets?: SecretRow[]; missing?: SecretRow[] }
    return res.ok && Array.isArray(data.secrets) && Array.isArray(data.missing) ? [...data.secrets, ...data.missing] : res.status
  } catch {
    return 0
  }
}

/** Everything that uses a secret, including one that is named but not stored yet; null when it can't be read. */
export async function fetchSecretPlaces(name: string): Promise<SecretPlace[] | null> {
  const rows = await fetchSecretRows()
  return typeof rows === 'number' ? null : rows.filter((row) => row.name === name).flatMap((row) => [
    ...usagePlaces(row.usages),
    ...(row.owner?.kind === 'agent' && row.owner.agent ? [{ kind: 'agent', id: row.owner.agent }] : []),
  ])
}

/** Stores a key under a name nothing refers to yet: not the configuration, set or not, and not a draft. */
export async function createKeySecret(baseName: string, value: string, drafts: readonly (string | null)[]): Promise<CreateSecretResult> {
  const rows = await fetchSecretRows()
  if (typeof rows === 'number') {
    return { ok: false, locked: false, error: rows ? t('setup.secret.saveFailed', { status: rows }) : t('setup.failure.offline') }
  }
  const taken = new Set([...rows.filter((row) => row.usages?.length).map((row) => row.name), ...drafts.flatMap(secretNamesIn)])
  return createUniqueSecret(API_BASE_PATH, baseName, value, taken)
}

/** The places in an unsaved draft that name a secret, listed like Main lists those of the saved file. */
export function draftSecretPlaces(yaml: string, name: string): SecretPlace[] {
  const models = parseModels(yaml)
  if (!models) return []
  const names = (value: unknown) => secretNamesIn(JSON.stringify(value)).includes(name)
  const fields = (kind: string, id: string, values: Fields): SecretPlace[] =>
    Object.entries(values).flatMap(([field, value]) => (field !== 'models' && field !== 'model' && names(value) ? [{ kind, id, field }] : []))
  return [
    ...models.providers.flatMap((provider) => [
      ...fields('provider', provider.id, provider.fields),
      ...provider.models.flatMap((model) => fields('model', `${provider.id}/${model.id}`, model.fields)),
    ]),
    ...(names(models.root.defaults) ? [{ kind: 'setting', id: 'models.defaults.textRedaction.apiKey' }] : []),
    ...(names(models.root.live) ? [{ kind: 'setting', id: 'models.live' }] : []),
  ]
}

/** One comparable text for a list of places. */
export const placesKey = (places: readonly SecretPlace[]) => JSON.stringify(places.map(({ kind, id, field }) => `${kind} ${id} ${field ?? ''}`).sort())

/** The places other than the key being replaced, each once. */
export function otherSecretPlaces(places: readonly SecretPlace[], target: KeyTarget): SecretPlace[] {
  const id = (place: SecretPlace) => `${place.kind}:${place.id}:${place.field ?? ''}`
  const seen = new Set([id({ kind: target.modelId === undefined ? 'provider' : 'model', id: targetId(target), field: 'apiKey' })])
  return places.filter((place) => !seen.has(id(place)) && seen.add(id(place)))
}

export type SecretScope = { status: 'loading' | 'failed' | 'ready'; others: SecretPlace[]; retry: () => void }

/** Who else uses the key's secret. Nothing may overwrite the secret before this is `ready`. */
export function useSecretScope(name: string | null, target: KeyTarget, draft: string): SecretScope {
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ name: string; attempt: number; places: SecretPlace[] | null } | null>(null)
  useEffect(() => {
    if (!name) return
    let active = true
    void fetchSecretPlaces(name).then((places) => { if (active) setLoaded({ name, attempt, places }) })
    return () => { active = false }
  }, [name, attempt])
  const retry = () => setAttempt((value) => value + 1)
  if (!name) return { status: 'ready', others: [], retry }
  if (loaded?.name !== name || loaded.attempt !== attempt) return { status: 'loading', others: [], retry }
  if (!loaded.places) return { status: 'failed', others: [], retry }
  return { status: 'ready', others: otherSecretPlaces([...loaded.places, ...draftSecretPlaces(draft, name)], target), retry }
}
