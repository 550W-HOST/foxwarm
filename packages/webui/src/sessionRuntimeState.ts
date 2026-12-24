import { getRuntimeActivityText, getRuntimeStatusView } from './runtimeStatus'
import { t, type PlainMessageKey } from './i18n'
export type SessionRuntimeStateName = 'requesting-model' | 'running-tool' | 'waiting' | 'idle' | 'llm-failed'
export type SessionRuntimeWaitingFor = 'question' | 'all-sessions' | 'any-session' | 'exec' | 'input' | 'fallback'

export interface SessionRuntimeRetryDetails {
  final?: true;
  attempt: number
  maxAttempts: number
  nextAttempt?: number
  retryAt?: number
  /** The pending backoff's transient ID, which Retry now addresses. */
  waitId?: string
  reason?: string
  cause?: string
  host?: string | null
  code?: string
  resetAt?: string
}

export type CompactionTrigger = 'manual' | 'threshold' | 'idle' | 'in-context'
export type CompactionStep = 'preparing' | 'waiting-for-model' | 'waiting-for-revision' | 'checking' | 'rejected' | 'repairing' | 'waiting-for-tools' | 'waiting-to-apply' | 'applying' | 'finishing'

export interface SessionRuntimeCompactionDetails {
  operationId: string
  phase: 'planning' | 'enqueueing' | 'ready' | 'committing' | 'awaiting-tool-response'
  trigger?: CompactionTrigger
  step?: CompactionStep
  round?: number
  background: boolean
  retry?: SessionRuntimeRetryDetails
}

export interface SessionRuntimeState {
  perCallToolActivity?: true
  state: SessionRuntimeStateName
  since?: number
  note?: string
  retry?: SessionRuntimeRetryDetails
  processing?: true
  stopping?: true
  compaction?: SessionRuntimeCompactionDetails
  queueLength: number
  busy: boolean
  /** The latest reasoning heading and tool summary since the latest input; the owner omits it when unknown. */
  activity?: SessionRuntimeActivity
  active?: {
    iteration?: number
    phase?: 'normal-turn' | 'compaction' | 'external-runtime' | 'managed-step' | 'unknown'
    modelKey?: string
    streamId?: string
  }
  tool?: {
  invocationName?: string
    source?: 'builtin' | 'node' | 'mcp'
    server?: string
    action?: string
    target?: string
    id?: string
    name: string
    index?: number
    total?: number
    executionNode?: string
    argsPreview?: string
    /** Set while the call waits for a tool approval decision. */
    approval?: { id: string; status: 'pending' }
    startedAt: number
  }
  waiting?: {
    waitId: string
    waitingFor: SessionRuntimeWaitingFor
    reason?: string
    waitAllSessions?: string[]
    waitAnySessions?: string[]
    satisfiedSessions?: string[]
    pendingSessions?: string[]
    timeoutSeconds?: number
    timeoutAt?: number
    waitExecIds?: string[]
    waitQuestionIds?: string[]
    waitForInput?: true
  }
}

export interface SessionRuntimeActivity {
  reasoning?: string
  tool?: string
  latest: 'reasoning' | 'tool'
}

export interface RuntimeStateSessionLike {
  busy?: boolean
  runtimeState?: SessionRuntimeState
}

/** Inactive outcomes that can accept ordinary input or an eligible Continue. */
export function isRuntimeStateInactiveName(state: string | undefined): boolean {
  return state === 'idle' || state === 'llm-failed'
}

export function isRuntimeStateActive(runtimeState?: SessionRuntimeState | null): boolean {
  return runtimeState?.state === 'requesting-model' || runtimeState?.state === 'running-tool'
}

export function isSessionRuntimeActive(session: RuntimeStateSessionLike): boolean {
  if (session.runtimeState) {
    return isRuntimeStateActive(session.runtimeState)
  }
  return !!session.busy
}

export function getSessionRuntimeStateName(session: RuntimeStateSessionLike): SessionRuntimeStateName {
  if (session.runtimeState?.state) {
    return session.runtimeState.state
  }
  return session.busy ? 'requesting-model' : 'idle'
}

const RUNTIME_STATE_LABELS = {
  'requesting-model': 'system.sessions.state.requestingModel',
  'running-tool': 'system.sessions.state.runningTool',
  waiting: 'system.sessions.state.waiting',
  idle: 'system.sessions.state.idle',
  'llm-failed': 'system.sessions.state.llmFailed',
} as const satisfies Record<SessionRuntimeStateName, PlainMessageKey>

const RUNTIME_PHASE_LABELS: Readonly<Record<string, PlainMessageKey>> = {
  'normal-turn': 'system.sessions.phase.normalTurn',
  compaction: 'system.sessions.phase.compaction',
  'external-runtime': 'system.sessions.phase.externalRuntime',
  unknown: 'system.sessions.phase.unknown',
}

/** The Session inspector's name for a runtime state or turn phase; a value this WebUI doesn't name shows as received. */
export function getRuntimeStateLabel(state: string): string {
  return Object.hasOwn(RUNTIME_STATE_LABELS, state) ? t(RUNTIME_STATE_LABELS[state as SessionRuntimeStateName]) : state
}

export function getRuntimePhaseLabel(phase: string): string {
  return Object.hasOwn(RUNTIME_PHASE_LABELS, phase) ? t(RUNTIME_PHASE_LABELS[phase]) : phase
}

export function getRuntimeStateSummary(runtimeState?: SessionRuntimeState | null, fallbackBusy = false): string {
  return getRuntimeStatusView(runtimeState || undefined, fallbackBusy)?.label || t('runtimeStatus.idle')
}

export function getSessionRuntimeTone(session: RuntimeStateSessionLike): 'accent' | 'special' | 'warning' | 'danger' | 'muted' {
  return getRuntimeStatusView(session.runtimeState, !!session.busy)?.tone || 'muted'
}

export function getSessionRuntimeSummary(session: RuntimeStateSessionLike): string {
  return getRuntimeStateSummary(session.runtimeState, !!session.busy)
}

/** What a requesting or executing Session is doing, when its owner reports it. */
export function getSessionRuntimeActivity(session: RuntimeStateSessionLike): string | undefined {
  return getRuntimeActivityText(session.runtimeState, getRuntimeStatusView(session.runtimeState, !!session.busy))
}

/** What a waiting Session said it waits for, shown in place of the generic wait summary. */
export function getSessionWaitReason(session: RuntimeStateSessionLike): string | undefined {
  return getRuntimeStatusView(session.runtimeState, !!session.busy)?.reason
}
