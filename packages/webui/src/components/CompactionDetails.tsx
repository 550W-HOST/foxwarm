import type { ReactNode } from 'react'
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

export function compactionSummary({ planner, blocks }: MessageCompaction): string {
  const counts: string[] = []
  if (planner?.steps != null) counts.push(`${planner.steps} round${planner.steps === 1 ? '' : 's'}`)
  if (blocks) counts.push(`${blocks.length} block${blocks.length === 1 ? '' : 's'}`)
  return counts.join(' · ')
}

const usageLabels = { inputTokens: 'Uncached input', cachedTokens: 'Cached input', outputTokens: 'Output' } as const

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[6rem_minmax(0,1fr)]">
    <dt className="text-fw-text-muted">{label}</dt><dd>{children}</dd>
  </div>
}

export default function CompactionDetails({ compaction }: { compaction: MessageCompaction }) {
  const { planner, blocks, trigger } = compaction
  const calls = planner ? plannerCalls(planner) : []
  const usage = Object.entries(usageLabels).flatMap(([field, label]) => {
    const value = planner?.usage?.[field as keyof typeof usageLabels]
    const reasoning = field === 'outputTokens' ? planner?.usage?.reasoningTokens : undefined
    const counts = [value?.toLocaleString(), reasoning == null ? undefined : `(${reasoning.toLocaleString()} reasoning)`]
    return value == null && reasoning == null ? [] : [{ field, label, value: counts.filter(Boolean).join(' ') }]
  })
  return <dl data-compaction-details className="space-y-2 py-2 text-xs leading-5 text-fw-text">
    {trigger && compactionTriggerLabels[trigger] && <Detail label="Trigger">{compactionTriggerLabels[trigger]}</Detail>}
    {planner?.steps != null && <Detail label="Rounds">{planner.steps}</Detail>}
    {calls.length > 0 && <Detail label="Tool calls"><ol className="list-decimal space-y-0.5 pl-5">
      {calls.map(({ name, outcome }, i) => <li key={i} data-planner-outcome={outcome}>
        <code className="break-all">{name}</code>{outcome && <span className="ml-2 text-fw-text-muted">{outcomeLabels[outcome]}</span>}
      </li>)}
    </ol></Detail>}
    {blocks && <Detail label="New blocks">{blocks.length ? <ul className="flex flex-wrap gap-x-3">
      {blocks.map(({ id, level }) => <li key={id} className="whitespace-nowrap"><strong>B#{id}</strong> · L{level}</li>)}
    </ul> : '0'}</Detail>}
    {usage.length > 0 && <Detail label="Tokens"><ul className="flex flex-wrap gap-x-4">
      {usage.map(({ field, label, value }) => <li key={field}><span className="text-fw-text-muted">{label}</span> <span className="tabular-nums">{value}</span></li>)}
    </ul></Detail>}
  </dl>
}
