// Memory and skill proposals: the administrator WebUI's client for the Proposals routes. Lists
// and review status reload on the shared realtime connection's `proposals-changed` notice; the
// notice carries no data.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { makeApiUrl } from './config'
import { t } from './i18n'
import { webUiRealtime } from './realtime'
import type { Message } from './components/chatShared'

export type ProposalStatus = 'open' | 'accepted' | 'rejected' | 'stale'
export type ProposalKind = 'memory' | 'skill' | 'note'
export type ProposalEdit = { oldText: string; newText: string }
/** A note names a project `file` (relative to `root`) or a Foxwarm `component`; older notes only `about`. */
export type ProposalTarget = { agent: string; file?: string; skill?: string; path?: string; about?: string; component?: string; root?: string; node?: string }

export type Proposal = {
  id: string
  status: ProposalStatus
  source: 'review' | 'facts' | 'direct' | string
  sourceAgent: string
  sourceSessionId?: string | null
  runId?: string | null
  kind: ProposalKind
  target: ProposalTarget
  targetAgent: string
  targetLabel: string
  rule: string
  reason: string
  edits: ProposalEdit[]
  content?: string | null
  details?: string | null
  confidence?: string | null
  basis?: 'repeated' | 'stated' | 'wrong' | string | null
  /** The user's words, or for `wrong` the sentence that is wrong. */
  quote?: string | null
  evidence: string[]
  createdAt: number
  updatedAt: number
  decidedAt?: number | null
  decidedBy?: string | null
  decisionNote?: string | null
  handoff?: { sessionId?: string; taskId?: string } | null
  occurrences?: { at?: number; sessionId?: string | null; evidence?: string[] }[]
  appliedEdits?: ProposalEdit[]
  appliedContent?: string
  edited: boolean
  creates: boolean
}

export type ProposalAgent = {
  name: string
  review: boolean
  facts: 'weekly' | 'off'
  factsRunning: boolean
  open?: number
}

export type ProposalList = { proposals: Proposal[]; openCount: number; agents: ProposalAgent[] }

/** Installation-wide: the open count and the Sessions with a running review. */
export type ProposalSummary = { openCount: number; reviewing: string[] }

export type PreviewState = 'applies' | 'rebase' | 'stale' | 'note' | 'decided'
export type PreviewEdit = ProposalEdit & { before?: string; after?: string }

export type EvidenceRow = {
  locator: string
  sessionId?: string | null
  occurrence?: boolean
  seq?: number | null
  blockId?: number
  facts?: { sessionId: string; blockId: number; seq?: number | null; kind: string; text: string }[]
}

export type ProposalDetail = {
  proposal: Proposal
  reaches: string[] | null
  evidence: EvidenceRow[]
  preview: { state: PreviewState; message?: string | null; edits: PreviewEdit[]; content?: string | null }
}

export type ReviewOutcome = {
  reason: string
  reviewed?: number
  pending?: number
  matched: number
  diagnostic?: string
}

export type ReviewRun = {
  id: string
  kind: 'review' | 'facts'
  agent: string
  sessionId?: string | null
  startedAt: number
  finishedAt?: number | null
  status: 'running' | 'done' | 'partial' | 'failed' | 'cancelled' | string
  detail?: string | null
  outcome?: ReviewOutcome | null
  proposals: number
  proposalIds?: string[]
}

export type ProcessBatch = { requests: number; startedAt: number; updatedAt: number }

/** One run with how it went: `not-kept` when its requests are gone, `none` when it had nothing to send. */
export type ReviewRunDetail = ReviewRun & {
  produced: Proposal[]
  process: { state: 'recorded' | 'not-kept' | 'none'; requests?: number; cost?: number | null; models?: string[]; batches?: ProcessBatch[] }
}

export type ProcessPart = { id: string; characters: number; count?: number }

/** The model's answer as it wrote it: nothing here is validated. */
export type ProcessAnswer = {
  proposals?: unknown
  covered?: unknown
  dropped?: unknown
  none?: unknown
}

