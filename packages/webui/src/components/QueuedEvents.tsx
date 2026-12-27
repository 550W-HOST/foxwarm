import { memo, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { BellOff, ChevronRight, ClipboardList, Clock, Copy, Hourglass, Info, MessagesSquare, ScrollText, Terminal, Webhook, type LucideIcon } from 'lucide-react'
import { formatEventTime, formatRelativeTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import type { Message } from './chatShared'
import { describeQueuedEvents, summarizeQueuedEvents, type QueuedEvent, type QueuedEventKind } from './queuedEventModel'
import { SessionMessageNamesContext } from './SessionMessageCard'
import { ThreadCardsStartOpenContext, useThreadCardHeightTransition } from './useThreadCardHeightTransition'
import { tooltip } from '../tooltip'

const ICONS: Record<QueuedEventKind, LucideIcon> = {
  session: MessagesSquare, taskDone: ClipboardList, taskNew: ClipboardList, taskOther: ClipboardList,
  command: Terminal, script: ScrollText, scriptWaiting: ScrollText, copy: Copy, timer: Clock, webhook: Webhook, external: Webhook, notice: Info,
}

const focusClass = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring'

/** No-wake input waits for another turn only while none runs; a running one reads it at its next step. */
function DeliveryNote({ event, running }: { event: Pick<QueuedEvent, 'delivery' | 'sentToModel' | 'waitingForScript'>; running: boolean }) {
  const { t } = useI18n()
  if (event.sentToModel) return <span className="shrink-0">{t('timeline.delivery.sentToModel')}</span>
  if (event.waitingForScript) return <span data-queued-delivery="script" className="inline-flex shrink-0 items-center gap-1">
    <ScrollText size={12} aria-hidden="true" />{t('timeline.delivery.waitingForScript')}
  </span>
  if (!event.delivery || event.delivery === 'no-wake' && running) return null
  const Icon = event.delivery === 'when-idle' ? Hourglass : BellOff
  return <span data-queued-delivery={event.delivery} className="inline-flex shrink-0 items-center gap-1">
    <Icon size={12} aria-hidden="true" />{t(event.delivery === 'when-idle' ? 'status.queue.afterTurn' : 'status.queue.noWake')}
  </span>
}

/** The card the message will have in history, already open. The row above it shows its delivery. */
const QueuedEventCard = memo(function QueuedEventCard({ event, renderCard }: { event: QueuedEvent; renderCard: (message: Message) => ReactNode }) {
  const { key, message } = event
  const shown = useMemo(() => ({ ...message, __meta: { ...message.__meta, synthetic: `queued-event-${key}`, delivery: undefined, sentToModel: undefined } }), [key, message])
  return <ThreadCardsStartOpenContext.Provider value>{renderCard(shown)}</ThreadCardsStartOpenContext.Provider>
})

/**
 * Conversation's line for queued input that has no bubble: what the one item is, or a count of each
 * kind, opening to a list in reading order whose rows open to the full card.
 */
export const QueuedEvents = memo(function QueuedEvents({ messages, total, omitted, running, isMobile, onRunQueued, disabled = false, renderCard }: {
  /** Queued input without a bubble of its own. */
  messages: readonly Message[]
  /** Everything queued, the user's own messages included. */
  total: number
  /** Queued input the preview leaves out. */
  omitted: number
  /** A turn is running, not idle or waiting. */
  running: boolean
  isMobile: boolean
  onRunQueued?: () => void
  disabled?: boolean
  renderCard: (message: Message) => ReactNode
}) {
  const { t, rich, locale } = useI18n()
  const names = useContext(SessionMessageNamesContext)
  const events = useMemo(() => describeQueuedEvents(messages, names), [messages, names, locale])
  const [open, setOpen] = useState(false)
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now)
  const id = useId()
  const single = total === 1 && events.length === 1 ? events[0] : null
  const expanded = single ? open && openKey === single.key : open
  const { ref, prepare } = useThreadCardHeightTransition(`${expanded}:${openKey}`)
  useEffect(() => {
    if (!expanded) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [expanded, messages])

  const toggle = () => {
    prepare()
    // One item opens straight to its card, which stays open if more input arrives.
    if (single) setOpenKey(expanded ? null : single.key)
    setOpen(!expanded)
  }
  const toggleRow = (key: string) => {
    prepare()
    setOpenKey(current => current === key ? null : key)
  }
  const summary = summarizeQueuedEvents(events, omitted)
  // One note for the whole line only when it holds for everything in it.
  const shared = events.every(event => event.delivery === events[0].delivery && event.waitingForScript === events[0].waitingForScript && !event.sentToModel) && !omitted && total === events.length ? events[0] : null
  const scriptWaiting = events.find(event => event.waitingForScript)
  const singleText = single && [single.kind.startsWith('task') ? '' : single.source, single.text].filter(Boolean).join(' · ')
  const runLabel = t('status.queue.run')
  return <div data-queued-events className="mt-1.5 w-full min-w-0 text-fw-small text-fw-text-muted">
    <div role="status" className="flex min-w-0 max-w-full items-center gap-x-2">
      <button type="button" data-queued-summary aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={toggle}
        className={`inline-flex min-w-0 items-center gap-1.5 rounded-fw-sm text-left transition-colors duration-fw hover:text-fw-text-strong ${focusClass} ${isMobile ? 'min-h-11' : 'min-h-6'}`}>
        <span className={`flex min-w-0 ${isMobile ? 'flex-col' : 'items-center gap-1.5'}`}>
        {single?.kind === 'session'
          ? <span className="flex min-w-0 whitespace-pre" title={`${single.source}${single.text ? ` · ${single.text}` : ''}`}>{rich('status.queue.oneSession', { session: <span className="min-w-0 truncate">{single.source}</span> })}</span>
          : single ? <span className="min-w-0 truncate" title={singleText!}>{t('status.queue.one', { event: singleText! })}</span>
          : <span className="min-w-0">{t(total > events.length + omitted ? 'status.queue.including' : 'status.queue.many', { count: total, summary })}</span>}
        {shared && <DeliveryNote event={shared} running={running} />}
        {!shared && scriptWaiting && <DeliveryNote event={scriptWaiting} running={running} />}
        </span>
        <ChevronRight size={14} aria-hidden="true" className={`shrink-0 transition-transform duration-fw ${expanded ? 'rotate-90' : ''}`} />
      </button>
      {onRunQueued && <><span aria-hidden="true">·</span>
        <button type="button" data-run-queued disabled={disabled} onClick={onRunQueued} {...tooltip({ detail: t('status.runQueuedHint') })}
          className={`shrink-0 rounded-fw-sm transition-colors duration-fw hover:text-fw-text-strong disabled:cursor-not-allowed disabled:opacity-60 ${focusClass} ${isMobile ? 'min-h-11 px-1' : 'min-h-6'}`}>{runLabel}</button></>}
    </div>
    <div><div ref={ref}>
      {expanded && <div id={id}>
        {single ? <QueuedEventCard event={single} renderCard={renderCard} /> : <ul data-queued-list aria-label={t('chat.queued.label')} className="mt-1 min-w-0 rounded-fw-md border border-fw-border p-1">
          {events.map((event, index) => {
            const Icon = ICONS[event.kind]
            const shown = openKey === event.key
            const time = event.time !== null && <time dateTime={new Date(event.time).toISOString()} title={formatEventTime(event.time)} className="shrink-0 tabular-nums">{formatRelativeTime(event.time, now)}</time>
            const source = <span className={`min-w-0 truncate text-fw-text ${isMobile ? '' : 'max-w-[40%] shrink-0'}`} title={event.sessionId}>{event.source}</span>
            return <li key={event.key} data-queued-event={event.kind} className="min-w-0">
              <button type="button" aria-expanded={shown} aria-controls={shown ? `${id}-${index}` : undefined} onClick={() => toggleRow(event.key)}
                className={`flex w-full min-w-0 items-center gap-2 rounded-fw-sm px-2 text-left transition-colors duration-fw hover:bg-fw-hover ${focusClass} ${isMobile ? 'min-h-[52px] py-1.5' : 'min-h-8 py-1'}`}>
                <Icon size={14} aria-hidden="true" className="shrink-0" />
                {isMobile
                  ? <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-center gap-2">{source}<span className="ml-auto flex shrink-0 items-center gap-2"><DeliveryNote event={event} running={running} />{time}</span></span>
                    {event.text && <span className="truncate">{event.text}</span>}
                  </span>
                  : <>{source}<span className="min-w-0 flex-1 truncate">{event.text}</span><DeliveryNote event={event} running={running} />{time}</>}
                <ChevronRight size={14} aria-hidden="true" className={`shrink-0 transition-transform duration-fw ${shown ? 'rotate-90' : ''}`} />
              </button>
              {shown && <div id={`${id}-${index}`} data-queued-card className="px-2 pb-1"><QueuedEventCard event={event} renderCard={renderCard} /></div>}
            </li>
          })}
          {omitted > 0 && <li data-queued-omitted className="px-2 py-1.5">{t('status.queue.omitted', { count: omitted })}</li>}
        </ul>}
      </div>}
    </div></div>
  </div>
})
