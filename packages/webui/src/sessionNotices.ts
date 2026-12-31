import { parseSessionNotice, type SessionNotice } from '../../shared/src/sessionNotice'
import type { Message } from './components/chatShared'
import { t } from './i18n/core'
import { formatDateTime } from './i18n/format'

interface PlatformFailure {
  code?: string
  resetAt?: string
  hasOwnModels?: boolean
}

/** Only an owner's structured refusal is localized. Older notices retain their original diagnostics. */
export function platformFailureText(retry?: PlatformFailure): string | undefined {
  if (retry?.code === 'platform_models_unavailable') return t('platformModels.off')
  if (retry?.code === 'platform_spend_write_failed') return t('platformModels.spendWriteFailed')
  if (retry?.code !== 'platform_budget_exhausted' || typeof retry.resetAt !== 'string') return
  const reset = Date.parse(retry.resetAt)
  if (!Number.isFinite(reset)) return
  return t('platformModels.allowanceExhausted', {
    date: formatDateTime(reset, { month: 'short', day: 'numeric' }),
    weekday: formatDateTime(reset, { weekday: 'short' }),
    time: formatDateTime(reset, { hour: 'numeric', minute: '2-digit' }),
  })
}

function withPlatformFailure(notice: SessionNotice, retry?: PlatformFailure): SessionNotice {
  const summary = platformFailureText(retry)
  if (!summary) return notice
  // Keep the operation's own title, including compaction failures. Only a hard stop needs a setup action.
  if (notice.severity !== 'error' || retry?.code === 'platform_spend_write_failed') return { ...notice, summary }
  const guidance = retry?.hasOwnModels === true ? t('platformModels.ownUnaffected') : t('platformModels.addOwn')
  return { ...notice, summary: [summary, t('platformModels.historyKept'), guidance].join('\n'), action: 'open-model-settings' }
}

export function getSessionNotice(message: Message): SessionNotice | null {
  if (message.role !== 'model' || message.modelVisible !== false) return null
  if (message.__meta?.noticeType === 'system-event') {
    const notice = parseSessionNotice(message.__meta.sessionNotice)
    const cause = message.__meta.modelFailureCause
    const missed = message.__meta.notifyFailure
    if (notice && typeof missed?.sessionId === 'string') return { ...notice,
      title: t('timeline.notice.notifyTitle', { name: missed.name || missed.sessionId }),
      summary: t(missed.reason === 'archived' ? 'timeline.notice.notifyArchived' : missed.reason === 'frozen' ? 'timeline.notice.notifyFrozen'
        : missed.reason === 'unavailable' ? 'timeline.notice.notifyUnavailable' : 'timeline.notice.notifyFailed') }
    const retry = message.__meta.retry
    if (notice && retry?.cause === 'chatgpt-usage-limit') {
      return { ...notice, summary: finalFailureSummary(retry), action: 'manage-chatgpt-usage' }
    }
    if (notice && (retry?.cause === 'chatgpt-sign-in' || retry?.cause === 'chatgpt-verification')) {
      return { ...notice, summary: finalFailureSummary(retry), action: 'open-model-settings' }
    }
    if (notice?.source === 'session' && notice.severity === 'error' && cause === 'no-model') {
      return { ...notice, title: t('runtimeStatus.failed'), summary: finalFailureSummary({ cause }), action: 'open-model-settings' }
    }
    return notice && withPlatformFailure(notice, message.__meta.retry)
  }
  // Existing first-party retry metadata remains recognizable after an upgrade.
  // Text, prefixes and arbitrary JSON inside a message never establish event identity.
  if (message.__meta?.noticeType !== 'llm-retry' || !message.parts.every(part => typeof part.text === 'string' && Object.keys(part).every(key => key === 'text'))) return null
  const retry = message.__meta.retry
  const final = retry?.final === true
  // The provider's and the server's own text stays in Details, untranslated.
  const details = message.parts.map(part => part.text).join('\n').slice(0, 32768)
  const connecting = retry?.cause === 'connection-failed'
  const usageLimit = final && retry?.cause === 'chatgpt-usage-limit'
  const keyFailed = final && (retry?.cause === 'authentication' || retry?.cause === 'missing-api-key') && typeof retry.modelId === 'string' && retry.modelId.includes('/')
  return withPlatformFailure({
    version: 1, id: `retry:${message.__meta.seq || message.__meta.timestamp || 'legacy'}`,
    source: 'model-request', severity: final ? 'error' : 'warning',
    title: usageLimit ? t('timeline.notice.chatgptLimitTitle') : final ? t('runtimeStatus.failed') : t('timeline.notice.retryTitle', { attempt: retry?.attempt || 1 }),
    summary: final ? finalFailureSummary(retry) : connecting
      ? t('timeline.notice.retryConnection', { host: retry.host || t('timeline.notice.modelService') })
      : t('timeline.notice.attemptFailed'),
    ...(details ? { details } : {}),
    ...(final && typeof retry?.cause === 'string' ? { action: usageLimit ? 'manage-chatgpt-usage' as const : 'open-model-settings' as const } : {}),
    ...(keyFailed ? { modelKey: retry.modelId as string } : {}),
  }, retry)
}

