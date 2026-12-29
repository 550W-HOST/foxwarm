import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Info, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { tooltip } from '../tooltip'
import { useI18n } from '../i18n/react'
import { formatEventTime } from '../i18n/format'
import { gitHubAccessLabel, type RuleMatch, type RuleOffer, type RuleSelection } from '../sessionApprovals'
import SegmentedControl from './SegmentedControl'
import { TimelineUsagePopover } from './TimelineUsagePopover'

// The response can arrive after navigation unmounts the original dock.
const failedSaves = new Set<string>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useApprovalDock(sessionId?: string, surface = 'chat') {
  const { t } = useI18n()
  // The Session panel unmounts the request section between consecutive calls.
  const lastView = useRef<string | null>(null)
  const key = `${surface}\n${sessionId}`
  const failed = useSyncExternalStore(subscribe, () => failedSaves.has(key))
  function update(show: boolean) {
    if (show) failedSaves.add(key); else failedSaves.delete(key)
    listeners.forEach(notify => notify())
  }
  return {
    lastView,
    failed: () => update(true),
    notice: failed && (
      <div role="alert" className="mb-2 flex items-center gap-2 rounded-fw-md border border-fw-border bg-fw-surface px-3 py-2 text-fw-control text-fw-danger">
        <span className="flex-1">{t('approvals.rules.saveFailed')}</span>
        <button type="button" className="fw-button fw-button-icon fw-button-ghost" data-tooltip aria-label={t('common.close')} onClick={() => update(false)}><X size={16} /></button>
      </div>
    ),
  }
}

function RuleInfo({ text }: { text: string }) {
  const { t } = useI18n()
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const [open, setOpen] = useState(false)
  const label = t('approvals.rules.info')
  return <>
    <button type="button" ref={trigger} aria-label={label} aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? id : undefined}
      {...tooltip({ name: text, describe: true })} onClick={() => setOpen(value => !value)}
      className="fw-button fw-button-icon fw-button-ghost foxwarm-touch-target shrink-0 text-fw-text-muted"><Info size={15} aria-hidden="true" /></button>
    <TimelineUsagePopover open={open} triggerRef={trigger} onClose={() => setOpen(false)} prefer="above" id={id} label={label} className="fw-popover">
      <p className="max-w-72 p-3 text-fw-control text-fw-text">{text}</p>
    </TimelineUsagePopover>
  </>
}

export function RuleCondition({ match, compact = false }: { match: RuleMatch; compact?: boolean }) {
  const { t } = useI18n()
  const { node, tool, kind, connection } = match
  const detail = match.file ?? match.directory ?? match.command
  return <span className="block min-w-0 break-words [overflow-wrap:anywhere]">
    {connection?.provider === 'github' ? t(kind === 'command' ? 'approvals.rules.githubCommand' : 'approvals.rules.repository',
      { repository: connection.fullName, access: t(gitHubAccessLabel[connection.access]) })
      : kind === 'command' ? connection ? t('approvals.rules.connectedCommand') : t('approvals.rules.command', { node })
      : kind === 'project' ? t('approvals.rules.project', { project: connection!.project! })
      : kind === 'any' ? t('approvals.rules.any', { node })
      : kind === 'anyFile' ? t('approvals.rules.anyFile', { node })
      : kind === 'file' ? t('approvals.rules.file', { node }) : t('approvals.rules.directory', { node })}
    {tool !== 'exec' && !detail && <code className="ml-2 text-fw-small text-fw-text-muted">{tool}</code>}
    {detail && <code title={compact ? detail : undefined} className={`block text-fw-small text-fw-text-muted ${compact ? 'truncate' : 'mt-0.5 max-h-24 overflow-y-auto whitespace-pre-wrap'}`}>{tool !== 'exec' && `${tool} · `}{detail}</code>}
  </span>
}

