import { isEditBatch } from './components/legacyEditCounts'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'

export const gitHubAccessLabel = {
  read: 'approvals.github.read', push: 'approvals.github.push', pr: 'approvals.github.pr', push_pr: 'approvals.github.push_pr',
} as const

export interface GitHubApproval {
  provider: 'github'
  accountId: string
  repositoryId: string
  fullName: string
  access: keyof typeof gitHubAccessLabel
}

export interface RuleMatch {
  kind: 'command' | 'any' | 'project' | 'repository' | 'file' | 'directory' | 'anyFile'
  node: string
  tool: string
  command?: string
  file?: string
  directory?: string
  connection?: { provider: 'cloudflare'; accountId: string; project?: string } | GitHubApproval
}

export interface RuleSelection {
  kind: RuleMatch['kind']
  scope: 'session' | 'agent' | 'all'
  duration: 'hour' | 'today' | 'always'
}

export interface RuleOffer {
  agent: string
  session: string
  choices: RuleMatch[]
  allowAll: boolean
  dayEnd: number
  resolvePaths: boolean
}

export type ToolApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'

export type ApprovalPatch = { files: Array<{ action: 'add' | 'update' | 'delete'; path: string; added: number; removed: number; empty?: true }>; error?: undefined } | { error: string; files?: undefined }

/** A tool call that matched an `ask` rule, as recorded by its Session. */
export interface ToolApprovalRecord {
  id: string
  status: ToolApprovalStatus
  createdAt?: number
  origin?: 'turn' | 'script' | 'timer' | 'webhook' | 'runtime' | 'grant'
  grantId?: string
  requester?: { agent?: string; session?: string; externalId?: string }
  runAs?: string
  tool: { source?: string; name: string; server?: string; executionNode?: string; invocationName?: string }
  summary?: string
  /** Where an exec command runs; absent when the Node uses its own default. */
  workingDirectory?: string
  timeoutSeconds?: number
  expiresAt?: number
  toolCallId?: string
  runId?: string
  args?: unknown
  argsPreview?: string
  argsTruncated?: true
  /** What a patch does to each file, as the server's own parser reads it. */
  patch?: ApprovalPatch
  facts?: {
    connection?: (GitHubApproval & { agent: string }) | { provider: 'cloudflare'; agent: string; project: string; accountName: string; accountId: string }
    paths?: Array<{ arg?: string; raw?: string; resolved?: string; node?: string }>
    nodeTargets?: string[]
    sessionTarget?: { id?: string; agent?: string; parent?: string }
    secrets?: string[]
  }
  rules?: Array<{ layer: string; id: string; reason?: string }>
  /** Present when the approval is for the input the call must read before it is checked. */
  stage?: 'input'
  /** Other requests of the call that asked and that this approval also covers. */
  checks?: Array<{ id: string; tool: ToolApprovalRecord['tool']; facts?: ToolApprovalRecord['facts'] }>
  approvers?: string[]
  decidedAt?: number
  decidedBy?: { kind: 'administrator' | 'identity' | 'system'; id?: string; reason?: string }
  /** The approval of a call that then ended without running. */
  approvedBy?: ToolApprovalRecord['decidedBy']
  approvedAt?: number
  note?: string
  /** Whether the current WebUI identity may decide this pending request. */
  canDecide?: boolean
  ruleOffer?: RuleOffer
  ruleUnavailable?: 'multipleAsks'
}

/** Presentation-only approval outcome stored beside a tool result. */
export interface ToolApprovalMeta {
  id: string
  status: ToolApprovalStatus
  decidedBy?: ToolApprovalRecord['decidedBy']
  decidedAt?: number
  approvedBy?: ToolApprovalRecord['decidedBy']
  approvedAt?: number
  note?: string
  /** The approval rule added with the decision. */
  ruleId?: string
}

export interface ApprovalDecisionBody {
  decision: 'approve' | 'reject'
  rule?: RuleSelection
  note?: string
}

export function buildApprovalDecisionBody(decision: ApprovalDecisionBody['decision'], note: string): ApprovalDecisionBody {
  return note.trim() ? { decision, note: note.trim() } : { decision }
}

