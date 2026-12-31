// An agent's request to share windows (`desktop_request_access`), answered in the question dock.
import { useEffect, useRef, useState } from 'react'
import { sharedCount, useDesktopSharing } from '../desktopSharing'
import { answerFailureText, type QuestionAnswerBody, type QuestionRecord } from '../sessionQuestions'
import type { RequestSubmission } from '../requestSubmissions'
import { useNodeDirectoryState } from '../useNodeDirectory'
import { useI18n } from '../i18n/react'
import { DesktopWindowPicker } from './DesktopSharing'
import DockActions from './DockActions'

/** A Node's display name where this page knows it; the ID otherwise. */
export const useNodeName = (nodeId: string) => useNodeDirectoryState(state => state.nodes.find(node => node.id === nodeId)?.displayName) || nodeId

/**
 * What the agent asks for. The words are the agent's own, so they are quoted under a label that
 * says so, apart from the interface's text.
 */
function RequestReason({ node, reason }: { node: string; reason: string }) {
  const { t } = useI18n()
  const name = useNodeName(node)
  return (
    <>
      <p className="break-words text-sm font-medium text-fw-text-strong">{t('desktopSharing.request.wants', { node: name })}</p>
      <figure data-desktop-reason className="mt-2 min-w-0">
        <figcaption className="text-fw-small text-fw-text-muted">{t('desktopSharing.request.reason')}</figcaption>
        <blockquote className="mt-0.5 whitespace-pre-wrap break-words border-l-2 border-fw-border-strong pl-2.5 text-sm text-fw-text">{reason}</blockquote>
      </figure>
    </>
  )
}

/**
 * The dock's form for a request. Sharing takes effect at once, window by window; Done then tells
 * the agent that something is shared, or skips when nothing is, as the computer says at that
 * moment. The agent never learns titles.
 */
export default function DesktopAccessRequest({ record, onSubmit, submission, focusToken = 0 }: {
  record: QuestionRecord
  onSubmit: (body: QuestionAnswerBody) => Promise<void>
  /** The answer last sent, also before this form was mounted. */
  submission?: RequestSubmission
  focusToken?: number
}) {
  const { question: reason, desktopAccess } = record.questions[0]
  const node = desktopAccess!.node
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!focusToken) return
    rootRef.current?.scrollIntoView({ block: 'nearest' })
    rootRef.current?.focus({ preventScroll: true })
  }, [focusToken])
  const { t } = useI18n()
  return (
    <div ref={rootRef} tabIndex={-1} data-desktop-request={record.id} className="min-w-0 outline-none">
      <RequestReason node={node} reason={reason} />
      {record.canDecide === false
        ? <p data-desktop-waiting className="mt-3 text-fw-small text-fw-text-muted">{t('desktopSharing.request.waitingAdmin')}</p>
        : <RequestChoice node={node} submission={submission} onSubmit={onSubmit} />}
    </div>
  )
}

function RequestChoice({ node, submission, onSubmit }: { node: string; submission?: RequestSubmission; onSubmit: (body: QuestionAnswerBody) => Promise<void> }) {
  const { t } = useI18n()
  const sharing = useDesktopSharing(node, { listWindows: true })
  // Done asks the computer first.
  const [checking, setChecking] = useState(false)
  const sending = checking || submission?.state === 'sending'
  const error = !checking && submission?.state === 'failed' ? answerFailureText(submission.error) : null
  const { status } = sharing
  const mode = sharing.failure ? undefined : status?.mode
  const send = async (skip: boolean) => {
    setChecking(true)
    try {
      if (!skip) {
        const now = await sharing.check()
        // The card says why, and leaves Retry and Skip.
        if (!now || now.mode === 'off') return
        skip = now.mode === 'selected' && !sharedCount(now)
      }
      await onSubmit(skip ? { skip: true } : { answers: [{ shared: true }] })
    } catch { /* `submission` has the failure. */ }
    finally { setChecking(false) }
  }
  const disabled = sending || sharing.pending !== null
  return (
    <>
      <div className="mt-3">
        <DesktopWindowPicker sharing={sharing} locked={sending} hint={t('desktopSharing.request.hint')} modeText={mode => t(mode === 'all' ? 'desktopSharing.request.all' : 'desktopSharing.request.off')} />
      </div>
      <DockActions className="mt-3">
        {error && <div role="alert" className="w-full text-xs text-fw-danger">{error}</div>}
        <button type="button" data-desktop-skip disabled={disabled} onClick={() => void send(true)} className="fw-button fw-button-ghost foxwarm-touch-target">{t('questions.skip')}</button>
        <span className="flex-1" />
        <button type="button" data-desktop-done disabled={disabled || !mode || mode === 'off'} onClick={() => void send(false)} className="fw-button fw-button-primary foxwarm-touch-target">
          {sending ? t('approvals.sending') : t('desktopSharing.done')}
        </button>
      </DockActions>
    </>
  )
}
