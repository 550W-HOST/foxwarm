import { countsAsWaiting, type RuntimeStateSessionLike } from './sessionRuntimeState'

/** The status bar's Waiting sessions: recent or self-resuming waits, and turns held for an approval decision. */
export const statusBarWaiting = <T extends RuntimeStateSessionLike>(sessions: readonly T[]): T[] =>
  sessions.filter(session => countsAsWaiting(session))
