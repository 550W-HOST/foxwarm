import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import DiffPreview from './DiffPreview'
import SessionSelector from './SessionSelector'
import { formatDateTime } from '../i18n'
import { useI18n } from '../i18n/react'
import { openSessionAtSeq } from '../chatViewportState'
import {
  defaultHandoffSession,
  editSides,
  proposalsApi,
  useProposalRead,
  type AcceptOutcome,
  type EvidenceRow,
  type Proposal,
  type ProposalDetail,
} from '../proposals'
import { copyTextToClipboard } from './chatShared'
import { ProposalChip, ProposalText, ProposalTitle, proposalBasisLabel, proposalStatusLabel, useDecidedBy } from './proposalLabels'

type Mode = 'view' | 'edit' | 'reject' | 'rebase'

/** One evidence locator; it opens its Session where the cited messages start. */
function EvidenceButton({ row, onOpenSession }: { row: EvidenceRow; onOpenSession?: (sessionId: string) => void }) {
  const { t } = useI18n()
  const sessionId = row.sessionId
  if (row.facts) return <div data-proposal-evidence={row.locator} className="w-full">
    {row.facts.length === 0 ? <span className="text-xs text-fw-text-muted">{t('proposals.evidence.factGone')}</span> : row.facts.map((fact, index) => <div key={index} className="proposals-fact">
      <p className="text-fw-text">{fact.text}</p>
      <button type="button" className="proposals-link mt-1" disabled={!onOpenSession} onClick={() => onOpenSession && openSessionAtSeq(fact.sessionId, fact.seq ?? undefined, onOpenSession)}>
        {t('proposals.evidence.factSource', { session: fact.sessionId, block: fact.blockId })}
      </button>
    </div>)}
  </div>
  return <button type="button" data-proposal-evidence={row.locator} disabled={!sessionId || !onOpenSession}
    title={sessionId ? t('proposals.evidence.open', { session: sessionId }) : undefined}
    onClick={() => sessionId && onOpenSession && openSessionAtSeq(sessionId, row.seq ?? undefined, onOpenSession)}>
    {row.locator}
  </button>
}

function SessionLink({ sessionId, onOpenSession }: { sessionId: string; onOpenSession?: (sessionId: string) => void }) {
  return onOpenSession
    ? <button type="button" className="proposals-link break-all text-left" onClick={() => onOpenSession(sessionId)}>{sessionId}</button>
    : <span className="break-all">{sessionId}</span>
}

/**
 * A proposal's rule, reason, changes and evidence, with the decisions an administrator can make:
 * accept (confirming a rebase when the file changed), edit and accept, hand a note to a Session,
 * or reject with a reason.
 */
