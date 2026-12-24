import { API_BASE_PATH } from './config'
import { t, type MessageKey, type PlainMessageKey } from './i18n'

type ActivityKey = Extract<PlainMessageKey, `systemActivity.${string}`>

/** Installation activity from POST /api/activity (administrator only). */
export type ActivityKind =
  | 'exec' | 'files' | 'communicate' | 'sessions' | 'tasks' | 'nodes' | 'config' | 'timers'
  | 'browser' | 'mcp' | 'script' | 'other' | 'read' | 'internal'

export type ActivityOutcome = 'ok' | 'error' | 'denied' | 'approval-rejected' | 'approval-expired' | 'cancelled' | 'skipped'

export type ActivityInitiator = { kind: string; id?: string | null; from?: string | null; seq?: number | null }

export type ActivityItem = {
  key: string
  sessionId: string | null
  currentSessionId?: string | null
  currentAgent?: string | null
  deleted?: boolean
  title?: string | null
  seq: number | null
  sub: number | null
  agent: string | null
  startedAt: number
  durationMs: number | null
  origin: 'model' | 'timer-script' | 'webhook-script' | 'grant-script' | 'external-mcp' | string
  tool: string
  source: string | null
  server: string | null
  node: string | null
  action: string | null
  kind: ActivityKind
  outcome: ActivityOutcome | string
  errorType: string | null
  approval: string | null
  approver: string | null
  rules: Array<{ layer: string; id: string; effect: string }> | null
  summary: string | null
  initiator: ActivityInitiator | null
  runId: string | null
  refs: {
    paths?: string[]
    execId?: string
    cwd?: string
    deliveries?: Array<{ sessionId: string; deliverySeq?: string }>
    skillRunGrant?: {
      grantId: string
      runAs: string | null
      requester: { agent: string | null; session: string | null; externalId: string | null; contextId: string | null }
    }
  } | null
}

export type ActivityPage = {
  items: ActivityItem[]
  hasMore: boolean
  next: { beforeTime: number; beforeKey: string } | null
  coverage: { complete: boolean; earliest: number | null }
}

export type ActivityFilters = {
  from?: number
  to?: number
  kind?: 'changes' | 'all' | ActivityKind
  outcome?: ActivityOutcome | 'problems'
  sessionId?: string
  tree?: boolean
  agent?: string
  executionAgent?: string
  node?: string
  tool?: string
  initiator?: string
  origin?: string
  text?: string
}

export const ACTIVITY_KINDS = [
  { id: 'changes', label: 'systemActivity.kind.changes' },
  { id: 'all', label: 'systemActivity.kind.all' },
  { id: 'exec', label: 'systemActivity.kind.exec' },
  { id: 'files', label: 'systemActivity.kind.files' },
  { id: 'communicate', label: 'systemActivity.kind.communicate' },
  { id: 'sessions', label: 'systemActivity.kind.sessions' },
  { id: 'tasks', label: 'systemActivity.kind.tasks' },
  { id: 'nodes', label: 'systemActivity.kind.nodes' },
  { id: 'config', label: 'systemActivity.kind.config' },
  { id: 'timers', label: 'systemActivity.kind.timers' },
  { id: 'browser', label: 'systemActivity.kind.browser' },
  { id: 'mcp', label: 'systemActivity.kind.mcp' },
  { id: 'read', label: 'systemActivity.kind.read' },
  { id: 'other', label: 'systemActivity.kind.other' },
] as const satisfies ReadonlyArray<{ id: NonNullable<ActivityFilters['kind']>; label: MessageKey }>

export const ACTIVITY_OUTCOMES = [
  { id: '', label: 'systemActivity.outcomeFilter.any' },
  { id: 'problems', label: 'systemActivity.outcomeFilter.problems' },
  { id: 'ok', label: 'systemActivity.outcomeFilter.ok' },
  { id: 'error', label: 'systemActivity.outcomeFilter.error' },
  { id: 'denied', label: 'systemActivity.outcomeFilter.denied' },
  { id: 'approval-rejected', label: 'systemActivity.outcomeFilter.approvalRejected' },
  { id: 'approval-expired', label: 'systemActivity.outcomeFilter.approvalExpired' },
  { id: 'cancelled', label: 'systemActivity.outcomeFilter.cancelled' },
] as const satisfies ReadonlyArray<{ id: '' | NonNullable<ActivityFilters['outcome']>; label: MessageKey }>

export const ACTIVITY_ORIGINS = [
  { id: '', label: 'systemActivity.origin.any' },
  { id: 'model', label: 'systemActivity.origin.model' },
  { id: 'timer-script', label: 'systemActivity.origin.timerScript' },
  { id: 'webhook-script', label: 'systemActivity.origin.webhookScript' },
  { id: 'grant-script', label: 'systemActivity.origin.grantScript' },
  { id: 'external-mcp', label: 'systemActivity.origin.externalMcp' },
] as const satisfies ReadonlyArray<{ id: string; label: MessageKey }>

