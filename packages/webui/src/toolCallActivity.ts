/** Invocation IDs that are running, and those that returned in the current tool batch. */
export interface ToolCallIds {
  running: ReadonlySet<string>
  finished: ReadonlySet<string>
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
  if (event.type === 'tool-call-snapshot') return { activityId: event.activityId, sequence: event.sequence, running: new Set(event.runningCallIds), finished: new Set(event.finishedCallIds) }
  const current = previous?.activityId === event.activityId ? previous : undefined
  const running = new Set(current?.running)
  const finished = new Set(current?.finished)
  if (event.status === 'running') {
    running.add(event.callId)
    finished.delete(event.callId)
  } else {
    running.delete(event.callId)
    finished.add(event.callId)
  }
  return { activityId: event.activityId, sequence: event.sequence, running, finished }
}
