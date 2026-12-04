import { Fragment, type ReactNode } from 'react'
import { compactionTriggerLabel } from '../runtimeStatus'
import { t } from '../i18n/core'
import { formatCount } from '../i18n/format'
import { useI18n } from '../i18n/react'
import type { FunctionResponse, MessageCompaction } from './chatShared'

type Planner = NonNullable<MessageCompaction['planner']>
type Outcome = 'rejected' | 'repair' | 'repair-failed' | 'repair-canceled' | 'canceled'
const outcomeKeys = {
  rejected: 'timeline.compaction.outcome.rejected', repair: 'timeline.compaction.outcome.repaired', 'repair-failed': 'timeline.compaction.outcome.repairFailed',
  'repair-canceled': 'timeline.compaction.outcome.repairCanceled', canceled: 'timeline.compaction.outcome.canceled',
} as const satisfies Record<Outcome, string>

function feedbackOutcome({ name, response }: FunctionResponse): Outcome | undefined {
  if (response?.error != null) return 'rejected'
  const output = response?.output
  if (typeof output !== 'string') return
  // Repair receipts predate structured outcomes. Only recognize the engine's own feedback.
  if (name === 'edit') {
    if (output === 'Compact arguments file updated.') return 'repair'
    if (output === 'Compact repair canceled.') return 'repair-canceled'
    if (output.startsWith('Compact repair failed:')) return 'repair-failed'
  }
  if (name === 'submit_compact_plan' && output.startsWith('{')) {
    try {
      const preset = JSON.parse(output)
      if (preset?.canceled === true) return 'canceled'
      if (preset?.error != null) return 'rejected'
    } catch { /* No recognizable control receipt. */ }
  }
}

function plannerCalls(planner: Planner) {
  const calls: { name: string; outcome?: Outcome }[] = []
  const messages = planner.messages || []
  messages.forEach((message, index) => {
    if (message.role !== 'model') return
    const next = messages[index + 1]
    const receipts = next?.role === 'tool' ? next.parts.flatMap(part => part.functionResponse || []) : []
    const batch = message.parts.flatMap(part => part.functionCall || [])
    for (const call of batch) {
      const matches = call.id && batch.filter(other => other.id === call.id).length === 1
        ? receipts.filter(receipt => receipt.tool_use_id === call.id && receipt.name === call.name) : []
      calls.push({ name: call.name, outcome: matches.length === 1 ? feedbackOutcome(matches[0]) : undefined })
    }
  })
  const names = planner.toolCalls
  return !names || names.length === calls.length && names.every((name, i) => name === calls[i].name)
    ? calls : names.map(name => ({ name, outcome: undefined }))
}

type Usage = NonNullable<Planner['usage']>

const compactCount = (count: number) => {
  if (count < 1000) return String(count)
  const unit = count < 1_000_000 ? 1000 : 1_000_000
  return `${Number((count / unit).toFixed(count < unit * 10 ? 1 : 0))}${unit === 1000 ? 'k' : 'M'}`
}
const exactCount = (count: number) => formatCount(count)

function tokenFacts({ inputTokens, cachedTokens, outputTokens, reasoningTokens }: Usage, compact: boolean) {
  const format = compact ? compactCount : exactCount
  const facts: string[] = []
  if (cachedTokens != null) {
    const total = inputTokens != null ? cachedTokens + inputTokens : 0
    const share = !compact && total > 0 ? ` (${Math.round(100 * cachedTokens / total)}%)` : ''
    facts.push(compact ? t('timeline.compaction.cachedShort', { count: format(cachedTokens) }) : t('timeline.compaction.cached', { count: format(cachedTokens), share }))
  }
  if (inputTokens != null) {
    facts.push(compact ? t('timeline.compaction.inputShort', { count: format(inputTokens) }) : t('timeline.compaction.input', { count: format(inputTokens) }))
  }
  if (outputTokens != null) {
    facts.push(compact ? t('timeline.compaction.outputShort', { count: format(outputTokens) })
      : reasoningTokens != null ? t('timeline.compaction.outputReasoning', { count: format(outputTokens), reasoning: format(reasoningTokens) })
        : t('timeline.compaction.output', { count: format(outputTokens) }))
  } else if (!compact && reasoningTokens != null) {
    facts.push(t('timeline.compaction.reasoning', { count: format(reasoningTokens) }))
  }
  return facts
}

export function compactionSummary({ planner, blocks, trigger }: MessageCompaction): string {
  const facts = []
  const triggerLabel = compactionTriggerLabel(trigger)
  if (triggerLabel) facts.push(triggerLabel)
  if (blocks) facts.push(t('timeline.compaction.blocks', { count: blocks.length }))
  if (planner?.usage) facts.push(...tokenFacts(planner.usage, true))
  if (planner?.steps != null && planner.steps > 1) facts.push(t('timeline.compaction.rounds', { count: planner.steps }))
  return facts.join(' · ')
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <><dt className="text-fw-text-muted">{label}</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd></>
}

export default function CompactionDetails({ compaction, placement }: {
  compaction: MessageCompaction
  placement?: { currentNode?: string; cwd?: string }
}) {
  useI18n()
  const { planner, blocks, trigger } = compaction
  const triggerLabel = compactionTriggerLabel(trigger)
  const calls = planner ? plannerCalls(planner) : []
  const rounds = planner?.steps
  const showCalls = calls.length > 0 && !(rounds === 1 && calls.length === 1 && !calls[0].outcome)
  const tokens = planner?.usage ? tokenFacts(planner.usage, false) : []
  return <dl data-compaction-details className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 py-1 text-xs leading-[1.125rem] tabular-nums text-fw-text">
    {triggerLabel && <Detail label={t('runtimeStatus.detail.trigger')}>{triggerLabel}</Detail>}
    {blocks && <Detail label={t('timeline.compaction.newBlocks')}>{blocks.length ? <div className="flex flex-wrap gap-1">
      {blocks.map(({ id, level }) => <code key={id} className="rounded bg-fw-neutral-surface px-1.5 text-[11px] ring-1 ring-inset ring-fw-border/60">B#{id} L{level}</code>)}
    </div> : '0'}</Detail>}
    {tokens.length > 0 && <Detail label={t('timeline.compaction.tokens')}>{tokens.map((fact, i) => <Fragment key={i}>
      {i > 0 && ' · '}<span className="inline-block max-w-full">{fact}</span>
    </Fragment>)}</Detail>}
    {(rounds != null || showCalls) && <Detail label={t('timeline.compaction.planner')}>
      {rounds != null && (showCalls ? t('timeline.compaction.roundsWithCalls', { count: rounds }) : t('timeline.compaction.rounds', { count: rounds }))}
      {showCalls && calls.map(({ name, outcome }, i) => <Fragment key={i}>
        {i > 0 && <span className="text-fw-text-muted"> → </span>}
        <code>{name}</code>{outcome && <> <span data-planner-outcome={outcome} className="inline-block rounded bg-fw-neutral-surface px-1.5 text-[10px] font-medium leading-4 text-fw-text-muted ring-1 ring-inset ring-fw-border/50">{t(outcomeKeys[outcome])}</span></>}
      </Fragment>)}
    </Detail>}
    {(placement?.currentNode || placement?.cwd) && <Detail label={t('runtimeStatus.detail.node')}>{placement.currentNode}{placement.currentNode && placement.cwd && ' '}
      {placement.cwd && <code className="text-fw-text-muted">{placement.cwd}</code>}
    </Detail>}
  </dl>
}
