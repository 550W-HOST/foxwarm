import { createContext, useContext, useId, useState, type ReactNode } from 'react'
import { ArrowDownLeft, ArrowUpRight, ChevronDown, ClipboardList, MessagesSquare } from 'lucide-react'
import { clampContentStyle, SessionHashLink } from './chatShared'
import { plainCommunicationText, taskEventLabel, taskMessageLayout, type SessionCommunication } from './sessionCommunications'
import { ThreadCardsStartOpenContext, useThreadCardHeightTransition } from './useThreadCardHeightTransition'
import { useThreadCardOverflowFade } from './useThreadCardOverflowFade'
import { useI18n } from '../i18n/react'
import { useChildView } from '../plainPresentation'

export const SessionMessageNamesContext = createContext<Record<string, string>>({})

/**
 * Simple mode's background-work view: the brief from the topic and what the work sent back,
 * without Session names, Task IDs or the notification's generated lines. A result starts open;
 * a brief or an update shows three lines until expanded.
 */
function PlainSessionMessageCard({ communication, renderPreview }: { communication: SessionCommunication; children: ReactNode; renderPreview?: (text: string) => ReactNode }) {
  const { t } = useI18n()
  const sent = communication.direction === 'sent'
  const result = sent && communication.task?.event === 'completed'
  const [revealed, setRevealed] = useState(result)
  const fade = useThreadCardOverflowFade<HTMLDivElement>('bottom', !revealed)
  const bodyId = useId()
  const text = plainCommunicationText(communication)
  const body = renderPreview ? renderPreview(text) : text
  const label = !sent ? t('simple.child.brief') : result ? t('simple.child.result') : t('simple.child.report')
  return <div role="region" data-session-communication={communication.direction} data-plain-communication={!sent ? 'brief' : result ? 'result' : 'report'} aria-label={label}
    className={`my-1 min-w-0 rounded-lg border px-3 py-2.5 ${result ? 'border-fw-success-border bg-fw-success-surface/40 dark:bg-fw-success-surface/10' : 'border-fw-system-border bg-fw-system-surface/35 dark:bg-fw-system-surface/10'}`}>
    <header className="mb-1.5 flex min-w-0 items-center gap-1.5 text-xs font-medium text-fw-text-muted">
      {sent ? <ArrowUpRight size={13} aria-hidden="true" className="shrink-0" /> : <ClipboardList size={14} aria-hidden="true" className="shrink-0" />}
      <span>{label}</span>
    </header>
    <div id={bodyId} ref={fade.ref} {...fade.overflowFadeProps} className="min-w-0 max-w-full [&>p]:my-1"
      style={revealed ? undefined : { ...clampContentStyle(3), ...fade.overflowFadeProps.style }}>{body}</div>
    {(revealed ? !result : !!fade.overflowFadeProps['data-overflow-fade']) && <button type="button" aria-expanded={revealed} aria-controls={bodyId}
      className="mt-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs text-fw-text-muted hover:bg-fw-hover focus-visible:outline focus-visible:outline-fw-focus-ring"
      onClick={() => setRevealed(value => !value)}>
      <ChevronDown size={13} aria-hidden="true" className={revealed ? 'rotate-180' : ''} />{revealed ? t('timeline.communication.collapse') : t('timeline.communication.expand')}
    </button>}
  </div>
}

/** Shows one message of a Session. */
export const SessionMessageLinkContext = createContext<((sessionId: string, seq: number) => void) | null>(null)

/** Opens Tasks with one Task selected; absent where Tasks is unavailable, such as scoped identities. */
export const TaskLinkContext = createContext<((taskId: string) => void) | null>(null)

/**
 * `children` renders the full body. `renderPreview` renders another text, used while collapsed when a
 * Task notification starts with generated lead lines, so the preview starts at its content.
 */
export default function SessionMessageCard(props: { communication: SessionCommunication; author?: string; attachments?: ReactNode; children: ReactNode; renderPreview?: (text: string) => ReactNode; searchReveal?: boolean }) {
  return useChildView() && props.communication.origin !== 'mention' ? <PlainSessionMessageCard {...props} /> : <FullSessionMessageCard {...props} />
}

