import { platformFailureText } from './sessionNotices'
import type { CompactionStep, CompactionTrigger, SessionRuntimeState, SessionRuntimeRetryDetails } from './sessionRuntimeState'
import type { RuntimeFoxKind } from './components/RuntimeFox'
import { toolActionLabel } from './toolActionLabel'
import { t } from './i18n'
import { formatDateTime } from './i18n/format'

export interface RuntimeStatusView {
  kind: RuntimeFoxKind
  tone: 'accent' | 'special' | 'warning' | 'danger' | 'muted'
  label: string
  playful?: boolean
  secondary?: boolean
  /** The shown retry wait, while Retry now can end it. */
  retryWaitId?: string
  /**
   * An explicit wait's stated reason. Status text shows it in place of the label, which stays the
   * accessible name and leads the tooltip. Model text: render it as plain text only.
   */
  reason?: string
  details: Array<[string, string]>
}

function retryWaitId(retry: SessionRuntimeRetryDetails | undefined, now: number): string | undefined {
  return retry && !retry.final && (retry.retryAt || 0) > now ? retry.waitId : undefined
}

export function retryLabel(retry: SessionRuntimeRetryDetails, now = Date.now()): string {
  const seconds = Math.max(0, Math.ceil(((retry.retryAt || 0) - now) / 1000))
  const timing = seconds ? t('runtimeStatus.retryIn', { seconds }) : t('runtimeStatus.retrying')
  const label = retry.cause === 'connection-failed'
    ? t('runtimeStatus.retryConnection', { host: retry.host || t('timeline.notice.modelService'), timing }) : timing
  return `${label} · ${retry.nextAttempt || retry.attempt}/${retry.maxAttempts}`
}

export function describeRuntimeTool(runtime: SessionRuntimeState): { label: string; details: Array<[string, string]> } {
  const tool = runtime.tool
  if (!tool) return { label: t('runtimeStatus.tool.executing'), details: [] }
  const name = tool.name.split(/[.:/]/).at(-1) || tool.name
  const details: Array<[string, string]> = [[t('runtimeStatus.detail.tool'), tool.name]]
  if (tool.invocationName) details.push([t('runtimeStatus.detail.invocation'), tool.invocationName])
  if (tool.source) details.push([t('runtimeStatus.detail.source'), tool.source])
  if (tool.server) details.push([t('runtimeStatus.detail.mcpServer'), tool.server])
  let label = name === 'run_script' || name === 'continue_script' ? t('runtimeStatus.tool.script') : t('runtimeStatus.tool.executingName', { name })
  if (tool.source !== 'mcp' && name === 'node' && tool.action === 'list') label = t('runtimeStatus.tool.listNodes')
  if (tool.source !== 'mcp' && name === 'node' && tool.action === 'select') label = t('runtimeStatus.tool.selectNode')
  if (tool.source !== 'mcp' && name === 'read') label = tool.target ? t('runtimeStatus.tool.read', { target: tool.target }) : t('runtimeStatus.tool.readFile')
  if (tool.executionNode) details.push([t('runtimeStatus.detail.node'), tool.executionNode])
  if (typeof tool.index === 'number' && typeof tool.total === 'number') details.push([t('runtimeStatus.detail.batch'), `${tool.index + 1}/${tool.total}`])
  if (tool.argsPreview) details.push([t('runtimeStatus.detail.arguments'), tool.argsPreview])
  if (runtime.awaitingApproval) return { label: t('runtimeStatus.tool.approval', { name: toolActionLabel({ source: tool.source, name }) ?? name }), details }
  return { label: tool.executionNode && tool.executionNode !== 'master' ? `${label} · ${tool.executionNode}` : label, details }
}

