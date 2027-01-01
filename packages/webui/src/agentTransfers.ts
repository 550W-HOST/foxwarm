// Agent transfers: the client side of the administrator transfer API (`./api/agent-transfers`) for
// exports, its capability, and the frozen-Agent state and Unfreeze shared by the surfaces that list
// Agents. Contract: docs/code-index/units/agent-transfer.md#administrator-http-contract.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'
import { formatCount } from './i18n/format'
import type { PlainMessageKey } from './i18n/core'
import { publishAgentNames } from './sessionTitle'

export type TransferCapability = { export: boolean; import: boolean; admissions: boolean }

export type TransferState = 'queued' | 'exporting' | 'ready' | 'failed' | 'cancelled' | 'expired'
  // Import (agentTransferImport.ts).
  | 'receiving' | 'validating' | 'preview' | 'confirmed' | 'applying' | 'complete'

export type TransferDetail = { kind: string; name: string; targetSessionId?: string | null }

/** What a file contains and leaves out; the fields an export's report uses. */
export type TransferReport = {
  inventory: Array<{ kind: string; count: number; jsonBytes: number; payloadBytes: number }>
  excludedStores: string[]
  totals: Record<string, number>
  details: TransferDetail[]
  detailCount: number
  sourceAgent: string
  // Import preview and receipt (agentTransferImport.ts).
  conflicts?: Array<{ code: string; name?: string | null; error: string }>
  conflictCount?: number
  /** The package Agent's display name; absent when it has none. */
  sourceDisplayName?: string | null
  importAs?: string | null
  requiresName?: boolean
  renamed?: boolean
  review?: { memory: string[]; skills: string[]; memoryCount: number; skillCount: number; localRules: number } | null
}

export type TransferJob = {
  id: string
  operation: 'export' | 'import'
  attempt: number
  agent?: string | null
  mode?: 'migrate' | 'backup' | null
  state: TransferState
  createdAt: number
  updatedAt: number
  expiresAt?: number | null
  progress: { phase: string; bytes: number; totalBytes?: number | null; records: number }
  retryable: boolean
  cancellable: boolean
  cleanupPending: boolean
  error?: { code: string; error: string; sessionIds?: string[] | null } | null
  bytes?: number | null
  sha256?: string | null
  report?: TransferReport | null
  // Import (agentTransferImport.ts).
  importAs?: string | null
  partSha256?: string[] | null
  missingParts?: number[] | null
  planRevision?: string | null
}

export type TransferList = { jobs: TransferJob[]; nextOffset: number | null; occupiedJobId: string | null }

/** States in which the server is still working on the job, so its page polls it. */
const WORKING: ReadonlySet<TransferState> = new Set(['queued', 'exporting', 'receiving', 'validating', 'confirmed', 'applying'])
export const isWorking = (job: TransferJob) => WORKING.has(job.state) || job.cleanupPending

/** Setup's `capabilities.agentTransfers`; null when absent, which hides every transfer control. */
export function parseTransferCapability(capabilities: unknown): TransferCapability | null {
  const value = capabilities && typeof capabilities === 'object' ? (capabilities as Record<string, unknown>).agentTransfers : null
  if (!value || typeof value !== 'object') return null
  const entry = value as Record<string, unknown>
  return { export: entry.export === true, import: entry.import === true, admissions: entry.admissions === true }
}

/** Asks the page's Agent lists to read again: after an action or job change that can freeze or unfreeze an Agent or add one, and before one is chosen. */
export const AGENTS_CHANGED_EVENT = 'foxwarm:agents-changed'
export const notifyAgentsChanged = () => window.dispatchEvent(new Event(AGENTS_CHANGED_EVENT))

/** Has the Agents read again, once, when a Session of one that isn't listed shows up: another Agent or window created it. */
export function useAgentsOfSessions(sessions: ReadonlyArray<{ agent?: string }>, agents: ReadonlyArray<{ id: string }>) {
  const asked = useRef(new Set<string>())
  useEffect(() => {
    if (!agents.length) return
    const listed = new Set(agents.map(agent => agent.id))
    for (const id of listed) asked.current.delete(id)
    const added = sessions.flatMap(session => session.agent && !listed.has(session.agent) && !asked.current.has(session.agent) ? [session.agent] : [])
    if (!added.length) return
    for (const id of added) asked.current.add(id)
    notifyAgentsChanged()
  }, [sessions, agents])
}

// The Agents frozen for transfer, as last read by the page's Agent list (App, Simple mode, the
// embedded WebUI), for surfaces that only know a Session ID, such as the chat composer.
let frozenAgents: ReadonlySet<string> = new Set()
const frozenListeners = new Set<() => void>()

/** Records the frozen Agents from a `GET ./api/agents` list. */
export function publishFrozenAgents(agents: ReadonlyArray<{ id?: unknown; frozenForTransfer?: unknown }>) {
  const next = new Set(agents.filter(agent => agent.frozenForTransfer === true && typeof agent.id === 'string').map(agent => agent.id as string))
  if (next.size === frozenAgents.size && [...next].every(agent => frozenAgents.has(agent))) return
  frozenAgents = next
  for (const listener of [...frozenListeners]) listener()
}

