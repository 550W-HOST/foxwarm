import { useSyncExternalStore } from 'react'
import { clearComposerDraft, loadComposerDraft, persistComposerDraft, removeSubmittedDraft, serializeComposerDraft, type ComposerDraft } from './composerDraft'
import { clearMessageAttachmentDraft, removeMessageAttachmentDraft } from './messageAttachmentDrafts'
import type { SendFailure, SendResult } from './sendFailure'

/**
 * Sends of the composer, per Session and outside any one Chat: a Chat that is unmounted and
 * mounted again (switching Sessions in a pane) still sees a send in flight, still shows the last
 * failure, and an answer that arrives after unmount still edits that Session's draft.
 *
 * A submission's content leaves the draft once it is accepted, or once a send that got no
 * response shows up in the history. Content is only taken off the start of the draft, and never
 * after the draft was emptied in between: what the user typed after that is new.
 */
interface Submission {
  submitted: ComposerDraft
  /** The draft was empty at some point after this submission. */
  emptied: boolean
  clientMessageId?: string
}

interface SessionSends {
  inFlight: Submission | null
  /** Sends without a response that the history may still confirm, oldest first. */
  unconfirmed: Submission[]
  failure: { failure: SendFailure; clientMessageId?: string } | null
}

export interface SessionSendState {
  sending: boolean
  failure: SendFailure | null
  unconfirmedIds: readonly string[]
}

/** The mounted composer of a Session: it takes submitted content off its live editor. */
export type LiveComposerRelease = (submitted: ComposerDraft) => void

const sessions = new Map<string, SessionSends>()
const snapshots = new Map<string, SessionSendState>()
const live = new Map<string, LiveComposerRelease>()
const listeners = new Set<() => void>()
const IDLE: SessionSendState = { sending: false, failure: null, unconfirmedIds: [] }

function entry(sessionId: string): SessionSends {
  let value = sessions.get(sessionId)
  if (!value) sessions.set(sessionId, value = { inFlight: null, unconfirmed: [], failure: null })
  return value
}

function changed(sessionId: string) {
  const value = sessions.get(sessionId)
  if (value && !value.inFlight && !value.unconfirmed.length && !value.failure) sessions.delete(sessionId)
  snapshots.delete(sessionId)
  for (const listener of [...listeners]) listener()
}

export function getSessionSendState(sessionId: string): SessionSendState {
  const value = sessions.get(sessionId)
  if (!value) return IDLE
  let snapshot = snapshots.get(sessionId)
  if (!snapshot) snapshots.set(sessionId, snapshot = {
    sending: !!value.inFlight,
    failure: value.failure?.failure ?? null,
    unconfirmedIds: value.unconfirmed.flatMap(item => item.clientMessageId ? [item.clientMessageId] : []),
  })
  return snapshot
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useSessionSendState(sessionId: string): SessionSendState {
  return useSyncExternalStore(subscribe, () => getSessionSendState(sessionId), () => IDLE)
}

/** Starts a send, or returns null while another send of this Session is in flight. */
export function beginSubmission(sessionId: string, submitted: ComposerDraft): Submission | null {
  const value = entry(sessionId)
  if (value.inFlight) return null
  value.inFlight = { submitted, emptied: false }
  changed(sessionId)
  return value.inFlight
}

export function finishSubmission(sessionId: string, submission: Submission, result: SendResult) {
  const value = entry(sessionId)
  if (value.inFlight === submission) value.inFlight = null
  if (result.accepted) {
    value.failure = null
    changed(sessionId)
    release(sessionId, submission)
    return
  }
  const failure = result.failure
  if (failure?.kind === 'network' && failure.clientMessageId) {
    value.unconfirmed.push({ ...submission, clientMessageId: failure.clientMessageId })
  }
  // A draft emptied meanwhile has nothing left to send again.
  if (failure && !submission.emptied) value.failure = { failure, clientMessageId: failure.kind === 'network' ? failure.clientMessageId : undefined }
  changed(sessionId)
}

/** Every committed draft change of a Session's composer. */
export function noteDraftChange(sessionId: string, draft: ComposerDraft) {
  const value = sessions.get(sessionId)
  if (!value || serializeComposerDraft(draft).length > 0) return
  if (value.inFlight) value.inFlight.emptied = true
  for (const item of value.unconfirmed) item.emptied = true
  if (value.failure) value.failure = null
  changed(sessionId)
}

/** A send without a response turned up in the history: it arrived after all. */
export function confirmDelivered(sessionId: string, clientMessageId: string) {
  const value = sessions.get(sessionId)
  const index = value?.unconfirmed.findIndex(item => item.clientMessageId === clientMessageId) ?? -1
  if (!value || index < 0) return
  const [submission] = value.unconfirmed.splice(index, 1)
  if (value.failure?.clientMessageId === clientMessageId) value.failure = null
  changed(sessionId)
  release(sessionId, submission)
}

export function registerLiveComposer(sessionId: string, handle: LiveComposerRelease): () => void {
  live.set(sessionId, handle)
  return () => { if (live.get(sessionId) === handle) live.delete(sessionId) }
}

function release(sessionId: string, submission: Submission) {
  if (submission.emptied) return
  const handle = live.get(sessionId)
  if (handle) handle(submission.submitted)
  else releaseFromStoredDraft(sessionId, submission.submitted)
}

/** Takes submitted content off the saved draft of a Session that has no mounted composer. */
export function releaseFromStoredDraft(sessionId: string, submitted: ComposerDraft) {
  try {
    const remainder = removeSubmittedDraft(loadComposerDraft(sessionId), submitted)
    if (!remainder) return
    releaseSubmittedFiles(sessionId, submitted, remainder)
    if (serializeComposerDraft(remainder).length === 0) clearComposerDraft(sessionId)
    else persistComposerDraft(sessionId, remainder)
  } catch (error) {
    console.error('Failed to update the saved draft after a send:', error)
  }
}

/** Page-memory Files of submitted attachments that are no longer in the draft. */
export function releaseSubmittedFiles(sessionId: string, submitted: ComposerDraft, remainder: ComposerDraft) {
  if (serializeComposerDraft(remainder).length === 0) { clearMessageAttachmentDraft(sessionId); return }
  const kept = new Set(remainder.segments.flatMap(segment => segment.type === 'attachment' ? [segment.ref] : []))
  for (const segment of submitted.segments) {
    if (segment.type === 'attachment' && !kept.has(segment.ref)) removeMessageAttachmentDraft(sessionId, segment.ref)
  }
}
