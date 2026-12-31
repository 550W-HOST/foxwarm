import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import RuntimeFox from './RuntimeFox'
import { CopyWipe, useCopyWipe } from './CopyWipe'
import { useFoxPhrase } from './FoxThinkingText'
import { isRuntimeStateInactiveName, type SessionRuntimeState } from '../sessionRuntimeState'
import { getRuntimeActivityText, getRuntimeStatusView, plainRuntimeLabel, type RuntimeStatusView } from '../runtimeStatus'
import { usePlainPresentation } from '../plainPresentation'

import type { SessionControlAction, SessionControlFeedback } from '../../../shared/src/sessionControlFeedback'
import { listenForFocusIntoFrame } from './menuPositioning'
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'

interface ProcessingStatusProps {
  sessionBusy: boolean
  runtimeState?: SessionRuntimeState
  sessionQueueLength: number
  turnIncomplete: boolean
  loading: boolean
  /** A sent input is shown but its canonical history row has not arrived yet. */
  pendingSend?: boolean
  isMobile: boolean
  pendingControl?: SessionControlAction | null
  controlFeedback?: SessionControlFeedback | null
  failure?: { title: string; details?: string } | null
  /** The failure's own card is on screen with Retry, so this row doesn't repeat it. */
  failureShown?: boolean
  onContinue?: () => void
  /** Ends the named retry wait; resolves false when the request didn't reach the server. */
  onRetryNow?: (waitId: string) => Promise<boolean>
  onCancelCompaction?: () => void
  /** A second line of fixed height under the status, so what comes and goes there moves nothing. */
  backgroundLine?: boolean
  /** What runs in the background, in that line; also shown while idle. */
  background?: ReactNode
  /** When the current busy period began; plain presentation notes long work. */
  busyStartedAt?: number | null
  /** Plain presentation: after an interruption, asks for what is done so far. */
  onAskForResults?: () => void
}

/** Plain presentation notes work that has gone on this long. */
const LONG_RUNNING_MS = 10 * 60_000

const controlButtonClass = 'inline-flex shrink-0 items-center rounded-md px-2 text-fw-text-muted transition-colors hover:bg-fw-hover hover:text-fw-text-strong focus-visible:underline disabled:cursor-not-allowed'
const toneClasses = { accent: 'text-fw-accent', special: 'text-fw-special', warning: 'text-fw-warning', danger: 'text-fw-danger', muted: 'text-fw-text-muted' }
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

