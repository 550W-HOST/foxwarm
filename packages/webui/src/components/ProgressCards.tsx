import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, MessageCircleQuestion, OctagonX } from 'lucide-react'
import { useEffect, useState } from 'react'
import { partitionProgressCards, type CardMemory, type ProgressState, type SubtreeSession } from '../simpleTopic'
import { useI18n } from '../i18n/react'
import { formatRelativeTime } from '../i18n/format'

const STATE_KEYS = {
  running: 'simple.background.state.running',
  waiting: 'simple.background.state.waiting',
  done: 'simple.background.state.done',
  failed: 'simple.background.state.failed',
  stopped: 'simple.background.state.stopped',
} as const

const STATE_TONE: Record<ProgressState, string> = {
  running: 'text-fw-accent',
  waiting: 'text-fw-warning',
  done: 'text-fw-text-muted',
  failed: 'text-fw-danger',
  stopped: 'text-fw-danger',
}

/** The state icon of a progress card, shared with the Session panel's child rows. */
export function StateIcon({ state }: { state: ProgressState }) {
  const className = `h-3.5 w-3.5 shrink-0 ${STATE_TONE[state]}`
  if (state === 'running') return <Loader2 aria-hidden="true" className={`${className} animate-spin motion-reduce:animate-none`} />
  if (state === 'waiting') return <MessageCircleQuestion aria-hidden="true" className={className} />
  if (state === 'done') return <CheckCircle2 aria-hidden="true" className={className} />
  if (state === 'failed') return <AlertTriangle aria-hidden="true" className={className} />
  return <OctagonX aria-hidden="true" className={className} />
}

export const progressCardName = (session: SubtreeSession, untitled: string) => session.displayName?.trim() || session.task?.title?.trim() || untitled

const NO_MEMORY: CardMemory = { since: 0, opened: {} }

/**
 * Simple mode's background work: one compact card per descendant of the topic, attention first.
 * Work that finished before the user's latest message collapses into one chip that expands the
 * list in place. A card opens that conversation read-only; it offers no other action.
 */
export default function ProgressCards({ sessions, selectedId, memory = NO_MEMORY, onOpen }: {
  sessions: readonly SubtreeSession[]
  selectedId?: string | null
  memory?: CardMemory
  onOpen: (session: SubtreeSession) => void
}) {
  const { t } = useI18n()
  const [now, setNow] = useState(() => Date.now())
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  if (!sessions.length) return null
  const { shown, finished } = partitionProgressCards(sessions, memory, selectedId)
  const renderCard = ({ session, state }: { session: SubtreeSession; state: ProgressState }) => {
    const name = progressCardName(session, t('simple.background.untitled'))
    const time = session.lastMessageTime ? formatRelativeTime(session.lastMessageTime, now) : ''
    return (
      <li key={session.id} className="shrink-0">
        <button
          type="button"
          data-progress-card={session.id}
          data-progress-state={state}
          aria-label={t('simple.background.open', { name })}
          aria-pressed={selectedId === session.id}
          title={name}
          onClick={() => onOpen(session)}
          className={`flex w-56 max-w-[70vw] min-w-0 flex-col gap-0.5 rounded-lg border px-3 py-2 text-left transition hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${
            selectedId === session.id ? 'border-fw-accent-border bg-fw-accent-surface/40 dark:bg-fw-accent-surface-strong/10'
              : state === 'waiting' ? 'border-fw-warning-border bg-fw-surface'
                : state === 'failed' || state === 'stopped' ? 'border-fw-danger-border bg-fw-surface'
                  : 'border-fw-border bg-fw-surface'
          }`}
        >
          <span className="min-w-0 truncate text-sm font-medium text-fw-text-strong">{name}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs">
            <StateIcon state={state} />
            <span className={`shrink-0 font-medium ${STATE_TONE[state]}`}>{t(STATE_KEYS[state])}</span>
            {time && <span className="min-w-0 truncate text-fw-text-muted">· {time}</span>}
          </span>
        </button>
      </li>
    )
  }
  return (
    <section data-progress-cards aria-label={t('simple.background.title')} className="mb-2 min-w-0">
      <div className="mb-1 px-1 text-xs font-medium text-fw-text-muted">{t('simple.background.title')}</div>
      <ul className="flex min-w-0 items-stretch gap-2 overflow-x-auto pb-1 [scrollbar-width:thin]">
        {shown.map(renderCard)}
        {finished.length > 0 && (
          <li className="shrink-0">
            <button type="button" data-progress-finished={finished.length} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
              className="flex h-full min-h-[3.25rem] items-center gap-1.5 rounded-lg border border-dashed border-fw-border bg-fw-surface px-3 text-sm text-fw-text-muted hover:bg-fw-hover hover:text-fw-text focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
              <CheckCircle2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">{t('simple.background.finished', { count: finished.length })}</span>
              <ChevronRight aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
            </button>
          </li>
        )}
        {expanded && finished.map(renderCard)}
      </ul>
    </section>
  )
}
