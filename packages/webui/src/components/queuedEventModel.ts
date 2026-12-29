import { t } from '../i18n/core'
import { isHeldDelivery, type SendDelivery } from '../sendDelivery'
import { getSessionNotice } from '../sessionNotices'
import { getConversationInputKind } from './conversationInput'
import { parseFoxwarmMetadataLine, type Message } from './chatShared'
import { receivedSessionCommunication, taskEventLabel, taskMessageLayout } from './sessionCommunications'

/** What a queued input other than a user's own message is, with its count, in the order a summary names the kinds. */
const COUNT_KEYS = {
  session: 'status.queue.count.session',
  taskDone: 'status.queue.count.taskDone',
  taskNew: 'status.queue.count.taskNew',
  taskOther: 'status.queue.count.taskOther',
  command: 'status.queue.count.command',
  script: 'status.queue.count.script',
  scriptWaiting: 'status.queue.count.scriptWaiting',
  copy: 'status.queue.count.copy',
  timer: 'status.queue.count.timer',
  webhook: 'status.queue.count.webhook',
  external: 'status.queue.count.external',
  notice: 'status.queue.count.notice',
} as const
export type QueuedEventKind = keyof typeof COUNT_KEYS
const QUEUED_EVENT_KINDS = Object.keys(COUNT_KEYS) as QueuedEventKind[]

export interface QueuedEvent {
  /** Identity that survives other items leaving the queue; the server's own key is a queue position. */
  key: string
  kind: QueuedEventKind
  message: Message
  /** Who or what it comes from: a Session's name, a webhook, or the kind of event. */
  source: string
  /** The Session's ID when a Session sent it. */
  sessionId?: string
  /** The first line of its content; empty when it has none. */
  text: string
  /** When it was queued, if known. */
  time: number | null
  delivery: Exclude<SendDelivery, 'now'> | null
  sentToModel: boolean
  waitingForScript: boolean
}

/** Queued input that Conversation has no bubble for: Session messages, Task notices and events. */
export const isQueuedEvent = (message: Message): boolean => message.role === 'user' && !getSessionNotice(message)
  && (!!receivedSessionCommunication(message) || getConversationInputKind(message) === 'activity')

/**
 * How a timeline of this one message shows its full card. Conversation has a card only for Session
 * communication and draws nothing for other input, which gets the general card. A background run's
 * finish event adds the messages the run sent, as an expanded Activity does.
 */
export const queuedCardView = (message: Message): { timelineView: 'conversation' | 'detailed'; activityDetails?: boolean; showInterAgentMessages?: boolean } =>
  receivedSessionCommunication(message) ? { timelineView: 'conversation' }
    : (message.__meta?.sessionMessages as unknown[] | undefined)?.length ? { timelineView: 'detailed', activityDetails: true, showInterAgentMessages: false }
    : { timelineView: 'detailed' }

const MAX_LINE = 300
const firstLine = (text: string): string => (text.split('\n').find(line => line.trim()) ?? '').trim().replace(/^(?:#{1,6}|>|[-*+])\s+/, '').slice(0, MAX_LINE)

const SESSION_TAGS = new Set(['session', 'time', 'channel-mode', 'session-boundary'])

/** The tag that names the input. A Session's first input also carries tags about the Session. */
function sourceTag(message: Message) {
  let fallback: ReturnType<typeof parseFoxwarmMetadataLine> = null
  for (const part of message.parts) {
    const tag = parseFoxwarmMetadataLine((part.system ?? part.text ?? '').trimStart())
    if (!tag || tag.closing) continue
    if (tag.tagName === 'foxwarm-message' || tag.tagName === 'foxwarm-system' && !SESSION_TAGS.has(tag.attrs.kind)) return tag
    fallback ??= tag
  }
  return fallback
}

const content = (message: Message): string => message.parts
  .flatMap(part => (part.system ?? part.text ?? '').split('\n'))
  .filter(line => !parseFoxwarmMetadataLine(line))
  .join('\n').trim()

/** Envelopes write local time with its offset: `2026-12-25 15:30:32 +0800`. */
function envelopeTime(value: string | undefined): number | null {
  const match = value?.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d):?(\d\d)$/)
  const time = match ? Date.parse(`${match[1]}T${match[2]}${match[3]}:${match[4]}`) : NaN
  return Number.isFinite(time) ? time : null
}

/** What the command was for, as its call stated it, else the command itself. */
function commandText(body: string, purpose: string): string {
  const command = purpose || body.match(/^command: `(.*?)`?$/m)?.[1].trim()
  const code = firstLine(body).match(/: exit code (\S+?),/)?.[1]
  if (!command) return firstLine(body)
  return code && code !== '0' ? `${t('status.queue.exitCode', { code })} · ${command}` : command
}