/** Whether `agent` is frozen for transfer; false for no Agent. */
export function useAgentFrozen(agent: string | null | undefined): boolean {
  return useSyncExternalStore(listener => { frozenListeners.add(listener); return () => { frozenListeners.delete(listener) } }, () => !!agent && frozenAgents.has(agent))
}

/**
 * While `active`, asks the page's Agent lists to read again every 30 seconds: a Backup export
 * unfreezes by itself, and another administrator can unfreeze from elsewhere.
 */
export function useFrozenRecheck(active: boolean) {
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(notifyAgentsChanged, 30_000)
    return () => window.clearInterval(timer)
  }, [active])
}

/**
 * The frozen state, and the Agents' names for Session titles, for an administrator page without the main Agent list (a popup window, the
 * embedded chat): reads `GET ./api/agents` now, whenever Agent lists are asked to read again (an
 * Unfreeze, a refused send, the 30-second recheck) and when the window regains focus, since
 * another document (the embedded sidebar) can unfreeze. Scoped identities never mount it.
 */
export function useFrozenAgentsSource(active: boolean) {
  useEffect(() => {
    if (!active) return
    let controller: AbortController | null = null
    const read = () => {
      controller?.abort()
      const current = controller = new AbortController()
      void fetch(`${API_BASE_PATH}/agents`, { signal: current.signal })
        .then(response => response.ok ? response.json() : null)
        .then(data => { if (Array.isArray(data?.agents)) { publishFrozenAgents(data.agents); publishAgentNames(data.agents) } }, () => {})
    }
    read()
    window.addEventListener(AGENTS_CHANGED_EVENT, read)
    window.addEventListener('focus', read)
    return () => {
      controller?.abort()
      window.removeEventListener(AGENTS_CHANGED_EVENT, read)
      window.removeEventListener('focus', read)
    }
  }, [active])
}

/** The Agent of a Session ID: its prefix, or `main` for an ID without one. */
export const sessionAgent = (sessionId: string) => sessionId.includes('/') ? sessionId.slice(0, sessionId.indexOf('/')) : 'main'

export class TransferError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly serverText?: string,
    readonly sessionIds: string[] = [],
    readonly retryAfterMs?: number,
  ) {
    super(code || serverText || String(status))
  }
  /** Network failures, gateway errors and rate limits: the same request can be sent again later. */
  get transient() {
    return this.status === 0 || this.status === 502 || this.status === 503 && this.code !== 'admissions_closed' || this.status === 504 || this.status === 429
  }
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get('Retry-After')
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

export const TRANSFERS = `${API_BASE_PATH}/agent-transfers`
export const jobPath = (id: string) => `${TRANSFERS}/${encodeURIComponent(id)}`

export async function call<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init })
  } catch (error) {
    if (init?.signal?.aborted) throw error
    throw new TransferError(0)
  }
  const text = await response.text().catch(() => '')
  let body: unknown = null
  try { body = text ? JSON.parse(text) : null } catch { body = null }
  if (!response.ok) {
    const failure = body && typeof body === 'object' ? body as Record<string, unknown> : {}
    throw new TransferError(
      response.status,
      typeof failure.code === 'string' ? failure.code : undefined,
      typeof failure.error === 'string' ? failure.error : undefined,
      Array.isArray(failure.sessionIds) ? failure.sessionIds.filter((id): id is string => typeof id === 'string') : [],
      retryAfter(response),
    )
  }
  return body as T
}

export const json = (method: string, body?: unknown): RequestInit => body === undefined
  ? { method }
  : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }

export const transfersApi = {
  list: (offset = 0, limit = 20) => call<TransferList>(`${TRANSFERS}?offset=${offset}&limit=${limit}`),
  get: (id: string) => call<TransferJob>(jobPath(id)),
  createExport: (body: { requestId: string; agent: string; mode: 'migrate' | 'backup' }) =>
    call<TransferJob>(TRANSFERS, json('POST', { ...body, operation: 'export' })),
  report: (id: string, offset: number, limit = 100) =>
    call<{ items: TransferDetail[]; nextOffset: number | null; total: number }>(`${jobPath(id)}/report?offset=${offset}&limit=${limit}`),
  remove: (id: string) => call<TransferJob>(jobPath(id), { method: 'DELETE' }),
  retry: (id: string, attempt: number) => call<TransferJob>(`${jobPath(id)}/retry`, json('POST', { attempt })),
  unfreeze: (agent: string) => call<{ agent: string; frozenForTransfer: false }>(`${API_BASE_PATH}/agents/${encodeURIComponent(agent)}/unfreeze`, { method: 'POST' }),
}

/** The ordinary authenticated link the browser downloads to disk; the job ID alone grants nothing. */
export const contentUrl = (id: string) => `${jobPath(id)}/content`

