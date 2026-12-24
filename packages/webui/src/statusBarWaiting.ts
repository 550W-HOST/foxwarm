import { getSessionRuntimeStateName, type RuntimeStateSessionLike } from './sessionRuntimeState'

/** The status bar's Waiting sessions: explicit waits, and turns held for an approval decision. */
export const statusBarWaiting = <T extends RuntimeStateSessionLike>(sessions: readonly T[]): T[] =>
  sessions.filter(session => getSessionRuntimeStateName(session) === 'waiting')