function FullSessionMessageCard({ communication, author, attachments, children, renderPreview, searchReveal = false }: { communication: SessionCommunication; author?: string; attachments?: ReactNode; children: ReactNode; renderPreview?: (text: string) => ReactNode; searchReveal?: boolean }) {
  const { t } = useI18n()
  // Retain the control after a manual collapse, including its keyboard focus.
  const startOpen = useContext(ThreadCardsStartOpenContext)
  const [expanded, setExpanded] = useState<boolean | null>(startOpen || null)
  const revealed = expanded === true || searchReveal
  const { ref, prepare } = useThreadCardHeightTransition(revealed)
  const fade = useThreadCardOverflowFade<HTMLDivElement>('bottom', !revealed)
  const bodyId = useId()
  const names = useContext(SessionMessageNamesContext)
  const sent = communication.direction === 'sent'
  const peer = communication.peerSessionId
  const openTask = useContext(TaskLinkContext)
  const openMessage = useContext(SessionMessageLinkContext)
  const { origin, peerSeq } = communication
  const task = communication.task
  const user = communication.origin === 'user'
  const label = user ? t('timeline.communication.you') : typeof names[peer] === 'string' && names[peer] || (peer === '<parent>' ? t('timeline.communication.parent') : peer === '<main>' ? t('timeline.communication.main') : peer)
  const Icon = task ? ClipboardList : MessagesSquare
  const layout = taskMessageLayout(communication)
  // The collapsed preview omits the lead lines, so the card can always reveal them.
  const preview = !revealed && layout?.preview && renderPreview ? renderPreview(layout.preview) : null
  return <div ref={ref} role="region" data-session-communication={communication.direction} data-task-event={task?.event} aria-label={user ? t('timeline.communication.fromYou') : sent ? t('timeline.communication.toSession', { session: label }) : t('timeline.communication.fromSession', { session: label })}
    className="foxwarm-communication-card my-1 min-w-0 rounded-lg border border-fw-system-border bg-fw-system-surface/35 px-3 py-2.5 dark:bg-fw-system-surface/10">
    <header className="foxwarm-communication-header mb-2 flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs text-fw-text-muted">
      <span className="flex min-w-0 items-center gap-1.5">
      <Icon size={14} aria-hidden="true" className="shrink-0" />
      {sent ? <ArrowUpRight size={13} aria-hidden="true" className="shrink-0" /> : <ArrowDownLeft size={13} aria-hidden="true" className="shrink-0" />}
      <span className="shrink-0">{sent ? t('timeline.communication.to') : t('timeline.communication.from')}</span>
      <span className="min-w-0 truncate font-medium" title={user ? undefined : peer}>{user || peer.startsWith('<') ? label : peerSeq && openMessage
        ? <button type="button" data-source-message={peerSeq} className="foxwarm-session-hash-link max-w-full truncate align-bottom text-fw-text-strong underline decoration-dotted underline-offset-2 hover:text-fw-accent" title={t('timeline.communication.openSource')} onClick={() => openMessage(peer, peerSeq)}>{label}</button>
        : <SessionHashLink sessionId={peer} displayName={label} className="text-fw-text-strong" />}</span>
      {origin === 'mention' && <><span aria-hidden="true" className="shrink-0">·</span><span className="min-w-0 shrink-0 max-w-[50%] truncate" data-message-author>{author || t('timeline.communication.yourMessage')}</span></>}
      {task && <><span aria-hidden="true" className="shrink-0">·</span><span className="shrink-0" data-task-event-label>{taskEventLabel(task)}</span></>}
      </span>
      {/* A narrow card gives the sender the first line and moves these to a second. */}
      {(layout || communication.origin === 'background' || communication.truncated || task && openTask) && <span className="foxwarm-communication-details flex min-w-0 flex-auto items-center gap-1.5">
      {layout && <><span aria-hidden="true" className="shrink-0">·</span><span className="min-w-0 truncate text-fw-text" data-task-title title={layout.title}>{layout.title}</span></>}
      {communication.origin === 'background' && <><span aria-hidden="true" className="shrink-0">·</span><span className="shrink-0" data-background-delivery>{t('timeline.communication.background')}</span></>}
      {(communication.truncated || task && openTask) && <span className="ml-auto flex shrink-0 items-center gap-2">
        {communication.truncated && <span className="text-fw-text-muted">{t('timeline.communication.preview')}</span>}
        {task && openTask && <button type="button" data-task-link={task.taskId} title={task.title || task.taskId} aria-label={t('timeline.task.open', { taskId: task.taskId })}
          className="rounded px-1 py-0.5 font-mono text-[11px] text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline focus-visible:outline-fw-focus-ring"
          onClick={() => openTask(task.taskId)}>{task.taskId}</button>}
      </span>}
      </span>}
    </header>
    {attachments}
    <div id={bodyId} ref={fade.ref} {...fade.overflowFadeProps} data-search-surface={origin === 'mention' ? undefined : 'communication'} data-search-part-index="0" className={`min-w-0 max-w-full ${revealed ? '' : '[&>p]:my-1'}`}
      style={revealed ? undefined : { ...clampContentStyle(3), ...fade.overflowFadeProps.style }} data-task-preview={preview ? '' : undefined}>{preview ?? children}</div>
    {(expanded !== null || revealed || preview || fade.overflowFadeProps['data-overflow-fade']) && <button type="button" aria-expanded={revealed} aria-controls={bodyId}
      aria-label={revealed ? t('timeline.communication.collapse') : t('timeline.communication.expand')}
      className="mt-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs text-fw-text-muted hover:bg-fw-hover focus-visible:outline focus-visible:outline-fw-focus-ring"
      onClick={() => { prepare(); setExpanded(value => !value) }}>
      <ChevronDown size={13} aria-hidden="true" className={revealed ? 'rotate-180' : ''} />{revealed ? t('timeline.communication.collapse') : t('timeline.communication.expand')}
    </button>}
  </div>
}
