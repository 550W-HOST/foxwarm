import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { AppWindow, Check, ChevronDown, ChevronLeft, KeyRound, MessageCircleQuestion, ShieldAlert, X } from 'lucide-react'
import {
  askUserArgs,
  askUserQuestionId,
  buildQuestionAnswerBody,
  buildQuestionSkipBody,
  canSubmitQuestionDraft,
  describeQuestionAnswer,
  desktopRequestNode,
  isQuestionAnswered,
  normalizeQuestionContext,
  answerFailureText,
  questionOutcomeLabel,
  storedSecretLabel,
  toggleQuestionOption,
  type QuestionAnswerBody,
  type QuestionDraftEntry,
  type QuestionItem,
  type QuestionRecord,
} from '../sessionQuestions'
import { useSessionQuestionsContext, type SessionQuestionsState } from '../sessionQuestionsState'
import { useQuestionAnswerDraft } from '../questionAnswerDrafts'
import { requestKey as dockKey, useRequestSubmissions, type RequestSubmission } from '../requestSubmissions'
import { clearPushTarget, useDisplayedRequest, usePushTarget } from '../pushNavigation'
import QuestionContent from './QuestionContent'
import SecretInput from './SecretInput'
import DockActions from './DockActions'
import DesktopAccessRequest, { useNodeName } from './DesktopAccessRequest'
import { MarkdownContent, MessageMarkdownSurface } from './AssistantMarkdown'
import type { FunctionCall, FunctionResponse } from './chatShared'
import { ApprovalDecisionForm } from './ApprovalCard'
import { useApprovalDock } from './ApprovalRuleForm'
import { toolActionLabel } from '../toolActionLabel'
import { approvalFileLabel, approvalPlainSummary, approvalTabLabel, approvalToolLabel, type ApprovalDecisionBody, type ToolApprovalRecord } from '../sessionApprovals'
import type { SendKeyMode } from '../chatPreferences'
import { isImeComposing, isSendKey, sendShortcutLabel } from '../sendKey'
import { useI18n } from '../i18n/react'
import { t } from '../i18n/core'
import { tooltip } from '../tooltip'

const isTextEntry = (target: EventTarget | null) => target instanceof HTMLElement && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' && ['text', 'password'].includes((target as HTMLInputElement).type))

/**
 * Answer form for one open question set: step through the questions, then submit together.
 * The unsent answer is the Session's shared draft for this question, so it survives remounts.
 * In text fields the Chat send key advances or submits and other Enter presses insert a newline;
 * elsewhere in the form plain Enter advances too. Ctrl/Cmd+Enter advances from anywhere.
 * Once sent, the form stays as it was sent until the question leaves the dock or the send fails.
 */
