import { useSyncExternalStore } from 'react'
import { clearComposerDraft, loadComposerDraft, makePlainComposerDraft, parseStoredComposerDraft, persistComposerDraft, prependSubmittedDraft, removeSubmittedDraft, serializeComposerDraft, type ComposerDraft } from './composerDraft'
import { removeMessageAttachmentDraft, setMessageAttachmentFile } from './messageAttachmentDrafts'
import type { SendFailure, SendResult } from './sendFailure'
import { BEFORE_UPDATE_RELOAD } from './updateReload'

/**
 * Sends of the composer, per Session and outside any one Chat, so a Chat mounted again (switching
 * Sessions in a pane) still sees a send in flight and its failure.
 *
 * Sending takes the submitted content out of the draft at once and keeps it here with its Files.
 * Success needs nothing more. A failure puts it back in front of whatever the draft holds then.
 * A send that got no response is remembered until its message shows up in the loaded history:
 * then the notice goes, and the restored content leaves the draft if the draft still starts with
 * it. A new send, an emptied draft or a deleted Session ends that record.
 *
 * A send in flight is also saved with its client ID (`composer_pending_v1_<session>`), since its
 * content is in no draft: after a page reload, Chat recovers it once history has loaded. If the
 * message is among the loaded rows it arrived; otherwise it goes back into the draft as a send
 * that may not have gone out.
 */
export interface SubmittedContent {
  draft: ComposerDraft
  files: readonly { ref: string; file: File }[]
}

interface FailedSend {
  failure: SendFailure | null
  content: SubmittedContent
  /** Set for a send without a response, which may still have arrived. */
  clientMessageId?: string
}

interface SessionSends {
  inFlight: SubmittedContent | null
  failed: FailedSend | null
}

export interface SessionSendState {
  sending: boolean
  failure: SendFailure | null
  /** The send without a response that its message in the history would confirm. */
  unconfirmedId: string | null
}

/** The mounted composer of a Session puts content back into, or takes it out of, its editor. */
export interface LiveComposer {
  /** `done` runs once the content is back in the draft. */
  restore(content: SubmittedContent, done: () => void): void
  removeConfirmed(content: SubmittedContent): void
}

const sessions = new Map<string, SessionSends>()
const snapshots = new Map<string, SessionSendState>()
const live = new Map<string, LiveComposer>()
const listeners = new Set<() => void>()
const IDLE: SessionSendState = { sending: false, failure: null, unconfirmedId: null }

function changed(sessionId: string) {
  const value = sessions.get(sessionId)
  if (value && !value.inFlight && !value.failed) sessions.delete(sessionId)
  snapshots.delete(sessionId)
  for (const listener of [...listeners]) listener()
}

