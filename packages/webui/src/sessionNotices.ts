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
  // Failover may still finish the turn. Only a hard stop needs a setup action.
  if (notice.severity !== 'error') return { ...notice, summary }
  const title = t('runtimeStatus.failed')
  if (retry?.code === 'platform_spend_write_failed') return { ...notice, title, summary }
  const guidance = retry?.hasOwnModels === true ? t('platformModels.ownUnaffected') : t('platformModels.addOwn')
  return { ...notice, title, summary: [summary, t('platformModels.historyKept'), guidance].join('\n'), action: 'open-model-settings' }
}

export function getSessionNotice(message: Message): SessionNotice | null {
  if (message.role !== 'model' || message.modelVisible !== false) return null
  if (message.__meta?.noticeType === 'system-event') {
    const notice = parseSessionNotice(message.__meta.sessionNotice)
    return notice && withPlatformFailure(notice, message.__meta.retry)
  }
  // Existing first-party retry metadata remains recognizable after an upgrade.
  // Text, prefixes and arbitrary JSON inside a message never establish event identity.
  if (message.__meta?.noticeType !== 'llm-retry' || !message.parts.every(part => typeof part.text === 'string' && Object.keys(part).every(key => key === 'text'))) return null
  const retry = message.__meta.retry
  const final = retry?.final === true
  const details = message.parts.map(part => part.text).join('\n').slice(0, 32768)
  // A final key, access or model-ID rejection names its cause and leads to model settings.
  const explanation = final && typeof retry?.cause === 'string' && typeof retry?.explanation === 'string' && retry.explanation.trim()
    ? retry.explanation.trim().slice(0, 240)
    : null
  return withPlatformFailure({
    version: 1, id: `retry:${message.__meta.seq || message.__meta.timestamp || 'legacy'}`,
    source: 'model-request', severity: final ? 'error' : 'warning', title: final ? t('runtimeStatus.failed') : t('timeline.notice.retryTitle'),
    summary: explanation ? t('timeline.notice.checkModelSettings', { explanation }) : final ? t('timeline.notice.requestIncomplete') : t('timeline.notice.attemptFailed'),
    ...(details ? { details } : {}),
    ...(explanation ? { action: 'open-model-settings' as const } : {}),
  }, retry)
}

export function getLastSessionFailure(messages: readonly Message[]): { title: string; details?: string } | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.__meta?.temporary || message.__meta?.optimistic || message.__meta?.compactPreview) continue
    const notice = getSessionNotice(message)
    if (notice) return notice.severity === 'error' ? { title: notice.title, details: platformFailureText(message.__meta?.retry) ?? notice.details } : null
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