export type ProcessEntry =
  | { type: 'message'; message: Message; clipped?: number }
  | { type: 'answer'; at: number; text: string; answer?: ProcessAnswer | null; facts: Record<string, string> }
  | { type: 'failure'; at: number; cancelled: boolean; model: string; message?: string | null }
  | { type: 'missing'; at: number }

/** A page of one batch; `history` and `parts` come with the first page. */
export type ProcessPage = {
  unreadable?: boolean
  entries: ProcessEntry[]
  next: number
  more: boolean
  running: boolean
  history?: number
  parts?: ProcessPart[]
}

export type AgentReview = ProposalAgent & { family: string[]; runs: ReviewRun[] }

export type ReviewStatus = {
  sessionId: string
  agent: string
  review: boolean
  running: boolean
  reviewedThrough?: number | null
  runs: ReviewRun[]
  range?: string
  cancelled?: boolean
}

export type AcceptOutcome = 'applied' | 'handed-off' | 'needs-rebase' | 'stale'

/** A route failure with the server's code, so callers can offer the matching action. */
export class ProposalRouteError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message)
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(makeApiUrl(path), init)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const message = data.code === 'PROPOSAL_FILE_CHANGED' ? t('proposals.error.fileChanged')
      : data.code === 'AGENT_STORE_LIMIT' ? t('proposals.error.storageLimit')
      : data.error || `HTTP ${response.status}`
    throw new ProposalRouteError(message, data.code || '', response.status)
  }
  return data as T
}

const send = <T>(path: string, method: string, body?: unknown) =>
  request<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })

export const proposalsApi = {
  summary: (signal?: AbortSignal) => request<ProposalSummary>('/proposals/summary', { signal }),
  list: (status: string, signal?: AbortSignal) =>
    request<ProposalList>(`/proposals?status=${encodeURIComponent(status)}`, { signal }),
  detail: (id: string, signal?: AbortSignal) =>
    request<ProposalDetail>(`/proposals/${encodeURIComponent(id)}`, { signal }),
  accept: (id: string, body: { rebase?: boolean; sessionId?: string | null; note?: string; edits?: ProposalEdit[]; content?: string }) =>
    send<{ outcome: AcceptOutcome; message: string; proposal: Proposal }>(`/proposals/${encodeURIComponent(id)}/accept`, 'POST', body),
  reject: (id: string, note?: string) =>
    send<{ proposal: Proposal }>(`/proposals/${encodeURIComponent(id)}/reject`, 'POST', { note }),
  agent: (agent: string, signal?: AbortSignal) =>
    request<AgentReview>(`/proposals/agents/${encodeURIComponent(agent)}`, { signal }),
  runs: (query: { agent: string; kind: ReviewRun['kind']; before?: number }, signal?: AbortSignal) =>
    request<{ runs: ReviewRun[]; more: boolean }>(`/proposals/runs?agent=${encodeURIComponent(query.agent)}&kind=${query.kind}${query.before ? `&before=${query.before}` : ''}`, { signal }),
  run: (id: string, signal?: AbortSignal) =>
    request<ReviewRunDetail>(`/proposals/runs/${encodeURIComponent(id)}`, { signal }),
  runBatch: (id: string, batch: number, after: number, signal?: AbortSignal) =>
    request<ProcessPage>(`/proposals/runs/${encodeURIComponent(id)}/batches/${batch}?after=${after}`, { signal }),
  runText: (id: string, batch: number, part: string, offset: number, signal?: AbortSignal) =>
    request<{ text: string; next: number | null }>(`/proposals/runs/${encodeURIComponent(id)}/batches/${batch}/text?part=${encodeURIComponent(part)}&offset=${offset}`, { signal }),
  settings: (agent: string, body: { review?: boolean; facts?: 'weekly' | 'off' }) =>
    send<ProposalAgent>(`/proposals/agents/${encodeURIComponent(agent)}/settings`, 'PUT', body),
  runFacts: (agent: string) =>
    send<{ started: boolean }>(`/proposals/agents/${encodeURIComponent(agent)}/facts`, 'POST'),
  cancelFacts: (agent: string) =>
    send<{ cancelled: boolean }>(`/proposals/agents/${encodeURIComponent(agent)}/facts/cancel`, 'POST'),
  review: (sessionId: string, signal?: AbortSignal) =>
    request<ReviewStatus>(`/sessions/${encodeURIComponent(sessionId)}/review`, { signal }),
  startReview: (sessionId: string, range?: string) =>
    send<ReviewStatus>(`/sessions/${encodeURIComponent(sessionId)}/review`, 'POST', range ? { range } : {}),
  cancelReview: (sessionId: string) =>
    send<ReviewStatus>(`/sessions/${encodeURIComponent(sessionId)}/review/cancel`, 'POST'),
}