interface FinalFailure {
  cause?: unknown
  kind?: unknown
  status?: unknown
  modelId?: unknown
  host?: unknown
}

/** What went wrong and what to do next, from the structured retry metadata, in the interface language. */
export function finalFailureSummary(retry?: FinalFailure): string {
  const model = typeof retry?.modelId === 'string' && retry.modelId.trim() ? retry.modelId.trim().slice(0, 120) : null
  switch (retry?.cause) {
    case 'no-model': return t('timeline.notice.cause.noModel')
    case 'connection-failed': return typeof retry.host === 'string' && retry.host
      ? t('timeline.notice.cause.connectionFailed', { host: retry.host }) : t('timeline.notice.cause.platformConnectionFailed')
    case 'context-length-exceeded': return t('timeline.notice.cause.contextLengthExceeded')
    case 'chatgpt-usage-limit': return t('timeline.notice.cause.chatgptUsageLimit', { link: t('timeline.notice.checkChatgptUsage') })
    case 'chatgpt-sign-in': return t('timeline.notice.cause.chatgptSignIn')
    case 'chatgpt-verification': return t('timeline.notice.cause.chatgptVerification')
    case 'chatgpt-not-eligible': return t('timeline.notice.cause.chatgptNotEligible')
    case 'chatgpt-unsupported': return t('timeline.notice.cause.chatgptUnsupported')
    case 'missing-api-key': return t('timeline.notice.cause.missingApiKey')
    case 'authentication': return t('timeline.notice.cause.authentication')
    case 'permission': return model ? t('timeline.notice.cause.permission', { model }) : t('timeline.notice.cause.rejected')
    case 'model-not-found': return model ? t('timeline.notice.cause.modelNotFound', { model }) : t('timeline.notice.cause.rejected')
  }
  if (typeof retry?.cause === 'string') return t('timeline.notice.cause.rejected')
  const status = Number(retry?.status)
  if (status === 429) return t('timeline.notice.failure.busy')
  if (status >= 500 && status <= 599) return t('timeline.notice.failure.serverError')
  // `request-error` also covers timeouts, egress refusals and in-stream rejections, so it gets
  // the general explanation rather than a guess at the connection.
  return t('timeline.notice.requestIncomplete')
}

export function getLastSessionFailure(messages: readonly Message[]): { noticeId: string; title: string; details?: string } | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.__meta?.temporary || message.__meta?.optimistic || message.__meta?.compactPreview) continue
    const notice = getSessionNotice(message)
    if (notice) return notice.severity === 'error' ? { noticeId: notice.id, title: notice.title, details: platformFailureText(message.__meta?.retry) ?? notice.details } : null
    if (message.modelVisible === false) continue
    return null
  }
  return null
}

export function createLocalSessionNotice(title: string, summary: string, details?: string): Message {
  const id = globalThis.crypto?.randomUUID?.() || `notice-${Date.now()}-${Math.random().toString(36).slice(2)}`
  return { role: 'model', modelVisible: false, parts: [{ text: details || summary }], __meta: {
    temporary: true, timestamp: Date.now(), noticeType: 'system-event',
    sessionNotice: { version: 1, id, source: 'session', severity: 'error', title: title.slice(0, 100), summary: summary.slice(0, 300), ...(details ? { details: details.slice(0, 32768) } : {}) },
  } }
}

/** Provider failure metadata, never a text-prefix heuristic or a whole-session failure. */
export function getImageGenerationNotice(part: Message['parts'][number]): SessionNotice | null {
  const failure = part.providerMeta?.openaiResponses?.imageGenerationFailure
  if (!failure || failure.type !== 'image_generation_call') return null
  const value = (input: unknown, max = 400) => typeof input === 'string' ? input.slice(0, max) : ''
  const status = value(failure.status, 32)
  const incomplete = ['incomplete', 'generating', 'in_progress', 'unknown'].includes(status)
  const error = failure.error && typeof failure.error === 'object' && !Array.isArray(failure.error)
    ? failure.error as Record<string, unknown> : null
  const details = [
    ['Call', value(failure.id, 128)],
    ['Response', value(failure.responseId, 128)],
    ['Status', status],
    ['Reason', value(failure.reason)],
    ['Code', value(error?.code, 128)],
    ['Type', value(error?.type, 128)],
    ['Message', value(error?.message)],
  ].filter(([, text]) => text).map(([label, text]) => `${label}: ${text}`).join('\n')
  return {
    version: 1, id: `image:${value(failure.id, 120) || 'failure'}`,
    source: 'model-request', severity: 'error',
    title: incomplete ? t('timeline.notice.imageIncomplete') : t('timeline.notice.imageFailed'),
    summary: t('timeline.notice.noImage'),
    ...(details ? { details } : {}),
  }
}
