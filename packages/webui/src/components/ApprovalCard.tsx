import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type MutableRefObject } from 'react'
import ApprovalRuleForm from './ApprovalRuleForm'
import { ChevronRight, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react'
import {
  gitHubAccessLabel,
  ApprovalDecisionError,
  approvalCommandAndArgs,
  approvalCheckLines,
  approvalPlainSummary,
  approvalOriginLabel,
  approvalTargets,
  approvalTimeLeft,
  approvalToolLabel,
  buildApprovalDecisionBody,
  describeApprovalOutcome,
  approvalWorkingDirectoryLabel,
  fetchApprovalArgs,
  type ApprovalDecisionBody,
  type ToolApprovalMeta,
  type ToolApprovalRecord,
} from '../sessionApprovals'
import { useI18n } from '../i18n/react'

function useNow(active: boolean, intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [active, intervalMs])
  return now
}

/**
 * The request itself, shown without a click: a command tool's command as written, then the other
 * arguments as exact JSON (collapsible), with a full load when they were too large to store.
 * `part` splits them for the simple presentation: `request` is the command alone, or every
 * argument of a tool without one; `rest` is the arguments beside a command, for its details.
 */
function ApprovalArguments({ record, sessionId, part = 'all' }: { record: ToolApprovalRecord; sessionId: string; part?: 'all' | 'request' | 'rest' }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(true)
  const [full, setFull] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shown = approvalCommandAndArgs(record)
  const command = full === null && part !== 'rest' ? shown.command : null
  const text = part === 'request' && shown.command ? '' : part === 'rest' && !shown.command ? '' : full ?? shown.args
  if (!text && !command) return null
  const loadFull = async () => {
    setLoading(true)
    setError(null)
    try { setFull(JSON.stringify(await fetchApprovalArgs(sessionId, record.id), null, 2)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('approvals.args.loadFailed')) }
    finally { setLoading(false) }
  }
  return (
    <div className="mt-2 min-w-0">
      {command && <pre data-approval-command aria-label={t('approvals.command')} className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border bg-fw-surface-sunken px-2.5 py-2 font-mono text-fw-small text-fw-text-strong">{command}</pre>}
      {text && part !== 'rest' && <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className={`${command ? 'mt-1.5' : ''} text-fw-small text-fw-text-muted hover:text-fw-text hover:underline`}>
        {command ? open ? t('approvals.args.hideOther') : t('approvals.args.showOther') : open ? t('approvals.args.hide') : t('approvals.args.show')}
      </button>}
      {text && open && (
        <>
          <pre data-approval-args className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border-muted bg-fw-surface-sunken/50 px-2 py-1.5 font-mono text-fw-small text-fw-text">{text}</pre>
          {record.argsTruncated && full === null && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-fw-text-muted">
              <span>{t('approvals.args.shortened')}</span>
              <button type="button" data-approval-args-full disabled={loading} onClick={() => void loadFull()} className="hover:text-fw-text hover:underline disabled:opacity-50">
                {loading ? t('common.loading') : t('approvals.args.showAll')}
              </button>
            </div>
          )}
          {error && <div role="alert" className="mt-1 text-xs text-fw-danger">{error}</div>}
        </>
      )}
    </div>
  )
}

// A new action can occupy the previous button's screen position, even after an empty dock.
// Start the guard after a paint opportunity. Ignore clicks queued while the UI was stalled.
function useApprovalGuard(lastView: MutableRefObject<string | null>, view: string) {
  const [blocked, setBlocked] = useState(false)
  const readyAt = useRef(0)
  useLayoutEffect(() => {
    const previous = lastView.current
    lastView.current = view
    if (!previous || (previous === view && !readyAt.current)) return
    setBlocked(true)
    readyAt.current = Infinity
    let timer: number | undefined
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        readyAt.current = performance.now() + 600
        timer = window.setTimeout(() => setBlocked(false), 600)
      })
    })
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer) }
  }, [lastView, view])
  return {
    blocked,
    onClickCapture(event: MouseEvent) {
      if (event.timeStamp < readyAt.current && (event.target as Element).closest('[data-approval-actions]')) {
        event.preventDefault()
        event.stopPropagation()
      }
    },
  }
}

