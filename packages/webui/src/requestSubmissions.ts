import { useState, useSyncExternalStore } from 'react'
import { holdQuestionAnswerDraft, releaseQuestionAnswerDraft } from './questionAnswerDrafts'
import { submitQuestionAnswer, type QuestionAnswerBody } from './sessionQuestions'
import { submitApprovalDecision, type ApprovalDecisionBody } from './sessionApprovals'

/**
 * Answers and decisions this page has sent, by request: `sending` until the server replies, then
 * `accepted`, or `failed` until it is sent again. An accepted request never opens again, so it
 * leaves every dock at once, however long the refreshed list takes and also when that read fails.
 * The state is kept here, not in the form, which unmounts when its dock is folded.
 */
export type RequestSubmission = { state: 'sending' | 'accepted' } | { state: 'failed'; error: unknown }
export type RequestSubmissions = ReadonlyMap<string, RequestSubmission>

let submissions: RequestSubmissions = new Map()
const listeners = new Set<() => void>()

export const requestKey = (sessionId: string, requestId: string) => `${sessionId}\n${requestId}`

function record(key: string, submission: RequestSubmission) {
  submissions = new Map(submissions).set(key, submission)
  for (const listener of listeners) listener()
}

async function submit<T>(sessionId: string, requestId: string, send: () => Promise<T>): Promise<T> {
  const key = requestKey(sessionId, requestId)
  record(key, { state: 'sending' })
  try {
    const result = await send()
    record(key, { state: 'accepted' })
    return result
  } catch (error) {
    record(key, { state: 'failed', error })
    throw error
  }
}

export async function answerQuestion(sessionId: string, questionId: string, body: QuestionAnswerBody): Promise<void> {
  holdQuestionAnswerDraft(sessionId, questionId)
  let accepted = false
  try {
    await submit(sessionId, questionId, () => submitQuestionAnswer(sessionId, questionId, body))
    accepted = true
  } finally {
    // Only once an accepted question has left the docks: an open form without its draft starts over.
    releaseQuestionAnswerDraft(sessionId, questionId, !accepted)
  }
}

/** Unsent notes on approvals, by request, in this page only. */
const approvalNotes = new Map<string, string>()

/** The note of one approval's form, which keeps it while its dock is folded or shows another request. */
export function useApprovalNote(sessionId: string, approvalId: string): [string, (note: string) => void] {
  const key = requestKey(sessionId, approvalId)
  const [note, setNote] = useState(() => approvalNotes.get(key) ?? '')
  return [note, value => { approvalNotes.set(key, value); setNote(value) }]
}

export async function decideApproval(sessionId: string, approvalId: string, body: ApprovalDecisionBody): Promise<boolean> {
  const result = await submit(sessionId, approvalId, () => submitApprovalDecision(sessionId, approvalId, body))
  approvalNotes.delete(requestKey(sessionId, approvalId))
  return result
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const useRequestSubmissions = (): RequestSubmissions => useSyncExternalStore(subscribe, () => submissions)

export const isAccepted = (sessionId: string, requestId: string, sent: RequestSubmissions): boolean => sent.get(requestKey(sessionId, requestId))?.state === 'accepted'

/** The requests of a list that this page hasn't settled yet. */
export const unsettled = <T extends { id: string }>(sessionId: string, records: readonly T[], sent: RequestSubmissions): T[] =>
  records.filter(record => !isAccepted(sessionId, record.id, sent))
