import { createPortal } from 'react-dom'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Lightbulb, RefreshCw, Settings2, X } from 'lucide-react'
import { WorkbenchHeaderDragArea, WorkbenchPaneControls, WorkbenchTabClose, WorkbenchTabIcon, useWorkbenchTabHeader } from './WorkbenchTabHeader'
import Select from './Select'
import ProposalDetailPanel from './ProposalDetailPanel'
import AgentReviewPanel from './AgentReviewPanel'
import { ProposalChip, ProposalText, PROPOSAL_STATUSES, proposalKindLabel, proposalStatusLabel } from './proposalLabels'
import { formatDateTime } from '../i18n'
import { useI18n } from '../i18n/react'
import { proposalsApi, useProposalRead, type Proposal, type ProposalAgent, type ProposalList } from '../proposals'
import './TasksView.css'
import './ProposalsView.css'

type StatusFilter = typeof PROPOSAL_STATUSES[number]
type Panel = { kind: 'proposal'; id: string } | { kind: 'agent'; agent: string } | null

/** A request to show proposals: one proposal, the proposals of a run, or an Agent's settings. */
export interface ProposalFocusRequest {
  proposalId?: string
  ids?: string[]
  agent?: string
  settings?: boolean
  nonce: number
}

/**
 * Memory and skill proposals of every Agent, grouped by the Agent they change, with each Agent's
 * review settings. The administrator decides here what `/proposals` and `/review` decide in chat.
 */
