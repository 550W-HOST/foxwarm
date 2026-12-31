/** Minimal history shape consumed by continuation and maintenance classification.
 * Runtime admission, persistence, and presentation belong to callers.
 */
export interface ContinuationFunctionCall {
  id?: string;
  name: string;
  args?: Record<string, unknown> | null;
}

export interface ContinuationFunctionResponse {
  tool_use_id?: string;
  name: string;
  response?: { error?: unknown; [key: string]: unknown };
}

export interface ContinuationMessagePart {
  text?: string;
  system?: string;
  thinking?: string;
  functionCall?: ContinuationFunctionCall;
  functionResponse?: ContinuationFunctionResponse;
}

export interface ContinuationMessage {
  role: string;
  parts: readonly ContinuationMessagePart[];
  modelVisible?: boolean;
  __meta?: {
    temporary?: boolean;
    optimistic?: boolean;
    noticeType?: string;
    goalReminder?: boolean;
    goalReminderKind?: string;
    taskReminder?: boolean;
    /** The turn ended normally with nothing to say and nobody waiting for a reply. */
    quietEnd?: boolean;
    llmSegment?: { complete: boolean; [key: string]: unknown };
    [key: string]: unknown;
  };
}

function isTransientClientMessage(message: ContinuationMessage): boolean {
  return message.__meta?.temporary === true || message.__meta?.optimistic === true;
}

function isLlmRetryNotice(message: ContinuationMessage): boolean {
  return message.__meta?.noticeType === 'llm-retry';
}

function isCompactCompletedText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const marker = value.trim();
  if (!/^<foxwarm-system\b[^>]*\/>$/.test(marker)) return false;
  return /\bkind=(?:"session-boundary"|'session-boundary')/.test(marker)
    && /\bevent=(?:"compact-completed"|'compact-completed')/.test(marker);
}

function isCompactCompletedPart(part: ContinuationMessagePart): boolean {
  if (part.functionCall || part.functionResponse || (typeof part.thinking === 'string' && part.thinking.trim())) {
    return false;
  }
  const values = [part.text, part.system]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return values.length > 0 && values.every(isCompactCompletedText);
}

function isCanonicalSystemOnlyPart(part: ContinuationMessagePart, predicate: (value: unknown) => boolean): boolean {
  return Object.keys(part).length === 1 && predicate(part.system);
}

function isCompactCompletionGoalReminderText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const match = value.match(/^<foxwarm-system kind="goal-reminder"(?: hint="[^"]*")?>\n([\s\S]+)\n<\/foxwarm-system>$/);
  return !!match && match[1].trim().length > 0;
}

function isGeneratedCompactCompletionMessage(message: ContinuationMessage): boolean {
  return message.role === 'user'
    && message.__meta?.goalReminder === true
    && message.__meta?.goalReminderKind === 'compact-completion'
    && message.parts.length === 2
    && isCanonicalSystemOnlyPart(message.parts[0], isCompactCompletedText)
    && isCanonicalSystemOnlyPart(message.parts[1], isCompactCompletionGoalReminderText);
}

/** Canonical maintenance only; authored text and messages with extra content are not maintenance. */
export function isCompactCompletionMaintenanceMessage(message: ContinuationMessage): boolean {
  return isGeneratedCompactCompletionMessage(message)
    || message.role === 'user' && message.parts.length === 1
      && isCanonicalSystemOnlyPart(message.parts[0], isCompactCompletedText);
}

function isCompactCompletedMessage(message: ContinuationMessage): boolean {
  if (isGeneratedCompactCompletionMessage(message)) return true;
  const meaningfulParts = message.parts.filter(part => (
    part.functionCall
    || part.functionResponse
    || (typeof part.thinking === 'string' && part.thinking.trim().length > 0)
    || (typeof part.text === 'string' && part.text.trim().length > 0)
    || (typeof part.system === 'string' && part.system.trim().length > 0)
  ));
  return meaningfulParts.length > 0 && meaningfulParts.every(isCompactCompletedPart);
}