export function QuestionAnswerForm({ sessionId, record, onSubmit, submission, focusToken = 0, compact = false, sendKeyMode = 'modEnter', context }: {
  sessionId: string
  record: QuestionRecord
  onSubmit: (body: QuestionAnswerBody) => Promise<void>
  /** The answer last sent, also before this form was mounted. */
  submission?: RequestSubmission
  /** Changing a nonzero value moves keyboard focus into the form. */
  focusToken?: number
  compact?: boolean
  sendKeyMode?: SendKeyMode
  /** Shown above the questions. It belongs inside the form: the buttons stay in view only within it. */
  context?: ReactNode
}) {
  const { t } = useI18n()
  // While an answer is under way this is what was sent, in every form of the question.
  const [{ entries: draft, step, note, noteOpen }, updateDraft] = useQuestionAnswerDraft(sessionId, record)
  const pending = submission?.state === 'sending'
  const error = submission?.state === 'failed' ? answerFailureText(submission.error) : null
  const setStep = (change: (value: number) => number) => updateDraft(current => ({ ...current, step: change(current.step) }))
  // Typed secret values stay in this form's memory only, unlike the shared draft.
  const [secretValues, setSecretValues] = useState<Record<number, string>>({})
  const rootRef = useRef<HTMLDivElement>(null)
  const questionRef = useRef<HTMLDivElement>(null)
  const otherId = useId()
  const total = record.questions.length
  const question = record.questions[step]
  const entry = draft[step]
  const last = step === total - 1
  useEffect(() => { setSecretValues({}) }, [sessionId, record.id])
  useEffect(() => {
    if (!focusToken) return
    questionRef.current?.scrollIntoView({ block: 'nearest' })
    rootRef.current?.focus({ preventScroll: true })
  }, [focusToken])

  const update = (next: QuestionDraftEntry) => updateDraft(current => ({ ...current, entries: current.entries.map((item, index) => index === current.step ? next : item) }))
  const send = async (body: QuestionAnswerBody) => {
    try {
      await onSubmit(body)
      setSecretValues({})
    } catch { /* `submission` has the failure. */ }
  }
  const canSubmit = canSubmitQuestionDraft(draft, record.questions, secretValues)
  const submit = () => { if (canSubmit && !pending) void send(buildQuestionAnswerBody(draft, note, record.questions, secretValues)) }
  const advance = () => { if (last) submit(); else setStep(value => value + 1) }
  // In a set of several, Skip leaves only the shown question unanswered. On the last one it sends
  // the other answers, or skips the whole set when there are none.
  const skip = () => {
    if (total === 1) { void send(buildQuestionSkipBody(note)); return }
    const entries = draft.map((item, index) => index === step ? { selected: [], text: '' } : item)
    const secrets = { ...secretValues }
    delete secrets[step]
    updateDraft(current => ({ ...current, entries, step: last ? step : step + 1 }))
    setSecretValues(secrets)
    if (last) void send(canSubmitQuestionDraft(entries, record.questions, secrets) ? buildQuestionAnswerBody(entries, note, record.questions, secrets) : buildQuestionSkipBody(note))
  }
  const shortcut = sendShortcutLabel(sendKeyMode)
  const ariaShortcut = sendKeyMode === 'enter' ? 'Enter Control+Enter Meta+Enter' : 'Control+Enter Meta+Enter'
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Keys handled by an input method belong to the composition, including the Enter that commits it.
    if (pending || isImeComposing(event.nativeEvent)) return
    // The context is for reading: its links, buttons and the dialogs they open keep their own keys.
    const target = event.target as Element
    if (!event.currentTarget.contains(target) || target.closest('[data-question-context]')) return
    if (event.key === 'Enter') {
      if (isTextEntry(event.target)) {
        if (!isSendKey(event.nativeEvent, sendKeyMode)) return
      } else if (!event.ctrlKey && !event.metaKey && (event.shiftKey || event.altKey || event.target instanceof HTMLButtonElement)) {
        return
      }
      event.preventDefault()
      advance()
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey || isTextEntry(event.target)) return
    const number = Number(event.key)
    const options = question.options || []
    if (Number.isInteger(number) && number >= 1 && number <= options.length) {
      event.preventDefault()
      update(toggleQuestionOption(question, entry, options[number - 1].label))
    }
  }

  return (
    <div ref={rootRef} tabIndex={-1} onKeyDown={handleKeyDown} data-question-form={record.id} className="min-w-0 outline-none">
      {context}
      <div ref={questionRef}>
      {total > 1 && (
        <div className="mb-2 flex items-center gap-2 text-xs text-fw-text-muted">
          <span>{t('questions.step', { step: step + 1, total })}</span>
          <span className="flex gap-1" aria-hidden="true">
            {record.questions.map((_, index) => <span key={index} className={`h-1.5 w-4 rounded-full ${index === step ? 'bg-fw-accent' : isQuestionAnswered(record.questions[index], draft[index], secretValues[index]) ? 'bg-fw-accent/40' : 'bg-fw-border'}`} />)}
          </span>
        </div>
      )}
      {question.secret
        ? <SecretQuestionBody question={question} value={secretValues[step] || ''} onChange={value => setSecretValues(current => ({ ...current, [step]: value }))} inputId={otherId} compact={compact} disabled={pending} />
        : <QuestionBody question={question} entry={entry} onChange={update} otherId={otherId} compact={compact} disabled={pending} />}
      </div>
      {noteOpen ? (
        <label className="mt-2 block text-xs text-fw-text-muted">
          {t('questions.note')}
          <textarea value={note} onChange={event => { const value = event.target.value; updateDraft(current => ({ ...current, note: value })) }} rows={2} disabled={pending} placeholder={t('questions.notePlaceholder')}
            className="mt-1 block w-full resize-y rounded-md border border-fw-border bg-fw-surface px-2 py-1.5 text-sm text-fw-text-strong outline-none placeholder:text-fw-text-muted focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring" />
        </label>
      ) : (
        <button type="button" disabled={pending} onClick={() => updateDraft(current => ({ ...current, noteOpen: true }))} className="foxwarm-touch-link mt-2 text-xs text-fw-text-muted hover:text-fw-text hover:underline disabled:opacity-50">{t('questions.addNote')}</button>
      )}
      <DockActions className="mt-3">
        {error && <div role="alert" className="w-full text-xs text-fw-danger">{error}</div>}
        {step > 0 && (
          <button type="button" disabled={pending} onClick={() => setStep(value => value - 1)} className="foxwarm-touch-target inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-sm text-fw-text-muted hover:bg-fw-hover hover:text-fw-text disabled:opacity-50">
            <ChevronLeft size={14} aria-hidden="true" />{t('questions.back')}
          </button>
        )}
        <button type="button" disabled={pending} onClick={skip} className="foxwarm-touch-target rounded-md px-2.5 py-1.5 text-sm text-fw-text-muted hover:bg-fw-hover hover:text-fw-text disabled:opacity-50">{t('questions.skip')}</button>
        <span className="flex-1" />
        {last ? (
          <button type="button" disabled={pending || !canSubmit} onClick={submit} {...tooltip({ name: t('questions.submit'), keys: shortcut })} aria-keyshortcuts={ariaShortcut} className="foxwarm-touch-target rounded-md bg-fw-accent px-3 py-1.5 text-sm font-medium text-fw-accent-text hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">
            {pending ? t('approvals.sending') : t('questions.submit')}
          </button>
        ) : (
          <button type="button" disabled={pending} onClick={advance} {...tooltip({ name: t('questions.next'), keys: shortcut })} aria-keyshortcuts={ariaShortcut} className="foxwarm-touch-target rounded-md bg-fw-accent px-3 py-1.5 text-sm font-medium text-fw-accent-text hover:opacity-90 disabled:opacity-50">{t('questions.next')}</button>
        )}
      </DockActions>
    </div>
  )
}

function QuestionBody({ question, entry, onChange, otherId, compact, disabled }: {
  question: QuestionItem
  entry: QuestionDraftEntry
  onChange: (entry: QuestionDraftEntry) => void
  otherId: string
  compact: boolean
  disabled: boolean
}) {
  const { t } = useI18n()
  const options = question.options || []
  return (
    <fieldset className="min-w-0" disabled={disabled}>
      <legend className={`mb-2 whitespace-pre-wrap break-words font-medium text-fw-text-strong ${compact ? 'text-sm' : 'text-[15px]'}`}>{question.question}</legend>
      <QuestionOptionRows question={question} selected={entry.selected} onToggle={label => onChange(toggleQuestionOption(question, entry, label))} compact={compact} />
      <label htmlFor={otherId} className={`block text-xs text-fw-text-muted ${options.length ? 'mt-2' : ''}`}>{options.length ? t('questions.other') : t('questions.yourAnswer')}</label>
      <textarea
        id={otherId}
        value={entry.text}
        rows={options.length ? 1 : 2}
        onChange={event => onChange({ ...entry, text: event.target.value })}
        placeholder={options.length ? t('questions.otherPlaceholder') : t('questions.answerPlaceholder')}
        className={`mt-1 block max-h-40 w-full resize-y rounded-md border border-fw-border bg-fw-surface px-2 py-1.5 text-sm text-fw-text-strong outline-none [field-sizing:content] placeholder:text-fw-text-muted focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring ${options.length ? '' : 'min-h-[3.375rem]'}`}
      />
    </fieldset>
  )
}

/**
 * A question's options as the answer form shows them: label, recommended mark, description and
 * the selection. Without `onToggle` the rows are read-only, as in a resolved card.
 */
