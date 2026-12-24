import { t } from '../i18n/core'
import { getMessageStableKey } from '../chatViewportState'
import { isCommittedHistoryMessage } from '../chatHistoryState'
import { getPartWebSearchAction, getPartWebSearchOutputItem } from '../webSearchAction'
import { getLlmErrorMessageDetails, parseFoxwarmMetadataLine, type FunctionCall, type FunctionResponse, type Message } from './chatShared'
import { ctlAsUnified } from '../ctlCall'

const argsObject = (value: unknown): Record<string, any> | undefined => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>
  if (typeof value === 'string') {
    try { return argsObject(JSON.parse(value)) } catch { return undefined }
  }
  return undefined
}
const target = (original: FunctionCall) => {
  const call = ctlAsUnified(original)
  if (call.name !== 'call_tool') return { source: 'builtin', name: call.name, args: argsObject(call.args) }
  const descriptor = argsObject(call.args)
  const builtin = typeof descriptor?.toolId === 'string' ? descriptor.toolId.match(/^builtin:(.+)$/)?.[1] : undefined
  return {
    source: builtin ? 'builtin' : descriptor?.source,
    name: builtin || descriptor?.name,
    args: argsObject(descriptor?.args ?? descriptor?.argsJson),
  }
}

/**
 * The Node an Activity's own tool calls moved the Session to, or null. Main records
 * `__meta.placementBefore` only on a top-level call after which the Session is on another Node
 * (`placementAfter`): a Node selection in any form, including one inside a ToolScript. A repeated
 * or failed selection records nothing. Moving away and back within the Activity is no move; a
 * move to no Node (a runtime without master) isn't shown.
 */
export function activityNodeSwitch(messages: readonly Message[]): string | null {
  let first = true
  let from: string | undefined
  let to: string | undefined
  for (const message of messages) {
    for (const part of message.parts) {
      const meta = part.functionResponse?.__meta
      if (!meta?.placementBefore) continue
      if (first) { from = meta.placementBefore.node; first = false }
      to = meta.placementAfter?.node
    }
  }
  return to && to !== from ? to : null
}

const timerDeliveryText = (message: Message): string | null => {
  for (const part of message.parts) {
    const text = part.system ?? part.text
    if (typeof text !== 'string') continue
    const tag = parseFoxwarmMetadataLine(text)
    if (tag?.tagName !== 'foxwarm-message' || tag.closing || tag.attrs.type !== 'timer') continue
    const body = text.split('\n').slice(1).join('\n').replace(/<\/foxwarm-message>\s*$/, '').replace(/\s+/g, ' ').trim()
    return body || null
  }
  return null
}

// A call after whose batch the turn ends: `wait`, or a turn action that ends or waits.
const endsTurn = (call: FunctionCall): boolean => {
  if (call.name === 'wait') return true
  const action = argsObject(call.args)?.currentSessionTurnAction
  return action === 'end_turn' || action === 'wait'
}

/**
 * The message of the timer that started the Activity's last turn, or null. A turn starts with the
 * Activity's first record when that is input, or with the first input after a batch that ended the
 * turn (`wait`, or an ending turn action); input arriving while a turn runs joins that turn and
 * starts nothing. So a reply after `create_timer`, `wait` and the timer firing shows the timer, and
 * a timer that arrives during a tool call doesn't. A timer without a message is null.
 */
export function activityTimerTrigger(messages: readonly Message[]): string | null {
  let starter: string | null = null
  let open = false
  const ending = new Set<string>()
  for (const message of messages) {
    if (message.role === 'user') {
      if (!open) starter = timerDeliveryText(message)
      open = true
    } else if (message.role === 'model') {
      if (!open) starter = null
      open = true
      for (const part of message.parts) if (part.functionCall && endsTurn(part.functionCall)) ending.add(part.functionCall.id || part.functionCall.name)
    } else {
      for (const part of message.parts) {
        const response = part.functionResponse
        if (response && (ending.has(response.tool_use_id || '') || ending.has(response.name))) open = false
      }
    }
  }
  return starter
}

/** Decided tool approvals among an Activity's own calls, for its summary line. */
export type ActivityApprovalOutcomes = { approved: number; rejected: number }

