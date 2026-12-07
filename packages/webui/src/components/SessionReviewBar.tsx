import { createContext, useCallback, useEffect, useRef, useState } from 'react'
import { Lightbulb, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import {
  openProposals,
  ProposalRouteError,
  proposalsApi,
  useProposalChanges,
  useSessionReviewRequests,
  type ReviewRun,
  type ReviewStatus,
} from '../proposals'

/** Reviews one block of the Session; provided only where the administrator can review. */
export const ReviewBlockContext = createContext<((blockId: number) => void) | null>(null)

type Notice =
  | { kind: 'off'; agent: string; range?: string }
  | { kind: 'nothing' }
  | { kind: 'error'; message: string }
  | { kind: 'finished'; run: ReviewRun }

/**
 * A Session's review status, above its conversation: a running review with a cancel action, then
 * what it produced. A review writes nothing to the Session, so this reads the review routes and
 * rereads on `proposals-changed`. It shows nothing while no review runs and none was asked for here.
 */
export default function SessionReviewBar({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  const [status, setStatus] = useState<ReviewStatus | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState(false)
  const watching = useRef(false)
  const wasRunning = useRef(false)
  const generation = useRef(0)

  const apply = useCallback((next: ReviewStatus) => {
    setStatus(next)
    if (wasRunning.current && !next.running && next.runs[0]) setNotice({ kind: 'finished', run: next.runs[0] })
    wasRunning.current = next.running
    watching.current = next.running
  }, [])

  const read = useCallback(() => {
    const current = ++generation.current
    proposalsApi.review(sessionId).then(next => { if (current === generation.current) apply(next) }).catch(() => {})
  }, [apply, sessionId])

  useEffect(() => {
    setStatus(null); setNotice(null); wasRunning.current = false; watching.current = false
    read()
  }, [read])
  useProposalChanges(() => { if (watching.current) read() })

  const start = useCallback(async (range?: string, enable = false) => {
    setBusy(true); setNotice(null)
    try {
      if (enable && status) await proposalsApi.settings(status.agent, { review: true })
      watching.current = true
      apply(await proposalsApi.startReview(sessionId, range))
    } catch (cause) {
      watching.current = false
      if (cause instanceof ProposalRouteError && cause.code === 'REVIEW_OFF') setNotice({ kind: 'off', agent: status?.agent || sessionId.split('/')[0], range })
      else if (cause instanceof ProposalRouteError && cause.code === 'REVIEW_NOTHING_NEW') setNotice({ kind: 'nothing' })
      else if (cause instanceof ProposalRouteError && cause.code === 'REVIEW_RUNNING') read()
      else setNotice({ kind: 'error', message: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setBusy(false)
    }
  }, [apply, read, sessionId, status])
  useSessionReviewRequests(sessionId, range => { void start(range) })

  const cancel = async () => {
    setBusy(true)
    try {
      apply(await proposalsApi.cancelReview(sessionId))
    } catch (cause) {
      setNotice({ kind: 'error', message: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setBusy(false)
    }
  }

  const dismiss = <button type="button" className="ml-auto shrink-0 rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text" aria-label={t('proposals.review.dismiss')} onClick={() => setNotice(null)}><X size={14} /></button>
  const frame = (tone: string, children: React.ReactNode) => <div data-session-review={tone} role="status"
    className={`sticky top-0 z-20 flex items-center gap-2 border-b px-4 py-2 text-sm ${tone === 'warning' ? 'border-fw-warning/30 bg-fw-warning-surface text-fw-text dark:bg-fw-warning-surface-strong/20' : tone === 'danger' ? 'border-fw-danger/30 bg-fw-danger-surface text-fw-danger dark:bg-fw-danger-surface-strong/20' : 'border-fw-border bg-fw-surface text-fw-text'}`}>
    <Lightbulb size={15} className="shrink-0 text-fw-accent" aria-hidden="true" />{children}</div>

  if (status?.running) return frame('running', <>
    <span className="min-w-0 truncate">{t('proposals.review.running')}</span>
    <button type="button" className="ml-auto shrink-0 rounded border border-fw-border px-2 py-0.5 text-xs hover:bg-fw-hover" data-session-review-cancel disabled={busy} onClick={() => void cancel()}>{t('proposals.review.cancel')}</button>
  </>)
  if (!notice) return null
  if (notice.kind === 'off') return frame('warning', <>
    <span className="min-w-0">{t('proposals.review.off', { agent: notice.agent })}</span>
    <button type="button" className="shrink-0 rounded bg-fw-accent px-2 py-0.5 text-xs text-fw-accent-text" data-session-review-enable disabled={busy} onClick={() => void start(notice.range, true)}>{t('proposals.review.enableAndStart')}</button>
    {dismiss}
  </>)
  if (notice.kind === 'nothing') return frame('neutral', <><span className="min-w-0">{t('proposals.review.nothingNew')}</span>{dismiss}</>)
  if (notice.kind === 'error') return frame('danger', <><span className="min-w-0 break-words">{notice.message}</span>{dismiss}</>)
  const run = notice.run
  const ids = run.proposalIds ?? []
  return frame(run.status === 'failed' || run.status === 'partial' ? 'warning' : 'neutral', <>
    <span className="min-w-0" data-session-review-result={run.status}>
      {run.status === 'cancelled' ? t('proposals.review.cancelled')
        : run.status === 'failed' ? t('proposals.review.failed')
          : ids.length > 0 ? t('proposals.review.produced', { count: ids.length })
            : t('proposals.review.none')}
    </span>
    {ids.length > 0 && <button type="button" className="shrink-0 text-xs text-fw-accent hover:underline" data-session-review-show onClick={() => openProposals({ ids })}>{t('proposals.review.show')}</button>}
    {dismiss}
  </>)
}