/** The generated Task reminder row: flagged and consisting only of its system wrapper. */
export function isTaskReminderMessage(message: ContinuationMessage): boolean {
  if (message.role !== 'user' || message.__meta?.taskReminder !== true || message.parts.length !== 1) return false;
  const part = message.parts[0];
  if (Object.keys(part).length !== 1 || typeof part.system !== 'string') return false;
  // Canonical append stamps seq into the opening tag of persisted input wrappers.
  return /^<foxwarm-system kind="task-reminder"[ >]/.test(part.system) && part.system.endsWith('</foxwarm-system>');
}

/**
 * The notice `/session fork` leaves in the Session it forked: the result of a user command, told
 * to the model for its next turn, not input waiting for a reply.
 */
function isManualForkNotice(message: ContinuationMessage): boolean {
  if (message.role !== 'user' || message.parts.length !== 1) return false;
  const part = message.parts[0];
  if (Object.keys(part).length !== 1 || typeof part.system !== 'string') return false;
  const text = part.system.trim();
  return /^<foxwarm-system kind="session-event" event="manual-fork-created"[\s>]/.test(text)
    && text.endsWith('</foxwarm-system>');
}

/** Recorded by the server when a turn no person waits for ends normally without a reply. */
function isQuietEnd(message: ContinuationMessage): boolean {
  return message.role === 'model' && message.__meta?.quietEnd === true;
}

function isTransparentMessage(message: ContinuationMessage): boolean {
  if (isTransientClientMessage(message)) return true;
  if (isLlmRetryNotice(message) || isQuietEnd(message)) return false;
  // A Task reminder is appended immediately before a provider request, and a fork notice records a
  // finished user command; the history before either decides.
  return message.modelVisible === false || isCompactCompletedMessage(message) || isTaskReminderMessage(message)
    || isManualForkNotice(message);
}

function hasSuccessfulResponse(response: ContinuationFunctionResponse): boolean {
  return response.response?.error === undefined || response.response?.error === null;
}

function hasOnlyEffectiveBareWaitArgs(args: Record<string, unknown> | null | undefined): boolean {
  if (args === undefined) return true;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  return Object.entries(args).every(([key, value]) => {
    if (key === 'reason') return typeof value === 'string';
    if (key === 'timeoutSeconds') return value === 0;
    if (key === 'waitAllSessions' || key === 'waitExecIds') return Array.isArray(value) && value.length === 0;
    return false;
  });
}

function isTerminalCompletionCall(call: ContinuationFunctionCall): boolean {
  if (call.name === 'wait') return hasOnlyEffectiveBareWaitArgs(call.args);
  if (call.name === 'task') return call.args?.currentSessionTurnAction === 'end_turn';
  return (call.name === 'send_to_session' || call.name === 'create_child_session')
    && (call.args?.currentSessionTurnAction === 'wait'
      || call.args?.currentSessionTurnAction === 'end_turn'
      // Read-only history: calls persisted before the rename used afterSend.
      || call.args?.afterSend === 'wait'
      || call.args?.afterSend === 'finish'
      || call.args?.waitAfterHandoff === true
      || call.args?.noFurtherAssistantReply === true);
}

function isTerminalToolCompletion(messages: readonly ContinuationMessage[], messageIndex: number): boolean {
  let callBatchIndex = -1;
  for (let index = messageIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isTransparentMessage(message)) continue;
    if (message.role === 'tool') continue;
    const calls = message.role === 'model'
      ? message.parts.map(part => part.functionCall).filter((call): call is ContinuationFunctionCall => !!call)
      : [];
    if (calls.length === 0) return false;
    callBatchIndex = index;
    break;
  }
  if (callBatchIndex < 0) return false;

  const callBatch = messages[callBatchIndex];
  if (callBatch.parts.some(part => !!part.functionResponse)) return false;
  const calls = callBatch.parts
    .map(part => part.functionCall)
    .filter((call): call is ContinuationFunctionCall => !!call);
  const callsById = new Map<string, ContinuationFunctionCall>();
  for (const call of calls) {
    if (typeof call.id !== 'string' || !call.id || typeof call.name !== 'string' || !call.name || callsById.has(call.id)) {
      return false;
    }
    callsById.set(call.id, call);
  }

  const responses: ContinuationFunctionResponse[] = [];
  for (let index = callBatchIndex + 1; index <= messageIndex; index += 1) {
    const message = messages[index];
    if (isTransparentMessage(message)) continue;
    if (message.role !== 'tool') return false;
    if (message.parts.some(part => !!part.functionCall)) return false;
    const messageResponses = message.parts
      .map(part => part.functionResponse)
      .filter((response): response is ContinuationFunctionResponse => !!response);
    if (messageResponses.length === 0) return false;
    responses.push(...messageResponses);
  }
  if (responses.length !== calls.length) return false;

  const responsesById = new Map<string, ContinuationFunctionResponse>();
  for (const response of responses) {
    const id = response.tool_use_id;
    if (typeof id !== 'string' || !id || typeof response.name !== 'string' || !response.name || responsesById.has(id)) {
      return false;
    }
    const call = callsById.get(id);
    if (!call || call.name !== response.name) return false;
    responsesById.set(id, response);
  }

  if (!responses.every(hasSuccessfulResponse)) return false;

  // A terminal candidate counts only if it actually ran: a call skipped by
  // __cancelTool or a sibling's __cancelAllToolsThisTurn has a canceled receipt.
  return calls.some(call => isTerminalCompletionCall(call)
    && responsesById.get(call.id!)?.response?.canceled !== true);
}

