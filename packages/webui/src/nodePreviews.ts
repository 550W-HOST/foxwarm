// Node HTTP previews: API calls, the preview-enter route contract and grant URL acceptance.
// A preview is served only from its own host; this client never proxies preview content.
import { t, type PlainMessageKey } from './i18n'
import { API_BASE_PATH } from './config'
import type { WebUiNodeTarget } from './nodeTargets'
import { isLocalPreviewPath, isValidPort, type LocalPage } from './localPages'

export type NodePort = { port: number; family: 'ipv4' | 'ipv6'; processName?: string }
export type NodePreview = { id: string; node: string; port: number; url: string }
export type NodePorts = { ports: NodePort[]; previews: NodePreview[]; discoverySupported: boolean }
/** From the Node directory: whether previews are configured and whether this runtime has master. */
export type NodePreviewSupport = { enabled: boolean; master: boolean }

/** Last path segment of the tenant-origin route that bounces a preview host's visitor through sign-in. */
export const PREVIEW_ENTER_SEGMENT = 'preview-enter'
/** Path of a preview host's grant consumer. */
export const PREVIEW_GRANT_PATH = '/__foxwarm/preview/enter'

export class PreviewRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message) }
}

export function isPreviewEnterPath(pathname: string): boolean {
  return pathname.endsWith(`/${PREVIEW_ENTER_SEGMENT}`)
}

export function parseNodePreviewSupport(payload: unknown): NodePreviewSupport {
  const record = payload && typeof payload === 'object' ? payload as { previews?: unknown; nodes?: unknown } : {}
  const nodes = Array.isArray(record.nodes) ? record.nodes : []
  return {
    enabled: record.previews === true,
    master: nodes.some(node => !!node && typeof node === 'object' && (node as { id?: unknown }).id === 'master'),
  }
}

/** Master previews reach its loopback directly; every other Node must advertise `port-tunnel`. */
export function canPreviewNode(node: WebUiNodeTarget, support: NodePreviewSupport): boolean {
  if (!support.enabled || node.unavailable || !node.online || node.protocolStatus === 'upgrade-required') return false
  return node.id === 'master' ? support.master : Number(node.services['port-tunnel'] || 0) >= 1
}



// Listeners that aren't web pages, by well-known port or process.
const OTHER_PORTS = new Set([21, 22, 25, 53, 88, 110, 111, 135, 139, 143, 389, 445, 465, 587, 631, 636, 993, 995, 1433, 1521, 2049, 2375, 2376, 2379, 2380, 3306, 3389, 5353, 5355, 5432, 5672, 5900, 6379, 6432, 9092, 11211, 27017])
const OTHER_PROCESSES = /^(?:sshd|systemd|rpc|cupsd|postgres|pgbouncer|mysqld|mariadbd|redis|valkey|mongod|memcached|dockerd|containerd|chronyd|avahi|smbd|nmbd|dnsmasq|dnscrypt|unbound|named|exim|master$)/

/** Splits listening ports into likely web pages, those already previewed first, and the others. */
export function groupNodePorts({ ports, previews, discoverySupported }: NodePorts, shown: number): { pages: NodePort[]; others: NodePort[] } {
  const previewed = new Set(previews.map(preview => preview.port))
  // Without a port list, the ports previewed before are what is known.
  const all: NodePort[] = discoverySupported ? ports : previews.map(preview => ({ port: preview.port, family: 'ipv4' }))
  const likely = all.filter(item => previewed.has(item.port) || !OTHER_PORTS.has(item.port) && !OTHER_PROCESSES.test(item.processName ?? ''))
  const pages = [...likely.filter(item => previewed.has(item.port)), ...likely.filter(item => !previewed.has(item.port))].slice(0, shown)
  return { pages, others: all.filter(item => !pages.includes(item)) }
}

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

export type PreviewEnterTarget = { host: string; path: string }

/** Parses `?host=<preview host>&path=<local path>`; null when either is unusable. */
export function parsePreviewEnterQuery(search: string): PreviewEnterTarget | null {
  const query = new URLSearchParams(search)
  const host = (query.get('host') || '').toLowerCase()
  const path = query.get('path') ?? '/'
  if (query.getAll('host').length !== 1 || query.getAll('path').length > 1) return null
  if (!HOSTNAME_RE.test(host) || !isLocalPreviewPath(path)) return null
  return { host, path }
}

/**
 * The only navigation target accepted from a grant: the grant consumer on the preview's own
 * origin. `host`, when given, is the hostname the visitor asked for.
 */
export function acceptedGrantUrl(grantUrl: unknown, previewUrl: unknown, host?: string): string | null {
  if (typeof grantUrl !== 'string' || typeof previewUrl !== 'string') return null
  try {
    const grant = new URL(grantUrl)
    const preview = new URL(previewUrl)
    if (grant.protocol !== 'https:' && grant.protocol !== 'http:') return null
    if (grant.origin !== preview.origin || grant.username || grant.password) return null
    if (host !== undefined && grant.hostname.toLowerCase() !== host.toLowerCase()) return null
    if (grant.pathname !== PREVIEW_GRANT_PATH || !grant.searchParams.get('grant')) return null
    return grant.href
  } catch { return null }
}

