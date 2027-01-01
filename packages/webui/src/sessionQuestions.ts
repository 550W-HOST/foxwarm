import { API_BASE_PATH } from './config'
import type { ToolApprovalRecord } from './sessionApprovals'
import { ctlAsUnified } from './ctlCall'
import { t } from './i18n'

/** One `ask_user` option as stored by the Session. */
export interface QuestionOption {
  label: string
  description?: string
  recommended?: true
}

/** A question that asks for a credential, which the answer stores as a new secret. */
export interface QuestionSecret {
  name: string
  description?: string
}

export interface QuestionItem {
  question: string
  options?: QuestionOption[]
  multiSelect?: true
  secret?: QuestionSecret
  /** An agent's request to share windows on a Node (`desktop_request_access`); `question` is its reason. */
  desktopAccess?: { node: string }
}

export interface QuestionAnswerEntry {
  selected?: string[]
  text?: string
  /** Name of the secret the answer stored; the value itself is never kept. */
  secret?: string
  stored?: true
  /** Whether windows are shared, for a sharing request. Which ones is never kept. */
  shared?: true
}

/**
 * Values typed into secret questions, by question index. They live only in the answer form's
 * memory: never in the shared draft, browser storage or Session state.
 */
export type SecretAnswerValues = Readonly<Record<number, string>>

export type QuestionStatus = 'open' | 'answered' | 'skipped' | 'closed'

export interface QuestionRecord {
  id: string
  status: QuestionStatus
  createdAt?: number
  resolvedAt?: number
  toolCallId?: string
  /** Seq of the history message holding the asking ask_user call (its timeline card); absent for a ToolScript's ask. */
  callSeq?: number
  /** Markdown the agent gave for the whole set: what to weigh before answering. */
  context?: string
  questions: QuestionItem[]
  answer?: { answers?: QuestionAnswerEntry[]; text?: string; note?: string; viaMessage?: true }
  closeNote?: string
  /** False when only an administrator can answer (a sharing request). */
  canDecide?: boolean
}

/**
 * The context of an ask as the Session stores it (`SessionQuestions.ParseContext`): leading blank
 * lines and trailing whitespace dropped, the first line's indentation kept, blank as absent. A
 * card whose record is no longer kept reads its call's argument through this, so the Markdown
 * means the same as it did while the record was kept.
 */
export function normalizeQuestionContext(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.trimEnd().replace(/^(?:[ \t]*\r?\n)+/, '') || undefined
}

export interface SessionQuestionsView {
  sessionId?: string
  revision: number
  waitingQuestionIds: string[]
  questions: QuestionRecord[]
  /** Tool approval requests, pending and recently settled. */
  approvals?: ToolApprovalRecord[]
}

/** Bounded list/catalog projection carried by Session rows and Session state. */
export interface SessionQuestionsProjection {
  /** Open questions plus pending tool approvals. */
  open: number
  /** Pending tool approvals; the Session waits on each of them. */
  approvals?: number
  revision?: number
  waiting?: true
  /** The questions the current wait lists, as the questions view's `waitingQuestionIds`. */
  waitingQuestionIds?: string[]
}

export type SessionQuestionAttention = 'waiting' | 'open' | null

export function getSessionQuestionAttention(session: { questions?: SessionQuestionsProjection | null } | null | undefined): SessionQuestionAttention {
  const projection = session?.questions
  if (!projection || !(projection.open > 0)) return null
  return projection.waiting ? 'waiting' : 'open'
}

export function questionAttentionLabel(attention: SessionQuestionAttention, open = 1, approvals = 0): string {
  if (approvals > 0) return t('sessionRow.question.approvals', { count: approvals })
  if (attention === 'waiting') return t('sessionRow.question.waiting')
  if (attention === 'open') return t('sessionRow.question.open', { count: open })
  return ''
}

/** Draft answer for one question: chosen labels plus the "other" text. */
export interface QuestionDraftEntry {
  selected: string[]
  text: string
}

export function emptyQuestionDraft(record: Pick<QuestionRecord, 'questions'>): QuestionDraftEntry[] {
  return record.questions.map(() => ({ selected: [], text: '' }))
}

/** Toggle one option: radio semantics unless the question allows several choices. */
export function toggleQuestionOption(question: QuestionItem, entry: QuestionDraftEntry, label: string): QuestionDraftEntry {
  if (question.multiSelect) {
    return { ...entry, selected: entry.selected.includes(label) ? entry.selected.filter(item => item !== label) : [...entry.selected, label] }
  }
  return { ...entry, selected: entry.selected.length === 1 && entry.selected[0] === label ? [] : [label] }
}

export function isQuestionDraftEntryAnswered(entry: QuestionDraftEntry | undefined): boolean {
  return !!entry && (entry.selected.length > 0 || entry.text.trim().length > 0)
}

/** Whether one question has an answer: a choice, text, or for a secret question a typed value. */
export function isQuestionAnswered(question: QuestionItem | undefined, entry: QuestionDraftEntry | undefined, secretValue: string | undefined): boolean {
  return question?.secret ? !!secretValue : isQuestionDraftEntryAnswered(entry)
}