export function describeRuntimeWaiting(runtime: SessionRuntimeState): { label: string; reason?: string; details: Array<[string, string]> } {
  const wait = runtime.waiting
  if (!wait) return { label: t('runtimeStatus.wait.generic'), details: [] }
  const details: Array<[string, string]> = []
  if (wait.reason) details.push([t('runtimeStatus.detail.reason'), wait.reason])
  if (wait.waitAllSessions?.length) details.push([t('runtimeStatus.detail.sessions'), t('runtimeStatus.detail.sessionsReceived', { received: wait.satisfiedSessions?.length || 0, total: wait.waitAllSessions.length })])
  if (wait.pendingSessions?.length) details.push([t('runtimeStatus.detail.pending'), wait.pendingSessions.join('\n')])
  if (wait.waitAnySessions?.length) details.push([t('runtimeStatus.detail.expectedSessions'), wait.waitAnySessions.join('\n')])
  if (wait.waitExecIds?.length) details.push([t('runtimeStatus.detail.commands'), wait.waitExecIds.join('\n')])
  if (wait.waitQuestionIds?.length) details.push([t('runtimeStatus.detail.questions'), wait.waitQuestionIds.join('\n')])
  if (wait.waitForInput) details.push([t('runtimeStatus.detail.input'), t('runtimeStatus.detail.waitingExternal')])
  if (wait.timeoutAt) details.push([t('runtimeStatus.detail.wakeDeadline'), formatDateTime(wait.timeoutAt)])
  // A wait on the user's answer keeps its own label: it asks the user to act.
  if (wait.waitingFor === 'question') return { label: t('sessionRow.question.waiting'), details }
  const reason = wait.reason?.trim() || undefined
  if (wait.waitingFor === 'all-sessions') {
    const count = wait.pendingSessions?.length ?? Math.max(0, (wait.waitAllSessions?.length || 0) - (wait.satisfiedSessions?.length || 0))
    return { label: count ? t('runtimeStatus.wait.sessions', { count }) : t('runtimeStatus.wait.sessionsUnknownCount'), reason, details }
  }
  if (wait.waitingFor === 'any-session') return { label: t('runtimeStatus.wait.sessionReply'), reason, details }
  if (wait.waitingFor === 'exec') { const count = wait.waitExecIds?.length || 1; return { label: count > 1 ? t('runtimeStatus.wait.commands', { count }) : t('runtimeStatus.wait.command'), reason, details } }
  if (wait.waitingFor === 'input') return { label: t('runtimeStatus.wait.input'), reason, details }
  return { label: t('runtimeStatus.wait.wake'), reason, details }
}

const compactionTriggerKeys = {
  manual: 'runtimeStatus.trigger.manual', threshold: 'runtimeStatus.trigger.threshold', idle: 'runtimeStatus.trigger.idle', 'in-context': 'runtimeStatus.trigger.inContext',
} as const satisfies Record<CompactionTrigger, string>

/** What started a compaction, or undefined for a trigger this build doesn't know. */
export function compactionTriggerLabel(trigger: string | undefined): string | undefined {
  return trigger && Object.hasOwn(compactionTriggerKeys, trigger) ? t(compactionTriggerKeys[trigger as CompactionTrigger]) : undefined
}

const compactionStepKeys = {
  preparing: 'runtimeStatus.step.preparing', 'waiting-for-model': 'runtimeStatus.step.waitingForModel',
  'waiting-for-revision': 'runtimeStatus.step.waitingForRevision', checking: 'runtimeStatus.step.checking',
  rejected: 'runtimeStatus.step.rejected', repairing: 'runtimeStatus.step.repairing', 'waiting-for-tools': 'runtimeStatus.step.waitingForTools',
  'waiting-to-apply': 'runtimeStatus.step.waitingToApply', applying: 'runtimeStatus.step.applying', finishing: 'runtimeStatus.step.finishing',
} as const satisfies Record<CompactionStep, string>

