/** The running invocation IDs, carrying those that have returned in the current tool batch. */
export type RunningToolCalls = ReadonlySet<string> & { readonly finished?: ReadonlySet<string> }

/** Transient exact-owner invocation state; canonical responses remain the durable authority. */
export interface ToolCallActivity {
  activityId: string
  sequence: number
  runningCallIds: RunningToolCalls
}

const toolCalls = (running: Iterable<string>, finished: ReadonlySet<string>): RunningToolCalls =>
  Object.assign(new Set(running), { finished })

export type ToolCallActivityEvent = {
  type: 'tool-call-snapshot'
  activityId: string
  sequence: number
  runningCallIds: string[]
  finishedCallIds?: string[]
} | {
  type: 'tool-call-state'
  activityId: string
  sequence: number
  callId: string
  status: 'running' | 'finished'
}

export function applyToolCallActivity(previous: ToolCallActivity | undefined, event: ToolCallActivityEvent): ToolCallActivity {
  if (previous?.activityId === event.activityId && event.sequence <= previous.sequence) return previous
  if (event.type === 'tool-call-snapshot') return { activityId: event.activityId, sequence: event.sequence, runningCallIds: toolCalls(event.runningCallIds, new Set(event.finishedCallIds)) }
  const current = previous?.activityId === event.activityId ? previous.runningCallIds : undefined
  const running = new Set(current)
  const finished = new Set(current?.finished)
  if (event.status === 'running') {
    running.add(event.callId)
    finished.delete(event.callId)
  } else {
    running.delete(event.callId)
    finished.add(event.callId)
  }
  const runningCallIds = toolCalls(running, finished)
  return { activityId: event.activityId, sequence: event.sequence, runningCallIds }
}