/** A UUID for `requestId`. `crypto.randomUUID` needs a secure context; plain-HTTP installations lack it. */
export function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Backoff for a transient failure: the server's Retry-After, else 1, 2, 4… seconds up to 30. */
export const retryDelay = (attempt: number, error?: TransferError) =>
  error?.retryAfterMs !== undefined ? Math.min(error.retryAfterMs, 120_000) : Math.min(30_000, 1000 * 2 ** attempt)

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return }
  const timer = window.setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { window.clearTimeout(timer); reject(signal.reason) }, { once: true })
})

/**
 * Sends an idempotent request again after transient failures (the same `requestId` recovers the
 * same logical request). `onWait` reports the pause before each new attempt; null when it resumes.
 */
export async function withRetry<T>(send: () => Promise<T>, options: { signal?: AbortSignal; attempts?: number; onWait?: (until: number | null) => void } = {}): Promise<T> {
  const attempts = options.attempts ?? 6
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await send()
      if (attempt > 0) options.onWait?.(null)
      return result
    } catch (error) {
      if (!(error instanceof TransferError) || !error.transient || attempt + 1 >= attempts) throw error
      const delay = retryDelay(attempt, error)
      options.onWait?.(Date.now() + delay)
      await sleep(delay, options.signal)
    }
  }
}

// The backend's codes as product copy. Codes without an entry show the server's text.
const ERRORS: Record<string, PlainMessageKey> = {
  invalid_request: 'agentTransfers.error.invalidRequest',
  not_found: 'agentTransfers.error.notFound',
  job_occupied: 'agentTransfers.error.occupied',
  request_conflict: 'agentTransfers.error.requestConflict',
  invalid_state: 'agentTransfers.error.invalidState',
  agent_frozen: 'agentTransfers.error.agentFrozen',
  busy: 'agentTransfers.error.busy',
  expired: 'agentTransfers.error.expired',
  too_large: 'agentTransfers.error.exportTooLarge',
  unsupported_agent: 'agentTransfers.error.unsupportedAgent',
  invalid_package: 'agentTransfers.error.unsupportedAgent',
  capacity: 'agentTransfers.error.capacity',
  admissions_closed: 'agentTransfers.error.admissionsClosed',
  unavailable: 'agentTransfers.error.unavailable',
  source_changed: 'agentTransfers.error.sourceChanged',
  interrupted: 'agentTransfers.error.interrupted',
  timeout: 'agentTransfers.error.timeout',
  verification_failed: 'agentTransfers.error.verificationFailed',
  internal_error: 'agentTransfers.error.internal',
}

/** Codes whose server text names something the copy can't (the limit, the unsupported feature). */
const SHOW_SERVER_TEXT = new Set(['too_large', 'unsupported_agent', 'invalid_package'])

/** A failure as one or two lines of copy: the product message, and the server's own text where it adds detail. */
export function describeFailure(failure: { code?: string; status?: number; serverText?: string }): { message: string; detail?: string } {
  const key = failure.code ? ERRORS[failure.code] : undefined
  if (key) return { message: t(key), detail: failure.code && SHOW_SERVER_TEXT.has(failure.code) && failure.serverText ? failure.serverText : undefined }
  if (failure.status === 0) return { message: t('common.unreachable') }
  if (failure.status === 401) return { message: t('agentTransfers.error.signIn') }
  if (failure.status === 403) return { message: t('agentTransfers.forbidden') }
  if (failure.status === 429) return { message: t('agentTransfers.error.capacity') }
  if (failure.serverText) return { message: failure.serverText }
  return { message: failure.status ? t('common.requestFailed', { status: failure.status }) : t('common.unknownError') }
}

export const describeError = (error: unknown) => error instanceof TransferError
  ? describeFailure(error)
  : { message: error instanceof Error && error.message ? error.message : t('common.unknownError') }

/** Bytes in decimal-free binary units, as file managers show sizes. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return t('agentTransfers.size.bytes', { size: formatCount(bytes) })
  if (bytes < 1024 * 1024) return t('agentTransfers.size.kb', { size: formatCount(bytes / 1024, { maximumFractionDigits: 0 }) })
  if (bytes < 1024 ** 3) return t('agentTransfers.size.mb', { size: formatCount(bytes / 1024 / 1024, { maximumFractionDigits: 1 }) })
  return t('agentTransfers.size.gb', { size: formatCount(bytes / 1024 ** 3, { maximumFractionDigits: 2 }) })
}

/**
 * Unfreezing an Agent from any surface that lists it: asks first, then refreshes every Agent list.
 * Returns whether the Agent was unfrozen.
 */
export function useUnfreezeAgent() {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<{ agent: string; message: string } | null>(null)
  const unfreeze = useCallback(async (agent: string, label = agent): Promise<boolean> => {
    if (!window.confirm(t('agentTransfers.unfreezeConfirm', { agent: label }))) return false
    setBusy(agent)
    setError(null)
    try {
      await transfersApi.unfreeze(agent)
      notifyAgentsChanged()
      return true
    } catch (failure) {
      setError({ agent, message: describeError(failure).message })
      return false
    } finally {
      setBusy(null)
    }
  }, [])
  const clearError = useCallback(() => setError(null), [])
  return { busy, error, unfreeze, clearError }
}