export default function ProposalsView({ onBack, onOpenSession: navigateToSession, focus }: {
  onBack?: () => void
  onOpenSession?: (sessionId: string) => void
  focus?: ProposalFocusRequest | null
}) {
  const { t } = useI18n()
  const tabHeader = useWorkbenchTabHeader()
  const rootRef = useRef<HTMLElement>(null)
  const [status, setStatus] = useState<StatusFilter>('open')
  const [agentFilter, setAgentFilter] = useState('')
  const [onlyIds, setOnlyIds] = useState<string[] | null>(null)
  const [panel, setPanel] = useState<Panel>(null)
  const [isNarrow, setIsNarrow] = useState(() => typeof window !== 'undefined' && window.innerWidth < 1024)
  const [enabling, setEnabling] = useState('')
  const [enableError, setEnableError] = useState('')

  const listStatus = onlyIds ? 'all' : status
  const read = useCallback((signal: AbortSignal) => proposalsApi.list(listStatus, signal), [listStatus])
  const { value: list, error, loading, reload } = useProposalRead<ProposalList>(read)

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const observer = new ResizeObserver(entries => setIsNarrow(entries[0].contentRect.width < 1000))
    observer.observe(root)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!focus) return
    if (focus.ids) { setOnlyIds(focus.ids); setAgentFilter('') }
    if (focus.agent && !focus.ids) setAgentFilter(focus.agent)
    if (focus.proposalId) setPanel({ kind: 'proposal', id: focus.proposalId })
    else if (focus.settings && focus.agent) setPanel({ kind: 'agent', agent: focus.agent })
    else if (focus.ids?.length === 1) setPanel({ kind: 'proposal', id: focus.ids[0] })
  }, [focus])

  const agents = list?.agents ?? []
  const agentsByName = useMemo(() => new Map(agents.map(agent => [agent.name, agent])), [agents])
  const visible = useMemo(() => (list?.proposals ?? []).filter(proposal =>
    (!onlyIds || onlyIds.includes(proposal.id))
    && (!agentFilter || proposal.targetAgent === agentFilter || proposal.sourceAgent === agentFilter)), [list, onlyIds, agentFilter])
  const groups = useMemo(() => {
    const byAgent = new Map<string, Proposal[]>()
    for (const proposal of visible) {
      const rows = byAgent.get(proposal.targetAgent) ?? []
      rows.push(proposal)
      byAgent.set(proposal.targetAgent, rows)
    }
    return [...byAgent.entries()].sort(([left], [right]) => left.localeCompare(right))
  }, [visible])
  const anyReview = agents.some(agent => agent.review)
  const filteredAgent = agentFilter ? agentsByName.get(agentFilter) : undefined
  const onOpenSession = navigateToSession ? (sessionId: string) => { if (isNarrow) setPanel(null); navigateToSession(sessionId) } : undefined

  const enable = async (agent: string) => {
    setEnabling(agent); setEnableError('')
    try {
      await proposalsApi.settings(agent, { review: true })
      reload()
    } catch (cause) {
      setEnableError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setEnabling('')
    }
  }

  const openSettings = (agent?: string) => setPanel({ kind: 'agent', agent: agent || agentFilter || agents.find(item => item.review)?.name || agents[0]?.name || 'main' })

  const reviewState = (agent: ProposalAgent | undefined, name: string) => agent?.review
    ? <span className="proposals-review-off">{t('proposals.agent.reviewOn')}</span>
    : <span className="proposals-review-off" data-proposal-review-off={name}>{t('proposals.agent.reviewOff')}
      <button type="button" className="proposals-link" disabled={enabling === name} onClick={() => void enable(name)}>{t('proposals.agent.turnOn')}</button></span>

  const empty = () => {
    const title = onlyIds ? t('proposals.empty.run')
      : status === 'open' ? t('proposals.empty.open')
        : status === 'accepted' ? t('proposals.empty.accepted')
          : status === 'rejected' ? t('proposals.empty.rejected')
            : t('proposals.empty.stale')
    return <div className="tasks-empty" data-proposals-empty>
      <Lightbulb size={28} />
      <p>{title}</p>
      {!onlyIds && filteredAgent && !filteredAgent.review && <>
        <p className="max-w-md text-center text-xs">{t('proposals.empty.agentOff', { agent: filteredAgent.name })}</p>
        <div className="proposals-empty-actions"><button type="button" className="task-button task-primary" data-proposal-enable={filteredAgent.name} disabled={enabling === filteredAgent.name} onClick={() => void enable(filteredAgent.name)}>{t('proposals.empty.turnOn', { agent: filteredAgent.name })}</button></div>
      </>}
      {!onlyIds && !agentFilter && !anyReview && agents.length > 0 && <>
        <p className="max-w-md text-center text-xs">{t('proposals.empty.allOff')}</p>
        <div className="proposals-empty-actions"><button type="button" className="task-button task-primary" data-proposal-open-settings onClick={() => openSettings()}>{t('proposals.agent.title')}</button></div>
      </>}
    </div>
  }

  const row = (proposal: Proposal) => <button key={proposal.id} type="button" data-proposal-row={proposal.id} data-selected={panel?.kind === 'proposal' && panel.id === proposal.id || undefined}
    className="proposals-row" onClick={() => setPanel({ kind: 'proposal', id: proposal.id })}>
    <div className="proposals-row-main">
      <div className="proposals-row-rule" title={proposal.rule}><ProposalText text={proposal.rule} /></div>
      <div className="proposals-row-meta">
        <span>{proposal.kind === 'note' ? proposal.target.about : proposal.targetLabel}</span>
        <span>{proposal.source === 'facts' ? t('proposals.source.facts') : proposal.sourceSessionId ? t('proposals.fromSession', { session: proposal.sourceSessionId }) : t('proposals.source.review')}</span>
        {proposal.occurrences && proposal.occurrences.length > 0 && <span>{t('proposals.proposedAgain', { count: proposal.occurrences.length })}</span>}
      </div>
    </div>
    <div className="proposals-row-side">
      <div className="flex gap-1.5">
        <ProposalChip>{proposalKindLabel(proposal.kind)}</ProposalChip>
        {proposal.edited && <ProposalChip>{t('proposals.edited')}</ProposalChip>}
        {listStatus === 'all' && <ProposalChip tone={proposal.status}>{proposalStatusLabel(proposal.status)}</ProposalChip>}
      </div>
      <time dateTime={new Date(proposal.createdAt).toISOString()} title={formatDateTime(proposal.createdAt)}>{formatDateTime(proposal.createdAt, { month: 'short', day: 'numeric' })}</time>
    </div>
  </button>

  const panelElement = panel?.kind === 'proposal'
    ? <ProposalDetailPanel key={panel.id} id={panel.id} onClose={() => setPanel(null)} onOpenSession={onOpenSession} onOpenAgent={agent => setPanel({ kind: 'agent', agent })} />
    : panel?.kind === 'agent'
      ? <AgentReviewPanel agent={panel.agent} agents={agents.map(agent => agent.name)} onAgentChange={agent => setPanel({ kind: 'agent', agent })} onClose={() => setPanel(null)}
        onOpenProposals={ids => { setOnlyIds(ids); setAgentFilter(''); setPanel(ids.length === 1 ? { kind: 'proposal', id: ids[0] } : null) }} onOpenSession={onOpenSession} />
      : null
  const sheet = panelElement && isNarrow
    ? createPortal(<div className="fixed inset-0 z-40 flex justify-end bg-fw-overlay/40" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setPanel(null) }}>
      <div role="dialog" aria-modal="true" className="h-full w-full max-w-[520px] overflow-auto bg-fw-surface" data-task-narrow>{panelElement}</div>
    </div>, document.body)
    : panelElement

  return <section ref={rootRef} data-proposals-view aria-busy={loading} className="tasks-workbench flex h-full min-h-0 min-w-0 flex-col bg-fw-canvas text-fw-text"
    onKeyDown={event => { if (event.key === 'Escape' && panel) setPanel(null) }}>
    <header className="tasks-header">
      <WorkbenchHeaderDragArea className="tasks-heading-row">
        {tabHeader ? <WorkbenchTabClose className="task-button" iconClassName="h-4 w-4" /> : onBack && <button type="button" className="task-button" onClick={onBack} aria-label={t('common.back')}><ArrowLeft className="h-4 w-4" /></button>}
        <div className="tasks-heading"><WorkbenchTabIcon className="tasks-heading-icon"><Lightbulb size={18} /></WorkbenchTabIcon><h2>{t('proposals.title')}</h2></div>
        <div className="tasks-heading-actions">
          <button type="button" className="task-button task-icon-button" title={t('proposals.refresh')} aria-label={t('proposals.refresh')} disabled={loading} onClick={reload}><RefreshCw size={15} className={loading ? 'animate-spin' : ''} /></button>
          <button type="button" className="task-button" data-proposal-settings-open onClick={() => openSettings()}><Settings2 size={15} />{t('proposals.agent.title')}</button>
          <WorkbenchPaneControls />
        </div>
      </WorkbenchHeaderDragArea>
      <div className="tasks-toolbar-region foxwarm-content-gutter">
        <div className="tasks-toolbar foxwarm-content-column">
          <div role="group" aria-label={t('proposals.filter.status')} className="tasks-scope-tabs" data-proposal-statuses>
            {PROPOSAL_STATUSES.map(next => <button key={next} type="button" data-proposal-status={next} aria-pressed={!onlyIds && status === next} onClick={() => { setOnlyIds(null); setStatus(next) }}>
              {proposalStatusLabel(next)}{next === 'open' && list ? ` ${list.openCount}` : ''}
            </button>)}
          </div>
          <div className="tasks-toolbar-actions">
            <Select variant="toolbar" aria-label={t('proposals.filter.agent')} data-proposal-agent-filter value={agentFilter} onChange={value => { setOnlyIds(null); setAgentFilter(value) }} className="tasks-agent-select"
              options={[{ value: '', label: t('proposals.filter.allAgents') }, ...agents.map(agent => ({ value: agent.name, label: agent.name }))]} />
          </div>
        </div>
      </div>
    </header>
    <div className="tasks-body">
      <div className="tasks-main foxwarm-content-gutter">
        <div className="tasks-content foxwarm-content-column">
          {onlyIds && <p className="proposals-banner flex items-center justify-between gap-2" data-proposal-run-filter>{t('proposals.runFilter', { count: onlyIds.length })}
            <button type="button" className="task-button task-icon-button" aria-label={t('proposals.runFilter.clear')} onClick={() => setOnlyIds(null)}><X size={14} /></button></p>}
          {enableError && <p role="alert" className="tasks-error mb-3">{enableError}</p>}
          {loading && !list ? <div role="status" className="tasks-empty"><RefreshCw size={22} className="animate-spin" /><p>{t('proposals.loading')}</p></div>
            : error && !list ? <p role="alert" className="tasks-error">{error}</p>
            : groups.length === 0 ? empty()
            : groups.map(([agent, proposals]) => <section key={agent} className="proposals-group" data-proposal-group={agent}>
              <div className="proposals-group-head">
                <h3>{agent}</h3>
                <span className="proposals-group-count">{t('proposals.count', { count: proposals.length })}</span>
                <div className="proposals-group-actions">
                  {reviewState(agentsByName.get(agent), agent)}
                  <button type="button" className="task-button task-icon-button" title={t('proposals.agent.settingsFor', { agent })} aria-label={t('proposals.agent.settingsFor', { agent })} onClick={() => openSettings(agent)}><Settings2 size={14} /></button>
                </div>
              </div>
              <div className="proposals-list">{proposals.map(row)}</div>
            </section>)}
        </div>
      </div>
      {sheet}
    </div>
  </section>
}
