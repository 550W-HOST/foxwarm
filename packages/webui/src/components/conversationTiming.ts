import { t } from '../i18n/core'
import { receivedSessionCommunication } from './sessionCommunications'
import type { Message } from './chatShared'
import { getLlmErrorMessageDetails, parseFoxwarmMetadataLine } from './chatShared'
import { isCommittedHistoryMessage } from '../chatHistoryState'
import { isCompactCompletionMaintenanceMessage, isSessionTurnIncomplete, isTaskReminderMessage } from '../../../shared/src/sessionContinuation'
import type { SessionRuntimeState } from '../sessionRuntimeState'
import { formatPhraseDuration } from '../i18n/format'
import type { TimelineRowView } from './timelineRows'

type Span = { start: number; end: number }
export type ConversationTimingContext = { runtimeState?: SessionRuntimeState; busyStartedAt?: number | null; now?: number }
const timestamp = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
export const readConversationWorkInterval = (value: any): Span | undefined => {
  const start = timestamp(value?.startedAt)
  const end = timestamp(value?.completedAt)
  return start !== undefined && end !== undefined && end >= start && Number.isFinite(value?.durationMs) && value.durationMs >= 0 ? { start, end } : undefined
}
/** A call that was turned down or timed out: it never ran, and its wait for the decision is known. */
const heldWithoutRunning = (response: any): boolean => {
  const approval = response?.__meta?.approval
  return !readConversationWorkInterval(response?.executionTiming) && approval?.status !== 'approved'
    && timestamp(approval?.requestedAt) !== undefined && timestamp(approval?.decidedAt) !== undefined
}
const MIN_WAITING_GAP_MS = 2000
const measureIntervals = (spans: readonly Span[], start: number, end: number, waitingStart = start): { busy: number; waiting: number } => {
  const clipped = spans.map(span => ({ start: Math.max(start, span.start), end: Math.min(end, span.end) }))
    .filter(span => span.end > span.start).sort((a, b) => a.start - b.start)
  let busy = 0
  let waiting = 0
  let previousEnd = start
  for (const span of clipped) {
    const gap = span.start - Math.max(previousEnd, waitingStart)
    if (gap >= MIN_WAITING_GAP_MS) waiting += gap
    busy += Math.max(0, span.end - Math.max(span.start, previousEnd))
    previousEnd = Math.max(previousEnd, span.end)
  }
  const tailGap = end - Math.max(previousEnd, waitingStart)
  if (tailGap >= MIN_WAITING_GAP_MS) waiting += tailGap
  return { busy, waiting }
}

/** The parts of the spans outside the given waits. */
const outside = (spans: readonly Span[], waits: readonly Span[]): Span[] => waits.reduce<Span[]>((rest, wait) => rest.flatMap(span =>
  wait.end <= span.start || wait.start >= span.end ? [span] : [{ start: span.start, end: wait.start }, { start: wait.end, end: span.end }].filter(part => part.end > part.start)), [...spans])