const OUTCOME_LABELS: Readonly<Record<string, ActivityKey>> = {
  ok: 'systemActivity.outcome.ok',
  error: 'systemActivity.outcome.error',
  denied: 'systemActivity.outcome.denied',
  'approval-rejected': 'systemActivity.outcome.rejected',
  'approval-expired': 'systemActivity.outcome.expired',
  cancelled: 'systemActivity.outcome.cancelled',
  skipped: 'systemActivity.outcome.skipped',
}

/** A call's result in words; an unknown result stays as recorded. */
export const activityOutcomeLabel = (outcome: string) => OUTCOME_LABELS[outcome] ? t(OUTCOME_LABELS[outcome]) : outcome

/** Who started the turn of a call, in words. Unknown stays unknown. */
export function activityInitiatorLabel(item: Pick<ActivityItem, 'initiator'>): string {
  const initiator = item.initiator
  if (!initiator) return t('systemActivity.notRecorded')
  const id = initiator.id || ''
  switch (initiator.kind) {
    case 'administrator': return initiator.from || t('systemActivity.initiator.administrator')
    case 'identity': return id || t('systemActivity.initiator.scopedUser')
    case 'user': return initiator.from || (id === 'webui' ? t('systemActivity.initiator.webuiUser') : t('systemActivity.initiator.user'))
    case 'channel': return initiator.from ? (id ? t('systemActivity.initiator.channelFrom', { from: initiator.from, channel: id }) : t('systemActivity.initiator.channelFromUnnamed', { from: initiator.from })) : id ? t('systemActivity.initiator.channelNamed', { channel: id }) : t('systemActivity.initiator.channel')
    case 'session': return id ? t('systemActivity.initiator.sessionNamed', { session: id }) : t('systemActivity.initiator.session')
    case 'task': return id ? (initiator.from ? t('systemActivity.initiator.taskFrom', { task: id, from: initiator.from }) : t('systemActivity.initiator.taskNamed', { task: id })) : t('systemActivity.initiator.task')
    case 'timer': return id ? t('systemActivity.initiator.timerNamed', { timer: id }) : t('systemActivity.initiator.timer')
    case 'webhook': return id ? t('systemActivity.initiator.webhookNamed', { webhook: id }) : t('systemActivity.initiator.webhook')
    case 'grant': return id ? t('systemActivity.initiator.grantNamed', { grant: id }) : t('systemActivity.initiator.grant')
    case 'mcp-client': return id ? t('systemActivity.initiator.mcpClientNamed', { client: id }) : t('systemActivity.initiator.mcpClient')
    case 'mcp-server': return id ? t('systemActivity.initiator.mcpServerNamed', { server: id }) : t('systemActivity.initiator.mcpServer')
    case 'trigger': return t('systemActivity.initiator.trigger')
    default: return activityInitiatorKindLabel(initiator.kind) || t('systemActivity.initiator.other')
  }
}

/** Initiator kinds as filter chip labels. */
const INITIATOR_KINDS: Readonly<Record<string, ActivityKey>> = {
  administrator: 'systemActivity.initiatorKind.administrator',
  identity: 'systemActivity.initiatorKind.identity',
  user: 'systemActivity.initiatorKind.user',
  channel: 'systemActivity.initiatorKind.channel',
  session: 'systemActivity.initiatorKind.session',
  task: 'systemActivity.initiatorKind.task',
  timer: 'systemActivity.initiatorKind.timer',
  webhook: 'systemActivity.initiatorKind.webhook',
  grant: 'systemActivity.initiatorKind.grant',
  'mcp-client': 'systemActivity.initiatorKind.mcpClient',
  'mcp-server': 'systemActivity.initiatorKind.mcpServer',
  trigger: 'systemActivity.initiatorKind.trigger',
}

export const activityInitiatorKindLabel = (kind: string): string | null => INITIATOR_KINDS[kind] ? t(INITIATOR_KINDS[kind]) : null

export function activityToolLabel(item: Pick<ActivityItem, 'tool' | 'server' | 'action'>): string {
  const name = item.server ? `${item.server} · ${item.tool}` : item.tool
  return item.action ? `${name} ${item.action}` : name
}

/** Where a tool comes from, for the detail view. */
export function activitySourceLabel(item: Pick<ActivityItem, 'source' | 'server'>): string | null {
  switch (item.source) {
    case 'builtin': return t('systemActivity.source.builtin')
    case 'node': return t('systemActivity.source.node')
    case 'mcp': return item.server ? t('systemActivity.initiator.mcpServerNamed', { server: item.server }) : t('systemActivity.source.mcp')
    default: return null
  }
}

