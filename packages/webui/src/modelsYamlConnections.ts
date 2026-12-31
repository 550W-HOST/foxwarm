// The connections in the models YAML as Main reads them: aliases and `<<` merge keys resolved,
// addresses exactly as written. What Setup judges, confirms and sends all comes from here.
import { parseDocument } from 'yaml'

export type KeyConnection = {
  service?: string
  providerType?: string
  baseUrl?: string
  apiKey?: string
  extraHeaders?: Record<string, string | number | boolean>
}

type Fields = Record<string, unknown>
const isFields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown) => (typeof value === 'string' ? value : undefined)

/** Each provider's fields. YAML that is still being typed is read as far as it goes. */
export function providerFields(yaml: string): Fields {
  try {
    const root: unknown = parseDocument(yaml, { merge: true, logLevel: 'silent' }).toJS({ maxAliasCount: -1 })
    const providers = isFields(root) ? root.providers ?? root.models : null
    return isFields(providers) ? providers : {}
  } catch {
    return {}
  }
}

/** The connection fields that a provider or model entry sets itself. */
export function connectionFields(entry: unknown): KeyConnection {
  const fields = isFields(entry) ? entry : {}
  const headers = Object.entries(isFields(fields.extraHeaders) ? fields.extraHeaders : {})
    .filter((header): header is [string, string | number | boolean] => ['string', 'number', 'boolean'].includes(typeof header[1]))
  return {
    service: text(fields.service)?.trim(),
    providerType: (text(fields.providerType) || text(fields.provider))?.trim(),
    baseUrl: text(fields.baseUrl)?.trim(),
    apiKey: text(fields.apiKey),
    extraHeaders: headers.length > 0 ? Object.fromEntries(headers) : undefined,
  }
}

/** Every connection by `provider` and `provider/model`; a model's own fields go over its provider's. */
export type ModelsConnections = ReadonlyMap<string, KeyConnection>

export function readConnections(yaml: string): ModelsConnections {
  const connections = new Map<string, KeyConnection>()
  for (const [id, entry] of Object.entries(providerFields(yaml))) {
    if (!isFields(entry)) continue
    const provider = connectionFields(entry)
    connections.set(id, provider)
    for (const model of [entry.models, entry.model].flat().filter(isFields)) {
      const own = connectionFields(model)
      connections.set(`${id}/${text(model.id)?.trim()}`, {
        ...provider,
        ...(own.baseUrl ? { service: undefined, baseUrl: own.baseUrl } : {}),
        apiKey: own.apiKey ?? provider.apiKey,
        extraHeaders: { ...provider.extraHeaders, ...own.extraHeaders },
      })
    }
  }
  return connections
}
