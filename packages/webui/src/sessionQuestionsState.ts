import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { fetchSessionQuestions, type QuestionAnswerBody, type QuestionRecord, type SessionQuestionsProjection, type SessionQuestionsView } from './sessionQuestions'
import type { ApprovalDecisionBody, ToolApprovalRecord } from './sessionApprovals'
import { pruneQuestionAnswerDrafts } from './questionAnswerDrafts'
import { answerQuestion, decideApproval, isAccepted, unsettled, useRequestSubmissions } from './requestSubmissions'

export interface SessionQuestionsState {
  sessionId: string
  view: SessionQuestionsView | null
  byId: Map<string, QuestionRecord>
  /** Open questions, without those this page has already answered (`requestSubmissions`). */
  open: QuestionRecord[]
  waitingIds: ReadonlySet<string>
  /** Requests the view still shows as open that this page has already answered or decided. */
  acceptedIds: ReadonlySet<string>
  /** Pending tool approvals, oldest first, likewise without those already decided here. */
  approvals: ToolApprovalRecord[]
  approvalById: Map<string, ToolApprovalRecord>
  /** Approval records by the tool call that requested them. */
  approvalByCallId: Map<string, ToolApprovalRecord>
  submit: (questionId: string, body: QuestionAnswerBody) => Promise<void>
  decide: (approvalId: string, body: ApprovalDecisionBody) => Promise<boolean>
  reload: () => void
  /** Latest request from a timeline card to open the dock on one question or approval. */
  dockRequest: { questionId: string; nonce: number } | null
  requestDock: (questionId: string) => void
  /** A read-only view: cards show state only and offer no way to answer or decide. */
  readOnly?: true
}

export const SessionQuestionsContext = createContext<SessionQuestionsState | null>(null)
export const useSessionQuestionsContext = () => useContext(SessionQuestionsContext)

/**
 * Session-owned question state for the dock and cards. Reloads when the Session state's
 * question projection changes its revision, so it does not depend on loaded timeline rows, and
 * when the questions the current wait lists change (the projection's `waitingQuestionIds`, read
 * from the same wait as the view's). A wait on an open question is declared in a tool batch and
 * can end without an answer: when other input resumes the Session, or when a sibling call of
 * the batch fails and cancels it while the Session is still busy. None of these changes the
 * revision. The projection's `waiting` flag cannot serve: a pending tool approval also sets it.
 */
export function useSessionQuestions(sessionId: string, projection: SessionQuestionsProjection | null | undefined): SessionQuestionsState {
  const [view, setView] = useState<SessionQuestionsView | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [dockRequest, setDockRequest] = useState<{ questionId: string; nonce: number } | null>(null)
  const viewSessionRef = useRef(sessionId)
  const revision = projection?.revision ?? -1
  const waited = projection?.waitingQuestionIds?.join('\n') ?? ''
  const hasState = !!projection
  useEffect(() => {
    if (viewSessionRef.current !== sessionId) { viewSessionRef.current = sessionId; setView(null) }
    if (!hasState) { setView(null); return }
    const controller = new AbortController()
    fetchSessionQuestions(sessionId, controller.signal)
      .then(next => {
        if (controller.signal.aborted) return
        setView(next)
        // Unsent answers are kept only while their question is open.
        pruneQuestionAnswerDrafts(sessionId, (next.questions || []).filter(record => record.status === 'open').map(record => record.id))
      })
      .catch(error => { if (!controller.signal.aborted) console.error('Failed to load Session questions', error) })
    return () => controller.abort()
  }, [sessionId, revision, waited, hasState, reloadToken])
  const reload = useCallback(() => setReloadToken(value => value + 1), [])
  const requestDock = useCallback((questionId: string) => setDockRequest(current => ({ questionId, nonce: (current?.nonce ?? 0) + 1 })), [])
  const submit = useCallback(async (questionId: string, body: QuestionAnswerBody) => {
    try { await answerQuestion(sessionId, questionId, body) }
    finally { reload() }
  }, [sessionId, reload])
  const decide = useCallback(async (approvalId: string, body: ApprovalDecisionBody) => {
    try { return await decideApproval(sessionId, approvalId, body) }
    finally { reload() }
  }, [sessionId, reload])
  const submissions = useRequestSubmissions()
  return useMemo(() => {
    const questions = view?.questions || []
    const approvals = view?.approvals || []
    return {
      sessionId,
      view,
      byId: new Map(questions.map(record => [record.id, record])),
      open: unsettled(sessionId, questions.filter(record => record.status === 'open'), submissions),
      waitingIds: new Set(view?.waitingQuestionIds || []),
      acceptedIds: new Set([...questions.filter(record => record.status === 'open'), ...approvals.filter(record => record.status === 'pending')]
        .filter(record => isAccepted(sessionId, record.id, submissions)).map(record => record.id)),
      approvals: unsettled(sessionId, approvals.filter(record => record.status === 'pending'), submissions),
      approvalById: new Map(approvals.map(record => [record.id, record])),
      approvalByCallId: new Map(approvals.filter(record => record.toolCallId).map(record => [record.toolCallId!, record])),
      submit,
      decide,
      reload,
      dockRequest,
      requestDock,
    }
  }, [sessionId, view, submissions, submit, decide, reload, dockRequest, requestDock])
}