/**
 * How the approvals asked by an Activity's calls were decided, from the outcome Main records beside
 * each result (`__meta.approval`). Null when none was approved or rejected.
 */
export function activityApprovalOutcomes(messages: readonly Message[]): ActivityApprovalOutcomes | null {
  let approved = 0
  let rejected = 0
  const seen = new Set<string>()
  for (const message of messages) {
    for (const part of message.parts) {
      const approval = part.functionResponse?.__meta?.approval
      if (!approval || seen.has(approval.id)) continue
      seen.add(approval.id)
      if (approval.status === 'approved') approved++
      else if (approval.status === 'rejected') rejected++
    }
  }
  return approved || rejected ? { approved, rejected } : null
}

export const sameApprovalOutcomes = (a: ActivityApprovalOutcomes | null | undefined, b: ActivityApprovalOutcomes | null | undefined): boolean =>
  (a?.approved ?? 0) === (b?.approved ?? 0) && (a?.rejected ?? 0) === (b?.rejected ?? 0)

/**
 * One derivation-local ledger: facts belong to their first containing Activity, never each repeated call/result fragment.
 * `plain` (Simple mode) counts calls as steps and leaves out child Sessions and messages, which that mode doesn't show.
 */
export function buildConversationActivitySummary(messages: readonly Message[], history: readonly Message[] = messages, plain = false) {
  const calls = new Map<string, FunctionCall>()
  const countedCalls = new Set<string>()
  const countedCallObjects = new WeakSet<FunctionCall>()
  const countedResponses = new WeakSet<FunctionResponse>()
  const countedOutcomes = new Set<string>()
  const countedInputs = new Set<string>()
  const countedHosted = new Set<string>()
  const countedHostedObjects = new WeakSet<object>()
  const numberFact = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
  const hosted = (part: Message['parts'][number]) => {
    const item = getPartWebSearchOutputItem(part)
    return item?.type !== 'web_search_tool_result' && getPartWebSearchAction(part) ? item as Record<string, any> : undefined
  }
  for (const message of history) {
    if (!isCommittedHistoryMessage(message) || message.__meta?.queuedPreview) continue
    for (const part of message.parts) {
      if (part.functionCall?.id) calls.set(part.functionCall.id, part.functionCall)
    }
  }
  // A clipped viewport must not recount calls already represented by an earlier history record.
  const visibleMessages = new Set(messages)
  const firstHistoryIndex = history.findIndex(message => visibleMessages.has(message))
  for (const message of history.slice(0, Math.max(0, firstHistoryIndex))) {
    if (!isCommittedHistoryMessage(message) || message.__meta?.queuedPreview) continue
    for (const part of message.parts) {
      if (part.functionCall?.id) countedCalls.add(part.functionCall.id)
      const item = hosted(part)
      if (item?.id) countedHosted.add(item.id)
      else if (item) countedHostedObjects.add(item)
      const response = part.functionResponse
      if (response?.tool_use_id) countedOutcomes.add(response.tool_use_id)
    }
  }

  return (activity: readonly Message[]): string => {
    let requestFailed = false
    let called = 0
    let created = 0
    let sent = 0
    let received = 0
    const countCall = (call: FunctionCall | undefined, response: FunctionResponse | undefined) => {
      const id = call?.id || response?.tool_use_id
      if (id) {
        if (!countedCalls.has(id)) { countedCalls.add(id); called++ }
      } else if (call && !countedCallObjects.has(call)) {
        countedCallObjects.add(call)
        called++
      }
    }
    for (const message of activity) {
      if (!isCommittedHistoryMessage(message) || message.__meta?.queuedPreview) continue
      if (message.__meta?.retry?.final === true && getLlmErrorMessageDetails(message)) requestFailed = true
      if (message.role === 'user') {
        const communication = message.parts.some(part => {
          const tag = parseFoxwarmMetadataLine(part.system || part.text || '')
          return tag && !tag.closing && (tag.tagName === 'foxwarm-message' && ['inter-agent', 'task', 'mcp'].includes(tag.attrs.type)
            || tag.tagName === 'foxwarm-system' && tag.attrs.kind === 'external-input'
              && (tag.attrs.server || tag.attrs.endpoint || tag.attrs.externalId && tag.attrs.contextId))
        })
        const key = getMessageStableKey(message, history.indexOf(message))
        if (communication && !countedInputs.has(key)) { countedInputs.add(key); received++ }
        // Deliveries a background run made after its hand-off, recorded on its finish event.
        const background = message.__meta?.sessionMessages
        if (Array.isArray(background) && !countedInputs.has(`${key}:sent`)) { countedInputs.add(`${key}:sent`); sent += background.length }
      }
      for (const part of message.parts) {
        const item = hosted(part)
        if (item && (item.id ? !countedHosted.has(item.id) : !countedHostedObjects.has(item))) {
          if (item.id) countedHosted.add(item.id)
          else countedHostedObjects.add(item)
          called++
        }
        if (part.functionCall) countCall(part.functionCall, undefined)
        const response = part.functionResponse
        if (!response) continue
        const call = response.tool_use_id ? calls.get(response.tool_use_id) : undefined
        countCall(call, response)
        if (countedResponses.has(response) || response.tool_use_id && countedOutcomes.has(response.tool_use_id)) continue
        countedResponses.add(response)
        if (response.tool_use_id) countedOutcomes.add(response.tool_use_id)
        // Recorded deliveries of scripted calls count even when the script failed later.
        for (const subCall of response.__meta?.toolScriptSubCalls || []) {
          if (Array.isArray(subCall.sessionMessages)) sent += subCall.sessionMessages.length
          else if (subCall.status === 'completed' && subCall.sessionMessage) sent++
          // A scripted child creation counts when its delivery record names the created Session.
          if (subCall.status === 'completed' && (subCall.name || '').replace(/^builtin:/, '') === 'create_child_session'
            && typeof subCall.sessionMessages?.[0]?.targetSessionId === 'string') created++
        }
        if (response.response?.error !== undefined && response.response?.error !== null) continue
        const tool = call ? target(call) : { source: 'builtin', name: response.name, args: undefined }
        // A direct call's recorded deliveries replace its receipt facts; older rows keep the receipt.
        const recorded = Array.isArray(response.__meta?.sessionMessages)
        if (recorded && tool.source === 'builtin' && ['task', 'create_child_session', 'send_to_session'].includes(tool.name)) {
          sent += response.__meta!.sessionMessages!.length
          if (tool.name === 'create_child_session' && /^Child session created: `[^`]+`/.test(typeof response.response?.output === 'string' ? response.response.output : '')) created++
          continue
        }
        if (tool.source !== 'builtin') continue
        const output = typeof response.response?.output === 'string' ? response.response.output : ''
        // Persisted historical Task receipts keep this fact in a JSON output envelope.
        const sentNotifications = response.response?.sentNotifications
          ?? (tool.name === 'task' ? argsObject(output)?.sentNotifications : undefined)
        if (tool.name === 'task') sent += numberFact(sentNotifications)
        if (tool.name === 'create_child_session' && /^Child session created: `[^`]+`/.test(output)) {
          created++
          if (typeof sentNotifications === 'number') sent += numberFact(sentNotifications)
          else if (/\. Task assignment sent(?: with warning:|\.)/.test(output)
            || (['wait', 'end_turn'].includes(tool.args?.currentSessionTurnAction) || ['wait', 'finish'].includes(tool.args?.afterSend)) && /\. Initial message sent\.$/.test(output)) sent++
        }
        if (tool.name === 'send_to_session' && /^Message sent to session `[^`]+`/.test(output)
          || tool.name === 'send_to_channel' && /^Message sent to channel target `[^`]+`/.test(output)) sent++
      }
    }
    const facts: string[] = []
    if (requestFailed) facts.push(t('runtimeStatus.failed'))
    if (called) facts.push(t(plain ? 'timeline.activity.steps' : 'timeline.activity.calls', { count: called }))
    if (plain) return facts.join(' · ') || t('timeline.activity.label')
    if (created) facts.push(t('timeline.activity.childSessions', { count: created }))
    if (sent) facts.push(t('timeline.activity.sent', { count: sent }))
    if (received) facts.push(t('timeline.activity.received', { count: received }))
    return facts.join(' · ') || t('timeline.activity.label')
  }
}