export default function ProposalDetailPanel({ id, onClose, onOpenSession, onOpenAgent }: {
  id: string
  onClose: () => void
  onOpenSession?: (sessionId: string) => void
  onOpenAgent?: (agent: string) => void
}) {
  const { t } = useI18n()
  const decidedBy = useDecidedBy()
  const read = useCallback((signal: AbortSignal) => proposalsApi.detail(id, signal), [id])
  const { value: detail, error: loadError, loading, reload } = useProposalRead<ProposalDetail>(read)
  const [mode, setMode] = useState<Mode>('view')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null)
  const [drafts, setDrafts] = useState<string[]>([])
  const [contentDraft, setContentDraft] = useState('')
  const [reason, setReason] = useState('')
  const [handoff, setHandoff] = useState<string | null>(null)
  const [handoffNote, setHandoffNote] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setMode('view'); setError(''); setNotice(null); setReason(''); setHandoffNote(''); setHandoff(null); setCopied(false)
  }, [id])
  useEffect(() => {
    if (detail && handoff === null) setHandoff(defaultHandoffSession(detail.proposal))
  }, [detail, handoff])

  const proposal = detail?.proposal
  const preview = detail?.preview
  const undecided = proposal?.status === 'open' || proposal?.status === 'stale'

  const outcomeNotice = (outcome: AcceptOutcome, result: Proposal) => {
    if (outcome === 'applied') return { tone: 'success' as const, text: result.edited ? t('proposals.result.appliedEdited') : t('proposals.result.applied') }
    if (outcome === 'handed-off') return { tone: 'success' as const, text: t('proposals.result.handedOff', { session: result.handoff?.sessionId || '' }) }
    if (outcome === 'stale') return { tone: 'warning' as const, text: t('proposals.result.stale') }
    return { tone: 'warning' as const, text: t('proposals.result.needsRebase') }
  }

  const accept = async (body: Parameters<typeof proposalsApi.accept>[1]) => {
    setBusy(true); setError(''); setNotice(null)
    try {
      const result = await proposalsApi.accept(id, body)
      if (result.outcome === 'needs-rebase') {
        reload()
        setMode('rebase')
        return
      }
      setNotice(outcomeNotice(result.outcome, result.proposal))
      setMode('view')
      reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const reject = async () => {
    setBusy(true); setError(''); setNotice(null)
    try {
      await proposalsApi.reject(id, reason.trim() || undefined)
      setNotice({ tone: 'success', text: t('proposals.result.rejected') })
      setMode('view')
      reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  // What a person can post for Foxwarm's maintainers: the problem, without Session IDs or quotes.
  const copyReport = async () => {
    if (!proposal) return
    setError('')
    try {
      await copyTextToClipboard([`${proposal.target.component}: ${proposal.rule}`, proposal.reason, proposal.details].filter(Boolean).join('\n\n'))
      setCopied(true)
    } catch {
      setError(t('proposals.report.failed'))
    }
  }

  const startEdit = () => {
    if (!preview || !proposal) return
    setDrafts(preview.edits.map(edit => edit.newText))
    setContentDraft(preview.content ?? proposal.content ?? '')
    setError('')
    setMode('edit')
  }

  const submitEdit = () => {
    if (!preview || !proposal) return
    if (proposal.creates) void accept({ content: contentDraft })
    else void accept({ edits: preview.edits.map((edit, index) => ({ oldText: edit.oldText, newText: drafts[index] ?? edit.newText })) })
  }

  const changes = () => {
    if (!proposal || !preview) return null
    if (proposal.kind === 'note') return proposal.details
      ? <p className="proposals-pre rounded-lg border border-fw-border-muted bg-fw-canvas p-3" data-proposal-details>{proposal.details}</p>
      : null
    if (proposal.creates) return <div className="proposals-diff" data-proposal-diff><DiffPreview oldText="" newText={preview.content ?? proposal.content ?? ''} diffViewMode="unified" filePath={proposal.target.path} /></div>
    return preview.edits.map((edit, index) => {
      const sides = editSides(edit)
      return <div key={index} className="proposals-diff" data-proposal-diff><DiffPreview oldText={sides.oldText} newText={sides.newText} diffViewMode="unified" filePath={proposal.target.file || proposal.target.path} /></div>
    })
  }

  const applied = () => {
    if (!proposal?.edited) return null
    return <>
      <h4 className="proposals-section-title">{t('proposals.detail.appliedVersion')}</h4>
      {proposal.appliedContent != null
        ? <div className="proposals-diff"><DiffPreview oldText="" newText={proposal.appliedContent} diffViewMode="unified" filePath={proposal.target.path} /></div>
        : (proposal.appliedEdits || []).map((edit, index) => <div key={index} className="proposals-diff"><DiffPreview oldText={edit.oldText} newText={edit.newText} diffViewMode="unified" filePath={proposal.target.file || proposal.target.path} /></div>)}
    </>
  }

  const rebaseDialog = mode === 'rebase' && preview && proposal && createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-fw-overlay p-4" role="presentation" data-proposal-rebase-backdrop
      onMouseDown={event => { if (event.target === event.currentTarget && !busy) setMode('view') }}
      onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); setMode('view') } }}>
      <div role="dialog" aria-modal="true" aria-labelledby="proposal-rebase-title" className="proposals-dialog" data-proposal-rebase-dialog>
        <h3 id="proposal-rebase-title">{t('proposals.rebase.title')}</h3>
        <p className="proposals-dialog-sub">{t('proposals.rebase.body', { target: proposal.targetLabel })}</p>
        <div className="mt-4">
          {preview.edits.map((edit, index) => {
            const sides = editSides(edit)
            return <div key={index} className="proposals-diff"><DiffPreview oldText={sides.oldText} newText={sides.newText} diffViewMode="unified" filePath={proposal.target.file || proposal.target.path} /></div>
          })}
        </div>
        {error && <p role="alert" className="mt-3 text-sm text-fw-danger">{error}</p>}
        <div className="proposals-actions justify-end">
          <button type="button" className="task-button" disabled={busy} onClick={() => setMode('view')}>{t('common.cancel')}</button>
          <button type="button" autoFocus className="task-button task-primary" data-proposal-rebase-confirm disabled={busy} onClick={() => void accept({ rebase: true })}>{busy ? t('proposals.action.applying') : t('proposals.rebase.confirm')}</button>
        </div>
      </div>
    </div>, document.body)

  return <aside data-proposal-detail={id} aria-label={t('proposals.detail.title')} aria-busy={loading} className="tasks-detail-panel text-fw-text">
    <div className="tasks-detail-head mb-3 flex items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        {proposal && <ProposalChip tone={proposal.status}>{proposalStatusLabel(proposal.status)}</ProposalChip>}
        {proposal?.edited && <ProposalChip>{t('proposals.edited')}</ProposalChip>}
      </div>
      <button type="button" className="task-button task-icon-button" data-proposal-close aria-label={t('proposals.detail.close')} data-tooltip onClick={onClose}><X className="h-4 w-4" /></button>
    </div>
    {loading && !detail ? <p role="status" className="text-sm text-fw-text-muted">{t('proposals.detail.loading')}</p>
      : loadError && !detail ? <p role="alert" className="text-sm text-fw-danger">{loadError}</p>
      : proposal && preview && <>
        <h4 className="tasks-detail-title" data-proposal-title><ProposalTitle proposal={proposal} /></h4>
        {undecided && proposal.kind === 'note' && <div className="proposals-banner space-y-1" data-proposal-note-hint>
          {proposal.target.component && <p>{t('proposals.report.hint')}</p>}
          <p>{t('proposals.notes.hint', { session: handoff || defaultHandoffSession(proposal) })}</p></div>}
        <p className="proposals-detail-rule" data-proposal-rule><ProposalText text={proposal.rule} /></p>
        {proposal.reason !== proposal.rule && <p className="text-sm text-fw-text-muted"><ProposalText text={proposal.reason} /></p>}
        {proposalBasisLabel(proposal.basis) && <div className="proposals-basis" data-proposal-basis={proposal.basis}>
          <div className="text-xs text-fw-text-muted">{t('proposals.field.basis')}</div>
          <p>{proposalBasisLabel(proposal.basis)}</p>
          {proposal.quote && <blockquote data-proposal-quote>{proposal.quote}</blockquote>}
        </div>}
        {notice && <p role="status" className="proposals-banner" data-tone={notice.tone} data-proposal-notice>{notice.text}</p>}
        {undecided && preview.state === 'rebase' && <p className="proposals-banner" data-tone="warning" data-proposal-preview="rebase">{t('proposals.preview.rebase')}</p>}
        {undecided && preview.state === 'stale' && <p className="proposals-banner" data-tone="danger" data-proposal-preview="stale">{t('proposals.preview.stale')}{preview.message ? <span className="mt-1 block text-xs opacity-80">{preview.message}</span> : null}</p>}
        <dl className="mt-4 space-y-3 text-sm">
          <div><dt className="mb-1 text-xs text-fw-text-muted">{proposal.kind !== 'note' || proposal.target.file ? t('proposals.field.target') : proposal.target.component ? t('proposals.field.component') : t('proposals.field.about')}</dt>
            <dd className="break-words [overflow-wrap:anywhere]">{proposal.kind === 'note' ? proposal.target.file || proposal.target.component || proposal.target.about : proposal.targetLabel}
              {proposal.targetAgent === '@skills' ? <> · {t('proposals.sharedSkills')}</> : onOpenAgent && <> · <button type="button" className="proposals-link" onClick={() => onOpenAgent(proposal.targetAgent)}>{proposal.targetAgent}</button></>}
              {proposal.kind === 'note' && proposal.target.root && <span className="block text-xs text-fw-text-muted" data-proposal-root>{proposal.target.node ? `${proposal.target.node} · ` : ''}{proposal.target.root}</span>}</dd></div>
          {proposal.kind !== 'note' && <div><dt className="mb-1 text-xs text-fw-text-muted">{t('proposals.field.reaches')}</dt>
            <dd data-proposal-reaches>{detail.reaches ? detail.reaches.join(', ') : t('proposals.reaches.everyAgent')}</dd></div>}
          <div><dt className="mb-1 text-xs text-fw-text-muted">{t('proposals.field.from')}</dt>
            <dd>{proposal.source === 'direct' ? t('proposals.source.direct') : proposal.source === 'facts' ? t('proposals.source.facts') : t('proposals.source.review')}
              {proposal.sourceSessionId ? <> · <SessionLink sessionId={proposal.sourceSessionId} onOpenSession={onOpenSession} /></> : null}
              <span className="block text-xs text-fw-text-muted">{formatDateTime(proposal.createdAt)}
                {proposal.occurrences && proposal.occurrences.length > 0 ? ' · ' + t('proposals.proposedAgain', { count: proposal.occurrences.length }) : ''}</span></dd></div>
        </dl>
        <h4 className="proposals-section-title">{proposal.kind === 'note' ? t('proposals.detail.note') : proposal.creates ? t('proposals.detail.newFile') : t('proposals.detail.changes')}</h4>
        {mode === 'edit' ? <div data-proposal-editor className="space-y-4">
          {proposal.creates
            ? <textarea className="proposals-textarea" rows={14} value={contentDraft} onChange={event => setContentDraft(event.target.value)} aria-label={t('proposals.edit.content')} />
            : preview.edits.map((edit, index) => <div key={index} className="space-y-2">
              {preview.edits.length > 1 && <p className="text-xs font-medium text-fw-text-muted">{t('proposals.edit.number', { number: index + 1 })}</p>}
              <p className="text-xs text-fw-text-muted">{t('proposals.edit.replaces')}</p>
              <pre className="proposals-pre proposals-edit-old">{edit.oldText}</pre>
              <label className="block text-xs text-fw-text-muted">{t('proposals.edit.with')}
                <textarea className="proposals-textarea mt-1" rows={Math.min(14, Math.max(4, (drafts[index] ?? '').split('\n').length + 1))} value={drafts[index] ?? ''}
                  data-proposal-edit-input={index}
                  onChange={event => setDrafts(current => current.map((value, position) => position === index ? event.target.value : value))} />
              </label>
            </div>)}
          {error && <p role="alert" className="text-sm text-fw-danger" data-proposal-error>{error}</p>}
          <div className="proposals-actions">
            <button type="button" className="task-button task-primary" data-proposal-edit-submit disabled={busy} onClick={submitEdit}>{busy ? t('proposals.action.applying') : t('proposals.edit.submit')}</button>
            <button type="button" className="task-button" disabled={busy} onClick={() => { setMode('view'); setError('') }}>{t('common.cancel')}</button>
          </div>
        </div> : changes()}
        {applied()}
        <h4 className="proposals-section-title">{t('proposals.detail.evidence')}</h4>
        <div className="proposals-evidence" data-proposal-evidence-list>
          {detail.evidence.length === 0 ? <span className="text-xs text-fw-text-muted">{t('proposals.evidence.none')}</span> : detail.evidence.map((row, index) => <EvidenceButton key={`${row.locator}:${index}`} row={row} onOpenSession={onOpenSession} />)}
        </div>
        {!undecided && <>
          <h4 className="proposals-section-title">{t('proposals.detail.decision')}</h4>
          <div className="text-sm" data-proposal-decision>
            <p>{t('proposals.decision.line', { status: proposalStatusLabel(proposal.status), by: decidedBy(proposal.decidedBy), time: proposal.decidedAt ? formatDateTime(proposal.decidedAt) : '' })}</p>
            {proposal.edited && <p className="mt-1 text-xs text-fw-text-muted">{t('proposals.decision.edited')}</p>}
            {proposal.decisionNote && <p className="mt-2 whitespace-pre-wrap rounded border border-fw-border-muted bg-fw-canvas p-2 text-xs">{proposal.decisionNote}</p>}
            {proposal.handoff?.sessionId && <p className="mt-2 text-xs">{t('proposals.decision.handoff', { task: proposal.handoff.taskId || '' })} <SessionLink sessionId={proposal.handoff.sessionId} onOpenSession={onOpenSession} /></p>}
          </div>
        </>}
        {undecided && mode !== 'edit' && <section className="tasks-detail-section" data-proposal-actions>
          {proposal.status === 'stale' && proposal.decisionNote && <p className="mb-3 text-xs text-fw-text-muted">{proposal.decisionNote}</p>}
          {proposal.kind === 'note' && mode !== 'reject' && <div className="space-y-3">
            <label className="block text-xs text-fw-text-muted">{t('proposals.handoff.session')}
              <div className="mt-1"><SessionSelector value={handoff} onChange={setHandoff} disabled={busy} placeholder={t('proposals.handoff.placeholder')} /></div>
            </label>
            <label className="block text-xs text-fw-text-muted">{t('proposals.handoff.note')}
              <input className="proposals-input mt-1" value={handoffNote} onChange={event => setHandoffNote(event.target.value)} disabled={busy} />
            </label>
          </div>}
          {mode === 'reject' && <label className="block text-xs text-fw-text-muted">{t('proposals.reject.reason')}
            <textarea className="proposals-textarea mt-1" rows={3} value={reason} onChange={event => setReason(event.target.value)} disabled={busy} data-proposal-reject-reason autoFocus />
            <span className="mt-1 block">{t('proposals.reject.hint')}</span>
          </label>}
          {error && mode !== 'rebase' && <p role="alert" className="mt-3 text-sm text-fw-danger" data-proposal-error>{error}</p>}
          <div className="proposals-actions">
            {mode === 'reject' ? <>
              <button type="button" className="task-button task-primary" data-proposal-reject-confirm disabled={busy} onClick={() => void reject()}>{busy ? t('proposals.action.rejecting') : t('proposals.action.reject')}</button>
              <button type="button" className="task-button" disabled={busy} onClick={() => setMode('view')}>{t('common.cancel')}</button>
            </> : <>
              {proposal.kind === 'note'
                ? <button type="button" className="task-button task-primary" data-proposal-accept disabled={busy || !handoff} onClick={() => void accept({ sessionId: handoff, note: handoffNote.trim() || undefined })}>{busy ? t('proposals.action.applying') : t('proposals.action.handOff')}</button>
                : <button type="button" className="task-button task-primary" data-proposal-accept disabled={busy || preview.state === 'stale'} onClick={() => preview.state === 'rebase' ? setMode('rebase') : void accept({})}>{busy ? t('proposals.action.applying') : t('proposals.action.accept')}</button>}
              {proposal.target.component && <button type="button" className="task-button" data-proposal-copy-report onClick={() => void copyReport()}>{copied ? t('common.copied') : t('proposals.report.copy')}</button>}
              {proposal.kind !== 'note' && <button type="button" className="task-button" data-proposal-edit disabled={busy || preview.state === 'stale'} onClick={startEdit}>{t('proposals.action.edit')}</button>}
              <button type="button" className="task-button" data-proposal-reject disabled={busy} onClick={() => { setError(''); setMode('reject') }}>{t('proposals.action.reject')}</button>
            </>}
          </div>
        </section>}
      </>}
    {rebaseDialog}
  </aside>
}
