import { AttachmentUploadError, MessageSendError } from './attachmentSend'
import { t } from './i18n/core'

/**
 * Why a message the composer submitted was not accepted. The composer keeps the draft and shows
 * this until a later send is accepted, the draft is emptied, or the message turns out to have
 * arrived after all (`clientMessageId` reappears in history). A lost connection's notice also
 * goes when the Session's connection comes back.
 */
export type SendFailure =
  | { kind: 'network'; detail?: string; clientMessageId?: string }
  /** `notify`: a Session ticked to receive the message too can't; nothing was sent. */
  | { kind: 'rejected'; status: number; code?: string; detail?: string; notify?: { sessionId: string; reason: string; name?: string } }
  | { kind: 'upload'; fileName: string; detail?: string }
  /** The page reloaded while the send was in flight, and its message isn't in the loaded history. */
  | { kind: 'unconfirmed'; clientMessageId: string; detail?: undefined }

/** `openSessionId`: a command such as `/session new` created or chose a Session the Chat should open; `openParentSessionId` is its parent, null for a top-level one, and `openAgentId` its Agent. */
export type SendResult = { accepted: true; sendScope?: string; openSessionId?: string; openParentSessionId?: string | null; openAgentId?: string | null } | { accepted: false; failure?: SendFailure }

/** Fetch rejects with a TypeError when no response arrived: offline, DNS, a dropped connection. */
export function classifySendError(error: unknown, clientMessageId?: string): SendFailure {
  if (error instanceof AttachmentUploadError) return { kind: 'upload', fileName: error.fileName, ...(error.detail ? { detail: error.detail } : {}) }
  if (error instanceof MessageSendError) return { kind: 'rejected', status: error.status, ...(error.code ? { code: error.code } : {}), ...(error.detail ? { detail: error.detail } : {}), ...(error.notify ? { notify: error.notify } : {}) }
  const detail = error instanceof Error ? error.message : undefined
  return { kind: 'network', ...(detail ? { detail } : {}), ...(clientMessageId ? { clientMessageId } : {}) }
}

/** The composer's one-line explanation, or with `pending` the one for a refused copy kept in the list, in the interface language. Server text stays in `detail`. */
export function sendFailureText(failure: SendFailure, pending = false): string {
  if (failure.kind === 'upload') return t('composer.sendFailed.upload', { name: failure.fileName })
  if (failure.kind === 'rejected' && failure.notify) {
    const name = failure.notify.name || failure.notify.sessionId
    if (pending) return t(failure.notify.reason === 'archived' ? 'composer.pending.notifyArchived' : failure.notify.reason === 'frozen' ? 'composer.pending.notifyFrozen' : 'composer.pending.notifyUnavailable', { name })
    return t(failure.notify.reason === 'archived' ? 'composer.sendFailed.notifyArchived' : failure.notify.reason === 'frozen' ? 'composer.sendFailed.notifyFrozen' : 'composer.sendFailed.notifyUnavailable', { name })
  }
  if (failure.kind === 'rejected') return t('composer.sendFailed.rejected', { status: failure.status })
  if (failure.kind === 'unconfirmed') return t('composer.sendFailed.unconfirmed')
  return t('composer.sendFailed.network')
}
