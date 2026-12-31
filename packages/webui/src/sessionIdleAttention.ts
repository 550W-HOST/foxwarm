export const SESSION_IDLE_SESSION_DELETED_EVENT = 'foxwarm-idle-session-deleted'

function isValidSessionId(value: string): boolean {
  return !!value && value === value.trim() && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value)
}

export function selectVisibleSessionIds(activeSessionIds: Iterable<string | null | undefined>, workbenchVisible: boolean): string[] {
  return workbenchVisible ? [...new Set([...activeSessionIds].filter((value): value is string => !!value))] : []
}

/** Whether the user can't see the Session's conversation now. */
export function isSessionOutOfSight(sessionId: string, visibleSessionIds: ReadonlySet<string>, visibilityState: DocumentVisibilityState): boolean {
  return visibilityState !== 'visible' || !visibleSessionIds.has(sessionId)
}

export function dispatchSessionIdleDeleted(sessionIds: Iterable<string>): void {
  const ids = [...new Set(sessionIds)].filter(isValidSessionId)
  if (ids.length > 0) window.dispatchEvent(new CustomEvent(SESSION_IDLE_SESSION_DELETED_EVENT, { detail: { sessionIds: ids } }))
}
