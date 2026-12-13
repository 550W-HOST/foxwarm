import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { getCollapsedReasoningPreview, handleMarkdownLinkClick, renderMarkdownSegments } from './chatShared'
import MarkdownHtmlSegment from './MarkdownHtmlSegment'
import ModelThreadCard, { modelThreadBodyClasses } from './ModelThreadCard'
import type { ReasoningRunPart } from './reasoningParts'
import { extractOpenAIReasoningSummaryTitles } from '../reasoningSummary'
import { useI18n } from '../i18n/react'

type ReasoningTone = 'message' | 'processing'

interface ReasoningCardProps {
  thinking: string
  tone?: ReasoningTone
  debounceMs?: number
  defaultExpanded?: boolean
  searchReveal?: boolean
  searchPartIndex?: number
  parts?: ReasoningRunPart[]
  reasoningTokens?: number
  headerEnd?: ReactNode
}

const getReasoningPreview = (text: string): { text: string; isOpenAISummary: boolean } => {
  const titles = extractOpenAIReasoningSummaryTitles(text)
  return titles.length > 0
    ? { text: titles.join(' / '), isOpenAISummary: true }
    : { text: getCollapsedReasoningPreview(text), isOpenAISummary: false }
}

const ReasoningCard = memo(function ReasoningCard({
  thinking,
  tone = 'message',
  debounceMs = 0,
  defaultExpanded,
  searchReveal,
  searchPartIndex,
  parts,
  reasoningTokens,
  headerEnd,
}: ReasoningCardProps) {
  const { t } = useI18n()
  const [displayThinking, setDisplayThinking] = useState(thinking)

  useEffect(() => {
    if (debounceMs <= 0) {
      setDisplayThinking(thinking)
      return
    }

    const timeout = window.setTimeout(() => {
      setDisplayThinking(thinking)
    }, debounceMs)

    return () => {
      window.clearTimeout(timeout)
    }
  }, [debounceMs, thinking])

  const collapsedPreview = useMemo(() => getReasoningPreview(displayThinking), [displayThinking])
  const renderedParts = useMemo(() => (parts || [{ thinking: displayThinking, partIndex: searchPartIndex }])
    .map(part => ({ ...part, segments: renderMarkdownSegments(part.thinking) })), [displayThinking, parts, searchPartIndex])

  return (
    <ModelThreadCard
      kind="reasoning"
      label={parts && parts.length > 1 ? t('timeline.reasoning.labelCount', { count: parts.length }) : t('timeline.group.reasoning')}
      headerInfo={reasoningTokens !== undefined ? <span data-reasoning-tokens className="ml-auto inline-flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums text-fw-text-muted" title={t('timeline.reasoning.tokensTitle')}>{t('timeline.reasoning.tokens', { count: reasoningTokens })}</span> : undefined}
      headerEnd={headerEnd}
      preview={collapsedPreview.text}
      previewClassName={collapsedPreview.isOpenAISummary ? 'font-semibold' : 'font-normal'}
      tone={tone}
      defaultExpanded={defaultExpanded}
      searchReveal={searchReveal}
    >
      {renderedParts.map(part => <div
        key={part.partIndex ?? 'single'}
        data-search-surface="reasoning"
        data-search-part-index={part.partIndex}
        className={`foxwarm-markdown foxwarm-reasoning-body prose max-w-none text-[13px] prose-p:my-1 prose-headings:my-1 prose-ul:my-1 prose-ol:my-1 prose-li:my-0 ${modelThreadBodyClasses[tone]}`}
        onClick={handleMarkdownLinkClick}
      >
        {part.segments.map(segment => (
          <MarkdownHtmlSegment key={`markdown-token-${segment.tokenIndex}`} html={segment.html} />
        ))}
      </div>)}
    </ModelThreadCard>
  )
})

export default ReasoningCard
