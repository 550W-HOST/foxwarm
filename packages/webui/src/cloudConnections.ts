// Cloud connections of a hosted space (hosted-connections.md): the management API and the one way
// to start an authorization, shared by Management and any other place that offers Connect.
import { useCallback, useEffect, useState } from 'react'
import { API_BASE_PATH, CONNECTIONS_API } from './config'
import { rememberConnectionFlow, type ConnectionProvider } from './connectionReturn'
import { hasHostChannel } from './windowFrame'
import { makeFoxwarmPopupUrl, parseFoxwarmPopupTarget } from './popupWebUi'
import type { PlainMessageKey } from './i18n/core'

export interface CloudAccount { id: string; name: string }
export type ReconnectReason = 'expired' | 'insufficient_lifetime' | 'grant_rejected' | 'admin_changed' | 'registration_changed' | 'refresh_unknown'
export interface GitHubInstallation { id: string; accountId: string; login: string; type: 'Organization' | 'User' }
export interface GitHubRepository { id: string; fullName: string }
export interface GitHubChoices { login: string; installUrl: string; installations: GitHubInstallation[] }
interface ConnectionBase {
  id: string
  version: string
  createdBy: string
  accountId: string
  agents: string[]
  status: 'active' | 'paused' | 'reconnect'
  reconnectReason?: ReconnectReason | null
}
export type CloudConnection = ConnectionBase & (
  | { provider: 'cloudflare'; accounts: CloudAccount[]; expiresAt: string; refreshable: boolean }
  | { provider: 'github'; installation: GitHubInstallation; repositories: GitHubRepository[]; login: string }
)
export interface CloudConnections { canConnect: boolean; agents: string[]; connections: CloudConnection[] }
export type ConnectionCandidate = { candidate: string; replaces: string | null } & (
  | { accounts: CloudAccount[]; expiresAt: string; refreshable: boolean }
  | GitHubChoices
)

export const connectionAccountName = (connection: CloudConnection) =>
  connection.provider === 'github' ? connection.installation.login : connection.accounts.find(account => account.id === connection.accountId)?.name ?? connection.accountId

/** Whether the Agent can publish now, and what stands in the way; the same order as `ctl connection list`. */
export function agentConnection({ connections }: CloudConnections, agent: string | null): { state: 'active' | 'none' | 'not_allowed' | 'paused' | 'reconnect'; reconnect: CloudConnection[] } {
  const own = connections.filter(row => agent !== null && row.agents.includes(agent))
  const reconnect = own.filter(row => row.status === 'reconnect')
  const state = own.some(row => row.status === 'active') ? 'active'
    : reconnect.length ? 'reconnect' : own.length ? 'paused' : connections.length ? 'not_allowed' : 'none'
  return { state, reconnect }
}

export class ConnectionError extends Error {
  constructor(readonly code: string | undefined, readonly status: number) { super(code ?? String(status)) }
}

export async function connectionsRequest<T = CloudConnections>(action = '', body?: object, provider: ConnectionProvider = 'cloudflare'): Promise<T> {
  const response = await fetch(`${CONNECTIONS_API}/${provider}` + (action && `/${action}`), body
    ? { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { cache: 'no-store' })
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new ConnectionError(typeof data?.code === 'string' ? data.code : undefined, response.status)
  return data as T
}

export const providers = ['cloudflare', 'github'] as const
export async function serviceConnections() {
  const results = await Promise.allSettled(providers.map(provider => connectionsRequest('', undefined, provider)))
  const enabled: ConnectionProvider[] = []
  const connections: CloudConnection[] = []
  let first: CloudConnections | undefined
  let failed = false
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      first ??= result.value
      enabled.push(providers[index])
      connections.push(...result.value.connections)
    } else if (!(result.reason instanceof ConnectionError && [403, 404].includes(result.reason.status))) failed = true
  })
  if (!first) throw new ConnectionError(undefined, 503)
  return { ...first, connections, enabled, failed }
}