export type ApprovalActionKind = 'command' | 'files' | 'external' | 'other'

/** What kind of action a request asks for, for readers who don't know the tools. */
export function approvalActionKind(tool: ToolApprovalRecord['tool']): ApprovalActionKind {
  const name = (tool.invocationName && tool.invocationName !== 'ctl' && tool.invocationName !== 'call_tool' ? tool.invocationName : tool.name).toLowerCase()
  if (tool.source === 'mcp' || /(^|_)(web|fetch|http|search|browse)/.test(name)) return 'external'
  if (/^(exec|run_script|continue_script|terminal|shell)/.test(name)) return 'command'
  if (/^(write|edit|apply_patch|delete|remove|move|rename|copy|mkdir|upload)/.test(name)) return 'files'
  return 'other'
}

/** The request's own model-written `summary` argument, when the tool has one. */
export function approvalModelSummary(record: Pick<ToolApprovalRecord, 'args'>): string | null {
  const args = record.args
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  const summary = (args as Record<string, unknown>).summary
  return typeof summary === 'string' && summary.trim() ? summary.trim() : null
}

const ACTION_KEYS = {
  command: 'approvals.plain.command',
  files: 'approvals.plain.files',
  external: 'approvals.plain.external',
  other: 'approvals.plain.other',
} as const

/** A request in plain words: its own summary, otherwise the kind of action. */
export function approvalPlainSummary(record: Pick<ToolApprovalRecord, 'args' | 'tool'>): string {
  return approvalModelSummary(record) || t(ACTION_KEYS[approvalActionKind(record.tool)])
}

/** Tool identity as an approver reads it: MCP tools carry their server. */
export function approvalToolLabel(tool: ToolApprovalRecord['tool']): string {
  // Front ends (ctl, the former call_tool) show the capability they run.
  const name = tool.invocationName && tool.invocationName !== 'ctl' && tool.invocationName !== 'call_tool' ? tool.invocationName : tool.name
  return tool.source === 'mcp' && tool.server ? `${tool.server} · ${name}` : name
}

/** The names of the files a file tool changes, "refunds.js" or "a.ts +2 more"; empty for other tools. */
export function approvalFileLabel(record: Pick<ToolApprovalRecord, 'tool' | 'facts'>): string {
  if (approvalActionKind(record.tool) !== 'files') return ''
  const names = [...new Set((record.facts?.paths || []).map(path => (path.raw || path.resolved || '').split(/[\\/]/).filter(Boolean).at(-1) || '').filter(Boolean))]
  return names.length > 1 ? t('tools.patch.moreFiles', { path: names[0], count: names.length - 1 }) : names[0] || ''
}

/** What tells one pending request from another in a row of tabs: the file it changes, its command's summary, else the tool. */
export function approvalTabLabel(record: ToolApprovalRecord): string {
  return approvalFileLabel(record) || record.summary || approvalToolLabel(record.tool)
}

/**
 * The write, edit, patch or deletion a request asks for, in the form tool cards show; null for tools
 * other than Foxwarm's own file and memory tools, whatever their name, and for arguments that don't
 * state the change, which are then shown as they are.
 */
export function approvalFileChange({ source, name: tool }: Pick<ToolApprovalRecord['tool'], 'source' | 'name'>, value: unknown): { name: string; args: Record<string, unknown> } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const args = value as Record<string, unknown>
  const isText = (...keys: string[]) => keys.every(key => typeof args[key] === 'string')
  if (source === 'builtin') {
    if (tool === 'write_memory') return isText('filePath', 'content') ? { name: 'write', args } : null
    if (tool === 'delete_memory') return isText('filePath') ? { name: tool, args } : null
    if (tool === 'apply_patch_memory') return isText('input') ? { name: tool, args } : null
    return tool === 'edit_memory' && isText('filePath', 'oldText', 'newText') ? { name: tool, args } : null
  }
  if (source !== 'node') return null
  if (tool === 'write') return isText('filePath', 'content') || isText('filePath', 'contentRef') ? { name: tool, args } : null
  if (tool === 'apply_patch') return isText('input') ? { name: tool, args } : null
  if (tool !== 'edit') return null
  // Beside `edits` that state nothing, one replacement alone would hide them from the approver.
  return isText('apply_patch') || (args.edits == null ? isText('oldText', 'newText') : isEditBatch(args.edits)) ? { name: tool, args } : null
}

