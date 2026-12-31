/** How a returned call ended, known before its result commits with the batch. */
export interface ToolCallOutcome {
  failed?: true
  executionTiming?: { startedAt: number; completedAt: number; durationMs: number }
  exec?: { state?: ExecState; exitCode?: number }
}
/** Someone stopped the command, or it left the foreground and went on running. */
export type ExecState = 'completed' | 'stopped' | 'background'

/** Invocation IDs that are running, and the calls that returned in the current tool batch. */
export interface ToolCallIds {
  running: ReadonlySet<string>
  finished: ReadonlyMap<string, ToolCallOutcome>
}

/** Transient exact-owner invocation state; canonical responses remain the durable authority. */
export interface ToolCallActivity extends ToolCallIds {
  activityId: string
  sequence: number
}

export type ToolCallActivityEvent = {
  type: 'tool-call-snapshot'
  activityId: string
  sequence: number
  runningCallIds: string[]
  finishedCalls?: Record<string, ToolCallOutcome>
} | {
  type: 'tool-call-state'
  activityId: string
  sequence: number
  callId: string
  status: 'running' | 'finished'
  outcome?: ToolCallOutcome
}

export function applyToolCallActivity(previous: ToolCallActivity | undefined, event: ToolCallActivityEvent): ToolCallActivity {
  if (previous?.activityId === event.activityId && event.sequence <= previous.sequence) return previous
  if (event.type === 'tool-call-snapshot') return { activityId: event.activityId, sequence: event.sequence, running: new Set(event.runningCallIds), finished: new Map(Object.entries(event.finishedCalls ?? {})) }
  const current = previous?.activityId === event.activityId ? previous : undefined
  const running = new Set(current?.running)
  const finished = new Map(current?.finished)
  if (event.status === 'running') {
    running.add(event.callId)
    finished.delete(event.callId)
  } else {
    running.delete(event.callId)
    finished.set(event.callId, event.outcome ?? {})
  }
  return { activityId: event.activityId, sequence: event.sequence, running, finished }
}