// The marker alone, or (a model-created child) the marker and its note in one string.
const SESSION_OPENING_MARKER = /^<foxwarm-system kind="session-boundary"[^>]*\bevent="(?:new-child|history-inherited|user-child-created)"[^>]*\/>(?:\n([\s\S]*))?$/;

function systemOnlyUserText(message: ContinuationMessage): string[] | null {
  if (message.role !== 'user' || message.parts.length === 0) return null;
  const texts: string[] = [];
  for (const part of message.parts) {
    if (Object.keys(part).length !== 1 || typeof part.system !== 'string') return null;
    texts.push(part.system.trim());
  }
  return texts;
}

/**
 * Whether the history ends with a new Session's opening rows and nothing after them: the
 * session-boundary marker a child or fork starts with, followed only by the plain system note
 * explaining its origin. A Session the user just created or forked has no input waiting yet.
 * A fork a tool call created is different: its instructions are the inherited call, whose
 * child-side result sits right before the marker, so it still has a turn to run.
 */
function endsWithSessionOpening(messages: readonly ContinuationMessage[], lastIndex: number): boolean {
  for (let index = lastIndex; index >= 0; index -= 1) {
    const texts = systemOnlyUserText(messages[index]);
    if (!texts) return false;
    const opening = texts.length === 1 ? SESSION_OPENING_MARKER.exec(texts[0]) : null;
    if (opening) return !(opening[1] ?? '').trimStart().startsWith('<foxwarm-') && messages[index - 1]?.role !== 'tool';
    // Input, events and other wrapped rows are work for the model; only plain notes may follow the marker.
    if (texts.some(text => text.startsWith('<foxwarm-'))) return false;
  }
  return false;
}

/**
 * Derives whether committed history ends inside an unfinished turn. Runtime
 * idle/waiting/active admission is intentionally checked by the caller.
 */
export function isSessionTurnIncomplete(messages: readonly ContinuationMessage[]): boolean {
  let lastIndex = messages.length - 1;
  while (lastIndex >= 0 && isTransparentMessage(messages[lastIndex])) lastIndex -= 1;
  if (lastIndex < 0) return false;

  const lastMessage = messages[lastIndex];
  if (isLlmRetryNotice(lastMessage)) return true;
  if (lastMessage.role === 'user') return !endsWithSessionOpening(messages, lastIndex);

  if (isQuietEnd(lastMessage)) return false;
  if (lastMessage.role === 'model') {
    const hasOrdinaryText = lastMessage.parts.some(part => typeof part.text === 'string' && part.text.trim().length > 0);
    const hasFunctionCall = lastMessage.parts.some(part => !!part.functionCall);
    if (lastMessage.__meta?.llmSegment?.complete === false) return true;
    if (lastMessage.__meta?.llmSegment?.complete === true) return hasFunctionCall;
    return !hasOrdinaryText || hasFunctionCall;
  }

  if (lastMessage.role === 'tool') {
    return !isTerminalToolCompletion(messages, lastIndex);
  }

  return true;
}
