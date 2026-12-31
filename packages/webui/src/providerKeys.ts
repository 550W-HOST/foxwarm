// Where a provider's or a model's key is used and may go. A key belongs to the address it was saved
// for: a draft that changes the address doesn't send it there until the user says so.
import { useEffect, useState } from 'react'
import { API_BASE_PATH } from './config'
import {
  isSecretReference,
  setModelConnectionInYaml,
  updateProviderSettingsInYaml,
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

/** One comparable name for where a connection's requests go. */
export function destination({ service, baseUrl, providerType }: KeyConnection): string {
  if (service) return `service:${service}`
  const url = baseUrl?.trim().replace(/\/+$/, '')
  return url ? `url:${url}` : `default:${providerType === 'anthropic' ? 'anthropic' : 'openai'}`
}

const SECRET_NAMES = /\$\{secret:([a-z0-9][a-z0-9._-]*)\}/g
const CREDENTIAL_HEADER = /key|token|secret|auth|password|signature|cookie/i

const secretNamesIn = (value: unknown) => [...String(value ?? '').matchAll(SECRET_NAMES)].map((match) => match[1])

function headerCredentials(headers: KeyConnection['extraHeaders']): string[] {
  return Object.entries(headers ?? {}).flatMap(([name, value]) => {
    const names = secretNamesIn(value)
    return names.length > 0 ? names : CREDENTIAL_HEADER.test(name) ? [String(value)] : []
  })
}

function credentials({ apiKey, extraHeaders }: KeyConnection): string[] {
  const names = secretNamesIn(apiKey)
  return [...(names.length > 0 ? names : apiKey?.trim() ? [apiKey.trim()] : []), ...headerCredentials(extraHeaders)]
}

/** Whether the draft would send a key of the saved connection to another address. */
export function credentialsMoved(draft: KeyConnection | null, saved: KeyConnection | null): boolean {
  if (!draft || !saved || destination(draft) === destination(saved)) return false
  const before = new Set(credentials(saved))
  return credentials(draft).some((value) => before.has(value))
}

/** Whether a provider's address also receives keys besides its own: in headers, or of single models. */
export function carriesOtherKeys(outline: ModelsYamlOutline, providerKey: string): boolean {
  if (!outline.ok) return false
  return headerCredentials(outline.providers[providerKey]?.extraHeaders).length > 0
    || Object.entries(outline.modelConnections).some(([key, own]) =>
      key.startsWith(`${providerKey}/`) && !own.baseUrl && (!!own.apiKey || headerCredentials(own.extraHeaders).length > 0))
}

/**
 * How a new key is stored. `draftOnly`: the saved file still uses another address, so only the draft
 * gets the key. `inPlace`: the secret may take the new value, unless the saved file needs the old one
 * at that other address.
 */
export function keyReplacementPlan(draft: KeyConnection, saved: KeyConnection | null): { draftOnly: boolean; inPlace: boolean } {
  const draftOnly = !!saved && destination(saved) !== destination(draft)
  return { draftOnly, inPlace: isSecretReference(draft.apiKey) && !(draftOnly && saved.apiKey === draft.apiKey) }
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
export function keyCheckRequest({ target, connection, resolved, service, apiKey }: {
  target: KeyTarget
  connection: KeyConnection
  /** What Main resolved for this exact draft, if it has. */
  resolved: { baseUrl?: string | null; providerType?: string } | null
  /** The site to use instead of the declared one. */
  service?: string
  apiKey: string
}): Record<string, unknown> | null {
  const serviceId = service ?? connection.service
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
export const modelListingGuard: { allows: (connection: KeyConnection & { providerKey?: string }) => boolean } = { allows: () => true }

export type SecretUsage = { kind: string; id: string; at?: Array<{ field: string; model?: string }> }

/** One place that uses a secret: a provider's or model's field, another setting, or the Agent that owns it. */
export type SecretPlace = { kind: string; id: string; field?: string }

const usagePlaces = (usages: readonly SecretUsage[] = []): SecretPlace[] => usages.flatMap(({ kind, id, at }) =>
  at?.length
    ? at.map(({ field, model }) => (model === undefined ? { kind, id, field } : { kind: 'model', id: `${id}/${model}`, field }))
    : [{ kind, id }])

type SecretRow = { name: string; usages?: SecretUsage[]; owner?: { kind: string; agent?: string } }

/** Everything that uses a secret, including one that is named but not stored yet; null when it can't be read. */
export async function fetchSecretPlaces(name: string): Promise<SecretPlace[] | null> {
  try {
    const res = await fetch(`${API_BASE_PATH}/setup/secrets`)
    const data = (await res.json()) as { secrets?: SecretRow[]; missing?: SecretRow[] }
    if (!res.ok || !Array.isArray(data.secrets) || !Array.isArray(data.missing)) return null
    return [...data.secrets, ...data.missing].filter((row) => row.name === name).flatMap((row) => [
      ...usagePlaces(row.usages),
      ...(row.owner?.kind === 'agent' && row.owner.agent ? [{ kind: 'agent', id: row.owner.agent }] : []),
    ])
  } catch {
    return null
  }
}

/** The places in an unsaved draft that name a secret. */
export function draftSecretPlaces(outline: ModelsYamlOutline, name: string): SecretPlace[] {
  if (!outline.ok) return []
  const fields = (kind: string, id: string, connection: KeyConnection): SecretPlace[] => [
    ...(secretNamesIn(connection.apiKey).includes(name) ? [{ kind, id, field: 'apiKey' }] : []),
    ...(Object.values(connection.extraHeaders ?? {}).some((value) => secretNamesIn(value).includes(name)) ? [{ kind, id, field: 'extraHeaders' }] : []),
  ]
  return [
    ...Object.entries(outline.providers).flatMap(([id, provider]) => fields('provider', id, provider)),
    ...Object.entries(outline.modelConnections).flatMap(([id, own]) => fields('model', id, own)),
  ]
}

/** The places other than the key being replaced, each once. */
export function otherSecretPlaces(places: readonly SecretPlace[], target: KeyTarget): SecretPlace[] {
  const id = (place: SecretPlace) => `${place.kind}:${place.id}:${place.field ?? ''}`
  const seen = new Set([id({ kind: target.modelId === undefined ? 'provider' : 'model', id: targetId(target), field: 'apiKey' })])
  return places.filter((place) => !seen.has(id(place)) && seen.add(id(place)))
}

export type SecretScope = { status: 'loading' | 'failed' | 'ready'; others: SecretPlace[]; retry: () => void }

/** Who else uses the key's secret. Nothing may overwrite the secret before this is `ready`. */
export function useSecretScope(name: string | null, target: KeyTarget, outline: ModelsYamlOutline): SecretScope {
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
  return { status: 'ready', others: otherSecretPlaces([...loaded.places, ...draftSecretPlaces(outline, name)], target), retry }
}