/**
 * Review and decision form for one pending tool approval. The `simple` presentation leads with
 * a plain line and the request's own summary (or the kind of action) and keeps every technical
 * detail behind one collapsed disclosure; the decision and its rules are the same.
 */
export function ApprovalDecisionForm({ record, sessionId, onDecide, adding, setAdding, lastView, focusToken = 0, simple = false, lead, batch }: {
  record: ToolApprovalRecord
  sessionId: string
  onDecide: (body: ApprovalDecisionBody) => Promise<void>
  adding: boolean
  setAdding: (open: boolean) => void
  lastView: MutableRefObject<string | null>
  /** Changing a nonzero value moves keyboard focus into the form. */
  focusToken?: number
  simple?: boolean
  /** Simple presentation: who asks, e.g. "“Research” needs your approval". */
  lead?: string
  /** This approval's place among several pending ones: the buttons say they decide only this one. */
  batch?: { index: number; total: number }
}) {
  const { t } = useI18n()
  const view = `${sessionId}\n${record.id}\n${adding}`
  const { blocked: approvalBlocked, onClickCapture } = useApprovalGuard(lastView, view)
  const [note, setNote] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const now = useNow(!!record.expiresAt)
  useEffect(() => { setNote(''); setError(null) }, [record.id])
  useEffect(() => {
    if (!focusToken) return
    rootRef.current?.scrollIntoView({ block: 'nearest' })
    rootRef.current?.focus({ preventScroll: true })
  }, [focusToken])
  const send = async (decision: ApprovalDecisionBody['decision'], rule?: ApprovalDecisionBody['rule']) => {
    if (pending) return
    setPending(true)
    setError(null)
    try { await onDecide({ ...buildApprovalDecisionBody(decision, note), rule }) }
    catch (cause) {
      setError(cause instanceof ApprovalDecisionError ? cause.notPending ? t('approvals.alreadySettled') : cause.message : t('approvals.decisionFailed'))
      setPending(false)
    }
  }
  const targets = approvalTargets(record)
  const checks = approvalCheckLines(record)
  const origin = approvalOriginLabel(record.origin)
  const timeLeft = approvalTimeLeft(record.expiresAt, now)
  const workingDirectory = approvalWorkingDirectoryLabel(record)
  const [detailsOpen, setDetailsOpen] = useState(false)
  useEffect(() => { setDetailsOpen(false) }, [record.id])
  const plainSummary = approvalPlainSummary(record)
  const connection = record.facts?.connection
  const details = (
    <>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-mono text-sm font-medium text-fw-text-strong">{approvalToolLabel(record.tool)}</span>
        {record.tool.executionNode && <span className="text-xs text-fw-text-muted">{t('approvals.onNode', { node: record.tool.executionNode })}</span>}
        {origin && <span className="text-xs text-fw-text-muted">· {origin}</span>}
        {timeLeft && !simple && <span data-approval-deadline className="ml-auto text-xs text-fw-text-muted">{timeLeft}</span>}
      </div>
      {record.grantId && (
        <div className="mt-1 break-all text-xs text-fw-text-muted">
          {t('approvals.grantDetails', { grant: record.grantId, requester: record.requester?.session ?? record.requester?.externalId ?? '', runner: record.runAs ?? '' })}
        </div>
      )}
      {record.summary && <div data-approval-summary className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-sm text-fw-text-strong">{record.summary}</div>}
      {workingDirectory && <div data-approval-cwd className="mt-0.5 min-w-0 truncate font-mono text-xs text-fw-text-muted" title={workingDirectory}>{workingDirectory}</div>}
      <ApprovalArguments record={record} sessionId={sessionId} part={simple ? 'rest' : 'all'} />
      {!!targets.length && (
        <ul className="mt-1.5 flex flex-col gap-0.5 text-xs text-fw-text-muted">
          {targets.map(target => <li key={target} className="min-w-0 truncate font-mono" title={target}>{target}</li>)}
        </ul>
      )}
      {record.stage === 'input' && (
        <div data-approval-stage="input" className="mt-1.5 text-xs text-fw-text-muted">{t('approvals.inputStage')}</div>
      )}
      {!!checks.length && (
        <div data-approval-checks className="mt-1.5 min-w-0 text-xs text-fw-text-muted">
          <div>{record.stage === 'input' ? t('approvals.reads') : t('approvals.alsoCovers')}</div>
          <ul className="mt-0.5 flex flex-col gap-0.5">
            {checks.map((line, index) => <li key={index} className="min-w-0 truncate font-mono" title={line}>{line}</li>)}
          </ul>
        </div>
      )}
      {!!record.rules?.length && (
        <ul className="mt-1.5 flex flex-col gap-0.5 text-xs text-fw-text-muted">
          {record.rules.map(rule => (
            <li key={`${rule.layer}:${rule.id}`} className="min-w-0 break-words">
              <span className="text-fw-text">{rule.id === 'defaultAction' ? t('approvals.rule.default') : t('approvals.rule.id', { id: rule.id })}</span>
              {rule.layer !== 'global' && <span> · {rule.layer === 'ceiling' ? t('approvals.rule.ceiling') : rule.layer.startsWith('agent:') ? t('approvals.rule.agentLayer', { agent: rule.layer.slice('agent:'.length) }) : rule.layer}</span>}
              {rule.reason && <span> — {rule.reason}</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  )
  return (
    <div ref={rootRef} onClickCapture={onClickCapture} tabIndex={-1} data-approval-form={record.id} data-approval-presentation={simple ? 'simple' : undefined} className="min-w-0 outline-none">
      {simple ? (
        <>
          {lead && <div data-approval-lead className="text-xs font-medium text-fw-text-muted">{lead}</div>}
          <div className="mt-1 flex min-w-0 items-baseline gap-2">
            <div data-approval-plain-summary className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm text-fw-text-strong">{plainSummary}</div>
            {timeLeft && <span data-approval-deadline className="shrink-0 text-xs text-fw-text-muted">{timeLeft}</span>}
          </div>
          <ApprovalArguments record={record} sessionId={sessionId} part="request" />
          <button type="button" data-approval-details aria-expanded={detailsOpen} onClick={() => setDetailsOpen(value => !value)}
            className="mt-2 inline-flex items-center gap-1 text-xs text-fw-text-muted hover:text-fw-text hover:underline">
            <ChevronRight size={12} aria-hidden="true" className={detailsOpen ? 'rotate-90' : ''} />{t('approvals.plain.details')}
          </button>
          {detailsOpen && <div data-approval-details-body className="mt-1.5 min-w-0 rounded-md border border-fw-border-muted px-2.5 py-2">{details}</div>}
        </>
      ) : details}
      {connection?.provider === 'github' && <div data-approval-github className="mt-2 min-w-0 space-y-1 break-words text-fw-control text-fw-text-strong">
        <p>{t('approvals.github', { agent: connection.agent, node: record.tool.executionNode ?? '', repository: connection.fullName })}</p>
        <p className="font-medium">{t('approvals.github.access', { access: t(gitHubAccessLabel[connection.access]) })}</p>
        {connection.access !== 'read' && <p className="text-fw-warning">{t(connection.access === 'pr' ? 'approvals.github.prScope' : 'approvals.github.writeScope')}</p>}
      </div>}
      {connection?.provider === 'cloudflare' && (
        <div className="mt-2 min-w-0 space-y-1 break-words text-fw-control text-fw-text-strong">
          <p>{t('approvals.cloudflare', { agent: connection.agent, node: record.tool.executionNode ?? '', project: connection.project, account: connection.accountName })}</p>
          <p className="break-all font-mono text-fw-small text-fw-text-muted">{t('approvals.cloudflareAccountId', { id: connection.accountId })}</p>
          <p className="text-fw-warning">{t('approvals.cloudflareScope')}</p>
        </div>
      )}
      {record.canDecide === false ? (
        <div className="mt-3 text-xs text-fw-text-muted">{t('approvals.waitingForApprover')}</div>
      ) : (
        <>
          <label className="mt-2 block text-xs text-fw-text-muted">
            {simple ? t('approvals.plain.note') : t('approvals.note')}
            <textarea value={note} onChange={event => setNote(event.target.value)} rows={1} disabled={pending} placeholder={simple ? undefined : t('approvals.notePlaceholder')}
              className="mt-1 block w-full resize-y rounded-md border border-fw-border bg-fw-surface px-2 py-1.5 text-sm text-fw-text-strong outline-none placeholder:text-fw-text-muted focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring" />
          </label>
          {error && <div role="alert" className="mt-2 text-xs text-fw-danger">{error}</div>}
          {record.ruleUnavailable === 'multipleAsks' && <p className="mt-2 text-fw-small text-fw-text-muted">{t('approvals.rules.multiple')}</p>}
          {adding && record.ruleOffer ? <ApprovalRuleForm offer={record.ruleOffer} approvalId={record.id} sessionId={sessionId} pending={pending} approvalBlocked={approvalBlocked}
            back={() => setAdding(false)} submit={rule => void send('approve', rule)} /> : (
            <div data-approval-actions className="mt-3 flex flex-wrap items-center gap-2">
              <button type="button" data-approval-decision="reject" disabled={pending || approvalBlocked} onClick={() => void send('reject')}
                className="fw-button foxwarm-touch-target">{batch ? t('approvals.rejectOne') : t('approvals.reject')}</button>
              <span className="flex-1" />
              {record.ruleOffer && <button type="button" data-rule-add disabled={pending || approvalBlocked} className="fw-button fw-button-ghost foxwarm-touch-target" onClick={() => setAdding(true)}>{t('approvals.rules.add')}</button>}
              <button type="button" data-approval-decision="approve" disabled={pending || approvalBlocked} onClick={() => void send('approve')} className="fw-button fw-button-primary foxwarm-touch-target">
                {pending ? t('approvals.sending') : batch ? t('approvals.approveOne', batch) : t('approvals.approve')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

/** Compact approval state on a tool call in the timeline. */
export function ToolApprovalNotice({ approval, onReview }: {
  approval: ToolApprovalMeta | ToolApprovalRecord
  onReview?: () => void
}) {
  const { t } = useI18n()
  const pending = approval.status === 'pending'
  const Icon = pending ? ShieldAlert : approval.status === 'approved' ? ShieldCheck : ShieldX
  const tone = pending ? 'text-fw-warning' : approval.status === 'approved' ? 'text-fw-text-muted' : 'text-fw-danger'
  return (
    <div data-tool-approval={approval.status} className="flex min-w-0 items-center gap-1.5 font-sans text-xs text-fw-text-muted" onClick={event => event.stopPropagation()}>
      <Icon size={13} aria-hidden="true" className={`shrink-0 ${tone}`} />
      <span className={`shrink-0 ${pending ? 'font-medium text-fw-warning' : ''}`}>{describeApprovalOutcome(approval)}</span>
      {approval.note && <span aria-hidden="true" className="shrink-0">·</span>}
      {approval.note && <span className="min-w-0 truncate" title={approval.note}>{approval.note}</span>}
      {pending && onReview && (
        <button type="button" data-tool-approval-review onClick={onReview} className="ml-1 shrink-0 rounded px-1.5 py-0.5 text-fw-text hover:bg-fw-hover hover:underline">{t('approvals.review')}</button>
      )}
    </div>
  )
}
