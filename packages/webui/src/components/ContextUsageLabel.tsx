import { memo, useId, useMemo, useState } from 'react'
import { ChevronDown, Gauge } from 'lucide-react'
import type { Message } from './chatShared'
import {
  buildContextScrollbarSegments,
  getContextScrollbarContextUsage,
  getContextScrollbarLegendStats,
  type ContextScrollbarContextUsage,
  type ContextScrollbarLegendStat,
} from './contextScrollbarModel'
import type { ConversationTail } from './conversationActivity'
import type { MemorySize } from './useChatConversationSync'
import { useI18n } from '../i18n/react'
import { formatCompactCount, formatCount } from '../i18n/format'

const clamp = (value: number) => Math.max(0, Math.min(1, value))
const formatTooltipValue = (tokens: number, percentage: number) => `${formatCompactCount(tokens)} (${percentage.toFixed(0)}%)`
const formatPercent = (percent: number) => formatCount(percent / 100, { style: 'percent', maximumFractionDigits: 0 })
const legendLabels = {
  snapshot: 'contextScrollbar.legend.snapshot',
  system: 'contextScrollbar.legend.system',
  tools: 'contextScrollbar.legend.tools',
  user: 'contextScrollbar.legend.user',
  reasoning: 'contextScrollbar.legend.reasoning',
  model: 'contextScrollbar.legend.model',
  free: 'contextScrollbar.legend.free',
} as const

interface ContextUsageProps {
  legendStats: ContextScrollbarLegendStat[]
  contextUsage: ContextScrollbarContextUsage | null
  /** The capacity is the Session's automatic compaction threshold. */
  compaction?: boolean
  contextWindow?: number | null
  reportedContext?: ContextScrollbarContextUsage | null
  memorySize?: MemorySize | null
}

/**
 * The percentage and its breakdown, shared by the desktop label and the phone menu row.
 * Native usage is measured against the Session's automatic compaction threshold, so 100% is
 * where it compacts; an external runtime reports usage against its own context size.
 */
function useContextUsage({ legendStats, contextUsage: nativeUsage, compaction = false, contextWindow, reportedContext, memorySize }: ContextUsageProps) {
  const { t } = useI18n()
  // An external runtime owns its context. The rows in Chat cannot tell us its composition.
  const external = reportedContext !== undefined
  const contextUsage = external ? reportedContext : nativeUsage
  const measuresCompaction = compaction && !external
  const usedFraction = contextUsage ? clamp(contextUsage.usedTokens / contextUsage.capacityTokens) : null
  // With provider usage, the estimated category split is scaled to the measured used share.
  const tooltipLegendStats = useMemo(() => {
    if (reportedContext !== undefined) return []
    if (!contextUsage) return legendStats
    const rawTotal = legendStats.reduce((total, stat) => total + stat.estimatedTokens, 0)
    return legendStats.map(stat => {
      const tokens = rawTotal > 0 ? contextUsage.usedTokens * stat.estimatedTokens / rawTotal : 0
      return { ...stat, estimatedTokens: tokens, percentage: tokens / contextUsage.capacityTokens * 100 }
    })
  }, [contextUsage, legendStats, reportedContext])
  // Rounded down: 100% only once usage has reached the capacity. The epsilon absorbs float error.
  const usagePercent = usedFraction === null ? null : Math.floor(usedFraction * 100 + 1e-9)

  const details = <>
    {memorySize && <div className={`foxwarm-memory-size mb-1 border-b border-fw-border pb-2 ${memorySize.overThreshold ? "text-fw-warning" : ""}`} data-memory-warning={memorySize.overThreshold}>
      <div>{t('contextScrollbar.memory', { size: formatCount(memorySize.bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }), tokens: formatCount(memorySize.estimatedTokens) })}</div>
      {memorySize.overThreshold && <div>{t('contextScrollbar.memoryOver', { percent: formatCount(memorySize.thresholdFraction * 100) })}</div>}
    </div>}
    {contextUsage?.estimated && <div>{t('contextScrollbar.estimated')}</div>}
    {contextUsage && <>
      <div className="foxwarm-context-scrollbar-usage-summary">{t('contextScrollbar.usedOfCapacity', { used: formatCompactCount(contextUsage.usedTokens), capacity: formatCompactCount(contextUsage.capacityTokens) })}</div>
      <div className="foxwarm-context-scrollbar-usage-bar" aria-hidden="true">
        {reportedContext && <span className="bg-fw-accent" style={{ width: `${usedFraction! * 100}%` }} />}
        {tooltipLegendStats.map(stat => stat.percentage > 0 && <span key={stat.category} className={`foxwarm-context-scrollbar-category-${stat.category}`} style={{ width: `${stat.percentage}%` }} />)}
      </div>
      {measuresCompaction && <div className="foxwarm-context-scrollbar-usage-note" data-context-compaction-note>
        {contextWindow ? t('contextScrollbar.compactsAtFullWindow', { window: formatCompactCount(contextWindow) }) : t('contextScrollbar.compactsAtFull')}
      </div>}
    </>}
    {tooltipLegendStats.map(stat => (
      <div key={stat.category} className="foxwarm-context-scrollbar-legend-row">
        <span className={`foxwarm-context-scrollbar-legend-swatch foxwarm-context-scrollbar-category-${stat.category}`} />
        <span className="foxwarm-context-scrollbar-legend-label">{t(legendLabels[stat.category])}</span>
        <span className="foxwarm-context-scrollbar-legend-value">{formatTooltipValue(stat.estimatedTokens, stat.percentage)}</span>
      </div>
    ))}
    <div className="foxwarm-context-scrollbar-legend-row">
      <span className="foxwarm-context-scrollbar-legend-swatch foxwarm-context-scrollbar-category-free" />
      <span className="foxwarm-context-scrollbar-legend-label">{t(measuresCompaction ? 'contextScrollbar.legend.untilCompaction' : legendLabels.free)}</span>
      <span className="foxwarm-context-scrollbar-legend-value">{contextUsage ? formatTooltipValue(contextUsage.freeTokens, (1 - usedFraction!) * 100) : t('contextScrollbar.unknown')}</span>
    </div>
  </>
  return { usedFraction, usagePercent, details }
}

