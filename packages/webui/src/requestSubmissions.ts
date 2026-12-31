import { useSyncExternalStore } from 'react'
import { clearQuestionAnswerDraft } from './questionAnswerDrafts'
import { submitQuestionAnswer, type QuestionAnswerBody } from './sessionQuestions'
import { submitApprovalDecision, type ApprovalDecisionBody } from './sessionApprovals'

/**
 * Answers and decisions this page has sent, by request: `sending` until the server replies, then
 * `accepted`. An accepted request never opens again, so it leaves every dock at once, however
 * long the refreshed list takes and also when that read fails.
 */
export type RequestSubmissions = ReadonlyMap<string, 'sending' | 'accepted'>

let submissions: RequestSubmissions = new Map()
const listeners = new Set<() => void>()

export const requestKey = (sessionId: string, requestId: string) => `${sessionId}\n${requestId}`

function note(key: string, state: 'sending' | 'accepted' | null) {
  const next = new Map(submissions)
  if (state) next.set(key, state); else next.delete(key)
  submissions = next
  for (const listener of listeners) listener()
}

async function submit<T>(sessionId: string, requestId: string, send: () => Promise<T>): Promise<T> {
  const key = requestKey(sessionId, requestId)
  note(key, 'sending')
  try {
    const result = await send()
    note(key, 'accepted')
    return result
  } catch (error) {
    note(key, null)
    throw error
  }
}

export async function answerQuestion(sessionId: string, questionId: string, body: QuestionAnswerBody): Promise<void> {
  await submit(sessionId, questionId, () => submitQuestionAnswer(sessionId, questionId, body))
  // Only once the question has left the docks: an open form without its draft starts over.
  clearQuestionAnswerDraft(sessionId, questionId)
}

export function decideApproval(sessionId: string, approvalId: string, body: ApprovalDecisionBody): Promise<boolean> {
  return submit(sessionId, approvalId, () => submitApprovalDecision(sessionId, approvalId, body))
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const useRequestSubmissions = (): RequestSubmissions => useSyncExternalStore(subscribe, () => submissions)

/** The requests of a list that this page hasn't settled yet. */
export const unsettled = <T extends { id: string }>(sessionId: string, records: readonly T[], sent: RequestSubmissions): T[] =>
  records.filter(record => sent.get(requestKey(sessionId, record.id)) !== 'accepted')
