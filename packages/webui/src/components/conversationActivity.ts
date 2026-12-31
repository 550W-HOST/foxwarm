import { t } from '../i18n/core'
import { formatPhraseDuration } from '../i18n/format'
import type { AutomationTrigger } from '../automationLink'
import type { FunctionResponse, Message } from './chatShared'
import type { SessionCommunication } from './sessionCommunications'
import type { TimelineUsageBadgeView } from './timelineRows'
import type { TimelineTimeMarker } from './timelineTime'
import type { TurnFiles } from '../turnFiles'

export interface ConversationActivity {
  detailCount: number
  stepCount?: number
  called: number
  created: number
  sent: number
  received: number
  requestFailed: boolean
  workedMs?: number
  waitedMs?: number
  elapsedMs?: number
  complete?: boolean
  workedShown?: boolean
  dynamic?: boolean
  waitThresholdMs?: number
  pendingWaitMs?: number
  runningField?: 'worked' | 'waited' | 'elapsed'
  runtimeOnly?: boolean
  preview?: { message: Message; partIndex: number }
  usage?: TimelineUsageBadgeView | null
  missingRequests?: number
  pendingRequests?: number
  switchedNode?: string
  approvals?: { approved: number; rejected: number }
  trigger?: AutomationTrigger
  /** On a finished turn's last activity: the files the turn changed. */
  files?: TurnFiles
}

export interface ConversationRow {
  key: string
  seq: number
  lastSeq: number
  kind: 'activity' | 'live' | 'user' | 'notice' | 'text' | 'image' | 'question' | 'communication'
  partIndex?: number
  secondary?: boolean
  reasoningBadges?: { reasoningTokens?: number }[]
  literalUserText?: boolean
  marker?: number
  clockStart?: number
  previousTime?: number
  inlineTime?: number
  role?: Message['role']
  timestamp?: number
  message?: Message
  attachments?: Message[]
  linkBase?: FunctionResponse['__meta']
  questionResult?: { questionId?: string; mode?: string; error?: boolean }
  communication?: SessionCommunication
  activity?: ConversationActivity
}

export interface ConversationTail {
  session: NonNullable<import('./useChatConversationSync').HistoryResponse['session']>
  queueLength: number
  queuedMessages: Message[]
  confirmedIds: string[]
  memorySize?: import('./useChatConversationSync').MemorySize
  windowedHistory?: boolean
  controls: { isEmpty: boolean; turnIncomplete: boolean; latestUserInputAt?: number; nodeUnavailableSeq?: number; lastFailure?: Message }
  context?: { legendStats: import('./contextScrollbarModel').ContextScrollbarLegendStat[]; usedTokens?: number | null; estimated?: boolean }
}

export interface ConversationPage {
  tail?: ConversationTail
  rows: ConversationRow[]
  target?: string
  historyVersion: number
  latestSeq: number
  hasEarlier: boolean
  hasLater: boolean
}

// Only the display list uses this adapter. An activity has a position, not a transcript;
// it never enters active history, the queue or Detailed/Grouped.
export type DisplayPosition = Omit<ConversationRow, 'message'> & {
  version: number
  query: string
  targetSeq?: number
  receivedAt: number
}

function restorePart(message: Message, index?: number): Message {
  // Keep the source position for image links, quotation and find, without transmitting
  // other parts of the same model message.
  if (!index) return message
  const parts: Message['parts'] = Array.from({ length: index }, () => ({}))
  parts[index] = message.parts[0]
  return { ...message, parts }
}

export function displayMessages(page: ConversationPage, query: string, aroundSeq?: number): Message[] {
  const receivedAt = performance.now()
  return page.rows.map(({ message, ...row }) => {
    const content = message ? restorePart(message, row.partIndex) : {
      role: row.role!, parts: [], __meta: { seq: row.seq, timestamp: row.timestamp },
    }
    const preview = row.activity?.preview
    if (preview) row.activity = { ...row.activity!, preview: { ...preview, message: restorePart(preview.message, preview.partIndex) } }
    return { ...content, conversation: { ...row, version: page.historyVersion, query, receivedAt,
      targetSeq: page.target === row.key ? aroundSeq : undefined } }
  })
}

export function conversationMarker(row: DisplayPosition): TimelineTimeMarker | null {
  const time = row.inlineTime ?? row.marker ?? row.clockStart
  if (time === undefined || !Number.isFinite(new Date(time).getTime())) return null
  const crossesDay = row.previousTime !== undefined && time > row.previousTime && new Date(time).toDateString() !== new Date(row.previousTime).toDateString()
  if (row.inlineTime !== undefined) return crossesDay ? { timestamp: time, dateOnly: true } : null
  return crossesDay || row.marker !== undefined ? { timestamp: time } : null
}

/** Server clocks identify which value, if any, keeps advancing between state changes. */
export function activityLabel(activity: ConversationActivity, plain: boolean, since?: number): string {
  const facts: string[] = []
  const elapsed = since !== undefined && activity.dynamic ? Math.max(0, performance.now() - since) : 0
  const duration = (ms: number, field: ConversationActivity['runningField']) => formatPhraseDuration(ms + (field === activity.runningField ? elapsed : 0))
  if (activity.complete) {
    if (activity.workedShown) facts.push(t('timeline.activity.worked', { duration: duration(activity.workedMs!, 'worked') }))
    const waiting = (activity.waitedMs ?? 0) + (activity.runningField === 'waited' && elapsed >= (activity.waitThresholdMs ?? 0)
      ? elapsed + (activity.pendingWaitMs ?? 0) : 0)
    if (waiting) facts.push(t('timeline.activity.waited', { duration: formatPhraseDuration(waiting) }))
  } else if (activity.elapsedMs !== undefined) facts.push(t('timeline.activity.elapsed', { duration: duration(activity.elapsedMs, 'elapsed') }))
  if (activity.requestFailed) facts.push(t('runtimeStatus.failed'))
  if (activity.called) facts.push(t(plain ? 'timeline.activity.steps' : 'timeline.activity.calls', { count: activity.called }))
  if (!plain) {
    if (activity.created) facts.push(t('timeline.activity.childSessions', { count: activity.created }))
    if (activity.sent) facts.push(t('timeline.activity.sent', { count: activity.sent }))
    if (activity.received) facts.push(t('timeline.activity.received', { count: activity.received }))
  }
  return facts.join(' · ') || t('timeline.activity.label')
}
