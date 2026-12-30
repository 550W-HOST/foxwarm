import { useCallback, useState } from 'react'
import { X } from 'lucide-react'
import Select from './Select'
import Switch from './Switch'
import { formatDateTime } from '../i18n'
import { useI18n } from '../i18n/react'
import { proposalsApi, useProposalRead, type AgentReview } from '../proposals'
import { ProposalChip, reviewOutcomeDetail, runKindLabel, runStatusLabel } from './proposalLabels'

function Toggle({ checked, disabled, label, onChange, data }: { checked: boolean; disabled?: boolean; label: string; onChange: (value: boolean) => void; data: string }) {
  return <Switch checked={checked} aria-label={label} disabled={disabled} data-proposal-setting={data} onChange={onChange} />
}

/** An Agent's review switch, weekly fact promotion, a manual fact-promotion run and its run history. */
export default function AgentReviewPanel({ agent, agents, onAgentChange, onClose, onOpenProposals, onOpenRun, onOpenSession }: {
  agent: string
  agents: string[]
  onAgentChange: (agent: string) => void
  onClose: () => void
  onOpenProposals: (ids: string[]) => void
  onOpenRun: (id: string) => void
  onOpenSession?: (sessionId: string) => void
}) {
  const { t } = useI18n()
  const read = useCallback((signal: AbortSignal) => proposalsApi.agent(agent, signal), [agent])
  const { value, error: loadError, loading, setValue, reload } = useProposalRead<AgentReview>(read)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try {
      await action()
      reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const update = (body: { review?: boolean; facts?: 'weekly' | 'off' }) => act(async () => {
    const next = await proposalsApi.settings(agent, body)
    setValue(current => current ? { ...current, ...next } : current)
  })

  const family = value?.family.filter(name => name !== agent) ?? []

  return <aside data-proposal-agent-panel={agent} aria-label={t('proposals.agent.title')} aria-busy={loading} className="tasks-detail-panel text-fw-text">
    <div className="tasks-detail-head mb-4 flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{t('proposals.agent.title')}</h3>
      <button type="button" className="task-button task-icon-button" aria-label={t('proposals.detail.close')} data-tooltip onClick={onClose}><X className="h-4 w-4" /></button>
    </div>
    <Select variant="toolbar" data-proposal-agent-select aria-label={t('proposals.filter.agent')} value={agent} onChange={onAgentChange} className="w-full" options={agents.map(name => ({ value: name, label: name }))} />
    {loading && !value ? <p role="status" className="mt-4 text-sm text-fw-text-muted">{t('proposals.detail.loading')}</p>
      : loadError && !value ? <p role="alert" className="mt-4 text-sm text-fw-danger">{loadError}</p>
      : value && <>
        {!value.review && <p className="proposals-banner" data-tone="warning" data-proposal-review-off>{t('proposals.agent.offBanner')}</p>}
        <div className="proposals-switch">
          <div><span className="font-medium">{t('proposals.agent.review')}</span><p>{t('proposals.agent.reviewHint')}</p></div>
          <Toggle data="review" label={t('proposals.agent.review')} checked={value.review} disabled={busy} onChange={review => void update({ review })} />
        </div>
        <div className="proposals-switch">
          <div><span className="font-medium">{t('proposals.agent.weeklyFacts')}</span><p>{t('proposals.agent.weeklyFactsHint')}</p></div>
          <Toggle data="facts" label={t('proposals.agent.weeklyFacts')} checked={value.facts === 'weekly'} disabled={busy || !value.review} onChange={weekly => void update({ facts: weekly ? 'weekly' : 'off' })} />
        </div>
        {family.length > 0 && <p className="mt-3 text-xs text-fw-text-muted">{t('proposals.agent.family', { agents: family.join(', ') })}</p>}
        <div className="proposals-actions">
          {value.factsRunning
            ? <>
              <span className="inline-flex items-center gap-2 text-xs text-fw-text-muted" role="status"><ProposalChip tone="running">{t('proposals.run.running')}</ProposalChip>{t('proposals.agent.factsRunning')}</span>
              <button type="button" className="task-button" data-proposal-facts-cancel disabled={busy} onClick={() => void act(() => proposalsApi.cancelFacts(agent))}>{t('common.cancel')}</button>
            </>
            : <button type="button" className="task-button" data-proposal-facts-run disabled={busy || !value.review} onClick={() => void act(() => proposalsApi.runFacts(agent))}>{t('proposals.agent.runFacts')}</button>}
        </div>
        {error && <p role="alert" className="mt-3 text-sm text-fw-danger">{error}</p>}
        <h4 className="proposals-section-title">{t('proposals.agent.runs')}</h4>
        {value.runs.length === 0 ? <p className="text-xs text-fw-text-muted">{t('proposals.agent.noRuns')}</p> : <table className="proposals-runs" data-proposal-runs>
          <tbody>{value.runs.map(run => {
            const outcomeDetail = reviewOutcomeDetail(run)
            const detail = outcomeDetail ?? (run.status !== 'done' || run.kind === 'facts' ? run.detail : null)
            return <tr key={run.id} data-proposal-run={run.status} data-proposal-run-id={run.id}>
              <td>
                <div className="flex flex-wrap items-center gap-2">
                  <ProposalChip tone={run.status}>{runStatusLabel(run.status)}</ProposalChip>
                  <span>{runKindLabel(run.kind)}</span>
                </div>
                {run.sessionId && <div className="mt-1 text-fw-small">{onOpenSession
                  ? <button type="button" className="proposals-link break-all text-left" onClick={() => onOpenSession(run.sessionId!)}>{run.sessionId}</button>
                  : <span className="break-all">{run.sessionId}</span>}</div>}
                {detail && <p className="proposals-run-detail">{detail}</p>}
                {run.sessionId && <button type="button" className="proposals-link mt-1" data-proposal-run-process={run.id} onClick={() => onOpenRun(run.id)}>{t('proposals.process.view')}</button>}
              </td>
              <td className="whitespace-nowrap text-right text-fw-small text-fw-text-muted">
                <time dateTime={new Date(run.startedAt).toISOString()}>{formatDateTime(run.startedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
                {run.status !== 'running' && run.proposals > 0 && <div className="mt-1">{run.proposalIds?.length
                  ? <button type="button" className="proposals-link" onClick={() => onOpenProposals(run.proposalIds!)}>{outcomeDetail === null ? t('proposals.run.produced', { count: run.proposals }) : t('proposals.run.viewNew')}</button>
                  : outcomeDetail === null && t('proposals.run.produced', { count: run.proposals })}</div>}
              </td>
            </tr>
          })}</tbody>
        </table>}
      </>}
  </aside>
}
