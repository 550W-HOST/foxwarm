import { Component, createContext, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Lightbulb, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { sessionAgent } from '../agentTransfers'
import {
  openProposals,
  latestReviewRuns,
  ProposalRouteError,
  proposalsApi,
  refreshProposalSummary,
  useProposalSummary,
  useSessionReviewRequests,
  type ReviewRun,
} from '../proposals'
import { reviewOutcomeDetail, runStatusLabel } from './proposalLabels'

/** Reviews one block of the Session; provided only where the administrator can review. */
export const ReviewBlockContext = createContext<((blockId: number) => void) | null>(null)

type Notice =
  | { kind: 'off'; agent: string; range?: string }
  | { kind: 'nothing' }
  | { kind: 'error'; message: string }
  | { kind: 'finished'; run: ReviewRun }

/** Where this bar's knowledge of the review comes from. */
type Watch =
  | { kind: 'idle' }
  // Started or cancelled here: the summary is trusted from read `from` on.
  | { kind: 'local'; from: number }
  // Seen running in the summary: when it no longer lists this Session, the review finished.
  | { kind: 'summary' }

/**
 * A Session's review status, above its conversation: a running review with a cancel action, then
 * what it produced. A review writes nothing to the Session; whether it runs comes from the shared
 * installation-wide summary, so opening a Session sends no request. The Session's review route is
 * read once, for the result, after a review this bar showed has finished. It shows nothing while no
 * review runs and none was asked for here.
 */
export default function SessionReviewBar({ sessionId, agent }: { sessionId: string; agent?: string | null }) {
  return <ReviewBarBoundary><ReviewBar sessionId={sessionId} agent={agent || sessionAgent(sessionId)} /></ReviewBarBoundary>
}

// The bar is secondary to the conversation: if it ever fails to render, it disappears instead of
// taking the Chat with it.
class ReviewBarBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: unknown) { console.warn('Session review bar failed', error) }
  render() { return this.state.failed ? null : this.props.children }
}

function ReviewBar({ sessionId, agent }: { sessionId: string; agent: string }) {
  const { t } = useI18n()
  const summary = useProposalSummary()
  const listed = summary.reviewing.includes(sessionId)
  const [watch, setWatch] = useState<Watch>({ kind: 'idle' })
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState(false)
  // Chat keys the bar by Session, so state never carries over; this only drops late answers.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Until a read issued after the local start returns, the start's own answer stands.
  const trusted = watch.kind !== 'local' || summary.request >= watch.from
  const running = watch.kind === 'local' ? !trusted || listed : listed

  useEffect(() => {
    if (!trusted) return
    if (listed) {
      if (watch.kind !== 'summary') { setWatch({ kind: 'summary' }); setNotice(null) }
      return
    }
    if (watch.kind === 'idle') return
    setWatch({ kind: 'idle' })
    proposalsApi.review(sessionId).then(status => {
      const run = latestReviewRuns(status)[0]
      if (mounted.current && run) setNotice({ kind: 'finished', run })
    }).catch(() => {})
  }, [listed, sessionId, trusted, watch.kind])

  const start = useCallback(async (range?: string, enable = false) => {
    setBusy(true); setNotice(null)
    try {
      if (enable) await proposalsApi.settings(agent, { review: true })
      const status = await proposalsApi.startReview(sessionId, range)
      setWatch(status?.running === true ? { kind: 'local', from: refreshProposalSummary() } : { kind: 'idle' })
    } catch (cause) {
      if (cause instanceof ProposalRouteError && cause.code === 'REVIEW_OFF') setNotice({ kind: 'off', agent, range })
      else if (cause instanceof ProposalRouteError && cause.code === 'REVIEW_NOTHING_NEW') setNotice({ kind: 'nothing' })
      else if (cause instanceof ProposalRouteError && cause.code === 'REVIEW_RUNNING') setWatch({ kind: 'local', from: refreshProposalSummary() })
      else setNotice({ kind: 'error', message: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setBusy(false)
    }
  }, [agent, sessionId])
  useSessionReviewRequests(sessionId, range => { void start(range) })

  // Cancelling is asynchronous; the review leaves the summary when it has stopped.
  const cancel = async () => {
    setBusy(true)
    try {
      await proposalsApi.cancelReview(sessionId)
      setWatch({ kind: 'local', from: refreshProposalSummary() })
    } catch (cause) {
      setNotice({ kind: 'error', message: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setBusy(false)
    }
  }

  const dismiss = <button type="button" className="ml-auto shrink-0 rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text" aria-label={t('proposals.review.dismiss')} data-tooltip onClick={() => setNotice(null)}><X size={14} /></button>
  const frame = (tone: string, children: React.ReactNode) => <div data-session-review={tone} role="status"
    className={`sticky top-0 z-20 flex items-center gap-2 border-b px-4 py-2 text-sm ${tone === 'warning' ? 'border-fw-warning/30 bg-fw-warning-surface text-fw-text dark:bg-fw-warning-surface-strong/20' : tone === 'danger' ? 'border-fw-danger/30 bg-fw-danger-surface text-fw-danger dark:bg-fw-danger-surface-strong/20' : 'border-fw-border bg-fw-surface text-fw-text'}`}>
    <Lightbulb size={15} className="shrink-0 text-fw-accent" aria-hidden="true" />{children}</div>

  if (running) return frame('running', <>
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
  const outcomeDetail = reviewOutcomeDetail(run)
  return frame(run.status === 'failed' || run.status === 'partial' ? 'warning' : 'neutral', <>
    <span className="min-w-0 break-words" data-session-review-result={run.status}>
      {outcomeDetail ? <>{runStatusLabel(run.status)} · {outcomeDetail}</>
        : run.status === 'cancelled' ? t('proposals.review.cancelled')
        : run.status === 'failed' || run.status === 'partial' ? <>{run.status === 'failed' ? t('proposals.review.failed') : t('proposals.run.partial')}{run.detail && <> {run.detail}</>}</>
          : ids.length > 0 ? t('proposals.review.produced', { count: ids.length })
            : t('proposals.review.none')}
    </span>
    {ids.length > 0 && <button type="button" className="shrink-0 text-fw-small text-fw-accent hover:underline" data-session-review-show onClick={() => openProposals({ ids })}>{outcomeDetail ? t('proposals.run.viewNew') : t('proposals.review.show')}</button>}
    {dismiss}
  </>)
}
