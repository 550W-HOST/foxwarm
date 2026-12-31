import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type MutableRefObject } from 'react'
import DockActions from './DockActions'
import { useApprovalNote, type RequestSubmission } from '../requestSubmissions'
import ApprovalRuleForm from './ApprovalRuleForm'
import { ChevronRight, Trash2 } from 'lucide-react'
import { approvalFileEffects } from '../approvalFileEffects'
import { FileChangeContent, isPatchCall } from './FileChangeContent'
import {
  gitHubAccessLabel,
  ApprovalDecisionError,
  approvalCommandAndArgs,
  approvalFileChange,
  approvalCheckLines,
  approvalPlainSummary,
  approvalSecretNames,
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
import { toolActionLabel } from '../toolActionLabel'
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
 * The request's arguments: as stored, or loaded in full when they were too large to store. A person
 * decides on the full arguments, so `ready` is false until they are there.
 */
function useApprovalArgs(record: ToolApprovalRecord, sessionId: string) {
  const { t } = useI18n()
  const [full, setFull] = useState<Pick<ToolApprovalRecord, 'args' | 'patch'> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const automatic = !!record.argsTruncated && record.canDecide !== false
  const [loading, setLoading] = useState(automatic)
  const load = async () => {
    setLoading(true)
    setError(null)
    try { setFull(await fetchApprovalArgs(sessionId, record.id)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('approvals.args.loadFailed')) }
    finally { setLoading(false) }
  }
  useEffect(() => { if (automatic) void load() }, [automatic, sessionId, record.id])
  const complete: ToolApprovalRecord = full ? { ...record, ...full, argsTruncated: undefined } : record
  return { complete, ready: !complete.argsTruncated, change: approvalFileChange(record.tool, complete.args), loading, waiting: automatic && loading, error, load }
}

const FILE_ACTIONS = { write: 'approvals.file.write', add: 'approvals.file.add', update: 'approvals.file.update', delete: 'approvals.file.delete' } as const

// Characters that show as nothing or as an ordinary space, and spaces at either end.
const UNSEEN = /([^\P{Z} ]|\p{Cc}|\p{Cf}|\p{Default_Ignorable_Code_Point}|^ +| +$)/u

/** A path exactly as the call states it: spaces are kept, and characters that can't be seen are named. */
function ExactPath({ path }: { path: string }) {
  return <span data-approval-path className="whitespace-pre-wrap">{path.split(UNSEEN).map((part, index) => index % 2
    ? [...part].map((character, at) => <span key={`${index}-${at}`} className="mx-px rounded-sm border border-current px-0.5 text-[10px] opacity-80">U+{character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}</span>)
    : part)}</span>
}

/** What the change does to each file. Never folded, unlike the text below it. */
function ApprovalFileList({ effects, unreadable }: { effects: ReturnType<typeof approvalFileEffects>; unreadable: boolean }) {
  const { t } = useI18n()
  return <>
    {unreadable && <p role="alert" data-approval-patch-unreadable className="mb-2 font-sans text-fw-warning">{t('approvals.file.unreadable')}</p>}
    <ul className="mb-2 space-y-1">
      {effects.files.map((file, index) => <li key={index} data-approval-file={file.action}
        className={`min-w-0 break-words rounded-fw-sm border px-2 py-1.5 [overflow-wrap:anywhere] ${file.action === 'delete' ? 'border-fw-danger-border bg-fw-danger-surface text-fw-danger' : 'border-fw-border-muted text-fw-text'}`}>
        {file.action === 'delete' && <Trash2 size={13} aria-hidden="true" className="mr-1 inline-block align-[-2px]" />}
        <span className="mr-2 font-sans font-semibold">{t(FILE_ACTIONS[file.action])}</span>
        <ExactPath path={file.path} />
        {!!file.added && <span className="ml-2 text-fw-diff-added-text">+{file.added}</span>}
        {!!file.removed && <span className="ml-2 text-fw-diff-removed-text">−{file.removed}</span>}
        {file.notes.map(note => <div key={note} data-approval-file-note className="font-sans text-fw-small font-medium text-fw-warning">{note}</div>)}
      </li>)}
    </ul>
    {effects.other && <pre data-approval-other-args className="mb-2 whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border-muted px-2 py-1.5">{JSON.stringify(effects.other, null, 2)}</pre>}
  </>
}

/**
 * The request itself, shown without a click: a file change as code or a diff, with the exact
 * arguments one click away; a command tool's command as written, then the other arguments as exact
 * JSON (collapsible). Everything comes from the pending call, never from the file as it is now.
 * `part` splits them for the simple presentation: `request` is the change or the command alone, or
 * every argument of another tool; `rest` is the arguments beside a command, for its details.
 */
function ApprovalArguments({ loaded, part = 'all' }: { loaded: ReturnType<typeof useApprovalArgs>; part?: 'all' | 'request' | 'rest' }) {
  const { t } = useI18n()
  const { complete, change, loading, waiting, error, load } = loaded
  const [open, setOpen] = useState(true)
  const [rawOpen, setRawOpen] = useState(false)
  const shown = approvalCommandAndArgs(complete)
  const command = part !== 'rest' ? shown.command : null
  // The full presentation lists them with the other targets.
  const secrets = part === 'request' && command ? approvalSecretNames(complete) : []
  const text = (part === 'request' && shown.command) || (part === 'rest' && !shown.command) ? '' : shown.args
  // The simple presentation says this once, beside the request.
  if (waiting) return part === 'rest' ? null : <p role="status" className="mt-2 text-fw-small text-fw-text-muted">{t('common.loading')}</p>
  if (!text && !command) return null
  if (change) return (
    <div className="mt-2 min-w-0">
      <div data-approval-change className="min-w-0 font-mono text-fw-small text-fw-text"><ApprovalFileList effects={approvalFileEffects(change, complete.patch)} unreadable={isPatchCall(change) && !complete.patch?.files} /><FileChangeContent call={change} diffViewMode="unified" review={{ patch: complete.patch }} /></div>
      <button type="button" data-approval-raw aria-expanded={rawOpen} onClick={() => setRawOpen(value => !value)} className="foxwarm-touch-target mt-1.5 text-fw-small text-fw-text-muted hover:text-fw-text hover:underline">
        {rawOpen ? t('approvals.args.hideRaw') : t('approvals.args.showRaw')}
      </button>
      {rawOpen && <pre data-approval-args className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border-muted bg-fw-surface-sunken/50 px-2 py-1.5 font-mono text-fw-small text-fw-text">{text}</pre>}
    </div>
  )
  return (
    <div className="mt-2 min-w-0">
      {command && <pre data-approval-command aria-label={t('approvals.command')} className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border bg-fw-surface-sunken px-2.5 py-2 font-mono text-fw-small text-fw-text-strong">{command}</pre>}
      {!!secrets.length && <p data-approval-secrets className="mt-1.5 break-words text-fw-small text-fw-text">{t('approvals.secrets', { count: secrets.length, names: secrets.join(t('approvals.listSeparator')) })}</p>}
      {error && <div role="alert" data-approval-args-failed className="mb-1.5 flex flex-wrap items-center gap-2 text-fw-small text-fw-danger">
        <span>{error}</span>
        <button type="button" data-approval-args-retry onClick={() => void load()} className="fw-button foxwarm-touch-target">{t('common.retry')}</button>
      </div>}
      {text && part !== 'rest' && <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className={`${command ? 'mt-1.5' : ''} text-fw-small text-fw-text-muted hover:text-fw-text hover:underline`}>
        {command ? open ? t('approvals.args.hideOther') : t('approvals.args.showOther') : open ? t('approvals.args.hide') : t('approvals.args.show')}
      </button>}
      {text && open && (
        <>
          <pre data-approval-args className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-fw-sm border border-fw-border-muted bg-fw-surface-sunken/50 px-2 py-1.5 font-mono text-fw-small text-fw-text">{text}</pre>
          {complete.argsTruncated && !error && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-fw-text-muted">
              <span>{t('approvals.args.shortened')}</span>
              <button type="button" data-approval-args-full disabled={loading} onClick={() => void load()} className="hover:text-fw-text hover:underline disabled:opacity-50">
                {loading ? t('common.loading') : t('approvals.args.showAll')}
              </button>
            </div>
          )}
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
      if (event.timeStamp < readyAt.current && (event.target as Element).closest('[data-dock-actions]')) {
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
export function ApprovalDecisionForm({ record, sessionId, onDecide, submission, adding, setAdding, lastView, focusToken = 0, simple = false, lead, remaining }: {
  record: ToolApprovalRecord
  sessionId: string
  onDecide: (body: ApprovalDecisionBody) => Promise<void>
  /** The decision last sent, also before this form was mounted. */
  submission?: RequestSubmission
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
  const [note, setNote] = useApprovalNote(sessionId, record.id)
  const pending = submission?.state === 'sending'
  const failure = submission?.state === 'failed' ? submission.error : null
  const error = !failure ? null : failure instanceof ApprovalDecisionError ? failure.notPending ? t('approvals.alreadySettled') : failure.message : t('approvals.decisionFailed')
  const rootRef = useRef<HTMLDivElement>(null)
  const now = useNow(!!record.expiresAt)
  useEffect(() => {
    if (!focusToken) return
    rootRef.current?.scrollIntoView({ block: 'nearest' })
    rootRef.current?.focus({ preventScroll: true })
  }, [focusToken])
  const send = async (decision: ApprovalDecisionBody['decision'], rule?: ApprovalDecisionBody['rule']) => {
    if (pending) return
    try { await onDecide({ ...buildApprovalDecisionBody(decision, note), rule }) }
    catch { /* `submission` has the failure. */ }
  }
  const targets = approvalTargets(record)
  const checks = approvalCheckLines(record)
  const origin = approvalOriginLabel(record.origin)
  const action = toolActionLabel(record.tool)
  const toolLabel = approvalToolLabel(record.tool)
  const timeLeft = approvalTimeLeft(record.expiresAt, now)
  const workingDirectory = approvalWorkingDirectoryLabel(record)
  const [detailsOpen, setDetailsOpen] = useState(false)
  useEffect(() => { setDetailsOpen(false) }, [record.id])
  const plainSummary = approvalPlainSummary(record)
  const connection = record.facts?.connection
  const loaded = useApprovalArgs(record, sessionId)
  // The change shows its own file names.
  const changeArgs = loaded.change?.args
  const summary = changeArgs && (record.summary === changeArgs.filePath || /^\s*\*\*\* /.test(record.summary || '')) ? '' : record.summary
  const details = (
    <>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span data-approval-action className={`${action ? '' : 'font-mono '}text-sm font-medium text-fw-text-strong`}>{action ?? toolLabel}</span>
        {record.tool.executionNode && <span className="text-xs text-fw-text-muted">{t('approvals.onNode', { node: record.tool.executionNode })}</span>}
        {action && <code data-approval-tool className="font-mono text-xs text-fw-text-muted">{toolLabel}</code>}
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
      <ApprovalArguments loaded={loaded} part={simple ? 'rest' : 'all'} />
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
          <ApprovalArguments loaded={loaded} part="request" />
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
          {adding && record.ruleOffer && loaded.ready ? <ApprovalRuleForm offer={record.ruleOffer} approvalId={record.id} sessionId={sessionId} pending={pending} approvalBlocked={approvalBlocked}
            back={() => setAdding(false)} submit={rule => void send('approve', rule)} error={error} /> : (
            <DockActions className="mt-3">
              {error && <div role="alert" className="w-full text-xs text-fw-danger">{error}</div>}
              <button type="button" data-approval-decision="reject" disabled={pending || approvalBlocked} onClick={() => void send('reject')}
                className="fw-button foxwarm-touch-target">{remaining ? t('approvals.rejectOne') : t('approvals.reject')}</button>
              <span className="flex-1" />
              {record.ruleOffer && <button type="button" data-rule-add disabled={pending || approvalBlocked || !loaded.ready} className="fw-button fw-button-ghost foxwarm-touch-target" onClick={() => setAdding(true)}>{t('approvals.rules.add')}</button>}
              <button type="button" data-approval-decision="approve" disabled={pending || approvalBlocked || !loaded.ready} onClick={() => void send('approve')} className="fw-button fw-button-primary foxwarm-touch-target">
                {pending ? t('approvals.sending') : remaining ? t('approvals.approveOne', { count: remaining }) : t('approvals.approve')}
              </button>
            </DockActions>
          )}
        </>
      )}
    </div>
  )
}
