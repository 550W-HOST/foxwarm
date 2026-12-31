import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight } from 'lucide-react'
import type { Session } from './SessionListCore'
import UsageDetails, { type TokenUsage } from './TokenUsageDetails'
import { getSessionRuntimeTone } from '../sessionRuntimeState'
import { listenForFocusIntoFrame, useAnchorBox } from './menuPositioning'
import { formatCompactCount, formatDuration } from '../i18n'
import { useI18n } from '../i18n/react'
import { webUiRealtime } from '../realtime'
import { tooltip } from '../tooltip'

/**
 * First column of the Usage tables. Below md the table keeps its natural layout inside a
 * horizontal scroller: this column takes the space the figures leave, truncates its labels,
 * keeps a readable minimum and stays in view while the figures scroll.
 */
export const USAGE_TABLE_FIRST_COLUMN = 'max-md:sticky max-md:left-0 max-md:z-[1] max-md:w-full max-md:min-w-[7rem] max-md:max-w-0 max-md:bg-fw-surface'

/** How long something has run, counted here each second so nothing around it renders again. */
export function RunningDuration({ since, format = duration => duration }: { since?: number | null; format?: (duration: string) => string }) {
  const [now, setNow] = useState(Date.now)
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!since) return
    setNow(Date.now())
    // A retained section that isn't shown keeps its last text.
    const timer = window.setInterval(() => { if (ref.current?.getClientRects().length) setNow(Date.now()) }, 1000)
    return () => window.clearInterval(timer)
  }, [since])
  return <span ref={ref}>{format(formatBusyDuration(since, now))}</span>
}

export const formatBusyDuration = (startedAt?: number | null, now: number = Date.now()) => startedAt ? formatDuration(now - startedAt) : '—'