export default function ApprovalRuleForm({ offer, sessionId, approvalId, pending, approvalBlocked, error, back, submit }: {
  offer: RuleOffer
  sessionId: string
  approvalId: string
  pending: boolean
  approvalBlocked: boolean
  /** Why the decision could not be sent. */
  error: string | null
  back: () => void
  submit: (rule: RuleSelection) => void
}) {
  const { t } = useI18n()
  const group = useId()
  const root = useRef<HTMLFieldSetElement>(null)
  const [resolved, setResolved] = useState<RuleOffer | null>(null)
  const [failed, setFailed] = useState(false)
  const [index, setIndex] = useState<number | null>(null)
  const [scope, setScope] = useState<RuleSelection['scope']>('session')
  const [duration, setDuration] = useState<RuleSelection['duration']>('hour')
  const choices = offer.resolvePaths ? resolved?.choices : offer.choices
  const pathMissing = offer.resolvePaths && choices?.[0]?.kind === 'anyFile'
  const selected = index ?? (pathMissing ? -1 : 0)
  useEffect(() => {
    if (!offer.resolvePaths) return
    const controller = new AbortController()
    fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}/rule-offer`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : Promise.reject())
      .then(setResolved).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [sessionId, approvalId, offer.resolvePaths])
  const ready = !!choices
  useLayoutEffect(() => {
    root.current?.scrollIntoView({ block: 'nearest' })
    root.current?.querySelector('input')?.focus({ preventScroll: true })
  }, [ready])
  return <fieldset ref={root} disabled={pending} className="mt-3 min-w-0 scroll-mb-3 space-y-3 text-fw-control text-fw-text" data-approval-rule-form>
    {choices ? <>
      <div role="radiogroup" aria-labelledby={group} className="space-y-1">
        <p id={group} className="text-fw-small text-fw-text-muted">{t('approvals.rules.allow')}</p>
        {pathMissing && <p role="status" className="text-fw-control text-fw-text-muted">{t('approvals.rules.pathMissing')}</p>}
        {choices.map((choice, i) => {
          const info = choice.kind === 'command' ? t('approvals.rules.commandInfo') : choice.kind === 'any' ? t('approvals.rules.anyInfo')
            : choice.kind === 'project' ? t('approvals.rules.projectInfo') : choice.kind === 'anyFile' ? choice.tool === 'edit' ? t('approvals.rules.editAnyFileInfo') : t('approvals.rules.anyFileInfo') : null
          return <div key={choice.kind} className={`flex items-center gap-1 rounded-fw-control border pr-1 ${i === selected ? 'border-fw-accent-border bg-fw-accent-surface' : 'border-fw-border hover:bg-fw-hover'}`}>
            <label className="foxwarm-touch-target flex min-w-0 flex-1 cursor-pointer items-start gap-2 px-2.5 py-2">
              <input type="radio" name={group} value={choice.kind} checked={selected === i} onChange={() => setIndex(i)} className="mt-0.5 shrink-0 accent-fw-accent" />
              <RuleCondition match={choice} />
            </label>
            {info && <RuleInfo text={info} />}
          </div>
        })}
      </div>
      <div className="flex flex-wrap gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <p className="mb-1 truncate text-fw-small text-fw-text-muted">{t('approvals.rules.scope')} · {scope === 'session' ? offer.session : scope === 'agent' ? offer.agent : t('approvals.rules.all')}</p>
          <SegmentedControl fill label={t('approvals.rules.scope')} value={scope} attribute="data-rule-scope" onChange={setScope} options={[
            { value: 'session', label: t('approvals.rules.session') }, { value: 'agent', label: t('approvals.rules.agent') },
            ...offer.allowAll ? [{ value: 'all' as const, label: t('approvals.rules.all') }] : [],
          ]} />
        </div>
        <div className="min-w-0 flex-1 basis-64">
          <p className="mb-1 text-fw-small text-fw-text-muted">{t('approvals.rules.duration')}{duration === 'today' && ` · ${formatEventTime(offer.dayEnd)}`}</p>
          <SegmentedControl fill label={t('approvals.rules.duration')} value={duration} attribute="data-rule-duration" onChange={setDuration} options={[
            { value: 'hour', label: t('approvals.rules.hour') }, { value: 'today', label: t('approvals.rules.today') }, { value: 'always', label: t('approvals.rules.always') },
          ]} />
        </div>
      </div>
    </> : <p role={failed ? 'alert' : 'status'}>{failed ? t('approvals.rules.loadFailed') : t('common.loading')}</p>}
    <div data-approval-actions className="sticky bottom-0 z-10 -mx-3 -mb-3 flex flex-wrap items-center justify-between gap-2 rounded-b-lg border-t border-fw-border-muted bg-fw-surface px-3 py-2.5">
      {error && <div role="alert" className="w-full text-xs text-fw-danger">{error}</div>}
      <button type="button" disabled={approvalBlocked} className="fw-button foxwarm-touch-target" onClick={back}>{t('common.back')}</button>
      {choices && <button type="button" data-rule-save disabled={approvalBlocked || selected < 0} className="fw-button fw-button-primary foxwarm-touch-target" onClick={() => submit({ kind: choices[selected].kind, scope, duration })}>{pending ? t('approvals.sending') : t('approvals.rules.save')}</button>}
    </div>
  </fieldset>
}
