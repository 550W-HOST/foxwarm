// Where the keys of model connections are used and may go. A key belongs to the addresses the saved
// file uses it at and those the user confirmed; nothing sends it anywhere else.
import { useEffect, useState } from 'react'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'
import type { KeyConnection, ModelsConnections } from './modelsYamlConnections'
import {
  createUniqueSecret,
  setModelConnectionInYaml,
  updateProviderSettingsInYaml,
  type CreateSecretResult,
  type ModelsYamlOutline,
} from './setupModels'

/** The provider's key, or with `modelId` the model's own. */
export type KeyTarget = { providerKey: string; modelId?: string }

export type { KeyConnection }

export const targetId = ({ providerKey, modelId }: KeyTarget) => (modelId === undefined ? providerKey : `${providerKey}/${modelId}`)

/** The connection a key is used in; a model without fields of its own uses its provider's. */
export const targetConnection = (connections: ModelsConnections, target: KeyTarget): KeyConnection | null =>
  connections.get(targetId(target)) ?? connections.get(target.providerKey) ?? null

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

/** From every connection of the saved file, and the connections the user entered or confirmed. */
export function keyAddresses(saved: ModelsConnections, confirmed: readonly KeyConnection[] = []): KeyAddresses {
  const addresses = new Map<string, Set<string>>()
  for (const connection of [...saved.values(), ...confirmed]) for (const key of credentials(connection)) {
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

/** Writes only the key field; the text comes back unchanged when shared YAML prevents that. */
export function writeKeyInYaml(yaml: string, target: KeyTarget, apiKey: string): string {
  return target.modelId === undefined
    ? updateProviderSettingsInYaml(yaml, target.providerKey, { apiKey })
    : setModelConnectionInYaml(yaml, target.providerKey, target.modelId, { apiKey })
}

export const canWriteKeyInYaml = (yaml: string, target: KeyTarget) => writeKeyInYaml(yaml, target, '${secret:foxwarm-probe}') !== yaml

/**
 * The body that asks Main to reach a connection, or null when the address isn't certain: a guess
 * would send the key to another company. The written address goes first; `resolved` is what Main
 * made of this exact text and fills in the app's default address.
 */
export function connectionRequest({ providerKey, modelId }: KeyTarget, connection: KeyConnection, resolved: {
  baseUrl?: string | null
  providerType?: string
} | null): Record<string, unknown> | null {
  const { service, apiKey, extraHeaders } = connection
  const baseUrl = connection.baseUrl || resolved?.baseUrl
  if (!service && !baseUrl) return null
  const providerType = resolved?.providerType || connection.providerType
  return {
    providerKey,
    ...(modelId === undefined ? {} : { modelId }),
    ...(service ? { service, ...(providerType ? { providerType } : {}) } : { providerType: providerType || 'openai-responses', baseUrl }),
    ...(apiKey ? { apiKey } : {}),
    ...(Object.keys(extraHeaders ?? {}).length > 0 ? { extraHeaders } : {}),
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
export function useSecretScope(name: string | null, target: KeyTarget): SecretScope {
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
  return { status: 'ready', others: otherSecretPlaces(loaded.places, target), retry }
}