const ProcessingStatus = memo(function ProcessingStatus({ sessionBusy, runtimeState, sessionQueueLength, turnIncomplete, loading, pendingSend = false, isMobile, pendingControl, controlFeedback, failure, failureShown = false, onContinue, onRetryNow, onCancelCompaction, backgroundLine = false, background, busyStartedAt, onAskForResults }: ProcessingStatusProps) {
  const { t } = useI18n()
  const plain = usePlainPresentation()
  const [now, setNow] = useState(Date.now)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<{ left: number; bottom?: number; top?: number; width: number; maxHeight: number } | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const retry = runtimeState?.retry || runtimeState?.compaction?.retry
  useEffect(() => {
    if (!retry?.retryAt) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [retry?.retryAt])
  // The wait Retry now was requested for: the button stays disabled until the owner reports another.
  const [retryRequestedFor, setRetryRequestedFor] = useState<string | null>(null)
  const retryNow = async (waitId: string) => {
    setRetryRequestedFor(waitId)
    if (!await onRetryNow?.(waitId)) setRetryRequestedFor(current => current === waitId ? null : current)
  }

  let view: RuntimeStatusView | null = getRuntimeStatusView(runtimeState, sessionBusy, now)
  const state = runtimeState?.state || (sessionBusy ? 'requesting-model' : 'idle')
  const continuable = canContinueSession({ runtimeState, sessionBusy, turnIncomplete, loading, pendingSend })
  const interrupted = state === 'idle' && continuable
  if (interrupted) view = { kind: failure ? 'error' : 'interrupted', tone: failure ? 'danger' : 'warning', label: failure?.title || t('status.interrupted'), details: failure?.details ? [[t('runtimeStatus.detail.error'), failure.details]] : [] }
  // One send phase owns the window until the runtime reports real work: the pending input row is
  // visible, so the prior inactive state, a busy-but-unknown phase and the canonical handoff all read as sending.
  const sendHandoff = useRef(false)
  const sending = (pendingSend && (isRuntimeStateInactiveName(state) || state === 'waiting' || !view || view.kind === 'unknown'))
    || (sendHandoff.current && view?.kind === 'unknown')
  useBrowserLayoutEffect(() => { sendHandoff.current = sending })
  if (sending || loading && !view) view = { kind: 'request', tone: 'accent', label: t('status.sending'), details: [] }
  if (pendingControl && !(pendingControl === 'continue' && runtimeState && !isRuntimeStateInactiveName(runtimeState.state))) view = {
    kind: pendingControl === 'stop' || pendingControl === 'cancel-compaction' ? 'stopping' : pendingControl === 'compact' ? 'compact' : 'request',
    tone: pendingControl === 'stop' || pendingControl === 'cancel-compaction' ? 'warning' : 'accent',
    label: pendingControl === 'stop' ? t('runtimeStatus.stopping') : pendingControl === 'cancel-compaction' ? t('status.cancellingCompaction') : pendingControl === 'dequeue' ? t('status.startingQueued') : pendingControl === 'compact' ? t('status.startingCompaction') : t('status.continuing'), details: view?.details || [],
  }
  if (failureShown && view?.kind === 'error') view = null
  // Plain presentation has no technical details: tool, Node, arguments and wait targets.
  const hasDetails = !plain && (!!view?.details.length || !!runtimeState?.compaction && !!onCancelCompaction)
  const visible = !!view
  // Long work, in plain presentation: how long it has gone on, checked every half minute.
  const working = plain && !!view && !interrupted && ['request', 'tool', 'waiting', 'compact', 'unknown'].includes(view.kind) && !isRuntimeStateInactiveName(state)
  const workingSince = working && typeof busyStartedAt === 'number' && busyStartedAt > 0 ? busyStartedAt : null
  useEffect(() => {
    if (workingSince === null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [workingSince])
  const longRunningMinutes = workingSince !== null && now - workingSince >= LONG_RUNNING_MS ? Math.floor((now - workingSince) / 60_000) : 0

  useBrowserLayoutEffect(() => {
    if (!open || !visible) return
    const update = () => {
      const rect = trigger.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(420, window.innerWidth - 24)
      if (rect.bottom < 0 || rect.top > window.innerHeight) { setOpen(false); return }
      const aboveSpace = rect.top - 12, belowSpace = window.innerHeight - rect.bottom - 12
      const above = aboveSpace >= 160 || aboveSpace >= belowSpace
      setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)), width,
        maxHeight: Math.max(32, Math.min(448, (above ? aboveSpace : belowSpace) - 8)),
        ...(above ? { bottom: Math.max(12, window.innerHeight - rect.top + 8) } : { top: Math.max(12, rect.bottom + 8) }),
      })
    }
    update()
    window.addEventListener('resize', update)
    document.addEventListener('scroll', update, true)
    return () => { window.removeEventListener('resize', update); document.removeEventListener('scroll', update, true) }
  }, [open, visible])
  useEffect(() => { if (!visible || !hasDetails) setOpen(false) }, [visible, hasDetails])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus({ preventScroll: true }) } }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    const stopFrameFocus = listenForFocusIntoFrame(() => setOpen(false))
    return () => { stopFrameFocus(); document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [open])

  useEffect(() => { if (open && position) panel.current?.focus({ preventScroll: true }) }, [open, position !== null])

  // The owner's live activity: the later reasoning heading or tool summary, in every timeline view.
  // A wait's stated reason likewise replaces the wait label, which leads its tooltip.
  const liveCaption = getRuntimeActivityText(runtimeState, view, { plain })
  const moreRunning = view?.kind === 'tool' && (liveCaption || !plain) ? runtimeState?.moreRunning : undefined
  // Assistive technology reads the wait kind, then the reason shown.
  const accessibleLabel = view?.reason ? t('runtimeStatus.wait.withReason', { kind: view.label, reason: view.reason }) : view?.label
  // One line for every kind of text, so that any change between them is the same wipe.
  const reason = liveCaption ? undefined : view?.reason
  const playful = !!view?.playful && !liveCaption && !reason && !plain
  const phrase = useFoxPhrase(playful)
  const wipe = useCopyWipe(view && {
    text: liveCaption ?? reason ?? (plain ? plainRuntimeLabel(view, runtimeState) : playful ? phrase : view.label),
    decorative: playful, counts: !liveCaption && !reason && !playful, still: loading,
  })
  const caption = view && <>
    <RuntimeFox kind={view.kind} />
    {(reason || playful) && <span className="sr-only">{accessibleLabel}</span>}
    <CopyWipe wipe={wipe} aria-hidden={reason || playful ? 'true' : undefined} data-runtime-wait-reason={reason ? '' : undefined} data-plain-caption={plain && !liveCaption && !reason ? '' : undefined}
      title={liveCaption ?? (reason ? `${view.label} · ${reason}` : plain ? undefined : view.label)} />
    {moreRunning ? <span data-more-running={moreRunning} className="-ml-1 shrink-0 text-fw-small">· {t('runtimeStatus.moreRunning', { count: moreRunning })}</span> : null}
  </>
  const feedback = controlFeedback && controlFeedback.status !== 'accepted' ? controlFeedback : null
  return <div data-processing-status-slot className={`flex min-h-14 ${backgroundLine ? 'items-start' : 'items-end'} ${sessionQueueLength > 0 ? backgroundLine ? 'box-content pt-4' : 'pt-4' : ''}`}>
    {(view || backgroundLine || feedback) && <div className={`flex min-w-0 flex-wrap items-center gap-x-3 ${backgroundLine ? '' : 'gap-y-1'} ${isMobile ? 'w-full' : 'w-full max-w-[80%]'}`}>
      {backgroundLine && !view && <div className="h-8 w-full" />}
      {view && <div role="status" aria-label={accessibleLabel} aria-atomic="true" className="fw-processing-main flex min-w-0 max-w-full items-center gap-3" data-processing-runtime-state={interrupted ? 'interrupted' : runtimeState?.state || (sessionBusy ? 'requesting-model' : 'idle')} data-runtime-presentation={view.kind}>
        {hasDetails ? <button data-runtime-caption ref={trigger} type="button" aria-label={t('status.detailsFor', { label: accessibleLabel ?? view.label })} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(previous => !previous)} className={`inline-flex min-h-8 min-w-0 max-w-full items-center gap-2.5 text-left ${view.secondary ? 'text-sm' : 'text-fw-ui'} leading-7 ${toneClasses[view.tone]} hover:opacity-80 focus-visible:underline`}>
          {caption}
        </button> : <div data-runtime-caption className={`inline-flex min-h-8 min-w-0 max-w-full items-center gap-2.5 ${view.secondary ? 'text-sm' : 'text-fw-ui'} leading-7 ${toneClasses[view.tone]}`}>{caption}</div>}
        {continuable && onContinue && <button type="button" disabled={!!pendingControl} onClick={onContinue} className={`${controlButtonClass} h-8 text-sm`}>{t('status.continue')}</button>}
        {plain && interrupted && onAskForResults && <button type="button" data-ask-for-results disabled={!!pendingControl} onClick={onAskForResults} className={`${controlButtonClass} h-8 text-sm`}>{t('status.plain.askForResults')}</button>}
        {view.retryWaitId && onRetryNow && <button type="button" data-retry-now disabled={retryRequestedFor === view.retryWaitId} onClick={() => { void retryNow(view!.retryWaitId!) }} className={`${controlButtonClass} h-8 text-sm`}>{t('status.retryNow')}</button>}
      </div>}
      {longRunningMinutes > 0 && <div data-long-running-hint className={`w-full text-sm text-fw-text-muted ${isMobile ? '' : 'pl-[2.125rem]'}`}>{t('status.plain.longRunning', { count: longRunningMinutes })}</div>}
      {/* In line with the status text, past the fox. A control's outcome takes the line while it is free. */}
      {backgroundLine && (background || !feedback) && <div data-background-line className="flex h-6 w-full min-w-0 items-center pl-[2.125rem] text-fw-small tabular-nums text-fw-text-muted">{background}</div>}
      {feedback && <div role={feedback.status === 'error' ? 'alert' : 'status'} data-control-feedback className={`w-full text-xs ${feedback.status === 'error' ? 'text-fw-danger' : 'text-fw-text-muted'}`}>{feedback.message}{feedback.details && <details className="mt-1 text-fw-text-muted"><summary className="w-fit cursor-pointer">{t('timeline.notice.details')}</summary><p className="mt-1 whitespace-pre-wrap break-words">{feedback.details}</p></details>}</div>}
    </div>}
    {open && view && createPortal(<div ref={panel} role="dialog" aria-label={t('status.details')} tabIndex={-1} data-runtime-details className="fixed z-[100] max-h-[min(28rem,calc(100dvh-2rem))] overflow-y-auto rounded-lg border border-fw-border bg-fw-surface p-4 text-sm text-fw-text shadow-xl" style={{ ...position, visibility: position ? 'visible' : 'hidden' }}>
      <h3 className="mb-3 font-medium text-fw-text-strong">{view.label}</h3>
      <dl className="space-y-2">{view.details.map(([label, value], index) => <div key={`${label}:${index}`}><dt className="text-xs text-fw-text-muted">{label}</dt><dd className="mt-0.5 whitespace-pre-wrap break-words text-xs">{value}</dd></div>)}</dl>
      {runtimeState?.compaction && onCancelCompaction && <button type="button" disabled={!!pendingControl} onClick={onCancelCompaction} className={`${controlButtonClass} mt-3 min-h-9 text-sm`}>{t('status.cancelCompaction')}</button>}
    </div>, document.body)}
  </div>
})