export function approvalStatusLabel(status: ToolApprovalStatus): string {
  switch (status) {
    case 'approved': return t('approvals.status.approved')
    case 'rejected': return t('approvals.status.rejected')
    case 'expired': return t('approvals.status.expired')
    case 'cancelled': return t('approvals.status.cancelled')
    default: return t('approvals.status.pending')
  }
}

/** Who or what settled a request, when that adds information to its status. */
export function approvalDeciderLabel(approval: Pick<ToolApprovalMeta, 'status' | 'decidedBy'>): string {
  const by = approval.decidedBy
  if (!by) return ''
  if (by.kind === 'identity' && by.id) return t('approvals.decider.identity', { id: by.id })
  if (by.kind === 'system' && by.reason === 'restart') return t('approvals.decider.restart')
  if (by.kind === 'system' && by.reason === 'stop') return t('approvals.decider.stop')
  if (by.kind === 'system' && by.reason === 'shutdown') return t('approvals.decider.shutdown')
  return ''
}

/** One-line outcome, for example "Approved by reviewer" or "Approved by reviewer · cancelled by Stop". */
export function describeApprovalOutcome(approval: Pick<ToolApprovalMeta, 'status' | 'decidedBy' | 'approvedBy' | 'ruleId'>): string {
  if (approval.status === 'approved' && approval.ruleId) return t('approvals.outcome.withRule')
  if (approval.status === 'cancelled' && approval.approvedBy) {
    const approver = approvalDeciderLabel({ status: 'approved', decidedBy: approval.approvedBy })
    const approved = approver ? t('approvals.outcome.withDecider', { status: t('approvals.status.approved'), decider: approver }) : t('approvals.status.approved')
    const ended = approvalDeciderLabel(approval)
    return ended ? t('approvals.outcome.thenCancelled', { approved, decider: ended }) : t('approvals.outcome.notRun', { approved })
  }
  const decider = approvalDeciderLabel(approval)
  return decider ? t('approvals.outcome.withDecider', { status: approvalStatusLabel(approval.status), decider }) : approvalStatusLabel(approval.status)
}

/** Where an exec command will run, as the approver reads it; empty for other tools. */
export function approvalWorkingDirectoryLabel(record: Pick<ToolApprovalRecord, 'tool' | 'workingDirectory'>): string {
  if (record.workingDirectory) return t('approvals.inDirectory', { path: record.workingDirectory })
  return record.tool.source === 'node' && record.tool.name === 'exec' ? t('approvals.inDefaultDirectory') : ''
}

/** Remaining time before a pending request expires, such as "4m left"; empty without a deadline. */
export function approvalTimeLeft(expiresAt: number | undefined, now = Date.now()): string {
  if (!expiresAt) return ''
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  if (seconds < 60) return t('approvals.timeLeft.seconds', { count: seconds })
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 120) return t('approvals.timeLeft.minutes', { count: minutes })
  const hours = Math.round(minutes / 60)
  return hours < 48 ? t('approvals.timeLeft.hours', { count: hours }) : t('approvals.timeLeft.days', { count: Math.round(hours / 24) })
}

/** Argument text for review: stored arguments, or the stored preview when they were too large. */
export function approvalArgsText(record: Pick<ToolApprovalRecord, 'args' | 'argsPreview' | 'argsTruncated'>): string {
  if (record.argsTruncated) return `${record.argsPreview || ''}…`
  if (record.args === undefined) return ''
  return JSON.stringify(record.args, null, 2)
}

/** The argument that holds the command a tool runs: exec's command line, run_script's code. */
const COMMAND_ARGUMENT: Record<string, string> = { exec: 'command', run_script: 'code' }

