import { getSessionRuntimeStateName, getSessionRuntimeSummary, type RuntimeStateSessionLike } from './sessionRuntimeState'
import { questionAttentionLabel, type SessionQuestionsProjection } from './sessionQuestions'

type WaitingSessionLike = RuntimeStateSessionLike & { questions?: SessionQuestionsProjection }

/**
 * The status bar's Waiting sessions: explicit waits, and turns held for an approval decision. A
 * held call keeps its turn busy, so those Sessions move from Running to Waiting, like an open
 * question. A batch's other calls may have been decided already, so the Session's pending
 * approval count decides, not only the call its runtime names.
 */
export function statusBarWaiting<T extends WaitingSessionLike>(sessions: readonly T[]): { waiting: T[]; awaitingApproval: T[] } {
  const awaitingApproval = sessions.filter(session => session.runtimeState?.state === 'running-tool'
    && ((session.questions?.approvals ?? 0) > 0 || session.runtimeState.tool?.approval?.status === 'pending'))
  return { waiting: [...sessions.filter(session => getSessionRuntimeStateName(session) === 'waiting'), ...awaitingApproval], awaitingApproval }
}

/**
 * What a Waiting row says it waits on: the runtime summary (`Waiting for your answer`, `Waiting
 * for command`, `Waiting for approval · exec`), or the approval count when the runtime no longer
 * names a held call.
 */
export function statusBarWaitingSummary(session: WaitingSessionLike): string {
  const approvals = session.questions?.approvals ?? 0
  return approvals > 0 && session.runtimeState?.tool?.approval?.status !== 'pending'
    ? questionAttentionLabel('waiting', session.questions?.open, approvals)
    : getSessionRuntimeSummary(session)
}