/**
 * The compact usage label below the desktop overview column and its hover/focus legend.
 * Detailed and Grouped draw it under the context overview, Conversation under the turn
 * scrollbar. It never starts track navigation or a native drag.
 */
const ContextUsageLabel = memo(function ContextUsageLabel(props: ContextUsageProps) {
  const { t } = useI18n()
  const { memorySize } = props
  const { usedFraction, usagePercent, details } = useContextUsage(props)

  return (
    <div className="foxwarm-context-scrollbar-info">
      <button
        type="button"
        draggable={false}
        className="foxwarm-context-scrollbar-info-button"
        data-memory-warning={memorySize?.overThreshold || undefined}
        data-context-usage={usagePercent === null ? 'unknown' : 'measured'}
        style={usedFraction === null ? undefined : { ['--foxwarm-context-usage' as string]: `${usedFraction * 100}%` }}
        aria-label={usagePercent === null ? t('contextScrollbar.usageButtonUnknown') : t('contextScrollbar.usageButton', { percent: formatCount(usagePercent) })}
        onPointerDown={(event) => { event.preventDefault(); event.stopPropagation() }}
        onClick={(event) => event.stopPropagation()}
        onDragStart={(event) => event.preventDefault()}
      >
        {usagePercent === null ? '–' : formatPercent(usagePercent)}
      </button>
      <div className="fw-popover foxwarm-context-scrollbar-tooltip" role="tooltip">
        {details}
      </div>
    </div>
  )
})

/** The phone's row in the Session menu; it opens the same breakdown in place. */
function ContextUsageRow(props: ContextUsageProps) {
  const { t } = useI18n()
  const id = useId()
  const [open, setOpen] = useState(false)
  const { usagePercent, details } = useContextUsage(props)
  return <>
    <button type="button" data-session-context-usage aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
      className="fw-panel-row flex min-h-fw-menu-item w-full items-center gap-3 px-3 text-left text-fw-control text-fw-text">
      <Gauge size={16} aria-hidden="true" />{t('contextScrollbar.usage')}
      <span className={`ml-auto tabular-nums ${props.memorySize?.overThreshold ? 'text-fw-warning' : 'text-fw-text-muted'}`}>{usagePercent === null ? t('contextScrollbar.unknown') : formatPercent(usagePercent)}</span>
      <ChevronDown size={14} aria-hidden="true" className={`shrink-0 text-fw-text-muted ${open ? 'rotate-180' : ''}`} />
    </button>
    {open && <div id={id} data-session-context-details className="grid gap-1 px-3 pb-3 pt-1 text-fw-small text-fw-text">{details}</div>}
  </>
}

/**
 * The label for a view whose timeline is not the model's context (Conversation shows Archive
 * pages): it measures active history and the persistent snapshot, as the Detailed overview
 * does, never the rows the view has loaded.
 */
export const ActiveContextUsageLabel = memo(function ActiveContextUsageLabel({ context, compactThreshold, contextWindow, reportedContext, memorySize, row = false }: {
  context?: ConversationTail['context']
  compactThreshold: number | null | undefined
  contextWindow?: number | null
  reportedContext?: ContextScrollbarContextUsage | null
  memorySize?: MemorySize | null
  /** Draws the phone menu's row instead of the desktop label. */
  row?: boolean
}) {
  const Usage = row ? ContextUsageRow : ContextUsageLabel
  const legendStats = context?.legendStats ?? []
  const used = context?.usedTokens
  const contextUsage = used != null && compactThreshold && compactThreshold > 0 ? {
    usedTokens: Math.min(used, compactThreshold), freeTokens: Math.max(0, compactThreshold - used),
    capacityTokens: compactThreshold, usageAnchorKey: null, estimated: context?.estimated,
  } : null
  return <Usage legendStats={legendStats} contextUsage={contextUsage} compaction={!!compactThreshold} contextWindow={contextWindow} reportedContext={reportedContext} memorySize={memorySize} />
})

/** The phone menu's row for Detailed and Grouped, measured from the loaded active history like the desktop overview. */
export const LoadedContextUsageRow = memo(function LoadedContextUsageRow({ messages, persistentMemorySnapshot, compactThreshold, ...props }: {
  messages: Message[]
  persistentMemorySnapshot: Message | null
  compactThreshold: number | null
} & Pick<ContextUsageProps, 'contextWindow' | 'reportedContext' | 'memorySize'>) {
  const legendStats = useMemo(() => getContextScrollbarLegendStats(buildContextScrollbarSegments(messages, persistentMemorySnapshot)), [messages, persistentMemorySnapshot])
  const contextUsage = useMemo(() => getContextScrollbarContextUsage(messages, compactThreshold), [messages, compactThreshold])
  return <ContextUsageRow {...props} legendStats={legendStats} contextUsage={contextUsage} compaction={!!compactThreshold} />
})

export default ContextUsageLabel
