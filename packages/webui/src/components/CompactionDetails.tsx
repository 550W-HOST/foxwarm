import { Fragment, type ReactNode } from 'react'
import { compactionTriggerLabels } from '../runtimeStatus'
import type { FunctionResponse, MessageCompaction } from './chatShared'

type Planner = NonNullable<MessageCompaction['planner']>
type Outcome = 'rejected' | 'repair' | 'repair-failed' | 'repair-canceled' | 'canceled'
const outcomeLabels: Record<Outcome, string> = {
  rejected: 'Rejected', repair: 'Repaired', 'repair-failed': 'Repair failed', 'repair-canceled': 'Repair canceled', canceled: 'Canceled',
}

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
const exactCount = (count: number) => count.toLocaleString()
const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

function tokenFacts({ inputTokens, cachedTokens, outputTokens, reasoningTokens }: Usage, compact: boolean) {
  const format = compact ? compactCount : exactCount
  const facts: string[] = []
  if (inputTokens != null) {
    const total = inputTokens + (cachedTokens ?? 0)
    const percent = cachedTokens != null && total > 0 ? `${Math.round(100 * cachedTokens / total)}%` : undefined
    if (compact) {
      facts.push([`${format(total)} input`, percent && `${percent} cached`].filter(Boolean).join(', '))
    } else {
      const cached = cachedTokens != null ? [`${format(cachedTokens)} cached`, percent].filter(Boolean).join(', ') : ''
      facts.push(`Input ${format(total)}` + (cached ? ` (${cached})` : ''))
    }
  } else if (cachedTokens != null) {
    facts.push(`${format(cachedTokens)} cached`)
  }
  if (outputTokens != null) {
    const reasoning = reasoningTokens != null ? ` (${format(reasoningTokens)} reasoning)` : ''
    facts.push(compact ? `${format(outputTokens)} output` : `Output ${format(outputTokens)}${reasoning}`)
  } else if (!compact && reasoningTokens != null) {
    facts.push(`${format(reasoningTokens)} reasoning`)
  }
  return facts
}

export function compactionSummary({ planner, blocks, trigger }: MessageCompaction): string {
  const facts = []
  if (trigger && compactionTriggerLabels[trigger]) facts.push(compactionTriggerLabels[trigger])
  if (blocks) facts.push(counted(blocks.length, 'block'))
  if (planner?.usage) facts.push(...tokenFacts(planner.usage, true))
  if (planner?.steps != null && planner.steps > 1) facts.push(counted(planner.steps, 'round'))
  return facts.join(' · ')
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <><dt className="text-fw-text-muted">{label}</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd></>
}

export default function CompactionDetails({ compaction, placement }: {
  compaction: MessageCompaction
  placement?: { currentNode?: string; cwd?: string }
}) {
  const { planner, blocks, trigger } = compaction
  const calls = planner ? plannerCalls(planner) : []
  const rounds = planner?.steps
  const showCalls = calls.length > 0 && !(rounds === 1 && calls.length === 1 && !calls[0].outcome)
  const tokens = planner?.usage ? tokenFacts(planner.usage, false) : []
  return <dl data-compaction-details className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 py-1 text-xs leading-[1.125rem] tabular-nums text-fw-text">
    {trigger && compactionTriggerLabels[trigger] && <Detail label="Trigger">{compactionTriggerLabels[trigger]}</Detail>}
    {blocks && <Detail label="New blocks">{blocks.length ? <div className="flex flex-wrap gap-1">
      {blocks.map(({ id, level }) => <code key={id} className="rounded bg-fw-neutral-surface px-1.5 text-[11px] ring-1 ring-inset ring-fw-border/60">B#{id} L{level}</code>)}
    </div> : '0'}</Detail>}
    {tokens.length > 0 && <Detail label="Tokens">{tokens.map((fact, i) => <Fragment key={i}>
      {i > 0 && ' · '}<span className="inline-block max-w-full">{fact}</span>
    </Fragment>)}</Detail>}
    {(rounds != null || showCalls) && <Detail label="Planner">
      {rounds != null && counted(rounds, 'round')}{rounds != null && showCalls && ': '}
      {showCalls && calls.map(({ name, outcome }, i) => <Fragment key={i}>
        {i > 0 && <span className="text-fw-text-muted"> → </span>}
        <code>{name}</code>{outcome && <> <span data-planner-outcome={outcome} className="inline-block rounded bg-fw-neutral-surface px-1.5 text-[10px] font-medium leading-4 text-fw-text-muted ring-1 ring-inset ring-fw-border/50">{outcomeLabels[outcome]}</span></>}
      </Fragment>)}
    </Detail>}
    {(placement?.currentNode || placement?.cwd) && <Detail label="Node">{placement.currentNode}{placement.currentNode && placement.cwd && ' '}
      {placement.cwd && <code className="text-fw-text-muted">{placement.cwd}</code>}
    </Detail>}
  </dl>
}