export const renderMetaBadge = (label: string, tone: 'default' | 'active' | 'warning' | 'muted' = 'default') => {
  const toneClasses = {
    default: 'bg-fw-neutral-surface text-fw-text dark:bg-fw-surface-raised/70 dark:text-fw-text-strong',
    active: 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40 dark:text-fw-accent',
    warning: 'bg-fw-warning-surface text-fw-warning dark:bg-fw-warning-surface-strong/40 dark:text-fw-warning',
    muted: 'bg-fw-surface-sunken text-fw-text-muted dark:bg-fw-surface dark:text-fw-text-muted',
  }
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${toneClasses[tone]}`}>{label}</span>
}

export const getStatusTone = (session: Session) => {
  const tone = getSessionRuntimeTone(session)
  return tone === 'muted' ? 'bg-fw-border-strong dark:bg-fw-text' : `bg-fw-${tone}`
}

export function UsagePie({ usage, loaded = false, global = false }: { usage?: TokenUsage; loaded?: boolean; global?: boolean }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  // The popover follows its trigger while open, below it or above when there is no room.
  const box = useAnchorBox(trigger.current, open)
  const position = box ? { left: Math.max(8, Math.min(box.right - 280, window.innerWidth - 288)), top: box.bottom + 210 < window.innerHeight ? box.bottom + 8 : Math.max(8, box.top - 210) } : null
  const popup = useRef<HTMLDivElement>(null)
  const total = usage ? usage.cachedTokens + usage.inputTokens + usage.outputTokens : 0
  const cached = total ? usage!.cachedTokens / total * 100 : 0
  const inputEnd = cached + (total ? usage!.inputTokens / total * 100 : 0)
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (!popup.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); trigger.current?.focus() } }
    const close = () => setOpen(false)
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    window.addEventListener('resize', close)
    const stopFrameFocus = listenForFocusIntoFrame(close)
    return () => { stopFrameFocus(); document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape); window.removeEventListener('resize', close) }
  }, [open])
  return <>
    <button ref={trigger} type="button" aria-label={global ? t('system.usagePie.global') : loaded ? t('system.usagePie.loaded') : t('system.usagePie.label')} aria-haspopup="dialog" aria-expanded={open}
      {...tooltip({ name: usage ? t(global ? 'system.usagePie.globalTitle' : loaded ? 'system.usagePie.loadedTitle' : 'system.usagePie.title', { tokens: formatCompactCount(total) }) : t('system.usagePie.unavailable'), describe: true })}
      onKeyDown={event => event.stopPropagation()}
      onClick={event => { event.stopPropagation(); setOpen(!open) }}
      className={`flex shrink-0 items-center rounded-lg transition-colors hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring ${global ? 'gap-3 px-3 py-1.5 text-left' : 'h-8 w-8 justify-center'}`}>
      <span aria-hidden="true" className={`${global ? 'h-8 w-8' : 'h-5 w-5'} shrink-0 rounded-full ring-1 ring-inset ring-fw-border/30`} style={{ background: total ? `conic-gradient(var(--foxwarm-color-text-subtle) 0% ${cached}%, var(--foxwarm-color-accent) ${cached}% ${inputEnd}%, var(--foxwarm-color-special) ${inputEnd}% 100%)` : 'var(--foxwarm-color-border)' }} />
      {global ? <>
        <span className="flex flex-col gap-0.5"><span className="text-[10px] font-medium tracking-wide text-fw-text-muted">{t('system.usagePie.conversationTokens')}</span><strong className="text-lg font-semibold leading-none tabular-nums text-fw-text-strong">{usage ? formatCompactCount(total) : '—'}</strong></span>
        <ChevronRight aria-hidden="true" className={`ml-1 h-3.5 w-3.5 text-fw-text-muted transition-transform ${open ? '-rotate-90' : 'rotate-90'}`} />
      </> : null}
    </button>
    {position ? createPortal(<div ref={popup} role="dialog" aria-label={t('system.usagePie.label')} onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      className="fixed z-[1000] w-[280px] max-w-[calc(100vw-16px)] rounded-xl border border-fw-border bg-fw-surface p-4 shadow-xl" style={position}>
      {global ? <p className="mb-3 text-xs text-fw-text-muted" data-usage-pie-scope>{t('system.usagePie.scope')}</p> : null}
      <UsageDetails usage={usage} loaded={loaded} detailed />
    </div>, document.body) : null}
  </>
}

/** Owns a list's reload generation on the shared realtime connection. */
export function useLiveSystemRows<T>(load: () => Promise<T[]>, eventType: 'timers-changed' | 'webhooks-changed' | 'channels-changed', enabled = true) {
  const [rows, setRows] = useState<T[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const reload = useCallback(async () => {
    const current = ++generation.current
    try {
      const next = await load()
      if (current !== generation.current) return
      setRows(next)
      setError('')
    } catch (cause) {
      if (current === generation.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current === generation.current) setLoaded(true)
    }
  }, [load])
  useEffect(() => {
    if (!enabled) return
    setLoaded(false)
    void reload()
    let pending: number | null = null
    const schedule = () => {
      if (pending === null) pending = window.setTimeout(() => {
        pending = null
        void reload()
      }, 250)
    }
    const unsubscribe = webUiRealtime.subscribeSessionList([], {
      onOpen: schedule,
      onMessage: message => { if (message.type === eventType) schedule() },
    })
    return () => {
      if (pending !== null) window.clearTimeout(pending)
      unsubscribe()
      generation.current++
    }
  }, [enabled, reload, eventType])
  return { rows, setRows, loaded, error, reload }
}

export function useSystemRelativeTime() {
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer) }, [])
  return now
}

const toneClasses = {
  success: 'bg-fw-success-surface text-fw-success',
  danger: 'bg-fw-danger-surface text-fw-danger',
  warning: 'bg-fw-warning-surface text-fw-warning',
  muted: 'bg-fw-surface-sunken text-fw-text-muted',
  active: 'bg-fw-accent-surface text-fw-accent',
}
export const SystemOutcomeBadge = ({ tone, children, title }: { tone: keyof typeof toneClasses; children: ReactNode; title?: string }) =>
  <span title={title} className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${toneClasses[tone]}`}>{children}</span>

export const SystemInspectorField = ({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) => (
  <div className="grid grid-cols-[96px_minmax(0,1fr)] gap-2 py-1 text-xs">
    <dt className="text-fw-text-muted">{label}</dt>
    <dd className={`min-w-0 break-words text-fw-text-strong ${mono ? 'font-mono' : ''}`}>{children}</dd>
  </div>
)

export const SYSTEM_INSPECTOR_SECTION_CLASS = 'mt-4 border-t border-fw-border-muted pt-4'
/** An inspector sub-section title: the `inspector` level of SectionHeading, for plain `<h3>`s. */
export const SYSTEM_INSPECTOR_HEADING_CLASS = 'text-fw-control font-semibold text-fw-text-strong'
