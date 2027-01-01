import { API_BASE_PATH } from './config'
import { t, type PlainMessageKey } from './i18n/core'
import type { KnownServiceRow } from './setupModels'

/**
 * Why a check of a provider connection failed: what to say in the interface language, and the
 * server's and the provider's own words for Details.
 */
export type ProviderFailure = {
  reason: string | null
  code: string | null
  message: string
  detail: string
}

const REASONS: Readonly<Record<string, PlainMessageKey>> = {
  'key-missing': 'setup.failure.keyMissing',
  'access-denied': 'setup.failure.accessDenied',
  'model-not-found': 'setup.failure.modelNotFound',
  timeout: 'setup.failure.timeout',
  unreachable: 'setup.failure.unreachable',
  'invalid-response': 'setup.failure.invalidResponse',
  'secret-missing': 'setup.failure.secretMissing',
}

/** What to check about a refused key: its site, that it is this service's, or a written address. */
function keyRejectedMessage(serviceId: unknown, services: readonly KnownServiceRow[]): string {
  if (typeof serviceId !== 'string') return t('setup.failure.keyRejectedAddress')
  const service = services.find((row) => row.id === serviceId)
  return t(service?.region ? 'setup.failure.keyRejectedSite' : 'setup.failure.keyRejectedService')
}

/** `serviceId` is the built-in service that was asked, absent for a written address. */
export function providerFailure(data: unknown, status: number, serviceId?: unknown, services: readonly KnownServiceRow[] = []): ProviderFailure {
  const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const text = (key: string) => (typeof body[key] === 'string' ? (body[key] as string).trim() : '')
  const reason = text('reason') || null
  return {
    reason,
    code: text('code') || null,
    message:
      reason === 'key-rejected'
        ? keyRejectedMessage(serviceId, services)
        : reason && Object.hasOwn(REASONS, reason)
        ? t(REASONS[reason])
        : reason === 'http' && typeof body.status === 'number'
          ? t('setup.failure.http', { status: body.status })
          : t('setup.failure.unknown', { status }),
    detail: [text('error'), text('detail')].filter(Boolean).join('\n'),
  }
}

/** The service said no to the key itself. Anything else leaves the key unproven, not wrong. */
export const keyRefused = (failure: ProviderFailure) => failure.reason === 'key-rejected' || failure.reason === 'key-missing'

export type ProviderCheck = { ok: true; data: Record<string, unknown> } | { ok: false; failure: ProviderFailure }

/**
 * Asks Main to reach a provider: `list` reads its model list, which is free and also proves the key;
 * `test` sends one short model request. An aborted request rejects like `fetch`.
 */
export async function checkProvider(
  kind: 'list' | 'test',
  payload: Record<string, unknown>,
  services: readonly KnownServiceRow[],
  signal?: AbortSignal
): Promise<ProviderCheck> {
  let response: Response
  try {
    response = await fetch(`${API_BASE_PATH}/setup/models/${kind}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      ok: false,
      failure: { reason: 'offline', code: null, message: t('setup.failure.offline'), detail: error instanceof Error ? error.message : String(error) },
    }
  }
  const data = await response.json().catch(() => ({}))
  return response.ok && data?.success !== false ? { ok: true, data } : { ok: false, failure: providerFailure(data, response.status, payload.service, services) }
}
