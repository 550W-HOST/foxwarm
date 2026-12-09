// System › Webhooks: read-only projection of GET /api/webhooks.
import { t, type MessageKey } from './i18n'

export type WebhookOutcome =
  | 'delivered' | 'duplicate' | 'ignored' | 'queued' | 'running' | 'completed' | 'paused' | 'failed'
  | 'rejected' | 'rate-limited' | 'unavailable' | 'interrupted'

export type WebhookDelivery = {
  at: number
  outcome: WebhookOutcome
  status: number
  event?: string
  action?: string
  deliveryId?: string
  sessionId?: string
  runId?: string
  error?: string
  payloadOmitted?: boolean
}

export type WebhookRow = {
  id: string
  url: string
  session: string
  targetSessionId: string | null
  verify: 'github' | 'bearer' | 'header'
  header?: string
  events: string[]
  action: 'message' | 'toolscript'
  wake: boolean
  script?: { filePath?: string; code?: string; node?: string; timeoutSecs?: number }
  pending: number
  unauthorized: number
  lastUnauthorizedAt?: number
  /** Passive deliveries refused because too many unread ones were waiting. */
  refused?: number
  lastRefusedAt?: number
  deliveries: WebhookDelivery[]
}

export type WebhookTone = 'success' | 'danger' | 'warning' | 'muted' | 'active'

export const WEBHOOK_OUTCOME_LABELS = {
  delivered: 'systemWebhooks.outcome.delivered',
  duplicate: 'systemWebhooks.outcome.duplicate',
  ignored: 'systemWebhooks.outcome.ignored',
  queued: 'systemWebhooks.outcome.queued',
  running: 'systemWebhooks.outcome.running',
  completed: 'systemWebhooks.outcome.completed',
  paused: 'systemWebhooks.outcome.paused',
  interrupted: 'systemWebhooks.outcome.interrupted',
  failed: 'systemWebhooks.outcome.failed',
  rejected: 'systemWebhooks.outcome.rejected',
  'rate-limited': 'systemWebhooks.outcome.rateLimited',
  unavailable: 'systemWebhooks.outcome.unavailable',
} as const satisfies Record<WebhookOutcome, MessageKey>

export const webhookOutcomeTone = (outcome: string): WebhookTone =>
  outcome === 'delivered' || outcome === 'completed' ? 'success'
    : outcome === 'failed' || outcome === 'rejected' || outcome === 'unavailable' ? 'danger'
      : outcome === 'rate-limited' || outcome === 'paused' || outcome === 'interrupted' ? 'warning'
        : outcome === 'queued' || outcome === 'running' ? 'active'
          : 'muted'

export const webhookVerifyLabel = (row: Pick<WebhookRow, 'verify' | 'header'>) =>
  row.verify === 'github' ? t('systemWebhooks.verify.github')
    : row.verify === 'bearer' ? t('systemWebhooks.verify.bearer')
      : row.header ? t('systemWebhooks.verify.header', { header: row.header }) : t('systemWebhooks.verify.headerUnnamed')

export const webhookActionLabel = (row: Pick<WebhookRow, 'action' | 'wake'>) =>
  row.action === 'toolscript' ? t('systemWebhooks.action.toolscript')
    : row.wake ? t('systemWebhooks.action.message') : t('systemWebhooks.action.messageQuiet')

/** Event and GitHub action of one delivery, such as `pull_request · opened`; empty without an event. */
export const webhookDeliveryTitle = (delivery: WebhookDelivery) =>
  [delivery.event, delivery.action].filter(Boolean).join(' · ')

/** A loopback address means `url` is not configured, so outside services cannot reach it. */
export const isLocalWebhookUrl = (url: string) => {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || /^127\./.test(host)
  } catch {
    return false
  }
}

/** Webhooks needing attention first: unavailable target, then latest failure; otherwise by ID. */
export const webhookNeedsAttention = (row: WebhookRow) =>
  !row.targetSessionId || webhookOutcomeTone(row.deliveries[0]?.outcome || '') === 'danger'

export const orderWebhooks = (rows: WebhookRow[]) =>
  [...rows].sort((left, right) => Number(webhookNeedsAttention(right)) - Number(webhookNeedsAttention(left)) || left.id.localeCompare(right.id))