export default ProcessingStatus

/** Continue (Retry, after a failure) can resume the Session's unfinished turn now. */
export function canContinueSession({ runtimeState, sessionBusy, turnIncomplete, loading, pendingSend = false }: {
  runtimeState?: SessionRuntimeState
  sessionBusy: boolean
  turnIncomplete: boolean
  loading: boolean
  pendingSend?: boolean
}): boolean {
  const state = runtimeState?.state || (sessionBusy ? 'requesting-model' : 'idle')
  return isRuntimeStateInactiveName(state) && !runtimeState?.processing && turnIncomplete && !loading && !pendingSend
}
/** Queue controls belong to the final visible message, not the runtime status row. */
export const QueuedMessageStatus = memo(function QueuedMessageStatus({ count, alignment, isMobile, onRunQueued, disabled = false }: {
  count: number
  alignment: 'left' | 'right'
  isMobile: boolean
  onRunQueued?: () => void
  disabled?: boolean
}) {
  const { t } = useI18n()
  const plain = usePlainPresentation()
  if (count <= 0) return null
  return (
    <div data-processing-queue-footer data-alignment={alignment} className={`mt-1.5 flex w-full min-w-0 ${alignment === 'right' ? 'justify-end' : 'justify-start'}`}>
      <div data-processing-queue-status role="status" className={`flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs leading-5 text-fw-text-muted ${isMobile ? 'max-w-full' : 'max-w-[80%]'} ${alignment === 'right' ? 'justify-end text-right' : 'justify-start text-left'}`}>
        <span>{t(plain ? 'status.plain.queued' : 'status.queued', { count })}</span>
        {onRunQueued && <button type="button" data-run-queued disabled={disabled} onClick={onRunQueued} {...tooltip({ detail: t(plain ? 'status.plain.runQueuedHint' : 'status.runQueuedHint') })} className={`${controlButtonClass} text-xs leading-5`}>{t(plain ? 'status.plain.runQueued' : 'status.runQueued')}</button>}
      </div>
    </div>
  )
})