/** A browser client ID for a sent message. */
export function newClientMessageId(): string {
  return globalThis.crypto?.randomUUID?.() || `webui-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function getSessionSendState(sessionId: string): SessionSendState {
  const value = sessions.get(sessionId)
  if (!value) return IDLE
  let snapshot = snapshots.get(sessionId)
  if (!snapshot) snapshots.set(sessionId, snapshot = {
    sending: !!value.inFlight,
    failure: value.failed?.failure ?? null,
    unconfirmedId: value.failed?.clientMessageId ?? null,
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

/**
 * Starts a send of `content`, which the caller then takes out of the draft. Returns null while
 * another send of this Session is in flight. A new send ends the record of an earlier failure.
 */
export function beginSubmission(sessionId: string, content: SubmittedContent, clientMessageId?: string): SubmittedContent | null {
  let value = sessions.get(sessionId)
  if (value?.inFlight) return null
  if (clientMessageId) savePending(sessionId, clientMessageId, content.draft)
  if (!value) sessions.set(sessionId, value = { inFlight: null, failed: null })
  value.inFlight = content
  value.failed = null
  changed(sessionId)
  return content
}

export function finishSubmission(sessionId: string, content: SubmittedContent, result: SendResult) {
  const value = sessions.get(sessionId)
  if (!value || value.inFlight !== content) return
  // A page going away aborts its requests: the saved send is settled after the next load.
  if (!result.accepted && pageHidden) return
  value.inFlight = null
  if (result.accepted) { clearPending(sessionId); changed(sessionId); return }
  const failure = result.failure ?? null
  const clientMessageId = failure?.kind === 'network' ? failure.clientMessageId : undefined
  value.failed = failure ? { failure, content, clientMessageId } : null
  changed(sessionId)
  restore(sessionId, content)
}

function restore(sessionId: string, content: SubmittedContent) {
  const composer = live.get(sessionId)
  if (composer) composer.restore(content, () => clearPending(sessionId))
  else {
    restoreToStoredDraft(sessionId, content)
    clearPending(sessionId)
  }
}

/**
 * After a page load, once the Session's history has loaded: a send that was in flight when the
 * page went away either arrived (`isLoaded` finds its ID) or goes back into the draft.
 */
export function recoverPendingSend(sessionId: string, isLoaded: (clientMessageId: string) => boolean) {
  if (sessions.has(sessionId)) return
  const pending = loadPending(sessionId)
  if (!pending) return
  if (isLoaded(pending.clientMessageId)) { clearPending(sessionId); return }
  const content: SubmittedContent = { draft: pending.draft, files: [] }
  sessions.set(sessionId, { inFlight: null, failed: { failure: { kind: 'unconfirmed', clientMessageId: pending.clientMessageId }, content, clientMessageId: pending.clientMessageId } })
  changed(sessionId)
  restore(sessionId, content)
}

const PENDING_PREFIX = 'composer_pending_v1_'

function savePending(sessionId: string, clientMessageId: string, draft: ComposerDraft) {
  try {
    localStorage.setItem(PENDING_PREFIX + sessionId, JSON.stringify({ clientMessageId, draft }))
  } catch (error) {
    console.error('Failed to save the message being sent:', error)
  }
}

export function pendingConfirmationId(sessionId: string) {
  return sessions.get(sessionId)?.failed?.clientMessageId ?? loadPending(sessionId)?.clientMessageId
}

function loadPending(sessionId: string): { clientMessageId: string; draft: ComposerDraft } | null {
  try {
    const value = JSON.parse(localStorage.getItem(PENDING_PREFIX + sessionId) || 'null')
    const draft = parseStoredComposerDraft(value?.draft)
    return draft && typeof value.clientMessageId === 'string' ? { clientMessageId: value.clientMessageId, draft } : null
  } catch {
    return null
  }
}

function clearPending(sessionId: string) {
  try { localStorage.removeItem(PENDING_PREFIX + sessionId) } catch { /* storage unavailable */ }
}

/** Every committed draft change of a Session's composer: an emptied draft ends the failure record. */
export function noteDraftChange(sessionId: string, draft: ComposerDraft) {
  const value = sessions.get(sessionId)
  if (!value?.failed || serializeComposerDraft(draft).length > 0) return
  value.failed = null
  changed(sessionId)
}

/**
 * The Session's connection came back: a "connection lost" notice no longer describes anything.
 * The record stays, so a send that arrived after all still leaves the draft when history shows it.
 */
export function noteConnectionRestored(sessionId: string) {
  const value = sessions.get(sessionId)
  if (value?.failed?.failure?.kind !== 'network') return
  value.failed = { ...value.failed, failure: null }
  changed(sessionId)
}

/** The send without a response turned up in the history: it arrived after all. */
export function confirmDelivered(sessionId: string, clientMessageId: string) {
  const value = sessions.get(sessionId)
  const failed = value?.failed
  if (!value || !failed || failed.clientMessageId !== clientMessageId) return
  value.failed = null
  changed(sessionId)
  const composer = live.get(sessionId)
  if (composer) composer.removeConfirmed(failed.content)
  else removeFromStoredDraft(sessionId, failed.content)
}

/** The Session was deleted; nothing of its sends is useful any more. */
export function forgetSessionSends(sessionId: string) {
  clearPending(sessionId)
  if (!sessions.delete(sessionId)) return
  changed(sessionId)
}

export function registerLiveComposer(sessionId: string, composer: LiveComposer): () => void {
  live.set(sessionId, composer)
  return () => { if (live.get(sessionId) === composer) live.delete(sessionId) }
}

/**
 * Puts text in front of a Session's draft: in its mounted composer, or in the saved draft its
 * composer loads when it opens. Management › Timers starts an example or a `/timer` command this way.
 */
export function prefillComposer(sessionId: string, text: string) {
  const content: SubmittedContent = { draft: makePlainComposerDraft(text), files: [] }
  const composer = live.get(sessionId)
  if (composer) composer.restore(content, () => {})
  else restoreToStoredDraft(sessionId, content)
}

/** Gives the submitted Files back to the Session's page-memory attachments. */
export function restoreSubmittedFiles(sessionId: string, content: SubmittedContent) {
  for (const { ref, file } of content.files) setMessageAttachmentFile(sessionId, ref, file)
}

/** Releases the Files of confirmed content that the draft no longer holds. */
export function releaseConfirmedFiles(sessionId: string, content: SubmittedContent, remainder: ComposerDraft) {
  const kept = new Set(remainder.segments.flatMap(segment => segment.type === 'attachment' ? [segment.ref] : []))
  for (const { ref } of content.files) if (!kept.has(ref)) removeMessageAttachmentDraft(sessionId, ref)
}

function saveDraft(sessionId: string, draft: ComposerDraft) {
  if (serializeComposerDraft(draft).length === 0) clearComposerDraft(sessionId)
  else persistComposerDraft(sessionId, draft)
}

/** A failed send of a Session without a mounted composer goes back into its saved draft. */
export function restoreToStoredDraft(sessionId: string, content: SubmittedContent) {
  try {
    restoreSubmittedFiles(sessionId, content)
    saveDraft(sessionId, prependSubmittedDraft(content.draft, loadComposerDraft(sessionId)).draft)
  } catch (error) {
    console.error('Failed to restore an unsent message to the saved draft:', error)
  }
}

function removeFromStoredDraft(sessionId: string, content: SubmittedContent) {
  try {
    const remainder = removeSubmittedDraft(loadComposerDraft(sessionId), content.draft)
    if (!remainder) return
    releaseConfirmedFiles(sessionId, content, remainder)
    saveDraft(sessionId, remainder)
  } catch (error) {
    console.error('Failed to update the saved draft after a send arrived:', error)
  }
}

let pageHidden = false

// A send in flight holds content that is in no draft: an update reload would lose it.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => { pageHidden = true })
  window.addEventListener('pageshow', () => { pageHidden = false })
  window.addEventListener(BEFORE_UPDATE_RELOAD, event => {
    if ([...sessions.values()].some(value => value.inFlight)) event.preventDefault()
  })
}
