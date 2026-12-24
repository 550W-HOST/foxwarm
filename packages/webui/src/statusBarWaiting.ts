import { getSessionRuntimeStateName, getSessionRuntimeSummary, type RuntimeStateSessionLike } from './sessionRuntimeState'
import { questionAttentionLabel, type SessionQuestionsProjection } from './sessionQuestions'

type WaitingSessionLike = RuntimeStateSessionLike & { questions?: SessionQuestionsProjection }

/**
 * Whether the turn's foreground tool work is held for approval decisions. The running call names
 * its pending approval. While a batch settles its approvals, the runtime names the last call that
 * asked; once that one is decided it names no call, and the Session's pending approvals are the
 * batch's remaining ones. An approval of a background script never makes a named running call wait.
 */
const awaitsApproval = (session: WaitingSessionLike): boolean => {
  const runtime = session.runtimeState
  if (runtime?.state !== 'running-tool') return false
  if (runtime.tool) return runtime.tool.approval?.status === 'pending'
  return (session.questions?.approvals ?? 0) > 0
}

/**
 * The status bar's Waiting sessions: explicit waits, and turns held for an approval decision. A
 * held call keeps its turn busy, so those Sessions move from Running to Waiting, like an open
 * question.
 */
export function statusBarWaiting<T extends WaitingSessionLike>(sessions: readonly T[]): { waiting: T[]; awaitingApproval: T[] } {
  const awaitingApproval = sessions.filter(awaitsApproval)
  return { waiting: [...sessions.filter(session => getSessionRuntimeStateName(session) === 'waiting'), ...awaitingApproval], awaitingApproval }
}

/**
 * What a Waiting row says it waits on: the runtime summary (`Waiting for your answer`, `Waiting
 * for command`, `Waiting for approval · exec`), or the approval count while a batch settles
 * without naming a call.
 */
export function statusBarWaitingSummary(session: WaitingSessionLike): string {
  const runtime = session.runtimeState
  return runtime?.state === 'running-tool' && !runtime.tool && (session.questions?.approvals ?? 0) > 0
    ? questionAttentionLabel('waiting', session.questions?.open, session.questions?.approvals)
    : getSessionRuntimeSummary(session)
}