/** Calls `onChange` (debounced) after each `proposals-changed` notice and on reconnect. */
export function useProposalChanges(onChange: () => void) {
  const callback = useRef(onChange)
  callback.current = onChange
  useEffect(() => {
    let pending: number | null = null
    const schedule = () => {
      if (pending === null) pending = window.setTimeout(() => {
        pending = null
        callback.current()
      }, 200)
    }
    const unsubscribe = webUiRealtime.subscribeSessionList([], {
      onOpen: schedule,
      onMessage: message => { if (message.type === 'proposals-changed') schedule() },
    })
    return () => {
      if (pending !== null) window.clearTimeout(pending)
      unsubscribe()
    }
  }, [])
}

/** A read that reloads on proposal changes; the latest request wins. */
export function useProposalRead<T>(read: ((signal: AbortSignal) => Promise<T>) | null) {
  const [value, setValue] = useState<T | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const generation = useRef(0)
  const controller = useRef<AbortController | null>(null)
  const reload = useCallback(() => {
    controller.current?.abort()
    if (!read) { setValue(null); setLoading(false); return }
    const current = ++generation.current
    const abort = controller.current = new AbortController()
    read(abort.signal).then(next => {
      if (current !== generation.current) return
      setValue(next)
      setError('')
    }).catch(cause => {
      if (current !== generation.current || abort.signal.aborted) return
      setError(cause instanceof Error ? cause.message : String(cause))
    }).finally(() => {
      if (current === generation.current) setLoading(false)
    })
  }, [read])
  useEffect(() => {
    setLoading(true)
    reload()
    return () => { controller.current?.abort(); generation.current++ }
  }, [reload])
  useProposalChanges(reload)
  return { value, error, loading, reload, setValue }
}

// One installation-wide summary read serves the navigation count and every Session's review bar,
// so opening a Session adds no request. It loads with its first subscriber and rereads on
// `proposals-changed` and reconnect while anyone subscribes. `request` numbers each read: a review
// bar trusts only reads issued after its own start or cancel returned.
type SummarySnapshot = ProposalSummary & { loaded: boolean; request: number }
let summary: SummarySnapshot = { openCount: 0, reviewing: [], loaded: false, request: 0 }
let summaryRequests = 0
let summaryStop: (() => void) | null = null
const summaryListeners = new Set<() => void>()

/** The summary as the client uses it, whatever the server or a proxy answered. */
export function normalizeProposalSummary(value: unknown): ProposalSummary {
  const raw = value && typeof value === 'object' ? value as Partial<Record<keyof ProposalSummary, unknown>> : {}
  const openCount = typeof raw.openCount === 'number' && Number.isFinite(raw.openCount) && raw.openCount > 0 ? Math.floor(raw.openCount) : 0
  const reviewing = Array.isArray(raw.reviewing) ? raw.reviewing.filter((id): id is string => typeof id === 'string') : []
  return { openCount, reviewing }
}

/** A Session's latest review runs from its review route; anything malformed reads as none. */
export function latestReviewRuns(value: unknown): ReviewRun[] {
  const runs = value && typeof value === 'object' ? (value as { runs?: unknown }).runs : undefined
  return Array.isArray(runs)
    ? runs.filter((run): run is ReviewRun => !!run && typeof run === 'object' && typeof (run as ReviewRun).status === 'string')
      .map(run => ({ ...run, proposalIds: Array.isArray(run.proposalIds) ? run.proposalIds.filter(id => typeof id === 'string') : [] }))
    : []
}

