import { memo, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'
import { Lightbulb } from 'lucide-react'
import { ReviewBlockContext } from './SessionReviewBar'
import { API_BASE_PATH } from '../config'
import {
  clampContentStyle,
  handleMarkdownLinkClick,
  renderMarkdown,
  THREAD_CARD_HEADER_ROW_CLASS,
  ToolTag,
  type ContextBlockMessageMeta,
  type Message,
} from './chatShared'
import ThreadLineButton from './ThreadLineButton'
import { useThreadCardOverflowFade } from './useThreadCardOverflowFade'
import { useThreadCardHeightTransition } from './useThreadCardHeightTransition'
import { useI18n } from '../i18n/react'

export type ContextBlockExpansionKind = 'child-blocks' | 'messages'

type ContextBlockExpansionItem = {
  kind: 'block' | 'message'
  message: Message
  block?: ContextBlockMessageMeta
  seq?: number
  timestamp?: number
  inherited?: boolean
  sourceSessionId?: string
}

type ContextBlockExpansionResponse = {
  sessionId: string
  blockId: number
  expansionKind: ContextBlockExpansionKind
  target: string
  previewLength: number
  text?: string
  items?: ContextBlockExpansionItem[]
  messages?: Message[]
  totalItems?: number
  block?: ContextBlockMessageMeta
}

type ExpansionState = {
  loading?: boolean
  error?: string | null
  response?: ContextBlockExpansionResponse
}

const EXPANSION_PREVIEW_LENGTH = 6000
const CTX_BLOCK_PREFIX_RE = /^\[CTX-BLOCK\s+L(\d+)\s+B#(\d+)\s+raw#(\d+)(?:-#?(\d+))?[^\]]*\]\s*/s

const contextBlockLineToneClasses = 'text-fw-text hover:text-fw-text-muted focus-visible:text-fw-text-muted dark:text-fw-text dark:hover:text-fw-text-muted dark:focus-visible:text-fw-text-muted'
const contextBlockSurfaceClasses = 'my-0.5 bg-fw-neutral-surface/45 dark:bg-fw-surface/20'
const contextBlockHeaderClasses = '-ml-2 -mr-2 bg-fw-neutral-border/80 px-2 py-1 dark:bg-fw-surface-raised/25'
const contextBlockHeaderHoverClasses = 'hover:text-fw-text-strong dark:hover:text-fw-text-strong'
const contextBlockTextClasses = 'text-fw-text dark:text-fw-text'
const contextBlockBodyClasses = 'prose-slate dark:prose-invert prose-p:text-fw-text dark:prose-p:text-fw-text prose-headings:text-fw-text-strong dark:prose-headings:text-fw-text-strong prose-strong:text-fw-text-strong dark:prose-strong:text-fw-text-inverse prose-li:text-fw-text dark:prose-li:text-fw-text'

const toPositiveInteger = (value: unknown): number | null => {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
}

export const normalizeContextBlockMeta = (value: unknown): ContextBlockMessageMeta | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as ContextBlockMessageMeta
  const id = toPositiveInteger(raw.id)
  const level = toPositiveInteger(raw.level)
  const rawStartSeq = toPositiveInteger(raw.rawStartSeq)
  const rawEndSeq = toPositiveInteger(raw.rawEndSeq)
  if (id === null || level === null || rawStartSeq === null || rawEndSeq === null) return null

  return {
    id,
    level,
    rawStartSeq,
    rawEndSeq,
    ...(raw.sourceKind === 'message' || raw.sourceKind === 'block' ? { sourceKind: raw.sourceKind } : {}),
    ...(typeof raw.sourceStart === 'number' && Number.isFinite(raw.sourceStart) ? { sourceStart: Math.trunc(raw.sourceStart) } : {}),
    ...(typeof raw.sourceEnd === 'number' && Number.isFinite(raw.sourceEnd) ? { sourceEnd: Math.trunc(raw.sourceEnd) } : {}),
    ...(Array.isArray(raw.sourceBlockIds) ? { sourceBlockIds: raw.sourceBlockIds.filter((id) => Number.isFinite(id)).map((id) => Math.trunc(id)) } : {}),
    ...(typeof raw.rawStartTimestamp === 'number' && Number.isFinite(raw.rawStartTimestamp) ? { rawStartTimestamp: raw.rawStartTimestamp } : {}),
    ...(typeof raw.rawEndTimestamp === 'number' && Number.isFinite(raw.rawEndTimestamp) ? { rawEndTimestamp: raw.rawEndTimestamp } : {}),
    ...(typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.sourceSessionId === 'string' && raw.sourceSessionId ? { sourceSessionId: raw.sourceSessionId } : {}),
    ...(typeof raw.inherited === 'boolean' ? { inherited: raw.inherited } : {}),
  }
}

export const getContextBlockMetaFromMessage = (message: Message): ContextBlockMessageMeta | null => {
  const metaBlock = normalizeContextBlockMeta(message.__meta?.contextBlock)
  if (metaBlock) return metaBlock

  const text = message.parts.find((part) => typeof part.text === 'string' && part.text.trim().startsWith('[CTX-BLOCK'))?.text || ''
  const match = text.match(CTX_BLOCK_PREFIX_RE)
  if (!match) return null

  const level = Number(match[1])
  const id = Number(match[2])
  const rawStartSeq = Number(match[3])
  const rawEndSeq = match[4] ? Number(match[4]) : rawStartSeq
  return normalizeContextBlockMeta({ id, level, rawStartSeq, rawEndSeq })
}

export const getContextBlockSummaryText = (text: string): string => {
  const prefix = text.match(CTX_BLOCK_PREFIX_RE)
  return prefix ? text.slice(prefix[0].length).trim() || text.trim() : text.trim()
}

const getExpansionMessages = (response?: ContextBlockExpansionResponse): Message[] => {
  if (!response) return []
  if (Array.isArray(response.messages)) return response.messages
  if (Array.isArray(response.items)) return response.items.map((item) => item.message).filter(Boolean)
  return []
}


const formatSeqRange = (start: number, end: number): string => (
  start === end ? `raw#${start}` : `raw#${start}-#${end}`
)

const pad2 = (value: number): string => String(value).padStart(2, '0')

const formatTimezoneOffset = (date: Date): string => {
  const totalMinutes = -date.getTimezoneOffset()
  const sign = totalMinutes >= 0 ? '+' : '-'
  const absoluteMinutes = Math.abs(totalMinutes)
  const hours = Math.floor(absoluteMinutes / 60)
  const minutes = absoluteMinutes % 60
  return `${sign}${pad2(hours)}${pad2(minutes)}`
}

const formatBlockTimestamp = (timestamp?: number): string | null => {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} ${formatTimezoneOffset(date)}`
}

const formatBlockTimeRange = (start?: number, end?: number): string | null => {
  const startText = formatBlockTimestamp(start)
  const endText = formatBlockTimestamp(end)
  if (!startText) return endText
  if (!endText || startText === endText) return startText
  return `${startText} -> ${endText}`
}

interface ContextBlockCardProps {
  sessionId: string
  messageKey: string
  block: ContextBlockMessageMeta
  text: string
  nestedDepth: number
  renderNestedMessages: (messages: Message[], keyPrefix: string, nestedDepth: number) => ReactNode
  searchReveal?: boolean
  searchPartIndex?: number
  /** Ends the header line; the block label truncates first. */
  headerEnd?: ReactNode
}

const ContextBlockCard = memo(function ContextBlockCard({
  sessionId,
  messageKey,
  block,
  text,
  nestedDepth,
  renderNestedMessages,
  searchReveal = false,
  searchPartIndex,
  headerEnd,
}: ContextBlockCardProps) {
  const { t } = useI18n()
  const reviewBlock = useContext(ReviewBlockContext)
  const [expanded, setExpanded] = useState(false)
  const { ref: heightRef, prepare } = useThreadCardHeightTransition(expanded)
  const [expansion, setExpansion] = useState<ExpansionState>({})
  const headerFade = useThreadCardOverflowFade<HTMLSpanElement>('right', !expanded)
  const showFullSummary = expanded || searchReveal
  const summaryFade = useThreadCardOverflowFade<HTMLDivElement>('bottom', !showFullSummary)

  const summary = useMemo(() => getContextBlockSummaryText(text), [text])
  const summaryHtml = useMemo(() => renderMarkdown(summary), [summary])
  const nestedMessages = useMemo(() => getExpansionMessages(expansion.response), [expansion.response])

  const loadExpansion = useCallback(async () => {
    if (!sessionId || !block.id) return
    setExpansion(prev => ({ ...prev, loading: true, error: null }))

    try {
      const params = new URLSearchParams({ previewLength: String(EXPANSION_PREVIEW_LENGTH) })
      const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/context-blocks/${block.id}/expand?${params.toString()}`)
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(payload?.error || t('timeline.ctxBlock.expandFailedStatus', { status: response.status }))
      }
      if (!payload || (!Array.isArray(payload.messages) && !Array.isArray(payload.items))) {
        throw new Error(t('timeline.ctxBlock.invalidResponse'))
      }
      setExpansion({ loading: false, error: null, response: payload as ContextBlockExpansionResponse })
    } catch (error) {
      const message = error instanceof Error ? error.message : t('timeline.ctxBlock.expandFailed')
      setExpansion(prev => ({ ...prev, loading: false, error: message }))
    }
  }, [block.id, sessionId])

  const expand = useCallback(() => {
    prepare()
    setExpanded(true)
    if (!expansion.response && !expansion.loading) {
      void loadExpansion()
    }
  }, [expansion.loading, expansion.response, loadExpansion, prepare])

  const toggleExpanded = useCallback(() => {
    if (expanded) {
      prepare()
      setExpanded(false)
      return
    }
    expand()
  }, [expand, expanded, prepare])

  const handleRetry = useCallback(() => {
    void loadExpansion()
  }, [loadExpansion])

  const nestedKey = `${messageKey}-ctx-block-${block.sourceSessionId || 'local'}-${block.id}`
  const blockRange = formatSeqRange(block.rawStartSeq, block.rawEndSeq)
  const blockTimeRange = formatBlockTimeRange(block.rawStartTimestamp, block.rawEndTimestamp)
  const blockMetaLabel = [`B#${block.id}`, `L${block.level}`, blockRange, blockTimeRange ? t('timeline.ctxBlock.time', { range: blockTimeRange }) : null].filter(Boolean).join(' · ')

  return (
    <div
      ref={heightRef}
      className={`foxwarm-context-block-card relative group min-w-0 max-w-full pl-2 pr-2 text-xs ${contextBlockSurfaceClasses} ${expanded ? 'pb-1' : ''} ${contextBlockTextClasses} ${!expanded ? 'cursor-pointer [&_*]:cursor-pointer' : ''}`}
      onClick={!expanded ? expand : undefined}
    >
      <ThreadLineButton
        expanded={expanded}
        onToggle={toggleExpanded}
        label={expanded ? t('timeline.ctxBlock.collapse', { id: block.id }) : t('timeline.ctxBlock.expand', { id: block.id })}
        className={contextBlockLineToneClasses}
      />
      <div
        className={`foxwarm-context-block-header ${expanded ? 'mb-1' : ''} ${THREAD_CARD_HEADER_ROW_CLASS} ${contextBlockHeaderClasses} ${expanded ? `cursor-pointer ${contextBlockHeaderHoverClasses}` : ''}`}
        onClick={expanded ? (e) => { e.stopPropagation(); toggleExpanded() } : undefined}
      >
        <ToolTag name="ctx-block" label="CTX-BLOCK" tone="neutral" className="foxwarm-context-block-tag" />
        <span ref={headerFade.ref} {...headerFade.overflowFadeProps} className="foxwarm-context-block-preview min-w-0 flex-1 truncate text-[11px] font-medium leading-[18px] text-fw-text-muted" title={blockMetaLabel}>{blockMetaLabel}</span>
        {reviewBlock && !block.inherited && (!block.sourceSessionId || block.sourceSessionId === sessionId) && <button
          type="button"
          data-context-block-review={block.id}
          className="shrink-0 rounded p-0.5 text-fw-text-muted opacity-0 transition hover:bg-fw-hover hover:text-fw-accent focus-visible:opacity-100 group-hover:opacity-100"
          title={t('proposals.review.block', { id: block.id })}
          aria-label={t('proposals.review.block', { id: block.id })}
          onClick={event => { event.stopPropagation(); reviewBlock(block.id) }}
        ><Lightbulb className="h-3.5 w-3.5" /></button>}
        {headerEnd && <span className="flex shrink-0 items-center">{headerEnd}</span>}
      </div>

      <div className="min-w-0 space-y-2">
        <div
          ref={summaryFade.ref}
          data-search-surface="ctx"
          data-search-part-index={searchPartIndex}
          {...summaryFade.overflowFadeProps}
          className={`foxwarm-markdown prose max-w-none text-[13px] prose-p:my-1 prose-headings:my-1 prose-ul:my-1 prose-ol:my-1 prose-li:my-0 ${contextBlockBodyClasses}`}
          dangerouslySetInnerHTML={{ __html: summaryHtml }}
          onClick={expanded ? handleMarkdownLinkClick : undefined}
          style={showFullSummary ? summaryFade.overflowFadeProps.style : { ...clampContentStyle(5), ...summaryFade.overflowFadeProps.style }}
        />

        {expanded && expansion.loading && (
          <div className="py-1 text-xs text-fw-text-muted">{block.sourceKind === 'block' ? t('timeline.ctxBlock.loadingBlocks') : t('timeline.ctxBlock.loadingMessages')}</div>
        )}
        {expanded && expansion.error && !expansion.loading && (
          <div className="py-1 text-xs text-fw-danger dark:text-fw-danger">
            <div>{expansion.error}</div>
            <button type="button" className="mt-1 rounded border border-fw-danger-border px-2 py-0.5 text-[11px] hover:bg-fw-danger-surface dark:border-fw-danger-border dark:hover:bg-fw-danger-surface-strong/40" onClick={handleRetry}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {expanded && !expansion.loading && !expansion.error && expansion.response && nestedMessages.length === 0 && (
          <div className="py-1 text-xs text-fw-text-muted">{expansion.response.expansionKind === 'messages' ? t('timeline.ctxBlock.noMessages') : t('timeline.ctxBlock.noBlocks')}</div>
        )}
        {expanded && !expansion.loading && nestedMessages.length > 0 && (
          <div className="foxwarm-context-block-nested min-w-0 pl-2">
            {renderNestedMessages(nestedMessages, nestedKey, nestedDepth + 1)}
          </div>
        )}
      </div>
    </div>
  )
})

export default ContextBlockCard