export function getRuntimeStatusView(runtime: SessionRuntimeState | undefined, fallbackBusy = false, now = Date.now()): RuntimeStatusView | null {
  const state = runtime?.state || (fallbackBusy ? 'requesting-model' : 'idle')
  const details: Array<[string, string]> = []
  if (runtime?.active?.modelKey) details.push([t('runtimeStatus.detail.model'), runtime.active.modelKey])
  if (runtime?.note) details.push([t('runtimeStatus.detail.state'), runtime.note])
  const compact = runtime?.compaction
  if (compact) {
    const step = compact.step && Object.hasOwn(compactionStepKeys, compact.step) ? t(compactionStepKeys[compact.step]) : compact.phase
    details.push([t('runtimeStatus.detail.compaction'), compact.background ? t('runtimeStatus.detail.background', { step }) : step])
    const trigger = compactionTriggerLabel(compact.trigger)
    if (trigger) details.push([t('runtimeStatus.detail.trigger'), trigger])
    if (compact.round) details.push([t('runtimeStatus.detail.plannerRound'), String(compact.round)])
    if (compact.retry) {
      details.push([t('runtimeStatus.detail.requestRetry'), retryLabel(compact.retry, now)])
      const reason = platformFailureText(compact.retry) ?? compact.retry.reason
      if (reason) details.push([t('runtimeStatus.detail.compactionError'), reason])
    }
  }
  if (state === 'llm-failed') return { kind: 'error', tone: 'danger', label: t('runtimeStatus.failed'), details }
  if (runtime?.stopping) return { kind: 'stopping', tone: 'warning', label: t('runtimeStatus.stopping'), details }
  if (runtime?.active?.phase === 'compaction') {
    const retry = compact?.retry
    return { kind: retry ? 'retry' : 'compact', tone: retry ? 'warning' : 'accent', retryWaitId: retryWaitId(retry, now), label: retry ? t('runtimeStatus.compactingRetry', { retry: retryLabel(retry, now) }) : compact?.phase === 'committing' ? t('runtimeStatus.compactionApplying') : compact?.phase === 'ready' || compact?.phase === 'enqueueing' ? t('runtimeStatus.compactionWaiting') : t('runtimeStatus.compacting'), details }
  }
  if (runtime?.retry) {
    const reason = platformFailureText(runtime.retry) ?? runtime.retry.reason
    if (reason) details.push([runtime.retry.final ? t('runtimeStatus.detail.error') : t('runtimeStatus.detail.lastError'), reason])
    if (runtime.retry.final) return { kind: 'error', tone: 'danger', label: t('runtimeStatus.failed'), details }
    return { kind: 'retry', tone: 'warning', label: retryLabel(runtime.retry, now), retryWaitId: retryWaitId(runtime.retry, now), details }
  }
  if (state === 'requesting-model') return !runtime || runtime.active?.phase === 'unknown'
    ? { kind: 'unknown', tone: 'muted', label: t('runtimeStatus.running'), details }
    : { kind: 'request', tone: 'accent', label: t('runtimeStatus.requesting'), playful: true, details }
  if (runtime?.awaitingApproval) {
    // While a batch settles its approvals, the state may name no call.
    const tool = describeRuntimeTool(runtime)
    return { kind: 'waiting', tone: 'warning', label: runtime.tool ? tool.label : t('runtimeStatus.approval'), details: [...tool.details, ...details] }
  }
  if (state === 'running-tool' && runtime) { const tool = describeRuntimeTool(runtime); return { kind: 'tool', tone: 'special', label: tool.label, details: [...tool.details, ...details] } }
  if (state === 'waiting' && runtime) { const wait = describeRuntimeWaiting(runtime); return { kind: 'waiting', tone: 'warning', label: wait.label, ...(wait.reason ? { reason: wait.reason } : {}), details: [...wait.details, ...details] } }
  if (compact) return { kind: 'compact', tone: 'muted', label: t('runtimeStatus.compactingBackground'), secondary: true, details }
  if (state === 'idle' && runtime?.processing) return { kind: 'unknown', tone: 'muted', label: t('runtimeStatus.running'), details }
  return null
}

/**
 * The live activity text shown in place of an ordinary request or tool-execution caption: the later
 * of the reasoning heading and tool summary. Waiting, approval, retry, compaction, stopping and
 * failure keep their own labels.
 */
export function getRuntimeActivityText(runtime: SessionRuntimeState | undefined, view: RuntimeStatusView | null, { plain = false } = {}): string | undefined {
  const activity = runtime?.activity
  if (!activity || !view || !(view.playful || view.kind === 'tool')) return undefined
  // Plain presentation (Simple mode) shows what the model wrote for the user, its tool summaries,
  // never reasoning headings, which providers often write in another language.
  if (plain) return activity.tool?.trim() || undefined
  const text = activity.latest === 'reasoning' ? activity.reasoning ?? activity.tool : activity.tool ?? activity.reasoning
  return text?.trim() || undefined
}

/**
 * The status in plain words (Simple mode) when there is no live activity text or wait reason:
 * thinking, working, waiting for the user or for background work, instead of decorative
 * captions, tool names and wait mechanics. Retry, failure, stopping and interruption keep their
 * own labels.
 */
export function plainRuntimeLabel(view: RuntimeStatusView, runtime: SessionRuntimeState | undefined): string {
  if (view.kind === 'request') return view.playful ? t('status.plain.thinking') : view.label
  if (view.kind === 'tool') return t('status.plain.working')
  if (view.kind === 'compact') return t('status.plain.tidying')
  if (view.kind !== 'waiting') return view.label
  if (runtime?.state === 'running-tool') return t('status.plain.approval')
  switch (runtime?.waiting?.waitingFor) {
    case 'question': return view.label
    case 'all-sessions':
    case 'any-session': return t('status.plain.backgroundWork')
    case 'exec': return t('status.plain.step')
    default: return t('status.plain.waiting')
  }
}