/** A trustworthy start for a boundary-free Activity, never a Session/maintenance creation timestamp. */
export function getConversationActivityStart(messages: readonly Message[], history: readonly Message[] = messages, liveStart?: number): number | undefined {
  const requests = new Map<string, Span>()
  for (const message of history) {
    if (message.__meta?.contextBlock) break
    if (!isCommittedHistoryMessage(message) || message.__meta?.queuedPreview || message.__meta?.synthetic || isCompactCompletionMaintenanceMessage(message)) continue
    const span = readConversationWorkInterval(message.__meta?.llmRequestTiming)
    if (span && message.__meta?.llmRequestId) requests.set(message.__meta.llmRequestId, span)
  }
  let inputStart: number | undefined
  for (const message of messages) {
    if (message.__meta?.contextBlock) break
    if (!isCommittedHistoryMessage(message) || message.__meta?.queuedPreview || message.__meta?.synthetic || isCompactCompletionMaintenanceMessage(message)) continue
    if (message.role === 'user') {
      const input = message.parts.some(part => {
        const tag = parseFoxwarmMetadataLine(part.system || part.text || '')
        return tag && !tag.closing && (tag.tagName === 'foxwarm-message' && tag.attrs.type
          || tag.tagName === 'foxwarm-system' && (tag.attrs.kind === 'external-input' || tag.attrs.kind === 'event' && tag.attrs.type))
      })
      if (input && inputStart === undefined) {
        inputStart = timestamp(message.__meta?.timestamp)
        if (inputStart === undefined) return undefined
      }
    } else if (message.role === 'model' || message.role === 'tool') {
      if ((message.__meta?.llmSegment?.outputStart ?? 0) > 0) return inputStart
      const spans = [
        readConversationWorkInterval(message.__meta?.llmRequestTiming) || requests.get(message.__meta?.llmRequestId),
        ...message.parts.map(part => readConversationWorkInterval(part.functionResponse?.executionTiming)),
      ].filter((span): span is Span => !!span)
      if (spans.length) return Math.min(inputStart ?? Infinity, ...spans.map(span => span.start))
      if (message.parts.length || message.__meta?.llmRequestId) {
        if (inputStart !== undefined) return inputStart
        return liveStart !== undefined && (timestamp(message.__meta?.timestamp) ?? -Infinity) >= liveStart ? liveStart : undefined
      }
    }
  }
  return inputStart ?? liveStart
}

/** Current requesting-model work is real even before a first provider output part exists. */
export function getConversationLiveRequestStart(context: ConversationTimingContext = {}): number | undefined {
  const runtime = context.runtimeState
  return runtime?.busy && runtime.state === 'requesting-model'
    ? timestamp(context.busyStartedAt) ?? timestamp(runtime.since) : undefined
}