/** Rereads the summary now; returns the number of the read it issued. */
export function refreshProposalSummary(): number {
  const request = ++summaryRequests
  proposalsApi.summary().then(value => {
    if (request <= summary.request) return
    const next = normalizeProposalSummary(value)
    summary = { openCount: next.openCount, reviewing: next.reviewing, loaded: true, request }
    for (const listener of summaryListeners) listener()
  }).catch(() => {})
  return request
}

function subscribeSummary(listener: () => void) {
  summaryListeners.add(listener)
  if (!summaryStop) {
    let pending: number | null = null
    const schedule = () => {
      if (pending === null) pending = window.setTimeout(() => { pending = null; refreshProposalSummary() }, 200)
    }
    const unsubscribe = webUiRealtime.subscribeSessionList([], {
      onOpen: schedule,
      onMessage: message => { if (message.type === 'proposals-changed') schedule() },
    })
    summaryStop = () => { if (pending !== null) window.clearTimeout(pending); unsubscribe() }
    refreshProposalSummary()
  }
  return () => {
    summaryListeners.delete(listener)
    if (!summaryListeners.size && summaryStop) { summaryStop(); summaryStop = null }
  }
}

const noSummary = () => () => {}
const readSummary = () => summary

/** The shared summary; `enabled: false` neither subscribes nor reads. */
export function useProposalSummary(enabled = true): SummarySnapshot {
  return useSyncExternalStore(enabled ? subscribeSummary : noSummary, readSummary)
}

/** The open proposal count for the navigation badge. */
export function useOpenProposalCount(enabled = true) {
  return useProposalSummary(enabled).openCount
}

/** The Session a note goes to by default: its Agent's main Session. */
export const defaultHandoffSession = (proposal: Pick<Proposal, 'target'>) => `${proposal.target.agent}/main`

/** Text of the current file around an edit, before and after the change. */
export function editSides(edit: PreviewEdit) {
  const before = edit.before ?? ''
  const after = edit.after ?? ''
  return { oldText: before + edit.oldText + after, newText: before + edit.newText + after }
}

// A review the administrator asked for from a Session action or a compaction card. The Session's
// review bar starts it and shows its progress and result; the request waits for the bar when the
// Chat is still opening.
type ReviewRequest = { sessionId: string; range?: string }
const pendingReviews = new Map<string, ReviewRequest>()
const reviewListeners = new Set<(request: ReviewRequest) => void>()

export function requestSessionReview(sessionId: string, range?: string) {
  const request = { sessionId, range }
  pendingReviews.set(sessionId, request)
  for (const listener of reviewListeners) listener(request)
}

/** Takes requests for one Session, including one made before the bar mounted. */
export function useSessionReviewRequests(sessionId: string, onRequest: (range?: string) => void) {
  const callback = useRef(onRequest)
  callback.current = onRequest
  useEffect(() => {
    const take = (request: ReviewRequest) => {
      if (request.sessionId !== sessionId || pendingReviews.get(sessionId) !== request) return
      pendingReviews.delete(sessionId)
      callback.current(request.range)
    }
    const waiting = pendingReviews.get(sessionId)
    if (waiting) take(waiting)
    reviewListeners.add(take)
    return () => { reviewListeners.delete(take) }
  }, [sessionId])
}

/** Opens the Proposals view (the App listens): a run's proposals or process, or an Agent's review settings. */
export const OPEN_PROPOSALS_EVENT = 'foxwarm:open-proposals'
export type OpenProposalsDetail = { ids?: string[]; agent?: string; settings?: boolean; proposalId?: string; runId?: string }
export function openProposals(detail: OpenProposalsDetail) {
  window.dispatchEvent(new CustomEvent<OpenProposalsDetail>(OPEN_PROPOSALS_EVENT, { detail }))
}