/** Who decided an approval: the administrator or a scoped user's name. */
export function activityApproverLabel(approver: string | null): string | null {
  if (!approver) return null
  if (approver === 'administrator') return t('systemActivity.initiator.administrator')
  return approver.replace(/^identity:/, '')
}

const APPROVAL_LABELS: Readonly<Record<string, ActivityKey>> = { approved: 'systemActivity.approval.approved', rejected: 'systemActivity.approval.rejected', expired: 'systemActivity.approval.expired', pending: 'systemActivity.approval.pending' }

export function activityApprovalLabel(approval: string | null): string | null {
  if (!approval) return null
  return APPROVAL_LABELS[approval] ? t(APPROVAL_LABELS[approval]) : humanize(approval)
}

const ERROR_LABELS: Readonly<Record<string, ActivityKey>> = {
  tool_authorization_denied: 'systemActivity.outcomeFilter.denied',
  tool_approval_rejected: 'systemActivity.outcomeFilter.approvalRejected',
  tool_approval_expired: 'systemActivity.outcomeFilter.approvalExpired',
  tool_approval_unavailable: 'systemActivity.error.approvalUnavailable',
  tool_call_skipped: 'systemActivity.outcome.skipped',
  external_call_failed: 'systemActivity.error.externalFailed',
}

export function activityErrorLabel(errorType: string | null): string | null {
  if (!errorType) return null
  return ERROR_LABELS[errorType] ? t(ERROR_LABELS[errorType]) : humanize(errorType)
}

const RULE_EFFECTS: Readonly<Record<string, ActivityKey>> = { allow: 'systemActivity.effect.allow', deny: 'systemActivity.effect.deny', ask: 'systemActivity.effect.ask', approve: 'systemActivity.effect.ask' }

/** One deciding rule: its policy layer, rule and effect. */
export function activityRuleLabel(rule: { layer: string; id: string; effect: string }): string {
  const layer = rule.layer === 'global' ? t('systemActivity.rule.global') : rule.layer === 'ceiling' ? t('systemActivity.rule.ceiling') : rule.layer.startsWith('agent:') ? t('systemActivity.rule.agent', { agent: rule.layer.slice(6) }) : rule.layer
  const id = rule.id === 'defaultAction' ? t('systemActivity.rule.defaultAction') : rule.id
  return `${layer} · ${id} · ${RULE_EFFECTS[rule.effect] ? t(RULE_EFFECTS[rule.effect]) : humanize(rule.effect)}`
}

function humanize(value: string): string {
  const words = value.replace(/[_-]+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : value
}

const newerThan = (a: ActivityItem, b: ActivityItem) => a.startedAt > b.startedAt || (a.startedAt === b.startedAt && a.key > b.key)

/**
 * Puts a fresh first page on top of the loaded list. Loaded rows older than the fresh page stay,
 * with the cursor that continues after them. Returns null when the fresh page does not reach the
 * loaded rows, so the caller can fetch the rows between them first.
 */
export function mergeActivity(
  loaded: { items: ActivityItem[]; next: ActivityPage['next'] },
  fresh: { items: ActivityItem[]; next: ActivityPage['next'] },
): { items: ActivityItem[]; next: ActivityPage['next'] } | null {
  // A page without more rows is the whole list.
  if (!loaded.items.length || !fresh.next) return fresh
  const keys = new Set(fresh.items.map(item => item.key))
  const last = fresh.items.at(-1)
  const reached = loaded.items.some(item => keys.has(item.key)) || (last !== undefined && !newerThan(last, loaded.items[0]))
  if (!reached) return null
  const older = loaded.items.filter(item => !keys.has(item.key) && (!last || newerThan(last, item)))
  return { items: [...fresh.items, ...older], next: older.length ? loaded.next : fresh.next }
}

export async function loadActivity(filters: ActivityFilters, cursor: ActivityPage['next'] = null, limit = 100, signal?: AbortSignal): Promise<ActivityPage> {
  const body: Record<string, unknown> = { limit }
  for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== '' && value !== false) body[key] = value
  if (cursor) { body.beforeTime = cursor.beforeTime; body.beforeKey = cursor.beforeKey }
  const response = await fetch(`${API_BASE_PATH}/activity`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const payload: any = await response.json().catch(() => null)
  if (!response.ok) throw new Error(typeof payload?.error === 'string' && payload.error ? payload.error : t('systemActivity.error.request', { status: response.status }))
  if (!payload || !Array.isArray(payload.items)) throw new Error(t('systemActivity.error.unavailable'))
  return payload as ActivityPage
}