/** Read-only timing over visible boundaries; preserves visible boundaries and only infers a leading origin from real input/work evidence. */
export function applyConversationTiming(
  rows: readonly TimelineRowView[], history: readonly Message[],
  boundary: (message: Message, partIndex?: number) => 'visible' | 'context' | undefined,
  context: ConversationTimingContext = {},
): TimelineRowView[] {
  const result = [...rows]
  const liveRequestStart = getConversationLiveRequestStart(context)
  const indices = new Map(history.map((message, index) => [message, index]))
  const committed = (message: Message) => isCommittedHistoryMessage(message) && !message.__meta?.queuedPreview
  const timingEvidence = (message: Message) => committed(message) && !isCompactCompletionMaintenanceMessage(message)
  const sourceIndex = (message: Message) => indices.get(message) ?? (message.__meta ? history.findIndex(item => item.__meta === message.__meta) : -1)
  const firstIndex = rows.flatMap(row => [sourceIndex(row.msg), ...(row.activity?.messages.map(sourceIndex) || [])]).find(index => index >= 0) ?? 0
  // Live work starts with the input that opened this busy period: the claim-to-append gap belongs to
  // the new turn, never to the activity that this input closes.
  const activeStart = timestamp(context.busyStartedAt) ?? timestamp(context.runtimeState?.since)
  let openingInput: Message | undefined
  for (let index = history.length - 1; activeStart !== undefined && index >= 0; index--) {
    if (!committed(history[index])) continue
    if ((timestamp(history[index].__meta?.timestamp) ?? -Infinity) < activeStart) break
    openingInput = history[index]
  }
  const liveStart = openingInput?.role === 'user' ? Math.max(activeStart!, timestamp(openingInput.__meta?.timestamp)!) : activeStart
  let left: { time?: number; index: number } = { index: -1 }
  // The viewport does not own the left boundary. Preserve the preceding visible history boundary.
  for (let index = 0; index < firstIndex; index++) {
    if (committed(history[index]) && boundary(history[index])) left = { time: timestamp(history[index].__meta?.timestamp), index }
  }
  let pending: number[] = []
  const close = (right: { time?: number; index: number }, dynamic = false) => {
    if (!pending.length) return
    const timedRowIndex = pending.find(index => result[index].activity!.runtimeOnly || [...result[index].activity!.messages, ...result[index].activity!.sources || []].some(message => !isCompactCompletionMaintenanceMessage(message)))
    if (timedRowIndex === undefined) {
      pending = []
      return
    }
    const { time: end } = right
    // Never import execution evidence through a CTX summary, even for a split logical request.
    let segmentStart = left.index
    while (segmentStart > 0 && boundary(history[segmentStart]) !== 'context') segmentStart--
    let segmentEnd = right.index
    while (segmentEnd < history.length - 1 && boundary(history[segmentEnd]) !== 'context') segmentEnd++
    const segment = history.slice(Math.max(0, segmentStart), segmentEnd + 1).filter(timingEvidence)
    const leading = history.slice(0, right.index + 1).filter(message => boundary(message) !== 'visible' || message.role === 'model')
    const start = left.index < 0 ? getConversationActivityStart(leading, segment, liveRequestStart) : left.time
    if (start !== undefined && end !== undefined && (end > start || dynamic && liveRequestStart !== undefined && end === start)) {
      const requests = new Map<string, Span>()
      const spans: Span[] = []
      const responses = new Map()
      for (const message of segment) {
        if (boundary(message) === 'context') continue
        const timing = readConversationWorkInterval(message.__meta?.llmRequestTiming)
        if (timing) {
          spans.push(timing)
          if (message.__meta?.llmRequestId) requests.set(message.__meta.llmRequestId, timing)
        }
        for (const part of message.parts) {
          const timing = readConversationWorkInterval(part.functionResponse?.executionTiming)
          if (timing) spans.push(timing)
          if (part.functionResponse?.tool_use_id) responses.set(part.functionResponse.tool_use_id, part.functionResponse)
        }
      }
      const runtime = context.runtimeState
      const live = runtime?.busy && (runtime.state === 'requesting-model' || runtime.state === 'running-tool') && liveStart !== undefined && context.now !== undefined
        ? { start: liveStart, end: context.now } : undefined
      if (live) spans.push(live)
      const activeBatch = live && runtime?.state === 'running-tool' && runtime.tool?.id
        ? segment.filter(message => message.role === 'model' && message.parts.some(part => part.functionCall)).slice(-1)[0] : undefined
      const activeBatchConfirmed = activeBatch?.parts.some(part => part.functionCall?.id === runtime?.tool?.id)
      const covers = (time: number | undefined) => time !== undefined && spans.some(span => span.start <= time && span.end >= time)
      let complete = true
      const range = history.slice(Math.max(0, left.index), right.index + 1).filter(timingEvidence)
      for (const message of range) {
        if (boundary(message) === 'context') { if (message !== history[left.index]) complete = false; continue }
        const time = timestamp(message.__meta?.timestamp)
        const retry = getLlmErrorMessageDetails(message)
        if (retry && message === history[left.index]) continue
        const request = readConversationWorkInterval(message.__meta?.llmRequestTiming) || requests.get(message.__meta?.llmRequestId)
        const liveCovers = live && time !== undefined && live.start <= time && live.end >= time
        if (retry && !covers(time)) complete = false
        else if (message.role === 'model' && !retry && !request && !liveCovers) complete = false
        for (const part of message.parts) {
          if (part.functionResponse && !readConversationWorkInterval(part.functionResponse.executionTiming) && !heldWithoutRunning(part.functionResponse) && !liveCovers) complete = false
          if (part.functionCall) {
            const response = responses.get(part.functionCall.id)
            // The runner publishes one receipt after the whole batch, including adjacent parallel execs.
            // Runtime identity confirms this pending batch; only already-measured work/short dispatch gaps may precede it.
            const awaitingReceipt = !liveCovers && !response && live && activeBatchConfirmed && message === activeBatch && time !== undefined
              && measureIntervals(spans, time, Math.min(live.start, end)).waiting === 0
            if (!readConversationWorkInterval(response?.executionTiming) && !heldWithoutRunning(response) && !liveCovers && !awaitingReceipt) complete = false
          }
        }
      }
      // Multiple incoming inputs need evidence of processing before the next one, or continuous busy coverage.
      const inputs = range.filter(message => message.role === 'user' && !isTaskReminderMessage(message) && (boundary(message) !== 'visible' || message !== history[right.index] && receivedSessionCommunication(message)) && !message.parts.some(part => {
        const tag = parseFoxwarmMetadataLine(part.system || part.text || '')
        return tag?.tagName === 'foxwarm-system' && ['time', 'goal-reminder', 'session-boundary'].includes(tag.attrs.kind)
      }))
      for (let index = 0; index < inputs.length; index++) {
        const time = timestamp(inputs[index].__meta?.timestamp)
        const nextTime = timestamp(inputs[index + 1]?.__meta?.timestamp) ?? end
        if (time === undefined || !covers(time) && !spans.some(span => span.start >= time && span.start < nextTime)) complete = false
      }
      const row = result[timedRowIndex]
      // A displayed divider bounds waiting only; work and evidence retain the full visible range.
      const waitingStart = Math.max(start, row.timeMarker?.timestamp ?? start)
      // Recorded tool times already leave out approval waits; the running turn's own span doesn't.
      const held = live ? (runtime?.approvalWaits || []).map(wait => ({ start: wait.start, end: wait.end ?? live.end })) : []
      const { busy, waiting } = measureIntervals(outside(spans, held), start, end, waitingStart)
      const labels = complete
        ? [busy > 0 || dynamic && liveRequestStart !== undefined ? t('timeline.activity.worked', { duration: formatPhraseDuration(busy) }) : '', waiting > 0 ? t('timeline.activity.waited', { duration: formatPhraseDuration(waiting) }) : ''].filter(Boolean)
        : [t('timeline.activity.elapsed', { duration: formatPhraseDuration(end - start) })]
      const counts = row.activity!.summary === t('timeline.activity.label') ? '' : row.activity!.summary
      result[timedRowIndex] = { ...row, activity: { ...row.activity!, summary: [...labels, counts].filter(Boolean).join(' · ') || t('timeline.activity.label'), dynamic } }
    }
    pending = []
  }
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (row.activity) {
      pending.push(index)
      if (row.activity.closedAt) {
        const right = { time: timestamp(row.activity.closedAt.__meta?.timestamp), index: sourceIndex(row.activity.closedAt) }
        close(right)
        left = right
        continue
      }
      const error = row.activity.messages.find(message => getLlmErrorMessageDetails(message) && message.__meta?.retry?.final === true)
      if (error) {
        const right = { time: timestamp(error.__meta?.timestamp), index: sourceIndex(error) >= 0 ? sourceIndex(error) : sourceIndex(row.msg) }
        close(right)
        left = right
      }
      continue
    }
    const messageIndex = sourceIndex(row.msg)
    // A pending sent input provisionally closes the preceding activity at its send time; its canonical row replaces it.
    const pendingInput = row.msg.role === 'user' && row.msg.__meta?.optimistic === true && !row.msg.__meta?.queuedPreview
    if (messageIndex < 0 || !committed(row.msg) && !pendingInput) continue // Streaming text is not a permanent clock boundary.
    const kind = boundary(row.msg, row.conversationPartIndex)
    const terminalError = getLlmErrorMessageDetails(row.msg) && row.msg.__meta?.retry?.final === true
    if (kind || terminalError) {
      const right = { time: timestamp(row.msg.__meta?.timestamp), index: messageIndex }
      close(right)
      left = right
    }
  }
  if (pending.length) {
    const last = history.filter(timingEvidence).slice(-1)[0]
    const completedRequest = last?.role === 'model' && readConversationWorkInterval(last.__meta?.llmRequestTiming) && last.__meta?.llmSegment?.complete !== false && !last.parts.some(part => part.functionCall)
    const incompleteIdle = context.runtimeState?.state === 'idle' && isSessionTurnIncomplete(history) && !completedRequest
    // No recorded Stop time exists for an idle unfinished turn. Counts are safer than a growing guessed endpoint.
    const runtime = context.runtimeState
    const liveEndpoint = runtime?.state === 'waiting' || runtime?.busy && (runtime.state === 'requesting-model' || runtime.state === 'running-tool')
    const end = incompleteIdle ? undefined : liveEndpoint ? context.now : completedRequest ? timestamp(last.__meta?.timestamp) : undefined
    close({ time: end, index: history.length - 1 }, !!liveEndpoint && end !== undefined)
  }
  return result
}
