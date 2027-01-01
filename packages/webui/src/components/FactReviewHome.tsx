import { useCallback, useState } from 'react'
import { ChevronRight, Lightbulb } from 'lucide-react'
import { ProposalChip, reviewOutcomeDetail, runStatusLabel } from './proposalLabels'
import { formatDateTime } from '../i18n'
import { useI18n } from '../i18n/react'
import { openProposals, proposalsApi, useProposalRead, type ReviewRun } from '../proposals'
import './ProposalsView.css'

/** An Agent's fact-review Session: fact promotion runs as it and leaves its conversation empty. */
export const isFactReviewSession = (sessionId: string) => sessionId.split('/').pop() === 'fact-review'

/** What a fact-review Session shows instead of an empty conversation: what it is for, and its runs. */
export default function FactReviewHome({ agent }: { agent: string }) {
  const { t } = useI18n()
  const read = useCallback((signal: AbortSignal) => proposalsApi.runs({ agent, kind: 'facts' }, signal), [agent])
  const { value, error, reload } = useProposalRead(read)
  // Older pages, under the newest one that keeps itself current.
  const [older, setOlder] = useState<{ runs: ReviewRun[]; more: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [moreError, setMoreError] = useState('')
  const known = new Set(value?.runs.map(run => run.id))
  const runs = value ? [...value.runs, ...(older?.runs.filter(run => !known.has(run.id)) ?? [])] : []
  const more = async () => {
    setBusy(true); setMoreError('')
    try {
      const page = await proposalsApi.runs({ agent, kind: 'facts', before: runs[runs.length - 1].startedAt })
      setOlder(current => ({ runs: [...(current?.runs ?? []), ...page.runs], more: page.more }))
    } catch (cause) {
      setMoreError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  return <div data-fact-review-home className="mx-auto w-full max-w-[640px] py-6 text-fw-control text-fw-text">
    <div className="mb-4 flex items-start gap-3">
      <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-fw-surface-sunken text-fw-text-muted"><Lightbulb size={18} /></span>
      <div className="min-w-0"><h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('proposals.source.facts')}</h2>
        <p className="mt-0.5 text-fw-text-muted">{t('proposals.factHome.about', { agent })}</p></div>
    </div>
    {error && !value ? <p role="alert" className="text-fw-danger">{error} <button type="button" className="text-fw-accent hover:underline" onClick={reload}>{t('common.retry')}</button></p>
      : !value ? <p role="status" className="text-fw-text-muted">{t('common.loading')}</p>
      : runs.length === 0 ? <p className="text-fw-text-muted">{t('proposals.agent.noRuns')}</p>
      : <ul className="overflow-hidden rounded-fw-md border border-fw-border-muted bg-fw-surface">{runs.map(run => {
        const detail = reviewOutcomeDetail(run) ?? run.detail
        return <li key={run.id} className="border-b border-fw-border-muted last:border-b-0">
          <button type="button" data-fact-review-run={run.id} className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors duration-fw hover:bg-fw-hover" onClick={() => openProposals({ runId: run.id })}>
            <span className="min-w-0 flex-1"><span className="flex flex-wrap items-center gap-2">
              <time dateTime={new Date(run.startedAt).toISOString()} className="font-medium text-fw-text-strong">{formatDateTime(run.startedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
              <ProposalChip tone={run.status}>{runStatusLabel(run.status)}</ProposalChip></span>
              {detail && <span className="mt-0.5 block text-fw-small text-fw-text-muted [overflow-wrap:anywhere]">{detail}</span>}</span>
            <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-fw-text-muted" />
          </button>
        </li>
      })}</ul>}
    {moreError && <p role="alert" className="mt-3 text-fw-danger">{moreError}</p>}
    {runs.length > 0 && (older ?? value)?.more && <button type="button" className="fw-button mt-3" disabled={busy} onClick={() => void more()}>{t('proposals.process.showMore')}</button>}
  </div>
}