function QuestionOptionRows({ question, selected, onToggle, compact }: {
  question: QuestionItem
  selected: readonly string[]
  onToggle?: (label: string) => void
  compact: boolean
}) {
  const { t } = useI18n()
  const options = question.options || []
  if (!options.length) return null
  return (
    <>
      {question.multiSelect && <div className="-mt-1 mb-2 text-xs text-fw-text-muted">{t('questions.chooseMany')}</div>}
      <div role={question.multiSelect ? 'group' : 'radiogroup'} aria-readonly={onToggle ? undefined : true} className="flex flex-col gap-1">
        {options.map((option, index) => {
          const checked = selected.includes(option.label)
          const Row = onToggle ? 'button' : 'div'
          return (
            <Row
              key={option.label}
              {...(onToggle ? { type: 'button' as const, onClick: () => onToggle(option.label) } : {})}
              role={question.multiSelect ? 'checkbox' : 'radio'}
              aria-checked={checked}
              data-question-option={option.label}
              className={`flex min-w-0 items-start gap-2.5 rounded-md border px-2.5 py-2 text-left transition ${checked ? 'border-fw-accent-border bg-fw-accent-surface dark:bg-fw-accent-surface-strong/30' : `border-fw-border ${onToggle ? 'hover:bg-fw-hover' : ''}`}`}
            >
              <span aria-hidden="true" className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center border ${question.multiSelect ? 'rounded' : 'rounded-full'} ${checked ? 'border-fw-accent bg-fw-accent text-fw-accent-text' : 'border-fw-border-strong'}`}>
                {checked && (question.multiSelect ? <Check size={12} strokeWidth={3} /> : <span className="h-1.5 w-1.5 rounded-full bg-current" />)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-sm text-fw-text-strong">
                  <span className="break-words">{option.label}</span>
                  {option.recommended && <span className="rounded bg-fw-accent-surface px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-fw-accent dark:bg-fw-accent-surface-strong/40">{t('questions.recommended')}</span>}
                </span>
                {option.description && <span className="mt-0.5 block break-words text-xs text-fw-text-muted">{option.description}</span>}
              </span>
              {onToggle && !compact && <kbd aria-hidden="true" className="hidden shrink-0 rounded border border-fw-border px-1 text-[10px] text-fw-text-muted sm:inline">{index + 1}</kbd>}
            </Row>
          )
        })}
      </div>
    </>
  )
}

/** A question answered with a credential, which is stored as a secret and not sent to the agent. */
function SecretQuestionBody({ question, value, onChange, inputId, compact, disabled }: {
  question: QuestionItem
  value: string
  onChange: (value: string) => void
  inputId: string
  compact: boolean
  disabled: boolean
}) {
  const { t, rich } = useI18n()
  const secret = question.secret!
  return (
    <fieldset className="min-w-0" disabled={disabled} data-question-secret={secret.name}>
      <legend className={`mb-2 whitespace-pre-wrap break-words font-medium text-fw-text-strong ${compact ? 'text-sm' : 'text-[15px]'}`}>{question.question}</legend>
      <div className="mb-2 flex min-w-0 items-start gap-1.5 text-xs text-fw-text-muted">
        <KeyRound size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
        <span className="min-w-0 break-words">
          {secret.description
            ? rich('questions.secretSavedDescription', { name: <span className="font-mono text-fw-text">{secret.name}</span>, description: secret.description })
            : rich('questions.secretSaved', { name: <span className="font-mono text-fw-text">{secret.name}</span> })}
        </span>
      </div>
      <label htmlFor={inputId} className="block text-xs text-fw-text-muted">{t('questions.value')}</label>
      <SecretInput id={inputId} value={value} onChange={onChange} className="mt-1" />
    </fieldset>
  )
}

/**
 * A resolved question set: every question stays readable whatever its outcome, muted, with its
 * answer below when it was answered, then the note (the answer's or skip's, or the close note).
 * The options as the form showed them, with any chosen ones marked, are one click away.
 */
export function QuestionOutcome({ record }: { record: QuestionRecord }) {
  const { t } = useI18n()
  const [options, setOptions] = useState(false)
  const answered = record.status === 'answered' && desktopRequestNode(record) === undefined
  const hasOptions = record.questions.some(question => question.options?.length)
  return (
    <div className="min-w-0 text-sm">
      {(
        <dl data-question-outcome="" className="flex flex-col gap-2.5">
          {record.questions.map((question, index) => {
            const entry = !record.answer?.viaMessage ? record.answer?.answers?.[index] : undefined
            const answer = describeQuestionAnswer(record, index)
            return (
              <div key={index} className="min-w-0">
                <dt className="text-fw-small text-fw-text-muted"><QuestionContent text={question.question} /></dt>
                {(answered || options && !!question.options?.length) && <dd className="mt-0.5 min-w-0 font-medium text-fw-text-strong">
                  {options && question.options?.length ? <>
                    <div className="mt-1 font-normal"><QuestionOptionRows question={question} selected={entry?.selected || []} compact /></div>
                    {entry?.text && <div className="mt-1"><QuestionContent text={entry.text} /></div>}
                    {answered && !record.answer?.viaMessage && !entry?.selected?.length && !entry?.text && <div className="mt-1 font-normal text-fw-text-muted">{t('questions.noAnswer')}</div>}
                  </> : <QuestionContent text={answer || t('questions.noAnswer')} viaMessage={record.answer?.viaMessage} />}
                </dd>}
              </div>
            )
          })}
          {record.answer?.note && <div className="text-fw-text-muted"><span className="text-fw-small">{t('questions.note')}</span><QuestionContent text={record.answer.note} /></div>}
        </dl>
      )}
      {record.status === 'closed' && record.closeNote && <div className="text-fw-text-muted"><QuestionContent text={record.closeNote} /></div>}
      {hasOptions && (
        <button type="button" aria-expanded={options} onClick={event => { event.stopPropagation(); setOptions(value => !value) }} className="mt-2 text-fw-small text-fw-text-muted hover:text-fw-text hover:underline">
          {options ? t('questions.hideOptions') : t('questions.showOptions')}
        </button>
      )}
    </div>
  )
}

function QuestionPreview({ questions }: { questions: QuestionItem[] }) {
  const { t, rich } = useI18n()
  const [details, setDetails] = useState(false)
  const hasDetails = questions.some(question => question.options?.some(option => option.description))
  return (
    <div className="flex flex-col gap-2 text-sm">
      {questions.map((question, index) => (
        <div key={index} className="min-w-0">
          <div className="whitespace-pre-wrap break-words font-medium text-fw-text-strong">{question.question}</div>
          {question.secret && (
            <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-fw-text-muted">
              <KeyRound size={13} aria-hidden="true" className="shrink-0" />
              <span className="min-w-0 truncate">{rich('questions.secret', { name: <span className="font-mono">{question.secret.name}</span> })}</span>
            </div>
          )}
          {!!question.options?.length && (
            <ul className="mt-1 flex flex-col gap-0.5 pl-1 text-fw-text-muted">
              {question.options.map(option => (
                <li key={option.label} className="min-w-0 break-words">
                  <span className="text-fw-text">{option.label}</span>
                  {option.recommended && <span className="ml-1.5 rounded bg-fw-accent-surface px-1 py-0.5 text-[10px] font-medium uppercase tracking-wide text-fw-accent dark:bg-fw-accent-surface-strong/40">{t('questions.recommended')}</span>}
                  {details && option.description && <span className="block text-xs">{option.description}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {hasDetails && (
        <button type="button" aria-expanded={details} onClick={event => { event.stopPropagation(); setDetails(value => !value) }} className="self-start text-xs text-fw-text-muted hover:text-fw-text hover:underline">
          {details ? t('questions.hideDetails') : t('questions.showDetails')}
        </button>
      )}
    </div>
  )
}

/**
 * The asking call's Markdown context, above its questions, in full: it reads in the flow of the
 * timeline (or of the dock body's scroll) with no height or scroll of its own.
 */
export function QuestionContextView({ text }: { text?: string }) {
  const { t } = useI18n()
  if (!text) return null
  return (
    <div data-question-context role="region" aria-label={t('questions.context')} className="mb-2 min-w-0 border-b border-fw-border-muted pb-2">
      <MessageMarkdownSurface><MarkdownContent citations={false} text={text} /></MessageMarkdownSurface>
    </div>
  )
}

/**
 * The Chat timeline's question cards, for the dock. `reachable` says whether the current view can
 * show a record's card: its asking message is in active history (Detailed, Grouped) or has a
 * seq to navigate to (Conversation). `reveal` brings the card into view: unchanged when it is
 * fully visible, otherwise with its top at the top of the visible timeline. The dock reveals when
 * the user expands it on a question, switches to one, or moves on to one after answering.
 */
export interface QuestionCardReveal {
  reachable: (record: QuestionRecord) => boolean
  reveal: (record: QuestionRecord) => void
}
export const QuestionCardRevealContext = createContext<QuestionCardReveal | null>(null)

/**
 * Whether a dock item's question has its card in this Chat's timeline: the Session's own ask_user
 * call that the view can reach. Asks from a ToolScript (no `callSeq`), cards compacted out of
 * active history and a simple-mode topic's descendants have none there, so the dock shows their
 * context itself.
 */
const hasTimelineCard = (item: DockItem, sessionId: string | undefined, cards: QuestionCardReveal | null): boolean =>
  item.kind === 'question' && item.sessionId === sessionId && item.record.callSeq !== undefined && !!cards?.reachable(item.record)

const cardClass = (tone: 'open' | 'waiting' | 'resolved') => `my-1 min-w-0 rounded-lg border px-3 py-2.5 ${
  tone === 'resolved' ? 'border-fw-border bg-fw-surface/60' : tone === 'waiting' ? 'border-fw-warning-border bg-fw-warning-surface/40 dark:bg-fw-warning-surface-strong/10' : 'border-fw-accent-border bg-fw-accent-surface/40 dark:bg-fw-accent-surface-strong/10'
}`

/**
 * Timeline presentation of an `ask_user` call: an answer card while open, its outcome after.
 * `headerEnd` (the request's usage badge) ends the header line, after the status.
 */
export function AskUserToolCard({ call, response, headerEnd }: { call: FunctionCall; response?: FunctionResponse; headerEnd?: ReactNode }) {
  const { t } = useI18n()
  const questions = useSessionQuestionsContext()
  const args = askUserArgs(call)
  const questionId = askUserQuestionId(args, response?.response)
  const record = useMemo(() => {
    if (!questions) return undefined
    if (questionId && questions.byId.has(questionId)) return questions.byId.get(questionId)
    if (!args?.close && call.id) return [...questions.byId.values()].find(item => item.toolCallId === call.id)
    return undefined
  }, [questions, questionId, call.id, args?.close])
  // Answered here already; the outcome comes with the next list, which can be late.
  const accepted = !!record && !!questions?.acceptedIds.has(record.id)
  const open = record?.status === 'open' && !accepted
  const cardRef = useDisplayedRequest(open && !questions?.readOnly ? questions?.sessionId : undefined, record?.id, true)
  const error = response?.response && typeof response.response === 'object' && (response.response as Record<string, unknown>).error
  if (typeof args?.close === 'string') {
    return (
      <div data-ask-user-close={args.close} className="my-1 flex min-w-0 items-center gap-1.5 px-1 text-xs text-fw-text-muted">
        <X size={13} aria-hidden="true" className="shrink-0" />
        <span className="shrink-0">{error ? t('questions.closeFailed') : t('questions.closed')}</span>
        {typeof args.closeNote === 'string' && args.closeNote && <span className="min-w-0 truncate">· {args.closeNote}</span>}
        {headerEnd && <span className="ml-auto flex shrink-0 items-center">{headerEnd}</span>}
      </div>
    )
  }
  // A request to share windows: the record's Node and reason, or the call's own.
  const requestNode = desktopRequestNode(record) ?? (!record && typeof args?.node === 'string' && !args.questions ? args.node : undefined)
  if (requestNode !== undefined) return <DesktopRequestCard node={requestNode} reason={record?.questions[0].question ?? (typeof args?.reason === 'string' ? args.reason : '')}
    record={record} mode={(response?.response as { mode?: unknown } | undefined)?.mode} failed={!!error} callId={call.id} headerEnd={headerEnd} />
  const asked = Array.isArray(args?.questions) ? (args!.questions as QuestionItem[]).filter(item => item && typeof item.question === 'string') : []
  // The record's context when it is still kept; otherwise the call's own argument.
  const context = record ? record.context : normalizeQuestionContext(args?.context)
  const waiting = !!record && questions?.waitingIds.has(record.id)
  const tone = !open ? 'resolved' : waiting ? 'waiting' : 'open'
  const answerable = tone !== 'resolved' && !questions?.readOnly
  // While it can be answered below, the card is one line: the dock above the composer holds the
  // questions and the form. The ask's context stays here, in the flow of the timeline.
  if (answerable && record && questions && !error) {
    return (
      <div ref={cardRef} data-ask-user-card={record.id} data-question-status="open" data-question-compact="" className={`${cardClass(tone)} cursor-pointer !py-2`}
        onClick={event => { if (!(event.target instanceof HTMLElement && event.target.closest('button'))) questions.requestDock(record.id) }}>
        <QuestionContextView text={context} />
        <div className="flex min-w-0 items-center gap-1.5 text-sm">
          <MessageCircleQuestion size={14} aria-hidden="true" className={`shrink-0 ${tone === 'waiting' ? 'text-fw-warning' : 'text-fw-accent'}`} />
          <span className={`shrink-0 font-medium ${tone === 'waiting' ? 'text-fw-warning' : 'text-fw-text-strong'}`}>{tone === 'waiting' ? t('questions.card.waiting') : t('questions.card.open', { count: record.questions.length })}</span>
          <span aria-hidden="true" className="shrink-0 text-fw-text-muted">·</span>
          <button type="button" data-question-answer-open={record.id} onClick={() => questions.requestDock(record.id)} className="min-w-0 truncate text-left text-fw-text hover:underline">{t('questions.answerBelow')}</button>
          {headerEnd && <span className="ml-auto flex shrink-0 items-center">{headerEnd}</span>}
        </div>
        {/* The questions themselves are in the form below; a screen reader still hears what is asked here. */}
        <span className="sr-only">{record.questions.map(question => question.question).join(' ')}</span>
      </div>
    )
  }
  return (
    <div data-ask-user-card={record?.id || call.id} data-question-status={accepted ? 'accepted' : record?.status || (error ? 'error' : 'pending')} className={`${cardClass(tone)} ${answerable ? 'cursor-pointer' : ''}`}
      onClick={answerable && record && questions ? event => { if (!(event.target instanceof HTMLElement && event.target.closest('button'))) questions.requestDock(record.id) } : undefined}>
      <header className="mb-2 flex min-w-0 items-center gap-1.5 text-xs text-fw-text-muted">
        <MessageCircleQuestion size={14} aria-hidden="true" className={`shrink-0 ${tone === 'waiting' ? 'text-fw-warning' : tone === 'open' ? 'text-fw-accent' : ''}`} />
        <span className="min-w-0 truncate">{t('questions.forYou', { count: asked.length })}</span>
        {tone === 'waiting' && <span className="ml-auto shrink-0 font-medium text-fw-warning">{t('questions.waitingForAnswer')}</span>}
        {tone === 'open' && <span className="ml-auto shrink-0">{t('questions.pending')}</span>}
        {tone === 'resolved' && record && !accepted && <span data-question-outcome-label="" className={`ml-auto shrink-0 ${record.status === 'answered' ? 'text-fw-text' : ''}`}>{questionOutcomeLabel(record)}</span>}
        {headerEnd && <span className={`flex shrink-0 items-center ${tone === 'resolved' && (!record || accepted) ? 'ml-auto' : ''}`}>{headerEnd}</span>}
      </header>
      <QuestionContextView text={context} />
      {error ? (
        <><QuestionPreview questions={asked} /><div className="mt-2 text-xs text-fw-danger">{t('questions.askFailed')}</div></>
      ) : record?.status === 'open' && questions ? (
        <>
          <QuestionPreview questions={record.questions} />
          {answerable && <button type="button" data-question-answer-open={record.id} onClick={() => questions.requestDock(record.id)}
            className="mt-2 inline-flex items-center gap-1 rounded-md border border-fw-border bg-fw-surface px-2.5 py-1 text-sm text-fw-text-strong hover:bg-fw-hover">
            {t('questions.answerBelow')}
          </button>}
        </>
      ) : record ? (
        <QuestionOutcome record={record} />
      ) : (
        <QuestionPreview questions={asked} />
      )}
    </div>
  )
}

/** Timeline card of a request to share windows: a line while it is open, then whether anything was shared. */
function DesktopRequestCard({ node, reason, record, mode, failed, callId, headerEnd }: { node: string; reason: string; record?: QuestionRecord; mode: unknown; failed: boolean; callId?: string; headerEnd?: ReactNode }) {
  const { t } = useI18n()
  const questions = useSessionQuestionsContext()
  const name = useNodeName(node)
  const accepted = !!record && !!questions?.acceptedIds.has(record.id)
  const open = record?.status === 'open' && !accepted
  const waiting = open && !!questions?.waitingIds.has(record.id)
  const answerable = open && !!questions && !questions.readOnly && record.canDecide !== false
  const cardRef = useDisplayedRequest(answerable ? questions.sessionId : undefined, record?.id, true)
  const outcome = open || accepted ? '' : failed ? '' : record ? questionOutcomeLabel(record) : mode === 'all' ? t('desktopSharing.outcome.all') : mode === 'off' ? t('desktopSharing.outcome.off') : ''
  const tint = waiting ? 'text-fw-warning' : open ? 'text-fw-accent' : 'text-fw-text-muted'
  return (
    <div ref={cardRef} data-ask-user-card={record?.id || callId} data-desktop-request-card="" data-question-status={record?.status || (failed ? 'error' : 'resolved')} className={`${cardClass(waiting ? 'waiting' : open ? 'open' : 'resolved')} ${answerable ? 'cursor-pointer !py-2' : ''}`}
      onClick={answerable ? event => { if (!(event.target instanceof HTMLElement && event.target.closest('button'))) questions.requestDock(record.id) } : undefined}>
      <div className={`flex min-w-0 items-center gap-1.5 ${answerable ? 'text-sm' : 'text-xs text-fw-text-muted'}`}>
        <AppWindow size={14} aria-hidden="true" className={`shrink-0 ${tint}`} />
        {answerable ? <>
          <span className={`shrink-0 font-medium ${waiting ? 'text-fw-warning' : 'text-fw-text-strong'}`}>{waiting ? t('desktopSharing.request.waiting') : t('desktopSharing.request.heading')}</span>
          <span aria-hidden="true" className="shrink-0 text-fw-text-muted">·</span>
          <button type="button" data-question-answer-open={record.id} onClick={() => questions.requestDock(record.id)} className="min-w-0 truncate text-left text-fw-text hover:underline">{t('desktopSharing.request.below')}</button>
          <span className="sr-only">{reason}</span>
        </> : <span className="min-w-0 truncate">{t('desktopSharing.request.card', { node: name })}</span>}
        {outcome && <span data-question-outcome-label="" className={`ml-auto shrink-0 ${record?.status === 'answered' ? 'text-fw-text' : ''}`}>{outcome}</span>}
        {headerEnd && <span className={`flex shrink-0 items-center ${outcome ? '' : 'ml-auto'}`}>{headerEnd}</span>}
      </div>
      {!answerable && reason && <div className="mt-1.5 min-w-0 whitespace-pre-wrap break-words text-fw-control text-fw-text">{reason}</div>}
      {open && !answerable && <div className="mt-1.5 text-fw-small text-fw-text-muted">{record.canDecide === false ? t('desktopSharing.request.waitingAdmin') : t('questions.waitingForAnswer')}</div>}
      {record?.status === 'closed' && record.closeNote && <div className="mt-1.5 text-fw-small text-fw-text-muted"><QuestionContent text={record.closeNote} /></div>}
      {failed && <div className="mt-1.5 text-xs text-fw-danger">{t('questions.askFailed')}</div>}
    </div>
  )
}

/**
 * One pending approval or open question in a dock. Items of another Session (a background task
 * of the current topic) name it in `ownerLabel`; answers always go to `sessionId`, its owner.
 */
export type DockItem = ({ kind: 'approval'; record: ToolApprovalRecord } | { kind: 'question'; record: QuestionRecord }) & {
  id: string
  sessionId: string
  waiting: boolean
  ownerLabel?: string
  submit?: (body: QuestionAnswerBody) => Promise<void>
  decide?: (body: ApprovalDecisionBody) => Promise<boolean>
}

const dockItemKey = (item: Pick<DockItem, 'sessionId' | 'id'>) => dockKey(item.sessionId, item.id)

// Simple mode names an approval by what it does, never by the tool.
const dockItemTitle = (item: DockItem, simple = false): string => item.kind === 'approval'
  ? simple ? approvalPlainSummary(item.record) : [toolActionLabel(item.record.tool) ?? approvalToolLabel(item.record.tool), item.record.summary].filter(Boolean).join(' · ')
  : item.record.questions[0]?.question || ''

function dockHeading(approvals: number, questions: number): string {
  if (!questions) return t('questions.dock.approvals', { count: approvals })
  if (!approvals) return t('questions.dock.questions', { count: questions })
  return t('questions.dock.requests', { count: approvals + questions })
}

/** The current Session's own dock items from its question state: approvals first, waited questions next. */
export function ownDockItems(questions: SessionQuestionsState | null): DockItem[] {
  if (!questions) return []
  return [
    ...questions.approvals.map(record => ({ kind: 'approval' as const, id: record.id, record, sessionId: questions.sessionId, waiting: true, decide: (body: ApprovalDecisionBody) => questions.decide(record.id, body) })),
    ...[...questions.open]
      .sort((a, b) => Number(questions.waitingIds.has(b.id)) - Number(questions.waitingIds.has(a.id)))
      .map(record => ({ kind: 'question' as const, id: record.id, record, sessionId: questions.sessionId, waiting: questions.waitingIds.has(record.id), submit: (body: QuestionAnswerBody) => questions.submit(record.id, body) })),
  ]
}

/**
 * Pinned dock above the composer, driven by Session state: pending tool approvals, which the
 * agent always waits on, then open questions answerable in place.
 */
export function QuestionDock({ isMobile = false, sendKeyMode = 'modEnter' }: { isMobile?: boolean; sendKeyMode?: SendKeyMode }) {
  const questions = useSessionQuestionsContext()
  const feedback = useApprovalDock(questions?.sessionId)
  return <>{feedback.notice}<QuestionDockView approvalDock={feedback} items={ownDockItems(questions)} resetKey={questions?.sessionId} isMobile={isMobile} sendKeyMode={sendKeyMode} /></>
}

/**
 * The dock itself for any set of items. A timeline card's request (`dockRequest` of the current
 * Session's question state) expands it on that item.
 */
export function QuestionDockView({ items, approvalDock, onRuleOpenChange, resetKey, isMobile = false, sendKeyMode = 'modEnter', simple = false, tabLimit, uncapped = false }: {
  items: DockItem[]
  approvalDock: ReturnType<typeof useApprovalDock>
  onRuleOpenChange?: (open: boolean) => void
  /** Tabs listed until "Show all" (the Session panel); the selected one is always listed. */
  tabLimit?: number
  /** The body takes its natural height and the container scrolls (the Session panel), instead of its own capped scroller. */
  uncapped?: boolean
  /** Simple mode's plain copy. */
  simple?: boolean
  /** A change (another Session) collapses the dock back to its default. */
  resetKey?: string
  isMobile?: boolean
  sendKeyMode?: SendKeyMode
}) {
  const { t } = useI18n()
  const questions = useSessionQuestionsContext()
  const cards = useContext(QuestionCardRevealContext)
  const approvals = items.filter(item => item.kind === 'approval').length
  // Questions count one by one, as the timeline card and the form's "Question 1 of 2" do.
  const questionCount = items.reduce((sum, item) => sum + (item.kind === 'question' ? item.record.questions.length : 0), 0)
  const waitingAny = items.some(item => item.waiting)
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [editingKey, setEditingKey] = useState<string | null>(null)
  useLayoutEffect(() => {
    if (!editingKey || !onRuleOpenChange) return
    onRuleOpenChange(true)
    return () => onRuleOpenChange(false)
  }, [editingKey, onRuleOpenChange])
  const [focusToken, setFocusToken] = useState(0)
  const [allTabs, setAllTabs] = useState(false)
  useEffect(() => { setExpanded(null); setSelectedKey(null); setEditingKey(null); setAllTabs(false) }, [resetKey])
  // Expansion kept after an answer lasts until the dock is empty.
  const empty = items.length === 0
  useEffect(() => { if (empty) setExpanded(null) }, [empty])
  const request = questions?.dockRequest
  const requestKey = request && questions ? dockItemKey({ sessionId: questions.sessionId, id: request.questionId }) : null
  useEffect(() => {
    if (!request || !requestKey) return
    setExpanded(true)
    setEditingKey(null)
    setSelectedKey(requestKey)
    setFocusToken(request.nonce)
  }, [request, requestKey])
  const current = items.find(item => dockItemKey(item) === selectedKey) || items[0]
  const currentKey = current ? dockItemKey(current) : null
  const submissions = useRequestSubmissions()
  const submission = currentKey ? submissions.get(currentKey) : undefined
  // Settled elsewhere, not by the decision just made here.
  const settled = editingKey !== null && editingKey !== currentKey && submissions.get(editingKey)?.state !== 'accepted'
  const isExpanded = expanded ?? waitingAny
  const pushed = usePushTarget()
  const matching = pushed && items.find(item => item.sessionId === pushed.session && item.id === pushed.request)
  const dockRef = useDisplayedRequest(isExpanded && !settled ? current?.sessionId : undefined, current?.id)
  useEffect(() => {
    if (!matching || !pushed || uncapped || !dockRef.current?.getClientRects().length) return
    const key = dockItemKey(matching)
    setSelectedKey(key)
    setEditingKey(null)
    setExpanded(true)
    requestReveal(key)
    clearPushTarget(pushed)
  }, [pushed, matching, uncapped, dockRef])
  // A user action that shows a question in the dock brings its card into view once the dock has
  // laid out (it shrinks the timeline). Automatic expansion and a card's own click don't.
  const [reveal, setReveal] = useState<{ key: string; nonce: number } | null>(null)
  const requestReveal = (key: string) => setReveal(previous => ({ key, nonce: (previous?.nonce ?? 0) + 1 }))
  // The item answered or skipped here; once it has left while still shown (not after a tab
  // switch), the dock has moved on to `current`.
  const answeredKeyRef = useRef<string | null>(null)
  const shownKeyRef = useRef<string | null>(null)
  const revealedRef = useRef(0)
  const currentRef = useRef(current)
  currentRef.current = current
  const ownSessionId = questions?.sessionId
  useLayoutEffect(() => {
    if (!reveal || reveal.nonce === revealedRef.current) return
    revealedRef.current = reveal.nonce
    const item = currentRef.current
    if (item?.kind === 'question' && dockItemKey(item) === reveal.key && hasTimelineCard(item, ownSessionId, cards)) cards?.reveal(item.record)
  }, [reveal, cards, ownSessionId])
  useLayoutEffect(() => {
    const answered = answeredKeyRef.current
    if (!answered || items.some(item => dockItemKey(item) === answered)) return
    answeredKeyRef.current = null
    if (shownKeyRef.current === answered && isExpanded && current?.kind === 'question' && hasTimelineCard(current, ownSessionId, cards)) cards?.reveal(current.record)
  }, [items, current, isExpanded, cards, ownSessionId])
  useLayoutEffect(() => { shownKeyRef.current = isExpanded ? currentKey : null })
  // A phone's keyboard shrinks the body after the field was focused, so the field is brought back into view.
  const bodyRef = useRef<HTMLDivElement>(null)
  const scrolls = !uncapped && isExpanded && !settled && !!current
  useEffect(() => {
    const body = bodyRef.current
    if (!scrolls || !body) return
    const observer = new ResizeObserver(() => {
      const field = document.activeElement
      if (isTextEntry(field) && body.contains(field)) field!.scrollIntoView({ block: 'nearest' })
    })
    observer.observe(body)
    return () => observer.disconnect()
  }, [scrolls])
  if (settled) return (
    <div role="status" data-approval-settled className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-fw-border bg-fw-surface px-3 py-2 text-fw-control text-fw-text">
      {t('approvals.alreadySettled')}
      <button type="button" className="fw-button foxwarm-touch-target" onClick={() => { setEditingKey(null); setSelectedKey(null); setExpanded(true) }}>{current ? t('approvals.next') : t('common.close')}</button>
    </div>
  )
  if (!current || !currentKey) return null
  // Alone in the dock, a request to share windows is named as one; among others it counts as a question.
  const sharingRequest = items.length === 1 && current.kind === 'question' && desktopRequestNode(current.record) !== undefined
  const Icon = approvals ? ShieldAlert : sharingRequest ? AppWindow : MessageCircleQuestion
  const itemFocus = currentKey === requestKey ? focusToken : 0
  const answer = async (body: QuestionAnswerBody) => {
    // Answering is a user action: the dock stays open on whatever remains.
    setExpanded(true)
    answeredKeyRef.current = currentKey
    try { if (current.submit) await current.submit(body) } catch (error) { answeredKeyRef.current = null; throw error }
  }
  return (
    <div ref={dockRef} data-question-dock data-question-dock-expanded={isExpanded ? 'true' : 'false'} className={`mb-2 min-w-0 rounded-lg border shadow-sm ${waitingAny ? 'border-fw-warning-border bg-fw-surface' : 'border-fw-accent-border bg-fw-surface'}`}>
      <button type="button" aria-expanded={isExpanded} onClick={() => { setExpanded(!isExpanded); if (!isExpanded) requestReveal(currentKey) }} className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-sm">
        <Icon size={16} aria-hidden="true" className={`shrink-0 ${waitingAny ? 'text-fw-warning' : 'text-fw-accent'}`} />
        <span className="shrink-0 font-medium text-fw-text-strong">{sharingRequest ? t('desktopSharing.request.heading') : dockHeading(approvals, questionCount)}</span>
        {!isExpanded && <span className="min-w-0 truncate text-fw-text-muted">· {current.ownerLabel ? `${current.ownerLabel}: ` : ''}{dockItemTitle(current, simple)}</span>}
        {/* No waiting label here: the runtime line and the timeline card already say the turn waits. */}
        <ChevronDown size={14} aria-hidden="true" className={`ml-auto shrink-0 text-fw-text-muted ${isExpanded ? 'rotate-180' : ''}`} />
      </button>
      {isExpanded && (
        <div ref={bodyRef} data-question-dock-body
          // The space below is content, not padding: the sticky buttons (DockActions) stop at padding, and text would show under them.
          className={`${uncapped ? '' : 'max-h-[min(55vh,28rem)] scroll-pb-[calc(var(--dock-actions-height,57px)+0.5rem)] overflow-y-auto '}border-t border-fw-border px-3 pt-2 after:block after:h-3 after:content-['']`}>
          {items.length > 1 && (
            <div role="tablist" aria-label={t('questions.dock.tabs')} className="mb-2 flex flex-wrap gap-1">
              {items.map((item, index) => ({ item, index })).filter(({ item, index }) => allTabs || tabLimit === undefined || index < tabLimit || dockItemKey(item) === currentKey).map(({ item, index }) => (
                <button key={dockItemKey(item)} type="button" role="tab" aria-selected={dockItemKey(item) === currentKey} data-dock-item={item.kind} data-dock-item-session={item.sessionId} onClick={() => { if (dockItemKey(item) !== currentKey) setEditingKey(null); setSelectedKey(dockItemKey(item)); requestReveal(dockItemKey(item)) }}
                  className={`max-w-[12rem] truncate rounded-md px-2 py-1 text-xs ${dockItemKey(item) === currentKey ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/30' : 'text-fw-text-muted hover:bg-fw-hover'}`}
                  title={item.ownerLabel ? `${item.ownerLabel}: ${dockItemTitle(item, simple)}` : dockItemTitle(item, simple)}>
                  {item.waiting ? '● ' : ''}{index + 1}. {item.ownerLabel ? `${item.ownerLabel}: ` : ''}{item.kind === 'approval' ? simple ? approvalFileLabel(item.record) || dockItemTitle(item, simple) : approvalTabLabel(item.record) : dockItemTitle(item, simple)}
                </button>
              ))}
            </div>
          )}
          {!allTabs && tabLimit !== undefined && items.length > tabLimit && (
            <button type="button" data-dock-show-all onClick={() => setAllTabs(true)}
              className="-mt-1 mb-2 rounded-md px-2 py-1 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong">
              {t('questions.dock.showAll', { count: items.length })}
            </button>
          )}
          {current.ownerLabel && !(simple && current.kind === 'approval') && (
            <div data-dock-item-owner className="mb-1.5 min-w-0 truncate text-xs font-medium text-fw-text-muted" title={current.ownerLabel}>
              {current.kind === 'approval' ? t('questions.dock.approvalFrom', { name: current.ownerLabel }) : t('questions.dock.questionFrom', { name: current.ownerLabel })}
            </div>
          )}
          {current.kind === 'approval' ? (
            <ApprovalDecisionForm key={currentKey} record={current.record} sessionId={current.sessionId} submission={submission} focusToken={itemFocus}
              adding={editingKey === currentKey} lastView={approvalDock.lastView}
              setAdding={open => { setSelectedKey(currentKey); setEditingKey(open ? currentKey : null) }}
              onDecide={async body => {
                if (current.decide && !await current.decide(body)) approvalDock.failed()
                setEditingKey(key => key === currentKey ? null : key)
              }}
              remaining={approvals - 1} simple={simple} lead={simple ? current.ownerLabel ? t('questions.dock.approvalFrom', { name: current.ownerLabel }) : t('simple.dock.approvalNeeded') : undefined} />
          ) : (
            <>
              {!current.waiting && <div className="mb-1 text-xs text-fw-text-muted">{simple ? t('simple.dock.keepsWorking') : t('questions.agentKeepsWorking')}</div>}
              {desktopRequestNode(current.record) !== undefined
                ? <DesktopAccessRequest key={currentKey} record={current.record} submission={submission} focusToken={itemFocus} onSubmit={answer} />
                : <QuestionAnswerForm key={currentKey} sessionId={current.sessionId} record={current.record} submission={submission} compact={isMobile} sendKeyMode={sendKeyMode} focusToken={itemFocus} onSubmit={answer}
                  context={hasTimelineCard(current, ownSessionId, cards) ? undefined : <QuestionContextView text={current.record.context} />} />}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** Structured answer metadata stored on the answering user message. */
export interface QuestionAnswerMeta {
  questionId?: string
  questionIds?: string[]
  status?: 'answered' | 'skipped'
  questions?: string[]
  answers?: Array<{ selected?: string[]; text?: string; secret?: string; shared?: true }>
  /** The Node of a request to share windows. */
  desktopAccess?: { node: string }
  note?: string
  viaMessage?: boolean
}

/** The model-facing marker on a message that answered a waited question; the bubble shows its own label. */
export const isQuestionAnswerMarker = (system: string): boolean => /^\s*<foxwarm-system\b[^>]*\bkind="question-answer"/.test(system)

export function isStructuredQuestionAnswer(meta: unknown): meta is QuestionAnswerMeta {
  return !!meta && typeof meta === 'object' && typeof (meta as QuestionAnswerMeta).questionId === 'string' && !(meta as QuestionAnswerMeta).viaMessage
}

/** User-bubble content for a card or dock answer: question and answer pairs, without protocol text. */
export function QuestionAnswerBubble({ answer }: { answer: QuestionAnswerMeta }) {
  const { t } = useI18n()
  const questions = useSessionQuestionsContext()
  const texts = answer.questions?.length ? answer.questions : questions?.byId.get(answer.questionId || '')?.questions.map(item => item.question) || []
  const skipped = answer.status === 'skipped'
  const sharing = !!answer.desktopAccess
  return (
    <div data-question-answer-bubble={skipped ? 'skipped' : 'answered'} className="flex min-w-0 flex-col gap-2 text-sm">
      {skipped && !sharing && <div className="font-medium">{t('questions.skipped', { count: texts.length })}</div>}
      {texts.map((question, index) => {
        const entry = answer.answers?.[index]
        const value = entry?.secret ? storedSecretLabel(entry.secret) : [...(entry?.selected || []), ...(entry?.text ? [entry.text] : [])].join('; ')
        // The question is a small label; the answer reads as the message. Pairs are divided by a hairline.
        return (
          <div key={index} className={`min-w-0 ${index > 0 ? 'border-t border-fw-user-text/20 pt-2' : ''}`}>
            <div className="text-fw-small opacity-70"><QuestionContent text={question} userBubble /></div>
            {sharing ? <div className="font-medium">{t(skipped ? 'desktopSharing.outcome.notShared' : 'desktopSharing.outcome.shared')}</div>
              : !skipped && <div className="font-medium"><QuestionContent text={value || t('questions.noAnswer')} userBubble /></div>}
          </div>
        )
      })}
      {answer.note && <div className="text-xs"><span className="opacity-75">{t('questions.noteLabel')}</span><QuestionContent text={answer.note} userBubble /></div>}
    </div>
  )
}