export function canSubmitQuestionDraft(draft: readonly QuestionDraftEntry[], questions?: readonly QuestionItem[], secretValues: SecretAnswerValues = {}): boolean {
  return draft.some((entry, index) => isQuestionAnswered(questions?.[index], entry, secretValues[index]))
}

/** One answer as sent: a secret question carries its value, which the server stores. */
export type QuestionAnswerBodyEntry = QuestionAnswerEntry | { value?: string }

export interface QuestionAnswerBody {
  answers?: QuestionAnswerBodyEntry[]
  note?: string
  skip?: true
}

export function buildQuestionAnswerBody(draft: readonly QuestionDraftEntry[], note: string, questions?: readonly QuestionItem[], secretValues: SecretAnswerValues = {}): QuestionAnswerBody {
  const answers = draft.map((entry, index): QuestionAnswerBodyEntry => {
    if (questions?.[index]?.secret) return secretValues[index] ? { value: secretValues[index] } : {}
    const result: QuestionAnswerEntry = {}
    if (entry.selected.length) result.selected = [...entry.selected]
    if (entry.text.trim()) result.text = entry.text.trim()
    return result
  })
  return note.trim() ? { answers, note: note.trim() } : { answers }
}

/** Display text of a stored secret answer. */
export const storedSecretLabel = (name: string) => t('questions.storedSecret', { name })

export function buildQuestionSkipBody(note: string): QuestionAnswerBody {
  return note.trim() ? { skip: true, note: note.trim() } : { skip: true }
}

/** The Node of a request to share windows. */
export const desktopRequestNode = (record: Pick<QuestionRecord, 'questions'> | undefined): string | undefined => record?.questions[0]?.desktopAccess?.node

/** Readable outcome of one question for a resolved card. */
export function describeQuestionAnswer(record: QuestionRecord, index: number): string {
  const answer = record.answer
  if (!answer) return ''
  if (answer.viaMessage) return answer.text || ''
  const entry = answer.answers?.[index]
  if (entry?.secret) return storedSecretLabel(entry.secret)
  return [...(entry?.selected || []), ...(entry?.text ? [entry.text] : [])].join('; ')
}

export function questionOutcomeLabel(record: Pick<QuestionRecord, 'status' | 'questions'>): string {
  if (desktopRequestNode(record) !== undefined && record.status !== 'closed') return t(record.status === 'answered' ? 'desktopSharing.outcome.shared' : 'desktopSharing.outcome.notShared')
  switch (record.status) {
    case 'answered': return t('questions.outcome.answered')
    case 'skipped': return t('questions.outcome.skipped')
    case 'closed': return t('questions.outcome.closed')
    default: return t('questions.waitingForAnswer')
  }
}

const ASKING_TOOLS = ['ask_user', 'desktop_request_access']

/** Question ID from an `ask_user` tool result or its arguments when closing. */
export function askUserQuestionId(args: Record<string, unknown> | undefined, response: unknown): string | null {
  const result = response && typeof response === 'object' ? response as Record<string, unknown> : null
  if (result && typeof result.questionId === 'string') return result.questionId
  if (args && typeof args.close === 'string') return args.close
  return null
}

/** Whether a call asks the user something the Session keeps as a question: `ask_user`, or a request to share windows. */
export function isAskUserCall(original: { name: string; args?: Record<string, unknown> } | undefined): boolean {
  if (!original) return false
  const call = ctlAsUnified(original)
  return ASKING_TOOLS.some(name => call.name === name
    || call.name === 'call_tool' && (call.args?.toolId === `builtin:${name}` || call.args?.source === 'builtin' && call.args?.name === name))
}

export function askUserArgs(original: { name: string; args?: Record<string, unknown> }): Record<string, unknown> | undefined {
  const call = ctlAsUnified(original)
  if (call.name === 'call_tool') return call.args?.args && typeof call.args.args === 'object' ? call.args.args as Record<string, unknown> : undefined
  return call.args
}

export class QuestionAnswerError extends Error {
  constructor(message: string, readonly status: number, readonly notOpen: boolean) { super(message) }
}

/** Why an answer could not be sent, for its form. */
export const answerFailureText = (error: unknown): string =>
  error instanceof QuestionAnswerError && error.notOpen ? t('questions.alreadyResolved') : error instanceof Error ? error.message : t('questions.sendFailed')

export async function fetchSessionQuestions(sessionId: string, signal?: AbortSignal): Promise<SessionQuestionsView> {
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/questions`, { signal })
  if (!response.ok) throw new Error(t('questions.loadFailed', { status: response.status }))
  return response.json()
}

export async function submitQuestionAnswer(sessionId: string, questionId: string, body: QuestionAnswerBody): Promise<void> {
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.ok) return
  const payload = await response.json().catch(() => ({}))
  throw new QuestionAnswerError(typeof payload?.error === 'string' ? payload.error : t('questions.sendFailedStatus', { status: response.status }), response.status, payload?.code === 'QUESTION_NOT_OPEN')
}
