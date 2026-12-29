import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type MutableRefObject } from 'react'
import ApprovalRuleForm from './ApprovalRuleForm'
import { ChevronRight } from 'lucide-react'
import { FileChangeContent } from './FileChangeContent'
import {
  gitHubAccessLabel,
  ApprovalDecisionError,
  approvalActionKind,
  approvalCommandAndArgs,
  approvalFileChange,
  approvalCheckLines,
  approvalPlainSummary,
  approvalOriginLabel,
  approvalTargets,
  approvalTimeLeft,
  approvalToolLabel,
  buildApprovalDecisionBody,
  approvalWorkingDirectoryLabel,
  fetchApprovalArgs,
  type ApprovalDecisionBody,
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

/** The decision buttons stay at the bottom of the card while the request above them scrolls; the rule form's do too. */
const APPROVAL_ACTIONS_CLASS = 'sticky bottom-0 z-10 -mx-3 -mb-3 mt-3 rounded-b-lg border-t border-fw-border-muted bg-fw-surface px-3 py-2.5'

/**
 * The request's arguments: as stored, or loaded in full when they were too large to store. A file
 * change loads by itself, since its preview can't be read as code or a diff.
 */
function useApprovalArgs(record: ToolApprovalRecord, sessionId: string) {
  const { t } = useI18n()
  const [full, setFull] = useState<unknown>(undefined)
  const [error, setError] = useState<string | null>(null)
  const automatic = !!record.argsTruncated && record.canDecide !== false && approvalActionKind(record.tool) === 'files'
  const [loading, setLoading] = useState(automatic)
  const load = async () => {
    setLoading(true)
    setError(null)
    try { setFull(await fetchApprovalArgs(sessionId, record.id)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('approvals.args.loadFailed')) }
    finally { setLoading(false) }
  }
  useEffect(() => { if (automatic) void load() }, [automatic, sessionId, record.id])
  return { full, change: approvalFileChange(record.tool.name, full ?? record.args), loading, waiting: automatic && loading, error, load }
}

/**
 * The request itself, shown without a click: a file change as code or a diff, with the exact
 * arguments one click away; a command tool's command as written, then the other arguments as exact
 * JSON (collapsible). Everything comes from the pending call, never from the file as it is now.
 * `part` splits them for the simple presentation: `request` is the change or the command alone, or
 * every argument of another tool; `rest` is the arguments beside a command, for its details.
 */
function ApprovalArguments({ record, loaded, part = 'all' }: { record: ToolApprovalRecord; loaded: ReturnType<typeof useApprovalArgs>; part?: 'all' | 'request' | 'rest' }) {
  const { t } = useI18n()
  const { full, change, loading, waiting, error, load } = loaded
  const [open, setOpen] = useState(true)
  const [rawOpen, setRawOpen] = useState(false)
  const shown = approvalCommandAndArgs(record)
  const command = full === undefined && part !== 'rest' ? shown.command : null
  const text = part === 'request' && shown.command ? '' : part === 'rest' && !shown.command ? '' : full === undefined ? shown.args : JSON.stringify(full, null, 2)
  if (!text && !command) return null
  if (waiting) return <p role="status" className="mt-2 text-fw-small text-fw-text-muted">{t('common.loading')}</p>
  if (change) return (
    <div className="mt-2 min-w-0">
      <div data-approval-change className="min-w-0 font-mono text-fw-small text-fw-text"><FileChangeContent call={change} diffViewMode="unified" /></div>
      <button type="button" data-approval-raw aria-expanded={rawOpen} onClick={() => setRawOpen(value => !value)} className="foxwarm-touch-target mt-1.5 text-fw-small text-fw-text-muted hover:text-fw-text hover:underline">
        {rawOpen ? t('approvals.args.hideRaw') : t('approvals.args.showRaw')}
      </button>
      {rawOpen && <pre data-approval-args className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border-muted bg-fw-surface-sunken/50 px-2 py-1.5 font-mono text-fw-small text-fw-text">{text}</pre>}
    </div>
  )
  return (
    <div className="mt-2 min-w-0">
      {command && <pre data-approval-command aria-label={t('approvals.command')} className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border bg-fw-surface-sunken px-2.5 py-2 font-mono text-fw-small text-fw-text-strong">{command}</pre>}
      {text && part !== 'rest' && <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className={`${command ? 'mt-1.5' : ''} text-fw-small text-fw-text-muted hover:text-fw-text hover:underline`}>
        {command ? open ? t('approvals.args.hideOther') : t('approvals.args.showOther') : open ? t('approvals.args.hide') : t('approvals.args.show')}
      </button>}
      {text && open && (
        <>
          <pre data-approval-args className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border-muted bg-fw-surface-sunken/50 px-2 py-1.5 font-mono text-fw-small text-fw-text">{text}</pre>
          {record.argsTruncated && full === undefined && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-fw-text-muted">
              <span>{t('approvals.args.shortened')}</span>
              <button type="button" data-approval-args-full disabled={loading} onClick={() => void load()} className="hover:text-fw-text hover:underline disabled:opacity-50">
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
export function ApprovalDecisionForm({ record, sessionId, onDecide, adding, setAdding, lastView, focusToken = 0, simple = false, lead, remaining }: {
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
  /** Requests still pending after this one, when there are several: the buttons say they decide only this one. */
  remaining?: number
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
  const loaded = useApprovalArgs(record, sessionId)
  // The change shows its own file names.
  const changeArgs = loaded.change?.args
  const summary = changeArgs && (record.summary === changeArgs.filePath || record.summary?.startsWith('*** Begin Patch')) ? '' : record.summary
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
      {summary && <div data-approval-summary className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-sm text-fw-text-strong">{summary}</div>}
      {workingDirectory && <div data-approval-cwd className="mt-0.5 min-w-0 truncate font-mono text-xs text-fw-text-muted" title={workingDirectory}>{workingDirectory}</div>}
      <ApprovalArguments record={record} loaded={loaded} part={simple ? 'rest' : 'all'} />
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
          <ApprovalArguments record={record} loaded={loaded} part="request" />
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
          {record.ruleUnavailable === 'multipleAsks' && <p className="mt-2 text-fw-small text-fw-text-muted">{t('approvals.rules.multiple')}</p>}
          {adding && record.ruleOffer ? <ApprovalRuleForm offer={record.ruleOffer} approvalId={record.id} sessionId={sessionId} pending={pending} approvalBlocked={approvalBlocked}
            back={() => setAdding(false)} submit={rule => void send('approve', rule)} error={error} /> : (
            <div data-approval-actions className={`${APPROVAL_ACTIONS_CLASS} flex flex-wrap items-center gap-2`}>
              {error && <div role="alert" className="w-full text-xs text-fw-danger">{error}</div>}
              <button type="button" data-approval-decision="reject" disabled={pending || approvalBlocked} onClick={() => void send('reject')}
                className="fw-button foxwarm-touch-target">{remaining ? t('approvals.rejectOne') : t('approvals.reject')}</button>
              <span className="flex-1" />
              {record.ruleOffer && <button type="button" data-rule-add disabled={pending || approvalBlocked} className="fw-button fw-button-ghost foxwarm-touch-target" onClick={() => setAdding(true)}>{t('approvals.rules.add')}</button>}
              <button type="button" data-approval-decision="approve" disabled={pending || approvalBlocked} onClick={() => void send('approve')} className="fw-button fw-button-primary foxwarm-touch-target">
                {pending ? t('approvals.sending') : remaining ? t('approvals.approveOne', { count: remaining }) : t('approvals.approve')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