async function previewRequest<T>(path: string, init: RequestInit & { json?: object } = {}): Promise<T> {
  const { json, ...rest } = init
  const response = await fetch(`${API_BASE_PATH}${path}`, {
    cache: 'no-store',
    ...rest,
    ...(json ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) } : {}),
  })
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    throw new PreviewRequestError(
      typeof payload.error === 'string' && payload.error ? payload.error : t('previews.requestFailed'),
      response.status,
      typeof payload.code === 'string' ? payload.code : undefined,
    )
  }
  return payload as T
}

function parsePreview(value: unknown): NodePreview | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Record<string, unknown>
  if (typeof item.id !== 'string' || typeof item.node !== 'string' || typeof item.url !== 'string' || !isValidPort(Number(item.port))) return null
  return { id: item.id, node: item.node, port: Number(item.port), url: item.url }
}

export async function fetchNodePorts(nodeId: string, signal?: AbortSignal): Promise<NodePorts> {
  const payload = await previewRequest<Record<string, unknown>>(`/nodes/${encodeURIComponent(nodeId)}/ports`, { signal })
  const ports = (Array.isArray(payload.ports) ? payload.ports : []).flatMap(value => {
    if (!value || typeof value !== 'object') return []
    const item = value as Record<string, unknown>
    if (!isValidPort(Number(item.port))) return []
    return [{
      port: Number(item.port),
      family: item.family === 'ipv6' ? 'ipv6' as const : 'ipv4' as const,
      // Node.js names its process after its main thread.
      ...(typeof item.processName === 'string' && item.processName ? { processName: item.processName === 'MainThread' ? 'node' : item.processName } : {}),
    }]
  })
  // A port listening on both families is one entry.
  const unique = new Map<number, NodePort>()
  for (const port of ports.sort((a, b) => a.port - b.port || a.family.localeCompare(b.family))) {
    const existing = unique.get(port.port)
    if (!existing) unique.set(port.port, port)
    else if (!existing.processName && port.processName) unique.set(port.port, { ...existing, processName: port.processName })
  }
  const previews = (Array.isArray(payload.previews) ? payload.previews : []).map(parsePreview).filter((item): item is NodePreview => !!item)
  return { ports: [...unique.values()], previews: previews.sort((a, b) => a.port - b.port), discoverySupported: payload.discoverySupported === true }
}

export async function createNodePreview(nodeId: string, port: number, signal?: AbortSignal): Promise<NodePreview> {
  const preview = parsePreview(await previewRequest('/previews', { method: 'POST', json: { node: nodeId, port }, signal }))
  if (!preview) throw new PreviewRequestError(t('previews.requestFailed'), 500)
  return preview
}

export async function deleteNodePreview(id: string, signal?: AbortSignal): Promise<void> {
  await previewRequest(`/previews/${encodeURIComponent(id)}`, { method: 'DELETE', signal })
}

type GrantResponse = { url?: unknown; preview?: unknown }

/** Grant for a preview of the port list; resolves to the accepted navigation URL. */
export async function grantNodePreview(preview: NodePreview, path = '/', signal?: AbortSignal): Promise<string> {
  const result = await previewRequest<GrantResponse>(`/previews/${encodeURIComponent(preview.id)}/grant`, { method: 'POST', json: { path }, signal })
  const url = acceptedGrantUrl(result.url, preview.url)
  if (!url) throw new PreviewRequestError(t('previews.requestFailed'), 502)
  return url
}

/** Grant for the preview-enter route; the server refuses a host that isn't one of its previews. */
export async function grantPreviewEnter(target: PreviewEnterTarget, signal?: AbortSignal): Promise<string | null> {
  const result = await previewRequest<GrantResponse>('/previews/grant', { method: 'POST', json: target, signal })
  const preview = parsePreview(result.preview)
  return preview ? acceptedGrantUrl(result.url, preview.url, target.host) : null
}

/**
 * Opens the window for a preview synchronously inside a click handler, so popup blockers accept
 * it, and cuts its opener before any preview content loads. Null when the browser blocked it.
 */
export function openPendingPreviewWindow(): Window | null {
  const opened = window.open('', '_blank')
  if (!opened) return null
  try {
    opened.opener = null
    opened.document.title = t('previews.opening')
  } catch { /* The window stays usable for navigation. */ }
  return opened
}

/** Creates or reuses the preview of `port`, then sends `target` to its grant URL for `page`. */
export async function openNodePreview(target: Window, nodeId: string, port: number, existing?: NodePreview, page?: Pick<LocalPage, 'path' | 'hash'>): Promise<NodePreview> {
  try {
    const preview = existing ?? await createNodePreview(nodeId, port)
    // The preview host's redirect keeps the grant URL's fragment.
    const url = await grantNodePreview(preview, page?.path) + (page?.hash ?? '')
    if (target.closed) return preview
    target.location.replace(url)
    return preview
  } catch (error) {
    try { target.close() } catch { /* Already closed. */ }
    throw error
  }
}

/** Visible message for a failed preview request. */
export function previewErrorKey(error: unknown, fallback: PlainMessageKey): PlainMessageKey {
  if (error instanceof PreviewRequestError) {
    if (error.status === 429 || error.code === 'limit') return 'previews.limit'
    if (error.code === 'NodeUnavailable') return 'previews.nodeUnavailable'
    if (error.status === 404) return 'previews.unavailable'
    if (error.status === 403) return 'previews.forbidden'
  }
  return fallback
}