const errors: Record<string, PlainMessageKey> = {
  authorization_denied: 'connections.error.denied',
  invalid_ticket: 'connections.error.expired',
  invalid_candidate: 'connections.error.expired',
  insufficient_scope: 'connections.error.scope',
  no_accounts: 'connections.error.noAccounts',
  admin_required: 'connections.error.admin',
  account_required: 'connections.needsAccount',
  invalid_agent: 'connections.error.agentGone',
  connection_changed: 'connections.error.changed',
  connection_not_found: 'connections.error.gone',
  reconnect_required: 'connections.error.expired',
  rate_limited: 'connections.error.rateLimited',
  cloudflare_unavailable: 'connections.error.cloudflare',
  github_owner_required: 'connections.github.ownerRequired',
  github_installation_changed: 'connections.github.missing',
  github_installation_suspended: 'connections.github.suspended',
  github_permissions_required: 'connections.github.permissions',
  github_repository_unavailable: 'connections.github.repoMissing',
  github_sso_required: 'connections.github.sso',
  github_rate_limited: 'connections.error.rateLimited',
  github_invalid_client: 'connections.github.invalidClient',
  github_unavailable: 'connections.github.unavailable',
}
export const connectionErrorKey = (failure: unknown): PlainMessageKey =>
  failure instanceof ConnectionError && failure.code && errors[failure.code] || 'connections.error.failed'

/** Another administrator edited, replaced or disconnected it since the list was read. */
export const connectionMoved = (failure: unknown) =>
  failure instanceof ConnectionError && (failure.code === 'connection_changed' || failure.code === 'connection_not_found')

/** Agent display names, where the directory has them. */
export async function connectionAgentNames(): Promise<Map<string, string>> {
  try {
    const response = await fetch(`${API_BASE_PATH}/agents`)
    const data = response.ok ? await response.json() : null
    return new Map((Array.isArray(data?.agents) ? data.agents : []).map((agent: { id: string; displayName?: string }) => [agent.id, agent.displayName || agent.id]))
  } catch { return new Map() }
}

const CHANGED_EVENT = 'foxwarm:cloud-connections-changed'
/**
 * The root dialog saved a connection (`saved`) or found that someone else changed or disconnected
 * one, or Management changed one (undefined): places that show connections read them again.
 */
export const announceConnections = (saved?: ConnectionProvider | false) => { window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: saved })) }
export function useConnectionsAnnounced(listener: (saved?: ConnectionProvider | false) => void) {
  useEffect(() => {
    const announced = (event: Event) => listener((event as CustomEvent<ConnectionProvider | false | null>).detail ?? undefined)
    window.addEventListener(CHANGED_EVENT, announced)
    return () => window.removeEventListener(CHANGED_EVENT, announced)
  }, [listener])
}

/** The address that shows Management › Connected services again in this kind of window. */
export const connectionsPlace = () => parseFoxwarmPopupTarget(location.search)
  ? makeFoxwarmPopupUrl(location.href, { kind: 'manage', section: 'connections' }).search
  : `${location.search}#connections`

/**
 * The Desktop apps open other sites in the default browser, which has neither this window's sign-in
 * nor its half of the authorization, so the flow can't return here. Offer the browser instead.
 */
export const connectsInBrowser = () => hasHostChannel()

/** Why an authorization can't start here at all, or null. `data` is null where the server offers no connections. */
export const connectObstacle = (data: CloudConnections | null): PlainMessageKey | null =>
  !data || window.top !== window ? 'management.connections.unavailable'
    : connectsInBrowser() ? 'connections.inBrowser'
      : data.canConnect ? null : 'connections.needsAccount'

export interface ConnectOptions {
  provider?: ConnectionProvider
  /** Where to return: a query and fragment of this app. Defaults to the current address. */
  place?: string
  /** The Agent to preselect afterwards. */
  agent?: string
  /** An existing connection to authorize again. */
  replace?: Pick<CloudConnection, 'id' | 'version'>
  /** Aborting keeps the page here, even once it has begun to leave. */
  signal?: AbortSignal
}

/**
 * Leaves for the provider’s consent page. The return is finished by `ConnectionReturnDialog` at the
 * app root, over whatever place the user started from.
 */
export function useConnectService() {
  const [connecting, setConnecting] = useState(false)
  // Back from consent can restore this page as it was left.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) setConnecting(false) }
    window.addEventListener('pageshow', restored)
    return () => window.removeEventListener('pageshow', restored)
  }, [])
  /** Rejects with a ConnectionError when the authorization can't start. */
  const connect = useCallback(async ({ provider = 'cloudflare', place = location.search + location.hash, agent, replace, signal }: ConnectOptions = {}) => {
    setConnecting(true)
    try {
      const { url } = await connectionsRequest<{ url: string }>('authorize', replace ? { id: replace.id, version: replace.version } : {}, provider)
      if (signal?.aborted) return setConnecting(false)
      rememberConnectionFlow({ place, agent, replace: replace?.id })
      signal?.addEventListener('abort', () => { window.stop(); setConnecting(false) }, { once: true })
      location.assign(url)
    } catch (failure) {
      setConnecting(false)
      throw failure
    }
  }, [])
  return { connect, connecting }
}