function copyText(body: string): string {
  try {
    const { sourcePath, targetPath, error } = JSON.parse(body)
    if (typeof targetPath === 'string') return [error, `${sourcePath} → ${targetPath}`].filter(Boolean).join(' · ')
  } catch { /* Shown as received. */ }
  return firstLine(body)
}

/** A stated purpose stands in for the result, but not for an error or a question. */
function scriptText(body: string, purpose: string): string {
  const attention = body.match(/^(?:question|error): (.*)$/m)?.[1].trim()
  if (purpose) return [purpose, attention].filter(Boolean).join(' · ')
  return attention || body.match(/^result: (.*)$/m)?.[1].trim() || firstLine(body)
}

function describe(message: Message, names: Record<string, string>): Pick<QueuedEvent, 'kind' | 'source' | 'text' | 'sessionId'> {
  const tag = sourceTag(message)
  const attrs = tag?.attrs ?? {}
  const body = content(message)
  const text = firstLine(body)
  const purpose = typeof message.__meta?.queuedPurpose === 'string' ? message.__meta.queuedPurpose : ''
  const sessionId = attrs.sourceSessionId?.trim() || undefined
  const session = sessionId ? names[sessionId] || sessionId : ''
  if (tag?.tagName === 'foxwarm-message') {
    if (attrs.type === 'inter-agent') return { kind: 'session', source: session, sessionId, text }
    if (attrs.type === 'task') {
      const communication = receivedSessionCommunication(message)
      const layout = communication && taskMessageLayout(communication)
      const label = taskEventLabel({ taskId: attrs.taskId, event: attrs.event, recipient: 'owner' })
      return {
        kind: attrs.event === 'completed' ? 'taskDone' : communication && (attrs.event === 'assigned' || attrs.event === 'transferred') ? 'taskNew' : 'taskOther',
        source: session || t('timeline.communication.you'), sessionId,
        text: `${label} · ${layout?.title || text}`,
      }
    }
    if (attrs.type === 'timer') return { kind: 'timer', source: t('status.queue.source.timer'), text }
  }
  if (attrs.kind === 'event') {
    switch (attrs.type) {
      case 'background-process-finished': return { kind: 'command', source: t('status.queue.source.command'), text: commandText(body, purpose) }
      case 'background-script-finished': return { kind: 'script', source: t('status.queue.source.script'), text: scriptText(body, purpose) }
      case 'background-script-waiting': return { kind: 'scriptWaiting', source: t('status.queue.source.scriptWaiting'), text: scriptText(body, purpose) }
      case 'background-transfer-finished': return { kind: 'copy', source: t('status.queue.source.copy'), text: copyText(body) }
    }
  }
  if (attrs.kind === 'external-input') return attrs.webhook
    ? { kind: 'webhook', source: `Webhook · ${attrs.webhook}`, text: [attrs.event, text].filter(Boolean).join(' · ') }
    : { kind: 'external', source: attrs.server || t('status.queue.source.external'), text }
  return { kind: 'notice', source: t('status.queue.source.notice'), text: text || attrs.type || attrs.event || '' }
}

/** Queued events in the order the Session reads them: input held for the end of the turn comes last. */
export function describeQueuedEvents(messages: readonly Message[], names: Record<string, string>): QueuedEvent[] {
  const seen = new Map<string, number>()
  const events = messages.map((message): QueuedEvent => {
    const meta = message.__meta
    const identity = `${meta?.queuedAt ?? ''}:${message.parts.map(part => part.system ?? part.text ?? '').join('\n').slice(0, 1000)}`
    const repeat = seen.get(identity) ?? 0
    seen.set(identity, repeat + 1)
    return {
      key: `${identity}#${repeat}`, message, ...describe(message, names),
      time: typeof meta?.queuedAt === 'number' ? meta.queuedAt : envelopeTime(sourceTag(message)?.attrs.time),
      delivery: isHeldDelivery(meta?.delivery) ? meta!.delivery as QueuedEvent['delivery'] : null,
      sentToModel: !!meta?.sentToModel,
      waitingForScript: !!meta?.scriptRunId,
    }
  })
  return [...events.filter(event => event.delivery !== 'when-idle'), ...events.filter(event => event.delivery === 'when-idle')]
}

/** `2 session messages, 1 completed task, 5 more`. */
export function summarizeQueuedEvents(events: readonly QueuedEvent[], omitted: number): string {
  const counts = QUEUED_EVENT_KINDS.flatMap(kind => {
    const count = events.filter(event => event.kind === kind).length
    return count ? [t(COUNT_KEYS[kind], { count })] : []
  })
  if (omitted > 0) counts.push(t('status.queue.count.more', { count: omitted }))
  return counts.join(t('status.queue.separator'))
}