/**
 * What an approval shows first: the command a command tool would run, as written, and the other
 * arguments as exact JSON (without the command and the purpose shown beside it). Arguments too
 * large to store keep their preview, which `approvalArgsText` shows.
 */
export function approvalCommandAndArgs(record: Pick<ToolApprovalRecord, 'args' | 'argsPreview' | 'argsTruncated' | 'tool'>): { command: string | null; args: string } {
  const args = record.args
  const key = COMMAND_ARGUMENT[record.tool.name]
  if (record.argsTruncated || !key || !args || typeof args !== 'object' || Array.isArray(args)) return { command: null, args: approvalArgsText(record) }
  const { [key]: command, summary: _summary, ...rest } = args as Record<string, unknown>
  if (typeof command !== 'string' || !command.trim()) return { command: null, args: approvalArgsText(record) }
  return { command, args: Object.keys(rest).length ? JSON.stringify(rest, null, 2) : '' }
}

/** The names of the stored secrets a request would use, as the server derived them; never their values. */
export function approvalSecretNames(record: Pick<ToolApprovalRecord, 'facts'>): string[] {
  return record.facts?.secrets || []
}

/**
 * Resolved targets the asking rules matched on: paths with their Node, other Nodes, Sessions and
 * stored secrets the call would send to a new destination. The execution Node is already shown
 * with the tool.
 */
export function approvalTargets(record: Pick<ToolApprovalRecord, 'facts' | 'tool'>): string[] {
  const facts = record.facts
  if (!facts) return []
  const targets: string[] = []
  for (const path of facts.paths || []) {
    const value = path.resolved || path.raw
    if (value) targets.push(path.node ? `${path.node}:${value}` : value)
  }
  for (const node of facts.nodeTargets || []) if (node !== record.tool?.executionNode) targets.push(t('approvals.target.node', { node }))
  if (facts.sessionTarget?.id) targets.push(t('approvals.target.session', { session: facts.sessionTarget.id }))
  for (const name of approvalSecretNames(record)) targets.push(t('approvals.target.secret', { name }))
  return targets
}

/** One line per other request the approval covers: the tool and its resolved targets. */
export function approvalCheckLines(record: Pick<ToolApprovalRecord, 'checks'>): string[] {
  return (record.checks || []).map(check => {
    const targets = approvalTargets(check)
    const tool = check.tool.executionNode && check.tool.executionNode !== 'master' && !targets.length
      ? t('approvals.toolOnNode', { tool: approvalToolLabel(check.tool), node: check.tool.executionNode })
      : approvalToolLabel(check.tool)
    return [tool, ...targets].join(' ')
  })
}

export function approvalOriginLabel(origin: ToolApprovalRecord['origin']): string {
  switch (origin) {
    case 'script': return t('approvals.origin.script')
    case 'timer': return t('approvals.origin.timer')
    case 'webhook': return t('approvals.origin.webhook')
    case 'grant': return t('approvals.origin.grant')
    default: return ''
  }
}

export class ApprovalDecisionError extends Error {
  constructor(message: string, readonly status: number, readonly notPending: boolean) { super(message) }
}

export async function fetchApprovalArgs(sessionId: string, approvalId: string, signal?: AbortSignal): Promise<Pick<ToolApprovalRecord, 'args' | 'patch'>> {
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, { signal })
  if (!response.ok) throw new Error(t('approvals.args.loadFailedStatus', { status: response.status }))
  const payload = await response.json()
  if (payload?.args === undefined) throw new Error(t('approvals.args.gone'))
  return { args: payload.args, patch: payload.patch }
}

export async function submitApprovalDecision(sessionId: string, approvalId: string, body: ApprovalDecisionBody): Promise<boolean> {
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.ok) return !body.rule || (await response.json()).ruleSaved === true
  const payload = await response.json().catch(() => ({}))
  throw new ApprovalDecisionError(typeof payload?.error === 'string' ? payload.error : t('approvals.decisionFailedStatus', { status: response.status }), response.status, payload?.code === 'APPROVAL_NOT_PENDING')
}
