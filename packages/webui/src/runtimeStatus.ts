import type { CompactionStep, CompactionTrigger, SessionRuntimeState, SessionRuntimeRetryDetails } from './sessionRuntimeState'
import type { RuntimeFoxKind } from './components/RuntimeFox'
import { t } from './i18n'

export interface RuntimeStatusView {
  kind: RuntimeFoxKind
  tone: 'accent' | 'special' | 'warning' | 'danger' | 'muted'
  label: string
  playful?: boolean
  secondary?: boolean
  details: Array<[string, string]>
}

export function retryLabel(retry: SessionRuntimeRetryDetails, now = Date.now()): string {
  const seconds = Math.max(0, Math.ceil(((retry.retryAt || 0) - now) / 1000))
  return `${seconds ? t('runtimeStatus.retryIn', { seconds }) : t('runtimeStatus.retrying')} · ${retry.nextAttempt || retry.attempt}/${retry.maxAttempts}`
}

export function describeRuntimeTool(runtime: SessionRuntimeState): { label: string; details: Array<[string, string]> } {
  const tool = runtime.tool
  if (!tool) return { label: t('runtimeStatus.tool.executing'), details: [] }
  const name = tool.name.split(/[.:/]/).at(-1) || tool.name
  const details: Array<[string, string]> = [['Tool', tool.name]]
  if (tool.invocationName) details.push(['Invocation', tool.invocationName])
  if (tool.source) details.push(['Source', tool.source])
  if (tool.server) details.push(['MCP server', tool.server])
  let label = name === 'run_script' || name === 'continue_script' ? t('runtimeStatus.tool.script') : t('runtimeStatus.tool.executingName', { name })
  if (tool.source !== 'mcp' && name === 'node' && tool.action === 'list') label = t('runtimeStatus.tool.listNodes')
  if (tool.source !== 'mcp' && name === 'node' && tool.action === 'select') label = t('runtimeStatus.tool.selectNode')
  if (tool.source !== 'mcp' && name === 'read') label = tool.target ? t('runtimeStatus.tool.read', { target: tool.target }) : t('runtimeStatus.tool.readFile')
  if (tool.executionNode) details.push(['Node', tool.executionNode])
  if (typeof tool.index === 'number' && typeof tool.total === 'number') details.push(['Batch', `${tool.index + 1}/${tool.total}`])
  if (tool.argsPreview) details.push(['Arguments', tool.argsPreview])
  if (tool.approval?.status === 'pending') return { label: t('runtimeStatus.tool.approval', { name }), details }
  return { label: tool.executionNode && tool.executionNode !== 'master' ? `${label} · ${tool.executionNode}` : label, details }
}

export function describeRuntimeWaiting(runtime: SessionRuntimeState): { label: string; details: Array<[string, string]> } {
  const wait = runtime.waiting
  if (!wait) return { label: t('runtimeStatus.wait.generic'), details: [] }
  const details: Array<[string, string]> = []
  if (wait.reason) details.push(['Reason', wait.reason])
  if (wait.waitAllSessions?.length) details.push(['Sessions', `${wait.satisfiedSessions?.length || 0}/${wait.waitAllSessions.length} received`])
  if (wait.pendingSessions?.length) details.push(['Pending', wait.pendingSessions.join('\n')])
  if (wait.waitAnySessions?.length) details.push(['Expected sessions', wait.waitAnySessions.join('\n')])
  if (wait.waitExecIds?.length) details.push(['Commands', wait.waitExecIds.join('\n')])
  if (wait.waitQuestionIds?.length) details.push(['Questions', wait.waitQuestionIds.join('\n')])
  if (wait.waitForInput) details.push(['Input', 'Waiting for external activity'])
  if (wait.timeoutAt) details.push(['Wake deadline', new Date(wait.timeoutAt).toLocaleString()])
  if (wait.waitingFor === 'question') return { label: t('sessionRow.question.waiting'), details }
  if (wait.waitingFor === 'all-sessions') {
    const count = wait.pendingSessions?.length ?? Math.max(0, (wait.waitAllSessions?.length || 0) - (wait.satisfiedSessions?.length || 0))
    return { label: count ? t('runtimeStatus.wait.sessions', { count }) : t('runtimeStatus.wait.sessionsUnknownCount'), details }
  }
  if (wait.waitingFor === 'any-session') return { label: t('runtimeStatus.wait.sessionReply'), details }
  if (wait.waitingFor === 'exec') { const count = wait.waitExecIds?.length || 1; return { label: count > 1 ? t('runtimeStatus.wait.commands', { count }) : t('runtimeStatus.wait.command'), details } }
  if (wait.waitingFor === 'input') return { label: t('runtimeStatus.wait.input'), details }
  return { label: t('runtimeStatus.wait.wake'), details }
}

export const compactionTriggerLabels: Record<CompactionTrigger, string> = {
  manual: 'On request', threshold: 'Context threshold', idle: 'Idle timer', 'in-context': 'In-context plan',
}

const compactionStepLabels: Record<CompactionStep, string> = {
  preparing: 'Preparing context', 'waiting-for-model': 'Waiting for the model',
  'waiting-for-revision': 'Waiting for a revised plan', checking: 'Checking the plan',
  rejected: 'Plan rejected', repairing: 'Repairing the plan', 'waiting-for-tools': 'Waiting for tool results',
  'waiting-to-apply': 'Waiting to apply', applying: 'Applying the plan', finishing: 'Finishing',
}

export function getRuntimeStatusView(runtime: SessionRuntimeState | undefined, fallbackBusy = false, now = Date.now()): RuntimeStatusView | null {
  const state = runtime?.state || (fallbackBusy ? 'requesting-model' : 'idle')
  const details: Array<[string, string]> = []
  if (runtime?.active?.modelKey) details.push(['Model', runtime.active.modelKey])
  if (runtime?.note) details.push(['State', runtime.note])
  const compact = runtime?.compaction
  if (compact) {
    const step = compact.step && compactionStepLabels[compact.step]
    details.push(['Compaction', `${compact.background ? 'Background · ' : ''}${step || compact.phase}`])
    if (compact.trigger && compactionTriggerLabels[compact.trigger]) details.push(['Trigger', compactionTriggerLabels[compact.trigger]])
    if (compact.round) details.push(['Planner round', String(compact.round)])
    if (compact.retry) {
      details.push(['Request retry', retryLabel(compact.retry, now)])
      if (compact.retry.reason) details.push(['Compaction error', compact.retry.reason])
    }
  }
  if (state === 'llm-failed') return { kind: 'error', tone: 'danger', label: t('runtimeStatus.failed'), details }
  if (runtime?.stopping) return { kind: 'stopping', tone: 'warning', label: t('runtimeStatus.stopping'), details }
  if (runtime?.active?.phase === 'compaction') {
    const retry = compact?.retry
    return { kind: retry ? 'retry' : 'compact', tone: retry ? 'warning' : 'accent', label: retry ? t('runtimeStatus.compactingRetry', { retry: retryLabel(retry, now) }) : compact?.phase === 'committing' ? t('runtimeStatus.compactionApplying') : compact?.phase === 'ready' || compact?.phase === 'enqueueing' ? t('runtimeStatus.compactionWaiting') : t('runtimeStatus.compacting'), details }
  }
  if (runtime?.retry) {
    if (runtime.retry.final) return { kind: 'error', tone: 'danger', label: t('runtimeStatus.failed'), details: [...details, ...(runtime.retry.reason ? [['Error', runtime.retry.reason] as [string,string]] : [])] }
    if (runtime.retry.reason) details.push(['Last error', runtime.retry.reason])
    return { kind: 'retry', tone: 'warning', label: retryLabel(runtime.retry, now), details }
  }
  if (state === 'requesting-model') return !runtime || runtime.active?.phase === 'unknown'
    ? { kind: 'unknown', tone: 'muted', label: t('runtimeStatus.running'), details }
    : { kind: 'request', tone: 'accent', label: t('runtimeStatus.requesting'), playful: true, details }
  if (state === 'running-tool' && runtime?.tool?.approval?.status === 'pending') { const tool = describeRuntimeTool(runtime); return { kind: 'waiting', tone: 'warning', label: tool.label, details: [...tool.details, ...details] } }
  if (state === 'running-tool' && runtime) { const tool = describeRuntimeTool(runtime); return { kind: 'tool', tone: 'special', label: tool.label, details: [...tool.details, ...details] } }
  if (state === 'waiting' && runtime) { const wait = describeRuntimeWaiting(runtime); return { kind: 'waiting', tone: 'warning', label: wait.label, details: [...wait.details, ...details] } }
  if (compact) return { kind: 'compact', tone: 'muted', label: t('runtimeStatus.compactingBackground'), secondary: true, details }
  if (state === 'idle' && runtime?.processing) return { kind: 'unknown', tone: 'muted', label: t('runtimeStatus.running'), details }
  return null
}

/**
 * The live activity text shown in place of an ordinary request or tool-execution caption: the later
 * of the reasoning heading and tool summary. Waiting, approval, retry, compaction, stopping and
 * failure keep their own labels.
 */
export function getRuntimeActivityText(runtime: SessionRuntimeState | undefined, view: RuntimeStatusView | null): string | undefined {
  const activity = runtime?.activity
  if (!activity || !view || !(view.playful || view.kind === 'tool')) return undefined
  const text = activity.latest === 'reasoning' ? activity.reasoning ?? activity.tool : activity.tool ?? activity.reasoning
  return text?.trim() || undefined
}
