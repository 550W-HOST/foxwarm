import { ScopedWebUiContext } from '../memberAccess'
import { getPartWebSearchAnnotations } from './webSearchCitations'
import { MessageDeliveryNote } from './MessageDeliveryNote'
import ArtifactView from '../artifacts/ArtifactView'
import { buildArtifactGroups } from '../artifacts/projection'
import SessionMessageCard from './SessionMessageCard'
import { OpenOutputsContext } from './LimitedOutput'
import { formatUserMessageSource, getUserMessageSource, hasMultipleAuthors, notifiedFrom, qqGroupContextText, structuredChannelEnvelope } from './userMessageSource'
import { isOwnMessage } from './ownMessage'
import { AskUserToolCard, isQuestionAnswerMarker, isStructuredQuestionAnswer, QuestionAnswerBubble } from './QuestionCard'
import CompactionDetails, { compactionSummary } from './CompactionDetails'
import SystemEventCard from './SystemEventCard'
import RuntimeSwitchLine from './RuntimeSwitchLine'
import { getRuntimeSwitchInfo } from '../runtimeSwitch'
import { getImageGenerationNotice, getSessionNotice } from '../sessionNotices'
import ReplyFileGrid, { replyFileGalleryEntry } from './ReplyFileGrid'
import { buildReplyFileGroups, type ReplyFileGroup } from './replyFiles'
import { ConnectionCardContext, findConnectionNeed } from '../connectionNeed'
import { ImageGalleryContext, useImageGalleryStore, type ImageGalleryEntry } from './imageGallery'
import { ImageGalleryViewer, isSafeImagePreviewMime } from './ImagePreviewDialog'
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'
import { useChildView, usePlainPresentation } from '../plainPresentation'
import { isRuntimeStateInactiveName } from '../sessionRuntimeState'
import PlainActivitySteps from './PlainActivitySteps'
import { useConversationDetails } from './useConversationDetails'
import { plainActivityStepText } from './plainActivity'
import { t } from '../i18n/core'
import { formatCompactCount, formatCount, formatDateTime } from '../i18n/format'
import { useMobileChatViewport, type TimelineView } from '../chatPreferences'
import { getMessageViewportAnchorKey, getMessageStableKey } from '../chatViewportState'
import { Component, Suspense, lazy, memo, type ReactNode, type RefObject, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useId } from 'react'
import { File as FileIcon, Image as ImageIcon, Eye, Code, FileJson, Copy, Check, Cloud, ChevronRight, Hash, Server, ShieldCheck, ShieldX, Timer as TimerIcon, Webhook } from 'lucide-react'
import { TimelineUsagePopover, UsageReferenceCopyButton, useCopiedFeedback } from './TimelineUsagePopover'
import {
  IconToggleButton,
  clampContentStyle,
  formatStructuredSystemText,
  getLlmErrorMessageDetails,
  getSystemMessagePreviewDescriptor,
  isLightweightSystemTextLine,
  isSystemLikeText,
  parseFoxwarmMetadataLine,
  handleMarkdownLinkClick,
  renderSystemTextWithSessionLinks,
  SessionHashLink,
  THREAD_CARD_HEADER_PREVIEW_CLASS,
  THREAD_CARD_HEADER_ROW_CLASS,
  ToolTag,
  type Message,
  type OpenAIResponsesAnnotation,
  type ViewMode,
} from './chatShared'
import { copyTextToClipboard } from '../clipboard'
import ImageParts, { ImageItem, imagePartMimeType, imagePartSource, imagePreviewProps, isImagePart, WebUiImageSessionContext } from './ImageParts'
import ImageStrip, { hasStripImage } from './ImageStrip'
import { AudioCard } from './AudioParts'
import ReasoningCard from './ReasoningCard'
import { getReasoningRuns, type ReasoningRunPart, type ReasoningBadgeInfo, type ReasoningPresentation } from './reasoningParts'
import ReasoningTokenBadge from './ReasoningTokenBadge'
import { MarkdownContent, MessageMarkdownSurface } from './AssistantMarkdown'
import { AutomationLinkContext } from '../automationLink'
import WebSearchCard from './WebSearchCard'
import { uniqueWebSearchCitations } from './webSearchCitations'
import { getPartWebSearchAction, type WebSearchAction } from '../webSearchAction'
import { InertRow, SelectableRow, SelectingMessagesContext } from './MessageSelection'
import { selectionKey } from '../messageSelection'
import ContextBlockCard, { getContextBlockMetaFromMessage } from './ContextBlockCard'
import FileViewerDialog from './FileViewerDialog'
import { useThreadCardOverflowFade } from './useThreadCardOverflowFade'
import { ThreadCardHeightContext, ThreadCardsStartOpenContext, useThreadCardHeightTransition } from './useThreadCardHeightTransition'
import CommitMarkerCard, { type OpenCodeCommitHandler } from './CommitMarkerCard'
import { splitCommitMarkers } from '../commitMarker'
import {
  InterleavedToolGroup,
  ToolCallsBlock,
  ToolGroupSummaryCard,
  ToolResponsesBlock,
  type OpenCodeFileHandler,
} from './ToolTimelineItems'
import { CodeLinkBaseProvider, useCodeLinkBase, useHasCodeLinkBases } from './CodeFileLink'
import { useCodeLinkMenu } from './CodeLinkMenu'
import TurnFilesLine from './TurnFilesLine'
import { ExecLinkContext, withLeadingExecLink } from './execLinks'
import ThreadLineButton from './ThreadLineButton'
import PastedTextBlock from './PastedTextBlock'
import { PASTED_TEXT_CLOSE, PASTED_TEXT_OPEN } from '../pastedText'
import { parseUserTextSegments, type UserTextSegment } from '../messageQuote'
import { MessageReferenceChip } from './MessageReferenceChip'
import { MessageQuoteBlock, QuoteMessageButton, quoteSource } from './MessageQuote'
import { formatTimelineTimeMarker, type TimelineTimeMarker } from './timelineTime'
import { formatUsdCost } from '../usageCost'
import { projectSessionSearchFields, type SessionSearchMatch } from './chatSessionSearch'
import { splitGeneratedAttachmentName, withoutDescriptorHints } from '../attachmentRefs'
import {
  formatCompactDuration,
  formatDetailedDuration,
  summarizeDurationSamples,
  type DurationSample,
} from '../usageTiming'
import { summarizeTextRedaction, textRedactionRows } from '../textRedaction'
import { SentVersionButton, sentVersionTargets, useSentVersionAvailable } from './SentVersionDialog'
import {
  buildTimelineRows,
  findOpenToolBatchMeta,
  type OpenToolBatch,
  formatUsageModels,
  getGroupContentPartIndex,
  type NormalizedTokenUsage,
  type TimelineRowView,
  type TimelineGroupView,
  type TimelineRowsCache,
  type TimelineUsageBadgeView,
  type UsageAttribution,
} from './timelineRows'

interface ChatTimelineProps {
  onExpandedLive?: (expanded: boolean) => void
  sessionId: string
  messages: Message[]
  reasoningPresentation?: ReasoningPresentation
  isRunningTool?: boolean
  /** Passed to an Activity's nested timeline; the outermost one finds it itself. */
  openToolBatch?: OpenToolBatch | null
  historyMessages?: readonly Message[]
  /** Loaded and queued rows together: what sender names, and a queued timeline's file links, come from. */
  contextMessages?: readonly Message[]
  activityDetails?: boolean
  runtimeState?: import('../sessionRuntimeState').SessionRuntimeState
  busyStartedAt?: number | null
  /** False while a sent input is pending: the live clock starts with its canonical row, not before. */
  liveTiming?: boolean
  isMobile: boolean
  showInterAgentMessages?: boolean
  showCommentary?: boolean
  timelineView: TimelineView
  showUsageBadge: boolean
  showTimeDividers?: boolean
  showUserMessageMetadata?: boolean
  onOpenCodeFile?: OpenCodeFileHandler
  onOpenCodeCommit?: OpenCodeCommitHandler
  nestedDepth?: number
  searchTarget?: SessionSearchMatch | null
  beforeQueue?: ReactNode
  renderMessageFooter?: (alignment: 'left' | 'right') => ReactNode
  /** Top-level only: mount this window of the derived rows. Omitted mounts every row. */
  renderWindow?: TimelineRenderWindow
  /** Receives the mounted window after each commit. */
  renderWindowState?: { current: TimelineRenderWindowState }
}

/**
 * A DOM window over the derived top-level items (rows, counted groups and Activities).
 * `key` names a source message by stable or viewport-anchor key; null is the position after
 * the last item and TIMELINE_WINDOW_START the first item, including a prompt snapshot. The
 * window mounts `before` items before the keyed item through `after` items after it, or
 * through the last item when `after` is omitted. A key that no loaded message carries mounts
 * every item.
 */
export const TIMELINE_WINDOW_START = ''

export type TimelineRenderWindow = { readonly key: string | null; readonly before: number; readonly after?: number }

export type TimelineRenderWindowState = {
  /** A collapsed item owns navigation to its hidden sources. */
  groupAnchor?: (key: string) => string | undefined
  /** Derived items above and below the mounted window. */
  hiddenBefore: number
  hiddenAfter: number
  mounted: number
  /** Stable key of the first source message owned by the first mounted item. */
  firstKey: string | null
}

export const EMPTY_TIMELINE_RENDER_WINDOW_STATE: Readonly<TimelineRenderWindowState> = { hiddenBefore: 0, hiddenAfter: 0, mounted: 0, firstKey: null }

const getUsageTotalTokens = (usage: NormalizedTokenUsage) => (
  usage.cachedTokens + usage.inputTokens + usage.outputTokens
)

/** What the badge's abbreviations stand for. */
const usageBadgeLegend = (withCalls: boolean, withDuration: boolean) => [
  ...(withCalls ? [t('timeline.usage.callsMeaning')] : []),
  t('timeline.usage.tokensMeaning'),
  ...(withDuration ? [t('timeline.usage.durationMeaning')] : []),
].join('\n')

const formatUsageTime = (timestamp: number): string => formatDateTime(new Date(timestamp), {
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

const formatUsageTimes = (timestamps: UsageAttribution['timestamps']): string => {
  const valid = [...new Set(timestamps.filter((timestamp): timestamp is number => typeof timestamp === 'number'))].sort((a, b) => a - b)
  const labels = valid.length > 1
    ? [`${formatUsageTime(valid[0])} – ${formatUsageTime(valid[valid.length - 1])}`]
    : valid.map(formatUsageTime)
  if (timestamps.includes(null)) labels.push(t('timeline.usage.unavailable'))
  if (timestamps.includes('invalid')) labels.push(t('timeline.usage.invalidTimestamp'))
  return labels.join(' • ') || t('timeline.usage.unavailable')
}

/** The form used to cite a message, or a range of messages (`123-130`), of a Session; every copy action uses it. */
const formatMessageReference = (sessionId: string, target: string) => `sessionId=${sessionId} msg#${target}`

const formatUsageMessageSeq = (seqs: UsageAttribution['messageSeqs']): { label: string; target: string } | null => {
  if (seqs.length === 0) return null
  let first = Infinity
  let last = 0
  for (const seq of seqs) {
    // An incomplete aggregate cannot be attributed to just the known messages.
    if (seq === null) return null
    first = Math.min(first, seq)
    last = Math.max(last, seq)
  }
  return first === last
    ? { label: String(first), target: String(first) }
    : { label: `${first} ~ ${last}`, target: `${first}-${last}` }
}

const formatDurationSummary = (samples: DurationSample[]): string => {
  const summary = summarizeDurationSamples(samples)
  const labels: string[] = []
  if (summary.totalMs !== null) labels.push(formatDetailedDuration(summary.totalMs))
  if (summary.unavailableCount > 0) labels.push(t('timeline.usage.unavailable'))
  if (summary.invalidCount > 0) labels.push(t('timeline.usage.invalidTiming'))
  return labels.join(' • ') || t('timeline.usage.unavailable')
}

/** Values in usage panels are text to select; the panel itself is not a control. */
const USAGE_VALUE_CLASS = 'cursor-text select-text'

const ModelUsageRow = ({ label, value, tone, selectable = false }: { label: string; value: number; tone: 'normal' | 'warning'; selectable?: boolean }) => {
  const colorClass = tone === 'warning'
    ? 'text-fw-warning dark:text-fw-warning'
    : 'text-fw-text-muted dark:text-fw-text-muted'

  return (
    <span className={`flex items-baseline justify-between gap-1 ${colorClass}`}>
      <span className="text-[10px] uppercase tracking-wide opacity-80">{label}</span>
      <span className={`text-[10px] font-semibold tabular-nums ${selectable ? USAGE_VALUE_CLASS : ''}`}>{formatCompactCount(value)}</span>
    </span>
  )
}

const ModelUsageTextRow = ({ label, value }: { label: string; value: string }) => (
  <span className="flex min-w-0 items-baseline justify-between gap-2 text-fw-text-muted">
    <span className="shrink-0 text-[10px] uppercase tracking-wide opacity-80">{label}</span>
    <span className={`min-w-0 break-all text-right text-[10px] font-semibold leading-snug tabular-nums ${USAGE_VALUE_CLASS}`}>{value}</span>
  </span>
)

const ModelUsageBadge = memo(function ModelUsageBadge({ usage, isMobile, callCount, attribution, sessionId, inline = false }: {
  usage: NormalizedTokenUsage
  isMobile: boolean
  callCount?: number
  attribution: UsageAttribution
  sessionId: string
  /**
   * In a thread card's 18px header line: no taller than the line, without the floating shadow. It
   * stacks above the next reply's toolbar (z-10), which sits on that card's top edge and may reach
   * up to a header-only card such as a collapsed group.
   */
  inline?: boolean
}) {
  useI18n()
  const [open, setOpen] = useState(false)
  const [focusOnOpen, setFocusOnOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const close = useCallback(() => setOpen(false), [])
  const messageSeq = formatUsageMessageSeq(attribution.messageSeqs)
  const reference = messageSeq ? formatMessageReference(sessionId, messageSeq.target) : null
  const apiDurationMs = summarizeDurationSamples(attribution.apiDurationsMs).totalMs
  const redaction = useMemo(() => summarizeTextRedaction(attribution.textRedaction), [attribution.textRedaction])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-usage-badge
        data-usage-badge-toggle
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? panelId : undefined}
        aria-label={open ? t('timeline.usage.hideDetails') : t('timeline.usage.showDetails')}
        {...tooltip({ name: t('timeline.usage.tokens'), detail: usageBadgeLegend(!!callCount, apiDurationMs !== null) })}
        className={`${isMobile ? 'gap-2' : 'gap-1.5'} ${inline ? 'relative z-[11] h-[18px] px-1.5 py-0' : 'px-2 py-1 shadow-sm backdrop-blur'} pointer-events-auto inline-flex min-w-0 cursor-pointer appearance-none flex-row items-center rounded-md border border-fw-border bg-fw-surface/85 font-mono leading-none hover:border-fw-border-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fw-focus-ring dark:border-fw-border dark:bg-fw-canvas/85`}
        onPointerDown={event => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          // A keyboard activation (no pointer detail) moves focus into the panel.
          setFocusOnOpen(event.detail === 0)
          setOpen(current => !current)
        }}
      >
        {callCount ? <ModelUsageRow label="×" value={callCount} tone="normal" /> : null}
        <ModelUsageRow label={t('timeline.usage.cachedShort')} value={usage.cachedTokens} tone="normal" />
        <ModelUsageRow label={t('timeline.usage.inputShort')} value={usage.inputTokens} tone={usage.inputTokens > 30000 ? 'warning' : 'normal'} />
        <ModelUsageRow label={t('timeline.usage.outputShort')} value={usage.outputTokens} tone={usage.outputTokens > 3000 ? 'warning' : 'normal'} />
        {apiDurationMs !== null ? (
          <span
            data-usage-timing-summary
            className="inline-flex items-center gap-2 border-l border-fw-border pl-2"
          >
            <span
              data-usage-timing-kind="api"
              className="inline-flex items-center gap-1 text-fw-text"
            >
              <Cloud aria-hidden="true" className="h-2.5 w-2.5 shrink-0" strokeWidth={1.8} />
              <span className="text-[10px] font-semibold tabular-nums">{formatCompactDuration(apiDurationMs)}</span>
            </span>
          </span>
        ) : null}
      </button>
      <TimelineUsagePopover open={open} triggerRef={triggerRef} onClose={close} prefer="above" id={panelId} label={t('timeline.usage.label')} focusOnOpen={focusOnOpen}
        attributes={{ 'data-usage-badge-details': '' }} className="flex flex-col items-stretch gap-1.5 px-2 py-1.5 text-left font-mono leading-none">
        {callCount ? <ModelUsageRow selectable label={t('timeline.usage.calls')} value={callCount} tone="normal" /> : null}
        <ModelUsageRow selectable label={t('timeline.usage.cached')} value={usage.cachedTokens} tone="normal" />
        <ModelUsageRow selectable label={t('timeline.usage.input')} value={usage.inputTokens} tone={usage.inputTokens > 30000 ? 'warning' : 'normal'} />
        <ModelUsageRow selectable label={t('timeline.usage.output')} value={usage.outputTokens} tone={usage.outputTokens > 3000 ? 'warning' : 'normal'} />
        {usage.cost !== undefined ? <ModelUsageTextRow label={t('timeline.usage.estimatedCost')} value={formatUsdCost(usage.cost)} /> : null}
        <ModelUsageTextRow label="API" value={formatDurationSummary(attribution.apiDurationsMs)} />
        {redaction ? textRedactionRows(redaction).map(([label, value]) => <ModelUsageTextRow key={label} label={label} value={value} />) : null}
        <ModelUsageTextRow label={t('timeline.usage.time')} value={formatUsageTimes(attribution.timestamps)} />
        <ModelUsageTextRow label={t('timeline.usage.model')} value={formatUsageModels(attribution.models)} />
        <div data-usage-seq-row className="flex min-w-0 items-center justify-between gap-2 text-fw-text-muted">
          <span className="shrink-0 text-[10px] uppercase tracking-wide opacity-80">{t('timeline.usage.seq')}</span>
          <span data-usage-seq-value className={`ml-auto min-w-0 break-all text-right text-[10px] font-semibold leading-snug tabular-nums ${USAGE_VALUE_CLASS}`}>{messageSeq?.label || t('timeline.usage.unavailable')}</span>
          {reference && <UsageReferenceCopyButton reference={reference} />}
        </div>
      </TimelineUsagePopover>
    </>
  )
})

const ModelUsageAnchor = memo(function ModelUsageAnchor({ usage, isMobile, callCount, attribution, sessionId }: {
  usage: NormalizedTokenUsage
  isMobile: boolean
  callCount?: number
  attribution: UsageAttribution
  sessionId: string
}) {
  // A right-aligned row under a response whose last element has no header line; the details
  // open over the timeline.
  return <div data-usage-badge-anchor className="pointer-events-none mb-2 mt-1 flex justify-end pr-1"><ModelUsageBadge usage={usage} isMobile={isMobile} callCount={callCount} attribution={attribution} sessionId={sessionId} /></div>
})

/**
 * Where a row's usage badge goes: the header line of a thread card (its first reasoning card, first
 * call card or last card), the first line of a reply, beside images without text, or a row under it.
 */
type UsageBadgePlacement = { kind: 'row' } | { kind: 'text'; partIndex: number } | { kind: 'images' } | { kind: 'tool' } | { kind: 'part'; partIndex: number; webSearch: boolean }

const communicationMarkdown = (text: string) => (
  <MessageMarkdownSurface><MarkdownContent citations={false} text={text} /></MessageMarkdownSurface>
)

const isUserAttachmentMetadataLine = (line: string): boolean => {
  const tag = parseFoxwarmMetadataLine(line)
  return tag?.tagName === 'foxwarm-image' || tag?.tagName === 'foxwarm-file' || tag?.tagName === 'foxwarm-audio'
}

const shouldRenderUserLine = (line: string, showUserMessageMetadata: boolean): boolean => (
  showUserMessageMetadata || !isLightweightSystemTextLine(line) || isUserAttachmentMetadataLine(line)
)

const renderUserPreLines = (text: string, showUserMessageMetadata: boolean, metadataLineHeight: string, renderLine: (line: string, lineIndex: number) => ReactNode, literalText = false): ReactNode => {
  const visibleLines = text.split('\n')
    .map((line, lineIndex) => ({ line, lineIndex }))
    .filter(({ line }) => literalText || shouldRenderUserLine(line, showUserMessageMetadata))
  return visibleLines.map(({ line, lineIndex }, visibleIndex) => (
    <span key={lineIndex} className="foxwarm-user-rendered-line">
      {renderLine(line, lineIndex)}
      {visibleIndex < visibleLines.length - 1 && (
        <span
          className="foxwarm-user-rendered-line-break"
          style={!literalText && isSystemLikeText(line)
            ? { fontSize: '70%', lineHeight: metadataLineHeight, opacity: 0.7 }
            : { fontSize: '100%', lineHeight: '1.5em', opacity: 1 }
          }
        >
          {'\n'}
        </span>
      )}
    </span>
  ))
}

const InlineMetaPart = memo(function InlineMetaPart({ systemText, isUser, showUserMessageMetadata = true }: { systemText: string; isUser: boolean; showUserMessageMetadata?: boolean }) {
  return (
    <pre
      className={`max-w-full whitespace-pre-wrap break-words font-sans ${isUser ? 'foxwarm-user-line-layout text-fw-user-text' : 'text-fw-text-muted'}`}
      style={{ lineHeight: isUser ? 0 : '1.3em' }}
    >
      {isUser
        ? renderUserPreLines(systemText, showUserMessageMetadata, '1.1em', (line) => {
            const isMetaLine = isSystemLikeText(line)
            return (
              <span
                className={isMetaLine ? 'foxwarm-lightweight-metadata-line' : undefined}
                style={isMetaLine
                  ? { fontSize: '70%', lineHeight: '1.1em', opacity: 0.7 }
                  : { fontSize: '100%', lineHeight: '1.5em', opacity: 1 }
                }
              >
                {renderSystemTextWithSessionLinks(line)}
              </span>
            )
          })
        : systemText.split('\n').map((line, lineIdx) => {
            const isMetaLine = isSystemLikeText(line)
            return (
              <span
                key={lineIdx}
                className={isMetaLine ? 'foxwarm-lightweight-metadata-line' : undefined}
                style={isMetaLine
                  ? { display: 'block', fontSize: '70%', lineHeight: '1.1em', opacity: 0.7 }
                  : { display: 'block', fontSize: '100%', lineHeight: '1.5em', opacity: 1 }
                }
              >
                {renderSystemTextWithSessionLinks(line)}
              </span>
            )
          })}
    </pre>
  )
})

type AttachmentCorrelation = {
  ref?: string
  kind: 'image' | 'file' | 'audio'
  name: string
  mimeType: string
  descriptorText: string
  imagePart?: Message['parts'][number]
  audioPart?: Message['parts'][number]
}

export function getPartDisplayText(part: Message['parts'][number]): string {
  return withoutDescriptorHints(part.text || (part.system ? formatStructuredSystemText(part.system) : ''))
}

function isWrappedDirectChannelText(system: string): boolean {
  const opening = parseFoxwarmMetadataLine(system)
  return opening?.tagName === 'foxwarm-message'
    && !opening.closing
    && opening.attrs.type === 'channel'
    && system.endsWith('\n</foxwarm-message>')
}

/** Only the trusted source envelope is metadata; never interpret another source inside its body. */
export function getConversationUserPartText(part: Message['parts'][number], literalUserText: boolean): {
  text: string
  literalText: boolean
  wrapper?: { opening: string; closing: string }
} {
  const source = part.text ? literalUserText ? undefined : part.text : part.system
  if (source && isWrappedDirectChannelText(source)) {
    const openingEnd = source.indexOf('\n')
    const closingStart = source.lastIndexOf('\n')
    return {
      text: withoutDescriptorHints(source.slice(openingEnd + 1, closingStart)),
      literalText: true,
      wrapper: { opening: source.slice(0, openingEnd), closing: source.slice(closingStart + 1) },
    }
  }
  return { text: getPartDisplayText(part), literalText: literalUserText && !!part.text }
}

function getStandaloneUserChannelWrapperBoundary(part: Message['parts'][number]): 'open' | 'close' | null {
  if (typeof part.system !== 'string' || part.system.includes('\n') || part.system.trim() !== part.system) return null
  const tag = parseFoxwarmMetadataLine(part.system)
  if (tag?.tagName !== 'foxwarm-message') return null
  if (tag.closing) return 'close'
  return tag.attrs.type === 'channel' ? 'open' : null
}

function getInlineUserWrapperBoundaries(parts: Message['parts']): { open: number; close: number } | null {
  const open = parts.findIndex(part => getStandaloneUserChannelWrapperBoundary(part) === 'open')
  if (open < 0) return null
  const closeOffset = parts.slice(open + 1).findIndex(part => getStandaloneUserChannelWrapperBoundary(part) === 'close')
  return closeOffset < 0 ? null : { open, close: open + closeOffset + 1 }
}

function UserWrapperBoundaryBreak({ afterMetadata }: { afterMetadata: boolean }) {
  return (
    <span
      data-user-wrapper-boundary={afterMetadata ? 'after-open' : 'before-close'}
      className="foxwarm-user-rendered-line-break"
      style={afterMetadata
        ? { whiteSpace: 'pre-wrap', fontSize: '70%', lineHeight: '1em', opacity: 0.7 }
        : { whiteSpace: 'pre-wrap', fontSize: '100%', lineHeight: '1.5em', opacity: 1 }
      }
    >
      {'\n'}
    </span>
  )
}

export function findAttachmentCorrelations(parts: Message['parts']): Map<string, AttachmentCorrelation> {
  const correlations = new Map<string, AttachmentCorrelation>()
  // A channel file has a server-authored descriptor but no composer FILE reference.
  // Only structured external envelopes qualify; pasted and escaped examples stay literal.
  const channelType = structuredChannelEnvelope(parts)?.channelType
  const channel = !!channelType && channelType !== 'webui'
  const activeRefs = new Set<string>()
  for (const part of parts) {
    for (const segment of parseUserTextSegments(getPartDisplayText(part))) {
      if (segment.kind !== 'text') continue
      for (const match of segment.text.matchAll(/<attachment-ref\s+ref="(attachment[1-9]\d*)"\s*\/>/g)) activeRefs.add(match[1])
    }
  }
  parts.forEach((part, partIndex) => {
    let attachmentOffset = 1
    for (const segment of parseUserTextSegments(getPartDisplayText(part))) {
      if (segment.kind !== 'text') continue
      for (const line of segment.text.split('\n')) {
        const descriptorText = line.trim()
        const parsed = parseFoxwarmMetadataLine(descriptorText)
        if (!parsed || parsed.closing || (parsed.tagName !== 'foxwarm-image' && parsed.tagName !== 'foxwarm-file' && parsed.tagName !== 'foxwarm-audio')) continue
        const generated = channel ? null : splitGeneratedAttachmentName(parsed.attrs.name || '')
        if (channel) {
          if (!parsed.attrs.path || !parsed.attrs.node) continue
        } else if (!generated || !activeRefs.has(generated.ref) || correlations.has(generated.ref)) continue
        const ref = generated?.ref
        const key = ref ?? `channel:${correlations.size}`
        const name = generated?.originalName ?? parsed.attrs.name
        if (parsed.tagName === 'foxwarm-audio') {
          const audioPart = parts[partIndex + attachmentOffset]?.audioRef ? parts[partIndex + attachmentOffset] : undefined
          if (audioPart) attachmentOffset++
          correlations.set(key, { ref, kind: 'audio', name, mimeType: parsed.attrs.mime || audioPart?.audioRef?.mimeType || '', descriptorText, ...(audioPart ? { audioPart } : {}) })
          continue
        }
        const imagePart = channel && parsed.tagName === 'foxwarm-file' ? undefined : parts[partIndex + attachmentOffset]
        if (imagePart && (imagePart.inlineData || imagePart.inlineDataRef || imagePart.inlineDataUnavailable)) attachmentOffset++
        correlations.set(key, {
          ref,
          kind: parsed.tagName === 'foxwarm-image' ? 'image' : 'file',
          name,
          mimeType: parsed.attrs.mime || imagePart?.inlineDataRef?.mimeType || imagePart?.inlineData?.mimeType || '',
          descriptorText,
          ...(imagePart && (imagePart.inlineData || imagePart.inlineDataRef || imagePart.inlineDataUnavailable) ? { imagePart } : {}),
        })
      }
    }
  })
  return correlations
}

export function stripGeneratedDescriptorLines(text: string, correlations: Map<string, AttachmentCorrelation>): string {
  const descriptors = new Map([...correlations.values()].map(item => [item.descriptorText, item]))
  return parseUserTextSegments(text).map(segment => segment.kind === 'quote' || segment.kind === 'reference' ? segment.raw : segment.kind === 'pasted-text'
    ? `${PASTED_TEXT_OPEN}${segment.text}${PASTED_TEXT_CLOSE}`
    : segment.text.split('\n').filter((line, index, lines) => {
      if (descriptors.has(line.trim())) return false
      // A channel caption and its descriptor are separated by one empty line.
      const next = line === '' && lines[index + 1] ? descriptors.get(lines[index + 1].trim()) : undefined
      return !next || !!next.ref
    }).join('\n')).join('')
}

function AttachmentHistoryGrid({ correlations, imageParts, audioParts, pending }: { correlations: Map<string, AttachmentCorrelation>; imageParts: Message['parts']; audioParts: Message['parts']; pending: false | 'queued' | 'sending' }) {
  useI18n()
  // Numbers follow the attachment order; audio attachments play in their own cards below.
  const files = [
    ...[...correlations].map(([key, item]) => ({ ...item, key })),
    ...imageParts.map((imagePart, index) => ({ key: `image-${index}`, ref: undefined, kind: 'image' as const, name: t('timeline.attachments.image', { number: index + 1 }), mimeType: '', imagePart })),
  ].map((file, index) => ({ ...file, number: index + 1 }))
  const tiles = files.filter(file => file.kind !== 'audio' || !file.audioPart)
  const audioNumbers = new Map(files.flatMap(file => file.kind === 'audio' && file.audioPart ? [[file.audioPart, file.number] as const] : []))
  const audio = [...audioNumbers.keys(), ...audioParts]
  if (!files.length && !audio.length) return null
  return <>
  {tiles.length > 0 && <div data-search-exclude role="list" aria-label={t('timeline.attachments.label')} className="foxwarm-history-attachment-grid" style={{gridTemplateColumns: `repeat(${Math.min(tiles.length, 3)}, minmax(0, 96px))`}}>
    {tiles.map(({key, ref, kind, name, mimeType, imagePart, number}) => <div key={key} role="listitem" data-attachment-ref={ref} className="foxwarm-history-attachment" title={`${name}${mimeType ? ` · ${mimeType}` : ''}`}>
      {kind === 'image' && imagePart
        ? <ImageItem part={imagePart} label={name} fill />
        : <span className="flex flex-col items-center gap-1 text-fw-text-muted">{kind === 'image' ? <ImageIcon size={24} aria-hidden="true" /> : <FileIcon size={24} aria-hidden="true" />}{kind === 'image' && pending !== 'sending' && <span className="text-[10px]">{pending ? t('timeline.attachments.queued') : t('common.unavailable')}</span>}</span>}
      <span className="composer-attachment-number" aria-hidden="true">{number}</span>
      <span className="composer-attachment-filename">{name}</span>
    </div>)}
  </div>}
  {audio.length > 0 && <div data-search-exclude className="foxwarm-history-audio">
    {audio.map((part, index) => {
      const correlation = [...correlations.values()].find(item => item.audioPart === part)
      return <div key={`${part.audioRef?.blobId || ''}-${index}`} data-attachment-ref={correlation?.ref}>
        <AudioCard part={part} number={correlation?.ref ? audioNumbers.get(part) : undefined} name={correlation?.name} />
      </div>
    })}
  </div>}
  </>
}

/** A user message's text. Messages from the system are cards of their own (`SystemLikeMessageCard`), which fold. */
const UserMessageText = memo(function UserMessageText({ part, notified, seq, showUserMessageMetadata, correlations, inlineFlow = false, conversationText, searchReveal = false, searchSurface, searchPartIndex, searchPastedIndex }: { part: Message['parts'][number]; notified?: string[]; seq?: number; showUserMessageMetadata: boolean; correlations: Map<string, AttachmentCorrelation>; inlineFlow?: boolean; conversationText?: ReturnType<typeof getConversationUserPartText>; searchReveal?: boolean; searchSurface?: SessionSearchMatch['surface']; searchPartIndex?: number; searchPastedIndex?: number }) {
  useI18n()
  const text = stripGeneratedDescriptorLines(conversationText?.text ?? getPartDisplayText(part), correlations)
  const literalText = conversationText?.literalText ?? false
  const wrapper = conversationText?.wrapper
  const segments = useMemo(() => {
    type Shown = UserTextSegment | { kind: 'attachment'; ref: string; name: string; number: number }
    const output: Shown[] = []
    for (const segment of parseUserTextSegments(text)) {
      if (segment.kind !== 'text') { output.push(segment); continue }
      let cursor = 0
      for (const match of segment.text.matchAll(/<attachment-ref\s+ref="(attachment[1-9]\d*)"\s*\/>/g)) {
        const index = match.index || 0
        if (index > cursor) output.push({ kind: 'text', text: segment.text.slice(cursor, index) })
        const attachment = correlations.get(match[1])
        if (attachment?.ref) output.push({ kind: 'attachment', ref: attachment.ref, name: attachment.name, number: [...correlations.keys()].indexOf(attachment.ref) + 1 })
        else output.push({ kind: 'text', text: match[0] })
        cursor = index + match[0].length
      }
      if (cursor < segment.text.length) output.push({ kind: 'text', text: segment.text.slice(cursor) })
    }
    // A quote is a block of its own, so the line break the user typed beside it is already there.
    return output.flatMap((segment, index): Shown[] => {
      if (segment.kind !== 'text') return [segment]
      let own = segment.text
      if (output[index - 1]?.kind === 'quote') own = own.replace(/^[^\S\n]*\n/, '')
      if (output[index + 1]?.kind === 'quote') own = own.replace(/\n[^\S\n]*$/, '')
      return own ? [{ ...segment, text: own }] : []
    })
  }, [correlations, text])
  const pastedOrdinalBySegment = useMemo(() => {
    let ordinal = 0
    return segments.map(segment => segment.kind === 'pasted-text' ? ordinal++ : -1)
  }, [segments])

  return (
    <div className={inlineFlow ? 'contents' : undefined}>
      {wrapper && showUserMessageMetadata && <div data-search-exclude><InlineMetaPart systemText={wrapper.opening} isUser /></div>}
      <div className={inlineFlow ? 'contents' : undefined}>
        <pre data-search-surface="user" data-search-part-index={searchPartIndex} className={`foxwarm-user-message-text foxwarm-user-line-layout max-w-full whitespace-pre-wrap break-words font-sans ${inlineFlow ? 'inline' : ''}`} style={{ lineHeight: 0 }}>
          {segments.map((segment, segmentIndex) => segment.kind === 'attachment'
            ? <button key={`attachment-${segmentIndex}`} type="button" className="foxwarm-inline-file-ref" data-search-exclude aria-label={t('timeline.attachments.reference', { number: segment.number, name: segment.name })} data-attachment-ref-marker={segment.ref}
                title={segment.name}
                onClick={event => {
                  const tile = event.currentTarget.closest('[data-search-row]')?.querySelector<HTMLElement>(`[data-attachment-ref="${segment.ref}"]`)
                  const player = tile?.querySelector<HTMLAudioElement>('audio')
                  const open = tile?.querySelector<HTMLElement>('button, a')
                  if (player) { player.scrollIntoView({block: 'nearest', inline: 'nearest'}); player.focus() }
                  else if (open) open.click()
                  else tile?.scrollIntoView({block: 'nearest', inline: 'nearest'})
                }}>{t('composer.attachment.chip', { number: segment.number })}</button>
            : segment.kind === 'quote'
            ? <MessageQuoteBlock key={`quote-${segmentIndex}`} reference={segment.reference} document={segment.document} text={segment.text} reveal={searchReveal} />
            : segment.kind === 'reference'
            ? <MessageReferenceChip key={`reference-${segmentIndex}`} reference={segment.reference} notified={segment.reference.kind === 'session' && !!segment.reference.notify && notified?.includes(segment.reference.session)} seq={seq} />
            : segment.kind === 'pasted-text'
            ? <PastedTextBlock key={`pasted-${segmentIndex}`} text={segment.text} searchPartIndex={searchPartIndex} searchPastedIndex={pastedOrdinalBySegment[segmentIndex]} searchReveal={searchReveal && searchSurface === 'pasted' && searchPastedIndex === pastedOrdinalBySegment[segmentIndex]} />
            : (
              <span key={`text-${segmentIndex}`}>
                {renderUserPreLines(segment.text, showUserMessageMetadata, '1em', (line) => {
                  const isPrefix = !literalText && isSystemLikeText(line)
                  return (
                    <span
                      className={isPrefix ? 'foxwarm-lightweight-metadata-line' : undefined}
                      data-search-exclude={isPrefix || undefined}
                      style={isPrefix
                        ? { fontSize: '70%', lineHeight: '1em', opacity: 0.7 }
                        : { fontSize: '100%', lineHeight: '1.5em', opacity: 1 }
                      }
                    >
                      {line}
                    </span>
                  )
                }, literalText)}
              </span>
            ))}
        </pre>
      </div>
      {wrapper && showUserMessageMetadata && <div data-search-exclude><InlineMetaPart systemText={wrapper.closing} isUser /></div>}
    </div>
  )
})

const SystemLikeMessageCard = memo(function SystemLikeMessageCard({ msg, messageKey, searchReveal = false }: { msg: Message; messageKey: string; searchReveal?: boolean }) {
  const { rich, locale } = useI18n()
  const [manualExpanded, setExpanded] = useState(useContext(ThreadCardsStartOpenContext))
  const expanded = manualExpanded || searchReveal
  const { ref: heightRef, prepare } = useThreadCardHeightTransition(expanded)
  const toggle = () => { prepare(); setExpanded(current => !current) }
  const headerFade = useThreadCardOverflowFade<HTMLSpanElement>('right', !expanded)
  const resultFade = useThreadCardOverflowFade<HTMLDivElement>('bottom', !expanded)
  const allLines = useMemo(() => msg.parts.flatMap((part) => {
    if (part.system) {
      return formatStructuredSystemText(part.system).split('\n')
    }
    if (part.text) {
      return part.text.split('\n')
    }
    return []
  }), [msg.parts])

  const isSyntheticSnapshot = msg.__meta?.synthetic === 'persistentMemorySnapshot'
  // The locale keeps the translated `From …:` prefix current.
  const messageKind = useMemo(() => getSystemMessagePreviewDescriptor(msg), [msg, locale])
  const renderedText = messageKind.bodyText ?? allLines.join('\n')
  const renderedLines = useMemo(() => renderedText.split(/\r\n|\r|\n/), [renderedText])
  const interAgentPreview = useMemo(() => (
    messageKind.kind === 'inter-agent' && messageKind.previewSessionId
      ? allLines.filter((line) => !isSystemLikeText(line)).join('\n').trim()
      : ''
  ), [allLines, messageKind.kind, messageKind.previewSessionId])
  const preview = useMemo(() => {
    const bodyLine = isSyntheticSnapshot
      ? renderedLines.find((line) => line.trim())
      : allLines.find((line) => line.trim() && !isSystemLikeText(line))
    const body = (isSyntheticSnapshot
      ? bodyLine?.trim()
      : messageKind.bodyText?.split(/\r\n|\r|\n/)[0]?.trim() || bodyLine?.trim())
      || renderedText.trim()
      || messageKind.kind
    return `${messageKind.previewPrefix}${body}`
  }, [allLines, isSyntheticSnapshot, messageKind.bodyText, messageKind.kind, messageKind.previewPrefix, renderedLines, renderedText])
  const compaction = msg.compaction
  const compactPreview = compaction && compactionSummary(compaction)
  // A completion can share its message with a searchable goal reminder.
  const marker = compaction && messageKind.completionMarker
  const bodyLines = marker ? renderedLines.filter(line => line.trim() !== marker.line) : renderedLines
  const completionEvent = messageKind.kind === 'event' && msg.parts.some(part => part.system?.includes('type="background-process-finished"'))
  const completionLine = completionEvent ? renderedLines.findIndex(line => line.trim() && !isSystemLikeText(line)) : -1
  const surfaceClass = 'bg-fw-system-surface/55 dark:bg-fw-system-surface/10 text-fw-system-text'
  const threadLineClass = 'text-fw-system-accent hover:text-fw-system-accent focus-visible:text-fw-system-accent'
  const headerClass = 'bg-fw-system-surface-strong/80 dark:bg-fw-system-surface-strong/20'
  const headerHoverClass = 'hover:text-fw-system-accent'

  return (
    <div className="w-full min-w-0">
      <div
        ref={heightRef}
        data-system-message-card
        data-system-message-kind={messageKind.kind}
        data-system-message-tone="system"
        className={`foxwarm-system-message-card relative group min-w-0 max-w-full pl-2 pr-2 text-xs ${surfaceClass} ${expanded || interAgentPreview ? 'pb-1' : ''} ${!expanded ? 'cursor-pointer [&_*]:cursor-pointer' : ''} my-0.5`}
        onClick={!expanded ? toggle : undefined}
      >
        <ThreadLineButton
          expanded={expanded}
          onToggle={toggle}
          label={expanded ? t('timeline.system.collapse', { kind: messageKind.kind }) : t('timeline.system.expand', { kind: messageKind.kind })}
          className={`foxwarm-system-message-thread-line ${threadLineClass}`}
        />
        <div
          className={`foxwarm-system-message-header -ml-2 -mr-2 ${THREAD_CARD_HEADER_ROW_CLASS} px-2 py-1 ${headerClass} ${expanded ? `mb-1 cursor-pointer ${headerHoverClass}` : ''}`}
          onClick={expanded ? (event) => { event.stopPropagation(); toggle() } : undefined}
        >
          <ToolTag name="system" iconName={`system-${messageKind.kind}`} label={compaction ? t('timeline.system.compactionCompleted') : messageKind.kind === 'llm error' ? t('timeline.system.llmError', { count: messageKind.lineCount || 1 }) : `${messageKind.kind}${messageKind.lineCount ? ` ×${messageKind.lineCount}` : ''}`} tone="system" className="foxwarm-system-message-tag" />
          {!expanded && (
            <span ref={headerFade.ref} {...headerFade.overflowFadeProps} className={`foxwarm-system-message-preview ${THREAD_CARD_HEADER_PREVIEW_CLASS}`} title={messageKind.kind === 'inter-agent' && messageKind.previewSessionId ? t('timeline.system.from', { session: messageKind.previewSessionId }) : compactPreview ?? preview}>
              {compactPreview ?? (messageKind.previewSessionId ? (
                <>{rich('timeline.system.from', { session: <span onClick={(event) => event.stopPropagation()}><SessionHashLink sessionId={messageKind.previewSessionId} /></span> })}{messageKind.kind !== 'inter-agent' ? ` ${preview.slice(messageKind.previewPrefix.length)}` : null}</>
              ) : completionEvent ? <>{messageKind.previewPrefix}{withLeadingExecLink(preview.slice(messageKind.previewPrefix.length), 'completion', rest => rest)}</> : preview)}
            </span>
          )}
        </div>
        {!expanded && interAgentPreview && (
          <div ref={resultFade.ref} {...resultFade.overflowFadeProps} className="foxwarm-system-message-result-preview mt-1 whitespace-pre-wrap break-all pr-2 text-fw-system-text" style={{ ...clampContentStyle(3), opacity: 0.92, ...resultFade.overflowFadeProps.style }}>
            {interAgentPreview}
          </div>
        )}
        {expanded && compaction && <CompactionDetails compaction={compaction} placement={marker} />}
        {expanded && bodyLines.length > 0 && (
          <pre data-search-surface="system" className="foxwarm-system-message-body max-w-full whitespace-pre-wrap break-words font-sans text-sm" style={{ lineHeight: '1.5em' }}>
            {isSyntheticSnapshot ? (
              <span style={{ opacity: 0.92 }}>{renderedText}</span>
            ) : bodyLines.map((line, lineIdx, lines) => {
              const isPrefix = isSystemLikeText(line)
              const nextIsPrefix = lineIdx < lines.length - 1 && isSystemLikeText(lines[lineIdx + 1])
              return (
                <span
                  key={`${messageKey}-${lineIdx}`}
                  data-search-exclude={isPrefix || undefined}
                  style={isPrefix
                    ? { display: 'block', fontSize: '70%', lineHeight: '1.1em', opacity: 0.7 }
                    : { opacity: 0.92 }
                  }
                >
                  {lineIdx === completionLine ? withLeadingExecLink(line, 'completion', renderSystemTextWithSessionLinks) : renderSystemTextWithSessionLinks(line)}{!isPrefix && !nextIsPrefix ? '\n' : null}
                </span>
              )
            })}
          </pre>
        )}
      </div>
      <ImageParts imageParts={msg.parts.filter(p => p.inlineData || p.inlineDataRef || p.inlineDataUnavailable)} keyPrefix={messageKey} />
    </div>
  )
})

const WebSearchCitationLinks = memo(function WebSearchCitationLinks({ annotations }: { annotations?: OpenAIResponsesAnnotation[] }) {
  useI18n()
  const citations = useMemo(() => uniqueWebSearchCitations(annotations), [annotations])

  if (citations.length === 0) return null
  return (
    <div className="my-2 flex min-w-0 max-w-full flex-col items-start gap-1 text-xs text-fw-text-muted" onClick={handleMarkdownLinkClick}>
      <span className="font-semibold">{t('timeline.sources')}</span>
      {citations.map((citation, index) => (
        <a
          key={citation.url}
          data-web-search-citation
          href={citation.url}
          target="_blank"
          rel="noopener noreferrer"
          title={citation.title}
          className="max-w-full whitespace-normal [overflow-wrap:anywhere] text-fw-accent underline hover:text-fw-accent dark:text-fw-accent dark:hover:text-fw-accent"
        >
          [{index + 1}] {citation.title}
        </a>
      ))}
    </div>
  )
})

/** `sessionId=<sessionId> msg#<seq>`, the form used to cite a message; only persisted messages have one. */
const getMessageReference = (sessionId: string, message: Message): string | null => {
  const seq = message.__meta?.seq
  if (!sessionId || message.__meta?.queuedPreview || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return null
  return formatMessageReference(sessionId, String(seq))
}

function MessageReferenceButton({ reference }: { reference: string }) {
  useI18n()
  const { copied, copy } = useCopiedFeedback('message reference')
  const label = copied ? t('common.copied') : t('timeline.message.copyReference')
  return (
    <IconToggleButton data-message-reference-copy aria-label={label} active={copied} title={label} onClick={(event) => {
      event.preventDefault()
      event.stopPropagation()
      void copy(reference)
    }}>
      {copied ? <Check size={12} /> : <Hash size={12} />}
    </IconToggleButton>
  )
}

/**
 * Room a streaming reply keeps at the end of its first line for the usage badge it gets when it
 * completes, `tokens` with the token count of reasoning that shows no text. `none` drops it.
 */
type UsageReserve = 'none' | 'badge' | 'tokens'

const AssistantTextCard = memo(function AssistantTextCard({ usageBadge, usageReserve, text, message, sessionId, annotations, onOpenCodeCommit, onOpenCodeFile, searchReveal = false, searchPartIndex, conversation = false, reasoningBadges }: { usageBadge?: ReactNode; usageReserve?: UsageReserve; reasoningBadges?: readonly ReasoningBadgeInfo[]; conversation?: boolean; text: string; message: Message; sessionId: string; annotations?: OpenAIResponsesAnnotation[]; onOpenCodeCommit?: OpenCodeCommitHandler; onOpenCodeFile?: OpenCodeFileHandler; searchReveal?: boolean; searchPartIndex?: number }) {
  useI18n()
  const mobileUi = useMobileChatViewport()
  const linkBase = useCodeLinkBase(message)
  const codeLinks = useCodeLinkMenu(onOpenCodeFile)
  const [viewMode, setViewMode] = useState<ViewMode>('rendered')
  const displayedViewMode = searchReveal ? 'rendered' : viewMode
  // Kept while the card stays mounted, so neither the badge nor its absence rewraps a reply that streamed.
  const reserveRef = useRef<UsageReserve>('none')
  if (usageReserve === 'none' || usageReserve === 'tokens' || usageReserve && reserveRef.current === 'none') reserveRef.current = usageReserve
  const reserve = reserveRef.current
  const [copied, setCopied] = useState(false)
  const copyResetTimeoutRef = useRef<number | null>(null)
  const [jsonSnapshot, setJsonSnapshot] = useState<string | null>(null)
  const reference = getMessageReference(sessionId, message)
  const renderedSegments = useMemo(() => {
    let cursor = 0
    return splitCommitMarkers(text).map(segment => {
      const raw = segment.kind === 'markdown' ? segment.text : segment.raw
      const sourceOffset = text.indexOf(raw, cursor)
      cursor = sourceOffset + raw.length
      return { ...segment, citations: { sourceText: text, sourceOffset, annotations } }
    })
  }, [text, annotations])

  useEffect(() => {
    return () => {
      if (copyResetTimeoutRef.current !== null) {
        window.clearTimeout(copyResetTimeoutRef.current)
      }
    }
  }, [])

  const handleCopy = useCallback(async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    try {
      await copyTextToClipboard(text)
      setCopied(true)
      if (copyResetTimeoutRef.current !== null) {
        window.clearTimeout(copyResetTimeoutRef.current)
      }
      copyResetTimeoutRef.current = window.setTimeout(() => {
        setCopied(false)
        copyResetTimeoutRef.current = null
      }, 1500)
    } catch (error) {
      console.error('Failed to copy raw text:', error)
    }
  }, [text])

  const actionButtons = (
    <div className={`foxwarm-assistant-action-buttons ${conversation ? 'order-last mt-1 self-start' : 'foxwarm-assistant-action-toolbar absolute right-2 top-0 z-10 -translate-y-1/2 rounded-md border border-fw-border bg-fw-surface p-px shadow-sm'} flex shrink-0 gap-0.5 opacity-0 transition-opacity`}>
      <IconToggleButton onClick={() => setViewMode('rendered')} active={displayedViewMode === 'rendered'} title={t('timeline.assistant.rendered')}>
        <Eye size={12} />
      </IconToggleButton>
      <IconToggleButton onClick={() => setViewMode('raw')} active={displayedViewMode === 'raw'} title={t('timeline.assistant.raw')}>
        <Code size={12} />
      </IconToggleButton>
      <IconToggleButton onClick={() => setJsonSnapshot(JSON.stringify(message, null, 2))} active={jsonSnapshot !== null} title="JSON">
        <FileJson size={14} />
      </IconToggleButton>
      <IconToggleButton onClick={handleCopy} active={copied} title={copied ? t('common.copied') : t('timeline.assistant.copyRaw')}>
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </IconToggleButton>
      {reference && <MessageReferenceButton reference={reference} />}
      {reference && <QuoteMessageButton seq={message.__meta!.seq!} surface=".foxwarm-assistant-message-card" />}
      <SentVersionButton targets={sentVersionTargets([{ meta: message.__meta }])} />
    </div>
  )

  return (
    <div className={`foxwarm-assistant-message-card ${conversation ? 'foxwarm-conversation-reply flex flex-col' : ''} min-w-0 max-w-full bg-fw-assistant-surface text-fw-assistant-text border border-fw-border px-2 py-2 rounded-lg cursor-text relative group`}>
      {!mobileUi && actionButtons}
      <div className="flow-root min-w-0 max-w-full">
        {usageBadge || reserve !== 'none' ? <div data-search-exclude data-reply-usage={reserve} className="foxwarm-reply-usage">
          {reasoningBadges?.length ? <ReasoningTokenBadge badges={reasoningBadges} /> : null}
          {usageBadge}
        </div> : reasoningBadges?.length ? <div data-search-exclude className={`foxwarm-reasoning-handoff-float float-right ml-2 ${conversation ? '' : 'mt-1'}`}>
          <ReasoningTokenBadge badges={reasoningBadges} />
        </div> : null}

        {displayedViewMode === 'rendered' ? (
          <MessageMarkdownSurface data-search-surface="model" data-search-part-index={searchPartIndex}>
            {renderedSegments.map((segment, index) => segment.kind === 'markdown' ? (
              <MarkdownContent
                key={`markdown-${index}`}
                text={segment.text}
                citations={segment.citations}
                artifactSessionId={sessionId}
                streaming={!!message.__meta?.streaming}
                linkBase={linkBase}
                onCodeLink={codeLinks.activate}
                references
              />
            ) : segment.kind === 'commit' ? (
              <div key={`commit-${index}-${segment.target.commitId}`} data-search-exclude className="contents"><CommitMarkerCard target={segment.target} onOpen={onOpenCodeCommit} /></div>
            ) : (
              <pre key={`invalid-commit-${index}`} className="my-2 whitespace-pre-wrap rounded border border-fw-warning-border bg-fw-warning-surface px-2 py-1.5 font-mono text-xs text-fw-warning dark:border-fw-warning-border dark:bg-fw-warning-surface-strong/30 dark:text-fw-warning" title={t('timeline.assistant.invalidCommit')}>
                {segment.raw}
              </pre>
            ))}
            <div data-search-exclude className="contents"><WebSearchCitationLinks annotations={annotations} /></div>
          </MessageMarkdownSurface>
        ) : (
          <pre className="foxwarm-assistant-message-raw max-w-full whitespace-pre-wrap break-words font-mono text-sm text-fw-text-strong">{text}</pre>
        )}
      </div>
      {jsonSnapshot !== null && <FileViewerDialog title="JSON" content={{ kind: 'text', text: jsonSnapshot, language: 'json' }} onClose={() => setJsonSnapshot(null)} />}
      {codeLinks.element}
    </div>
  )
})

type ExpandedTools = ReadonlyMap<string, ReadonlySet<string>>
type ToolToggleHandler = (messageKey: string, toolKey: string, expanded: boolean, groupKey?: string) => void
const EMPTY_TOOL_KEYS: ReadonlySet<string> = new Set()

interface MessageRowProps {
  expandedTools: ExpandedTools
  onToolToggle: ToolToggleHandler
  row: TimelineRowView
  hideMetrics: boolean
  /** This timeline shows usage badges, so a streaming reply keeps room for its own. */
  showUsageBadge: boolean
  isMobile: boolean
  showUserMessageMetadata: boolean
  showWebUiAuthor: boolean
  sessionId: string
  nestedDepth: number
  onOpenCodeFile?: OpenCodeFileHandler
  onOpenCodeCommit?: OpenCodeCommitHandler
  renderNestedMessages: (messages: Message[], keyPrefix: string, nestedDepth: number, timelineView?: TimelineView, searchTarget?: SessionSearchMatch | null) => ReactNode
  conversationDetails?: boolean
  neutralToolSuccess?: boolean
  groupFirst?: boolean
  surface?: 'all' | 'ordinary' | 'grouped'
  searchTarget?: SessionSearchMatch | null
  /** The Session is working, so the open Activity's calls without a result are still running. */
  activityLive?: boolean
}

const MessageRow = memo(function MessageRow({
  row,
  isMobile,
  hideMetrics,
  showUsageBadge,
  showUserMessageMetadata,
  showWebUiAuthor,
  sessionId,
  nestedDepth,
  onOpenCodeFile,
  onOpenCodeCommit,
  renderNestedMessages,
  conversationDetails = false,
  neutralToolSuccess = false,
  groupFirst = false,
  surface = 'all',
  searchTarget,
  expandedTools,
  onToolToggle,
}: MessageRowProps) {
  const { locale } = useI18n()
  const {
    key: messageKey,
    msg,
    pairedToolResponse,
    runningTool,
    toolBatch,
    collapsedGroup,
    hideFoldedThinking,
    suppressWebSearchCards,
    usageBadge: ownUsageBadge,
    systemLikeMessage,
    interleavedToolGroup,
    marginClass,
    widthClass,
    anchorKey,
    scrollbarAnchorKey,
  } = row
  const llmError = useMemo(() => getLlmErrorMessageDetails(msg), [msg])
  const runtimeSwitch = useMemo(() => getRuntimeSwitchInfo(msg), [msg])
  const sessionNotice = useMemo(() => getSessionNotice(msg), [msg, locale])
  const sentVersionAvailable = useSentVersionAvailable()
  const toolDisclosure = {
    hideCollapsedContent: conversationDetails,
    neutralSuccess: conversationDetails || neutralToolSuccess,
    expandedToolKeys: expandedTools.get(messageKey) || EMPTY_TOOL_KEYS,
    reasoningBadges: hideMetrics ? [] : msg.parts.filter(part => part.functionCall).map(part => {
      const info = row.reasoningPresentation[msg.parts.indexOf(part)]
      return info?.target === 'tool' ? info.badges : undefined
    }),
    onToolToggle: useCallback((toolKey: string, expanded: boolean) => {
      onToolToggle(messageKey, toolKey, expanded, row.group?.key)
    }, [messageKey, onToolToggle, row.group?.key]),
  }
  const rowSearchTarget = searchTarget?.rowKey === messageKey ? searchTarget : null
  // On desktop a segmented request's badge can move to an earlier segment's reasoning (timelineRows).
  const usageBadge = isMobile ? ownUsageBadge : row.usageBadgeOnEarlierSegment ? null : ownUsageBadge ?? row.requestUsageBadge ?? null
  const inlineUsageBadge = useMemo(() => usageBadge && !isMobile
    ? <ModelUsageBadge inline usage={usageBadge.usage} isMobile={false} callCount={usageBadge.callCount} attribution={usageBadge.attribution} sessionId={sessionId} />
    : null, [usageBadge, isMobile, sessionId])
  const reasoningRuns = useMemo(() => getReasoningRuns(msg.parts), [msg.parts])
  const reasoningTokens = msg.__meta?.usage?.reasoningTokens
  const visibleModelParts = useMemo(() => {
    const visible: Array<{ part: Message['parts'][number]; webSearchAction: WebSearchAction | null; partIndex: number; reasoningRun?: ReasoningRunPart[] }> = []
    const runsByStart = new Map(reasoningRuns.map(run => [run[0].partIndex, run]))
    for (const [partIndex, part] of msg.parts.entries()) {
      if (row.conversationPartIndex !== undefined) {
        if (!row.conversationImageOnly && partIndex === row.conversationPartIndex && part.text && !part.toolUseId && !part.functionResponse) visible.push({ part, webSearchAction: null, partIndex })
        continue
      }
      const reasoningRun = runsByStart.get(partIndex)
      if (reasoningRun) visible.push({ part, webSearchAction: null, partIndex, reasoningRun })
      // Mixed-field parts retain their ordinary output alongside their reasoning.
      if (part.text || part.system) visible.push({ part, webSearchAction: null, partIndex })
      const webSearchAction = msg.role === 'model'
        ? getPartWebSearchAction(part, msg.parts)
        : null
      if (webSearchAction) visible.push({ part, webSearchAction, partIndex })
    }
    return visible
  }, [msg.parts, msg.role, reasoningRuns, row.conversationPartIndex, row.conversationImageOnly])
  const attachmentCorrelations = useMemo(() => findAttachmentCorrelations(msg.parts), [msg.parts])
  const associatedImageParts = useMemo(() => new Set([...attachmentCorrelations.values()].flatMap(item => item.imagePart ? [item.imagePart] : item.audioPart ? [item.audioPart] : [])), [attachmentCorrelations])
  // Audio a channel or older ingress attached without a generated attachment name.
  const userAudioParts = useMemo(() => msg.role === 'user' ? msg.parts.filter(part => part.audioRef && !associatedImageParts.has(part)) : [], [associatedImageParts, msg.parts, msg.role])
  const textLikeParts = useMemo(() => visibleModelParts.filter(item => !item.reasoningRun).map(item => item.part), [visibleModelParts])
  const hasInlineAttachmentFlow = msg.role === 'user' && [...attachmentCorrelations.values()].some(item => item.ref)
  const inlineUserWrapperBoundaries = useMemo(
    () => hasInlineAttachmentFlow ? getInlineUserWrapperBoundaries(textLikeParts) : null,
    [hasInlineAttachmentFlow, textLikeParts],
  )
  const imageParts = useMemo(() => msg.parts.filter((p, index) => (
    p.inlineData || p.inlineDataRef || p.inlineDataUnavailable
  ) && !associatedImageParts.has(p) && (row.conversationPartIndex === undefined || (index === row.conversationPartIndex && !p.toolUseId && !p.functionResponse))), [associatedImageParts, msg.parts, row.conversationPartIndex])
  const hasVisibleTextContent = useMemo(() => msg.parts.some(p => (p.text && p.text.trim()) || (p.system && String(p.system).trim())), [msg.parts])
  const contextBlock = useMemo(() => msg.role === 'model' ? getContextBlockMetaFromMessage(msg) : null, [msg])
  const firstTextPartIndex = useMemo(() => msg.parts.findIndex(p => typeof p.text === 'string' && p.text.trim()), [msg.parts])
  const firstGroupContentPartIndex = useMemo(() => getGroupContentPartIndex(msg), [msg])
  // A row may contain both ordinary model content and a call in one persisted message.
  // Grouping the row does not make its text/images (or thinking owned by the previous
  // group) content of this group's card. The existing row flags still own visibility.
  const belongsToOrdinarySurface = (item: typeof visibleModelParts[number]) => {
    if (msg.role !== 'model') return false // Tool/result and event rows remain group content.
    if (llmError) return false
    if (item.webSearchAction) return hasVisibleTextContent // Preserve the text-bearing hosted-search exception.
    if (item.reasoningRun) return firstGroupContentPartIndex !== -1 && item.partIndex < firstGroupContentPartIndex
    return true
  }
  const ordinaryParts = surface === 'all' ? visibleModelParts : visibleModelParts.filter(belongsToOrdinarySurface)
  const groupedParts = surface === 'all' ? visibleModelParts : visibleModelParts.filter(item => !belongsToOrdinarySurface(item))
  const displayedParts = surface === 'ordinary' ? ordinaryParts : groupedParts
  const hasUserBody = textLikeParts.some(part => {
    const text = stripGeneratedDescriptorLines(getPartDisplayText(part), attachmentCorrelations)
    return parseUserTextSegments(text).some(segment => segment.kind !== 'text' || segment.text
      .replace(/<attachment-ref\s+ref="(attachment[1-9]\d*)"\s*\/>/g, (tag, ref: string) => attachmentCorrelations.has(ref) ? 'FILE' : tag)
      .split('\n').some(line => !!line.trim() && (row.literalUserText && !!part.text || showUserMessageMetadata || !parseFoxwarmMetadataLine(line.trim()))))
  })
  const scoped = useContext(ScopedWebUiContext)
  const userSource = useMemo(() => {
    if (msg.role !== 'user') return null
    const source = getUserMessageSource(msg, scoped && showWebUiAuthor)
    return source && (source.kind === 'channel' || showWebUiAuthor) ? formatUserMessageSource(source) : null
  }, [msg, locale, scoped, showWebUiAuthor])
  const mine = isOwnMessage(msg)
  const copiedFrom = useMemo(() => notifiedFrom(msg), [msg])
  const copySource = copiedFrom && !mine ? getUserMessageSource(msg, scoped) : null
  const copyAuthor = copySource ? formatUserMessageSource(copySource)?.text : undefined
  const otherAuthor = !!userSource && showWebUiAuthor && !mine
  const hasUserAttachments = attachmentCorrelations.size > 0 || imageParts.length > 0 || userAudioParts.length > 0
  const ordinaryContent = msg.role === 'model' && (ordinaryParts.length > 0 || imageParts.length > 0)
  if (surface === 'ordinary' && (!ordinaryContent || sessionNotice)) return null
  if (surface === 'grouped' && msg.role === 'model' && groupedParts.length === 0 && !msg.parts.some(part => part.functionCall || part.functionResponse)) return null
  const suppressAnchor = groupFirst || (surface === 'grouped' && ordinaryContent)
  // The reasoning run's own fold rule, shared by rendering and badge placement.
  const reasoningFolded = (partIndex: number) => row.reasoningPresentation[partIndex]?.hidden
    || (firstGroupContentPartIndex !== -1 && partIndex < firstGroupContentPartIndex ? hideFoldedThinking : collapsedGroup)
  const showsImages = (surface !== 'grouped' || msg.role !== 'model') && imageParts.length > 0
  const showsToolCalls = row.conversationPartIndex === undefined && surface !== 'ordinary' && !collapsedGroup && msg.parts.some(part => part.functionCall)
  // On desktop a request's usage opens its response: the first reasoning card that is shown, else the
  // first call card. A collapsed group keeps its aggregate on the group header (TimelineGroup).
  const firstReasoning = usageBadge && !isMobile && !collapsedGroup
    ? visibleModelParts.find(item => item.reasoningRun && !reasoningFolded(item.partIndex))
    : undefined
  const firstReply = displayedParts.find(item => item.part.text?.trim() && !item.webSearchAction && !item.reasoningRun && !item.part.system
    && !(contextBlock && item.partIndex === firstTextPartIndex))
  const badgePlacement: UsageBadgePlacement | null = !usageBadge ? null
    : firstReasoning ? (surface === 'all' || belongsToOrdinarySurface(firstReasoning) === (surface === 'ordinary') ? { kind: 'part', partIndex: firstReasoning.partIndex, webSearch: false } : null)
    : surface === 'ordinary' ? null
    : isMobile ? { kind: 'row' }
      : showsToolCalls ? { kind: 'tool' }
          : (() => {
            const last = displayedParts.filter(item => item.webSearchAction ? !(suppressWebSearchCards && !hasVisibleTextContent) : !item.reasoningRun || !reasoningFolded(item.partIndex)).at(-1)
            const card = last && (last.webSearchAction || last.reasoningRun || contextBlock && last.partIndex === firstTextPartIndex && last.part.text)
            if (last && card && !showsImages) return { kind: 'part', partIndex: last.partIndex, webSearch: !!last.webSearchAction }
            return firstReply ? { kind: 'text', partIndex: firstReply.partIndex } : showsImages ? { kind: 'images' } : { kind: 'row' }
          })()
  const usageReserve: UsageReserve | undefined = isMobile || !showUsageBadge ? 'none'
    : !msg.__meta?.streaming || msg.parts.some(part => part.functionCall || part.thinking?.trim()) ? undefined
      : reasoningRuns.length ? 'tokens' : 'badge'
  const headerBadge = (partIndex: number, webSearch: boolean) => badgePlacement?.kind === 'part' && badgePlacement.partIndex === partIndex && badgePlacement.webSearch === webSearch ? inlineUsageBadge : undefined
  // A user bubble's actions sit beside it, like the assistant card's hover actions (none on phones).
  const userReference = msg.role === 'user' && !hideMetrics ? getMessageReference(sessionId, msg) : null
  const userSentVersion = sentVersionAvailable && !msg.__meta?.queuedPreview

  const userAttachments = msg.role === 'user' ? <AttachmentHistoryGrid correlations={attachmentCorrelations} imageParts={imageParts} audioParts={userAudioParts} pending={msg.__meta?.queuedPreview ? 'queued' : msg.__meta?.optimistic ? 'sending' : false} /> : null
  const userBody = msg.role === 'user' ? textLikeParts.map((part, partIdx) => {
    const context = qqGroupContextText(msg.parts, part.text)
    const key = `user-part-${partIdx}`
    if (context !== null) return (
      <blockquote key={key} data-search-surface="user" data-search-part-index={msg.parts.indexOf(part)} className="mb-1 whitespace-pre-wrap break-words border-l-2 border-current pl-2 text-sm opacity-75">{context}</blockquote>
    )
    if (part.system && isQuestionAnswerMarker(part.system)) return null
    if (isStructuredQuestionAnswer(msg.__meta?.questionAnswer) && (!part.system || isWrappedDirectChannelText(part.system))) {
      return <QuestionAnswerBubble key={key} answer={msg.__meta!.questionAnswer} />
    }
    return (
      <div key={key} className={hasInlineAttachmentFlow ? 'contents' : undefined}>
        {showUserMessageMetadata && inlineUserWrapperBoundaries?.close === partIdx && <UserWrapperBoundaryBreak afterMetadata={false} />}
        {part.system
          && !hasInlineAttachmentFlow
          && !isWrappedDirectChannelText(part.system)
          ? <InlineMetaPart systemText={getPartDisplayText({ system: part.system })} isUser={true} showUserMessageMetadata={showUserMessageMetadata} />
          : <UserMessageText part={part} notified={msg.__meta?.notifiedSessions as string[] | undefined} seq={msg.__meta?.temporary || msg.__meta?.queuedPreview ? undefined : msg.__meta?.seq} conversationText={row.literalUserText === undefined ? undefined : getConversationUserPartText(part, row.literalUserText)} showUserMessageMetadata={showUserMessageMetadata} correlations={attachmentCorrelations} inlineFlow={hasInlineAttachmentFlow} searchPartIndex={msg.parts.indexOf(part)} searchSurface={rowSearchTarget?.surface} searchPastedIndex={rowSearchTarget?.pastedIndex} searchReveal={(rowSearchTarget?.surface === 'user' || rowSearchTarget?.surface === 'pasted') && rowSearchTarget.partIndex === msg.parts.indexOf(part)} />}
        {showUserMessageMetadata && inlineUserWrapperBoundaries?.open === partIdx && <UserWrapperBoundaryBreak afterMetadata />}
      </div>
    )
  }) : null

  return (
    <div
      data-search-row={messageKey}
      data-detail-seq={msg.__meta?.seq}
      data-queued-preview={msg.__meta?.queuedPreview ? 'true' : undefined}
      data-quote-source={quoteSource(msg)}
      data-chat-history-start-key={nestedDepth === 0 ? getMessageViewportAnchorKey(msg) || undefined : undefined}
      className={`flex w-full min-w-0 max-w-full ${systemLikeMessage || otherAuthor || copiedFrom ? 'justify-start' : (msg.role === 'user' ? 'justify-end' : 'justify-start')} ${groupFirst ? '' : marginClass}`}
      data-chat-message-anchor-key={suppressAnchor ? undefined : anchorKey}
      data-context-scrollbar-anchor-key={suppressAnchor ? undefined : scrollbarAnchorKey}
      // Conversation shows this row's reasoning badge only while the Activity right before it is open (index.css).
      data-conversation-body={row.conversationPartIndex !== undefined ? '' : undefined}
    >
      <div
        className={`min-w-0 ${surface !== 'all' ? 'w-full' : widthClass} ${
          !systemLikeMessage && msg.role === 'user' && !copiedFrom
            ? otherAuthor ? 'flex flex-col items-start' : 'flex flex-col items-end'
            : ''
        }`}
      >
        {runtimeSwitch ? <RuntimeSwitchLine info={runtimeSwitch} /> : row.question ? <AskUserToolCard call={row.question} response={msg.conversation?.questionResult
          ? { name: row.question.name, response: msg.conversation.questionResult }
          : pairedToolResponse?.parts.find(part => part.functionResponse?.tool_use_id === row.question!.id)?.functionResponse} /> : row.communication ? <><SessionMessageCard communication={row.communication} searchReveal={rowSearchTarget?.surface === 'communication'} renderPreview={communicationMarkdown}>{communicationMarkdown(row.communication.message)}</SessionMessageCard><MessageDeliveryNote sentToModel={!!msg.__meta?.sentToModel} delivery={msg.__meta?.delivery} queued={!!msg.__meta?.queuedPreview} scriptRunId={msg.__meta?.scriptRunId} align="start" /></> : sessionNotice ? <SystemEventCard notice={sessionNotice} reveal={!!rowSearchTarget} /> : systemLikeMessage ? (
          <><SystemLikeMessageCard msg={msg} messageKey={messageKey} searchReveal={rowSearchTarget?.surface === 'system'} /><MessageDeliveryNote sentToModel={!!msg.__meta?.sentToModel} delivery={msg.__meta?.delivery} queued={!!msg.__meta?.queuedPreview} scriptRunId={msg.__meta?.scriptRunId} align="start" /></>
        ) : msg.role === 'user' ? (
          <>
          {!copiedFrom && userSource && (hasUserBody || hasUserAttachments) && <div data-user-message-source data-search-exclude title={userSource.title} className="mb-1 flex max-w-full items-center justify-end gap-1.5 text-right text-fw-small leading-4 text-fw-text-muted">
            {userSource.avatarUrl && <img src={userSource.avatarUrl} alt="" referrerPolicy="no-referrer" className="h-4 w-4 shrink-0 rounded-full object-cover" onError={event => { event.currentTarget.hidden = true }} />}
            <span className="min-w-0 [overflow-wrap:anywhere]">{userSource.text}</span>
          </div>}
          {!copiedFrom && userAttachments}
          {msg.__meta?.questionAnswer?.viaMessage && <div data-question-answered-by-message className="mb-1 text-right text-xs text-fw-text-muted">{t('timeline.answeredQuestion')}</div>}
          {copiedFrom ? <SessionMessageCard communication={{ key: 'mention', direction: 'received', origin: 'mention', peerSessionId: copiedFrom.sessionId, peerSeq: copiedFrom.seq, message: '' }}
            author={copyAuthor} attachments={userAttachments} searchReveal={!!rowSearchTarget}><div className="foxwarm-message-copy">{userBody}</div></SessionMessageCard>
          : hasUserBody && <div data-queued={msg.__meta?.queuedPreview ? 'true' : undefined} className={`${row.literalUserText !== undefined ? 'foxwarm-conversation-user' : ''} foxwarm-user-message-bubble relative min-w-0 max-w-full rounded-lg px-3 py-2 ${otherAuthor ? 'border border-fw-border bg-fw-surface text-fw-text-strong' : 'bg-fw-user-surface text-fw-user-text'}`} data-other-author={otherAuthor || undefined}>
            {userReference || userSentVersion ? <div data-search-exclude className={`foxwarm-user-action-buttons absolute bottom-0 ${otherAuthor ? 'left-full ml-1.5' : 'right-full mr-1.5'} flex gap-0.5 opacity-0 transition-opacity`}>
              {userReference && <MessageReferenceButton reference={userReference} />}
              {userReference && <QuoteMessageButton seq={msg.__meta!.seq!} surface=".foxwarm-user-message-bubble" />}
              {userSentVersion && <SentVersionButton targets={sentVersionTargets([{ meta: msg.__meta }])} />}
            </div> : null}
            {userBody}
          </div>}
          {hasUserBody && <MessageDeliveryNote sentToModel={!!msg.__meta?.sentToModel} delivery={msg.__meta?.delivery} queued={!!msg.__meta?.queuedPreview} scriptRunId={msg.__meta?.scriptRunId} clientMessageId={msg.__meta?.queueType === 'user' ? msg.__meta?.clientMessageId : undefined} />}
          </>
        ) : (
          <div className="flex min-w-0 max-w-full flex-col">
            {displayedParts.map(({ part, webSearchAction, partIndex, reasoningRun }, partIdx) => {
              if (webSearchAction) {
                if (suppressWebSearchCards && !hasVisibleTextContent) {
                  return null
                }
                return <WebSearchCard key={`web-search-${partIdx}`} action={webSearchAction} headerEnd={headerBadge(partIndex, true)} />
              }
              if (reasoningRun) {
                // Ordinary output separates prior-group reasoning from this row's group.
                if (reasoningFolded(partIndex)) return null
                const tokens = partIndex === reasoningRuns[0]?.[0].partIndex
                  && typeof reasoningTokens === 'number' && Number.isFinite(reasoningTokens) && reasoningTokens >= 0
                    ? reasoningTokens : undefined
                return <ReasoningCard key={`thinking-${partIndex}`} thinking={reasoningRun.map(item => item.thinking).join('\n')} parts={reasoningRun} reasoningTokens={hideMetrics ? undefined : tokens} tone="message" headerEnd={headerBadge(partIndex, false)} searchReveal={rowSearchTarget?.surface === 'reasoning' && reasoningRun.some(item => item.partIndex === rowSearchTarget.partIndex)} />
              }
              const imageFailure = getImageGenerationNotice(part)
              if (imageFailure) {
                return <SystemEventCard key={`image-failure-${partIndex}`} notice={imageFailure} searchSurface="model" searchPartIndex={partIndex} reveal={rowSearchTarget?.surface === 'model' && rowSearchTarget.partIndex === partIndex} />
              }
              if (part.system) {
                return <InlineMetaPart key={`model-system-${partIdx}`} systemText={formatStructuredSystemText(part.system)} isUser={false} />
              }
              // Compare source part indices: `partIndex` indexes `msg.parts` like the folded-thinking
              // check above, while `partIdx` skips parts that are not rendered as model content.
              if (contextBlock && partIndex === firstTextPartIndex && part.text) {
                return <ContextBlockCard key={`ctx-block-${contextBlock.id}`} sessionId={sessionId} messageKey={messageKey} block={contextBlock} text={part.text} nestedDepth={nestedDepth} renderNestedMessages={renderNestedMessages} searchPartIndex={partIndex} searchReveal={rowSearchTarget?.surface === 'ctx' && rowSearchTarget.partIndex === partIndex} headerEnd={headerBadge(partIndex, false)} />
              }
              return <AssistantTextCard usageBadge={badgePlacement?.kind === 'text' && badgePlacement.partIndex === partIndex ? inlineUsageBadge : undefined} usageReserve={conversationDetails || row.conversationPartIndex !== undefined ? 'none' : firstReply?.partIndex === partIndex ? usageReserve : undefined} sessionId={sessionId} reasoningBadges={!hideMetrics && row.reasoningPresentation[partIndex]?.target === 'text' ? row.reasoningPresentation[partIndex]?.badges : undefined} conversation={conversationDetails || row.conversationPartIndex !== undefined} key={`assistant-text-${partIdx}`} text={part.text || ''} message={msg} annotations={getPartWebSearchAnnotations(part)} onOpenCodeCommit={onOpenCodeCommit} onOpenCodeFile={onOpenCodeFile} searchPartIndex={partIndex} searchReveal={rowSearchTarget?.surface === 'model' && rowSearchTarget.partIndex === partIndex} />
            })}
            {(surface !== 'grouped' || msg.role !== 'model') && (badgePlacement?.kind === 'images'
              ? <div className="flex items-start gap-3 pr-2">
                  <div className="min-w-0 flex-1"><ImageParts imageParts={imageParts} keyPrefix={`message-${messageKey}`} /></div>
                  <div data-image-usage className="mt-2 flex shrink-0">{inlineUsageBadge}</div>
                </div>
              : <ImageParts imageParts={imageParts} keyPrefix={`message-${messageKey}`} />)}
            {row.conversationPartIndex === undefined && surface !== 'ordinary' && !collapsedGroup && (interleavedToolGroup && pairedToolResponse ? <InterleavedToolGroup {...toolDisclosure} usageBadge={badgePlacement?.kind === 'tool' ? inlineUsageBadge : undefined} runningTool={runningTool} msg={msg} nextMsg={pairedToolResponse} messageKeyPrefix={messageKey} onOpenCodeFile={onOpenCodeFile} searchTarget={rowSearchTarget} /> : <ToolCallsBlock {...toolDisclosure} usageBadge={badgePlacement?.kind === 'tool' ? inlineUsageBadge : undefined} runningTool={runningTool} toolBatch={toolBatch} msg={msg} onOpenCodeFile={onOpenCodeFile} searchTarget={rowSearchTarget} />)}
            {row.conversationPartIndex === undefined && surface !== 'ordinary' && !collapsedGroup && (interleavedToolGroup ? null : <ToolResponsesBlock {...toolDisclosure} msg={msg} searchTarget={rowSearchTarget} />)}
            {badgePlacement?.kind === 'row' && usageBadge && <ModelUsageAnchor usage={usageBadge.usage} isMobile={isMobile} callCount={usageBadge.callCount} attribution={usageBadge.attribution} sessionId={sessionId} />}
          </div>
        )}
      </div>
    </div>
  )
}, (prev, next) => (
  prev.row === next.row &&
  prev.expandedTools.get(prev.row.key) === next.expandedTools.get(next.row.key) &&
  prev.onToolToggle === next.onToolToggle &&
  prev.isMobile === next.isMobile &&
  (prev.row.msg.role !== 'user' || prev.row.systemLikeMessage || (prev.showUserMessageMetadata === next.showUserMessageMetadata && prev.showWebUiAuthor === next.showWebUiAuthor)) &&
  prev.conversationDetails === next.conversationDetails &&
  prev.neutralToolSuccess === next.neutralToolSuccess &&
  prev.groupFirst === next.groupFirst &&
  prev.surface === next.surface &&
  (prev.searchTarget?.rowKey === prev.row.key ? prev.searchTarget.id : null) === (next.searchTarget?.rowKey === next.row.key ? next.searchTarget.id : null) &&
  prev.sessionId === next.sessionId &&
  prev.nestedDepth === next.nestedDepth &&
  prev.hideMetrics === next.hideMetrics &&
  prev.showUsageBadge === next.showUsageBadge &&
  prev.onOpenCodeFile === next.onOpenCodeFile &&
  prev.onOpenCodeCommit === next.onOpenCodeCommit &&
  (!getContextBlockMetaFromMessage(prev.row.msg) || prev.renderNestedMessages === next.renderNestedMessages)
))

type TimelineGroupRows = { key: string; group: TimelineGroupView | null; rows: TimelineRowView[] }

interface TimelineGroupProps {
  group: TimelineGroupView
  rows: TimelineRowView[]
  rowProps: Omit<MessageRowProps, 'row'>
  onToggle: (key: string, expanded: boolean) => void
}

const TimelineGroup = memo(function TimelineGroup({ group, rows, rowProps, onToggle }: TimelineGroupProps) {
  const expanded = group.keepExpanded || !rows[0].collapsedGroup
  // Opens for a call inside it that a timeline step jumps to; the user can fold it again.
  const reveal = useContext(ExecLinkContext)?.reveal
  const target = reveal?.row === group.key ? reveal : undefined
  const landed = useRef<typeof target>()
  useEffect(() => { if (target) onToggle(group.key, true) }, [target, group.key, onToggle])
  useLayoutEffect(() => {
    if (!target || !expanded || landed.current === target) return
    landed.current = target
    target.ready()
  }, [target, expanded])
  const { ref, prepare } = useThreadCardHeightTransition(expanded)
  const expand = useCallback(() => { prepare(); onToggle(group.key, true) }, [group.key, onToggle, prepare])
  const collapse = useCallback(() => { prepare(); onToggle(group.key, false) }, [group.key, onToggle, prepare])
  const first = rows[0]
  // Model messages keep their own images outside the card.
  const images = useMemo(() => expanded ? [] : rows.flatMap(row => [row.msg, row.pairedToolResponse]
    .flatMap(message => message && message.role !== 'model' ? messageImages(message) : [])), [expanded, rows])
  return (
    <div className="foxwarm-tool-group-slot min-w-0 max-w-full">
      <div
        ref={ref}
        className={`foxwarm-tool-group relative min-w-0 ${group.keepExpanded ? 'max-w-full' : first.widthClass} ${first.marginClass}`}
        data-tool-group={group.key}
        data-tool-group-expanded={expanded}
        data-chat-message-anchor-key={first.anchorKey}
        data-context-scrollbar-anchor-key={first.scrollbarAnchorKey}
      >
        {group.keepExpanded ? rows.map((row, index) => (
          <MessageRow key={row.key} row={row} {...rowProps} groupFirst={index === 0} />
        )) : (
          <>
            {rows.map((row, index) => <MessageRow key={`${row.key}-ordinary`} row={row} {...rowProps} groupFirst={index === 0} surface="ordinary" />)}
            <div className="foxwarm-tool-group-card-frame relative min-w-0 max-w-full">
              <ToolGroupSummaryCard items={group.summaryItems} onExpand={expanded ? collapse : expand} expanded={expanded}
                images={hasStripImage(images.map(image => image.part)) ? <ImageStrip images={images} /> : undefined}
                headerEnd={!expanded && first.usageBadge && !rowProps.isMobile ? <ModelUsageBadge inline usage={first.usageBadge.usage} isMobile={false} callCount={first.usageBadge.callCount} attribution={first.usageBadge.attribution} sessionId={rowProps.sessionId} /> : undefined}>
                {rows.map((row, index) => (
                  <MessageRow key={row.key} row={row} {...rowProps} groupFirst={index === 0} surface="grouped" />
                ))}
              </ToolGroupSummaryCard>
              {!expanded && first.usageBadge && rowProps.isMobile && (
                <ModelUsageAnchor usage={first.usageBadge.usage} isMobile={rowProps.isMobile} callCount={first.usageBadge.callCount} attribution={first.usageBadge.attribution} sessionId={rowProps.sessionId} />
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
})

const ConversationUsage = memo(function ConversationUsage({ badge, pendingRequests, missingRequests, sessionId, children }: {
  children: ReactNode
  badge: TimelineUsageBadgeView | null | undefined
  pendingRequests: number
  missingRequests: number
  sessionId: string
}) {
  useI18n()
  const [open, setOpen] = useState(false)
  const [focusOnOpen, setFocusOnOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const close = useCallback(() => setOpen(false), [])
  const usage = badge?.usage
  const attribution = badge?.attribution
  const input = usage ? usage.cachedTokens + usage.inputTokens : 0
  const seq = attribution ? formatUsageMessageSeq(attribution.messageSeqs) : null
  const redaction = useMemo(() => attribution ? summarizeTextRedaction(attribution.textRedaction) : null, [attribution])
  const rows = usage && attribution ? [
    [t('timeline.process.requests'), [
      formatCount((badge.callCount || 0) + missingRequests + pendingRequests),
      ...(pendingRequests ? [t('timeline.process.pending', { count: pendingRequests })] : []),
      ...(missingRequests ? [t('timeline.process.unavailable', { count: missingRequests })] : []),
    ].join(' · ')],
    [t('timeline.usage.cached'), formatCount(usage.cachedTokens)],
    [t('timeline.usage.input'), formatCount(usage.inputTokens)],
    [t('timeline.usage.output'), formatCount(usage.outputTokens)],
    ...(usage.cost !== undefined ? [[t('timeline.usage.estimatedCost'), formatUsdCost(usage.cost)]] : []),
    [t('timeline.process.cacheShare'), input ? `${(usage.cachedTokens / input * 100).toFixed(1)}%` : t('timeline.usage.unavailable')],
    [t('timeline.process.apiTime'), formatDurationSummary(attribution.apiDurationsMs)],
    ...(redaction ? textRedactionRows(redaction) : []),
    [t('timeline.process.timeRange'), formatUsageTimes(attribution.timestamps)],
    [t('timeline.usage.model'), formatUsageModels(attribution.models)],
  ] : []
  return <div className="min-w-0 text-xs text-fw-text-muted" data-conversation-usage>
    <div className="foxwarm-conversation-statistics flex min-w-0 items-start justify-between gap-3" data-conversation-statistics>
      {children}
      {usage && <button ref={triggerRef} type="button" data-conversation-usage-toggle aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? panelId : undefined} aria-label={open ? t('timeline.process.hide') : t('timeline.process.show')}
        className={`ml-auto shrink-0 cursor-pointer whitespace-nowrap rounded px-2 py-1 text-right tabular-nums hover:bg-fw-hover focus-visible:outline focus-visible:outline-fw-focus-ring ${open ? 'bg-fw-hover text-fw-text-strong' : ''}`}
        onClick={event => { setFocusOnOpen(event.detail === 0); setOpen(value => !value) }}>
        {missingRequests ? t('timeline.process.tokensPartial', { tokens: formatCompactCount(getUsageTotalTokens(usage)) }) : t('timeline.process.tokens', { tokens: formatCompactCount(getUsageTotalTokens(usage)) })}
      </button>}
    </div>
    {usage && <TimelineUsagePopover open={open} triggerRef={triggerRef} onClose={close} prefer="below" id={panelId} label={t('timeline.process.usage')} focusOnOpen={focusOnOpen}
      attributes={{ 'data-conversation-usage-details': '' }} className="grid min-w-0 gap-1 px-3 py-2 text-xs text-fw-text-muted">
      {rows.map(([label, value]) => <div key={label} className="flex min-w-0 justify-between gap-4"><span className="shrink-0">{label}</span><span className={`min-w-0 break-words text-right tabular-nums ${USAGE_VALUE_CLASS}`}>{value}</span></div>)}
      <div className="flex items-center justify-between gap-4"><span>{t('timeline.usage.seq')}</span><span className={`ml-auto tabular-nums ${USAGE_VALUE_CLASS}`}>{seq?.label || t('timeline.usage.unavailable')}</span>{seq && <UsageReferenceCopyButton reference={formatMessageReference(sessionId, seq.target)} />}</div>
    </TimelineUsagePopover>}
  </div>
})

/**
 * Keeps the details as high as they were while a commit changes them. WebKit can lay out halfway
 * through, with a tall card gone and its replacement not yet in place, which clamps the scroll
 * position of a reader in it.
 */
class SteadyDetails extends Component<{ region: RefObject<HTMLElement>; page: unknown; children: ReactNode }> {
  getSnapshotBeforeUpdate(previous: { page: unknown }) {
    const region = this.props.region.current
    if (!region || previous.page === this.props.page) return null
    region.style.minHeight = `${region.getBoundingClientRect().height}px`
    return region
  }

  componentDidUpdate(_props: unknown, _state: unknown, region: HTMLElement | null) {
    region?.style.removeProperty('min-height')
  }

  render() { return this.props.children }
}

const TimelineActivity = memo(function TimelineActivity({ row, identityKey, expanded: requested, onToggle, rowProps }: {
  row: TimelineRowView
  identityKey: string
  expanded: boolean
  onToggle: (key: string, expanded: boolean) => void
  rowProps: Omit<MessageRowProps, 'row'>
}) {
  useI18n()
  const plain = usePlainPresentation()
  const childView = useChildView()
  const activity = row.activity!
  const trigger = activity.trigger
  const openAutomation = useContext(AutomationLinkContext)
  const position = row.msg.conversation
  const expandable = plain ? (activity.stepCount ?? activity.called) > 0 : !!activity.draft || activity.detailCount > 0
  const exec = useContext(ExecLinkContext)?.reveal
  const target = exec?.row === position?.key ? exec : undefined
  const [reveal, setReveal] = useState<typeof target>()
  useEffect(() => {
    if (!target) return
    setReveal(target)
    onToggle(identityKey, true)
  }, [target, identityKey, onToggle])
  const expanded = requested && expandable
  // Simple mode doesn't name Nodes.
  const switchedNode = plain ? null : activity.switchedNode
  const approvals = activity.approvals
  const approvalMarks = approvals ? <>
    {approvals.approved ? <span data-activity-approval="approved" className="inline-flex shrink-0 items-center gap-1"><ShieldCheck size={12} strokeWidth={2} aria-hidden="true" className="shrink-0" />{t('timeline.activity.approved', { count: approvals.approved })}</span> : null}
    {approvals.rejected ? <span data-activity-approval="rejected" className="inline-flex shrink-0 items-center gap-1 text-fw-danger"><ShieldX size={12} strokeWidth={2} aria-hidden="true" className="shrink-0" />{t('timeline.activity.rejected', { count: approvals.rejected })}</span> : null}
  </> : null
  const [revision, setRevision] = useState(0)
  const { ref, prepare } = useThreadCardHeightTransition(`${expanded}:${revision}`, 0)
  const prepareDetails = useCallback(() => { prepare(); setRevision(previous => previous + 1) }, [prepare])
  const { page, drafts, loading, failed, load } = useConversationDetails(rowProps.sessionId, position, expanded && activity.detailCount > 0, prepareDetails, ref, expanded ? activity.draft : undefined, reveal?.seq)
  const height = useContext(ThreadCardHeightContext)
  useLayoutEffect(() => { if (expanded) height?.settleDetails() }, [height, expanded, page])
  const revealed = !!reveal && page.messages.some(message => message.__meta?.seq === reveal.seq)
  const execSearch = useMemo(() => {
    if (!reveal?.execId || !page.messages.some(message => message.__meta?.seq === reveal.seq)) return null
    const query = `[${reveal.execId}]`
    const field = projectSessionSearchFields(page.messages, 'detailed').find(item =>
      item.surface === (reveal.role === 'receipt' ? 'response' : 'system') && item.text.includes(query))
    return field ? { ...field, query, id: query, offset: field.text.indexOf(query), ordinal: 0 } : null
  }, [page.messages, reveal])
  const landed = useRef<typeof target>()
  useLayoutEffect(() => {
    if (target && target === reveal && revealed && (!target.execId || execSearch) && landed.current !== target) {
      landed.current = target
      target.ready()
    }
  }, [target, reveal, revealed, execSearch])
  const plainSteps = useMemo(() => plain ? page.steps.map(step => ({ ...step, text: plainActivityStepText(step) })) : null, [plain, page.steps])
  const detailsId = useId()
  const detailsRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const preview = activity.preview
  const clock = position?.inlineTime !== undefined ? <time className="mr-2 tabular-nums" dateTime={new Date(position.inlineTime).toISOString()}>{formatDateTime(new Date(position.inlineTime), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}</time> : null
  const showPreview = preview && !expanded
  // The images behind the summary; the open details show them in their cards, plain steps don't.
  const images = useMemo(() => (position?.attachments ?? []).flatMap(messageImages), [position?.attachments])
  const showImages = (!expanded || plain) && hasStripImage(images.map(image => image.part))
  const previewKey = preview ? getMessageStableKey(preview.message, 0) : undefined
  const previewSearch = previewKey && rowProps.searchTarget?.rowKey === row.key
    ? { ...rowProps.searchTarget, rowKey: previewKey } : null
  // A background-work view leaves out an Activity with neither steps nor text (its start notice).
  if (childView && rowProps.nestedDepth === 0 && !expandable && !preview && !activity.files) return null
  return (
    <div ref={ref} data-timeline-activity data-activity-expanded={expanded}
      data-chat-message-anchor-key={row.anchorKey} data-context-scrollbar-anchor-key={row.scrollbarAnchorKey}
      data-chat-history-start-key={rowProps.nestedDepth === 0 ? getMessageViewportAnchorKey(row.msg) || undefined : undefined}
      data-activity-target={position?.targetSeq} data-activity-key={position?.key} data-live-activity={position?.kind === 'live' || undefined}
      className={`min-w-0 ${row.widthClass} ${row.marginClass}`}>
      {trigger ? <div className="flex min-w-0 items-center gap-1 text-xs text-fw-text-muted max-md:pt-3" data-activity-trigger={trigger.kind}>
        <button type="button" data-activity-trigger-toggle aria-expanded={expandable ? expanded : undefined} aria-controls={expandable ? detailsId : undefined} disabled={!expandable}
          title={trigger.text || undefined} onClick={() => { prepare(); onToggle(identityKey, !expanded) }}
          className="flex min-w-0 items-center gap-1.5 rounded px-2 py-0.5 text-left enabled:hover:bg-fw-hover enabled:hover:text-fw-text-strong focus-visible:outline focus-visible:outline-fw-focus-ring">
          {trigger.kind === 'webhook' ? <Webhook size={12} strokeWidth={2} aria-hidden="true" className="shrink-0" /> : <TimerIcon size={12} strokeWidth={2} aria-hidden="true" className="shrink-0" />}
          <span className="min-w-0 truncate"><span className="font-medium text-fw-text">{t(trigger.kind === 'webhook' ? 'timeline.trigger.webhook' : trigger.once ? 'timeline.trigger.once' : 'timeline.trigger.timer')}</span>{[trigger.kind === 'webhook' ? trigger.id : '', trigger.text].filter(Boolean).map(text => ` · ${text}`).join('')}</span>
        </button>
        {openAutomation && !trigger.once ? <button type="button" data-activity-trigger-open onClick={() => openAutomation(trigger)} className="foxwarm-touch-target shrink-0 font-medium text-fw-accent hover:underline">{t(trigger.kind === 'webhook' ? 'timeline.trigger.openWebhook' : 'timeline.trigger.openTimer')}</button> : null}
      </div> : null}
      <ConversationUsage badge={plain ? null : activity.usage} pendingRequests={activity.pendingRequests || 0} missingRequests={activity.missingRequests || 0} sessionId={rowProps.sessionId}>
        {!expandable ? <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1 text-left text-xs text-fw-text-muted"><span>{clock}{activity.summary}</span>{approvalMarks}</div> : <button ref={toggleRef} data-activity-toggle="top" type="button" aria-expanded={expanded} aria-controls={detailsId} aria-label={expanded ? t('timeline.activity.collapse') : t('timeline.activity.expand')}
          className="flex min-w-0 flex-1 items-start gap-2 rounded px-2 py-1 text-left text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline focus-visible:outline-fw-focus-ring"
          onClick={() => { prepare(); onToggle(identityKey, !expanded) }}>
          {/* The arrow stays on the first line; what wraps lines up with the summary's start. */}
          <ChevronRight size={13} aria-hidden="true" className={`mt-[1.5px] shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`} />
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5"><span className="min-w-0">{clock}{activity.summary}</span>{approvalMarks}
          {switchedNode ? <span data-activity-node-switch={switchedNode} className="inline-flex min-w-0 items-center gap-1 font-medium text-fw-accent"><Server size={12} strokeWidth={2} aria-hidden="true" className="shrink-0" /><span className="min-w-0 break-words">{t('timeline.activity.nodeSwitched', { node: switchedNode })}</span></span> : null}
          </span>
        </button>}
      </ConversationUsage>
      {expanded && <div ref={detailsRef} id={detailsId} tabIndex={-1} role="region" aria-label={t('timeline.activity.details')} className="foxwarm-conversation-process focus:outline-none min-w-0 border-l border-fw-border py-1 pl-2" data-activity-details data-search-row={previewKey ? row.key : undefined} data-search-message-key={previewKey}>
        <SteadyDetails region={detailsRef} page={page}>
        {page.prev && <button type="button" className="px-2 py-1 text-xs text-fw-accent hover:underline" disabled={loading} onClick={() => void load('earlier')}>{t('timeline.activity.earlier')}</button>}
        {plainSteps
          ? <PlainActivitySteps steps={plainSteps} />
          : rowProps.renderNestedMessages(drafts.length ? [...page.messages, ...drafts] : page.messages, identityKey, rowProps.nestedDepth + 1, 'detailed', execSearch ?? previewSearch)}
        {loading && <div aria-busy="true" className="px-2 py-1 text-xs text-fw-text-muted">{t('timeline.activity.loading')}</div>}
        {failed && <div role="alert" className="px-2 py-1 text-xs text-fw-warning">{t('timeline.activity.failed')} <button type="button" className="text-fw-accent hover:underline" onClick={() => void load(failed)}>{t('common.retry')}</button></div>}
        {page.next && <button type="button" className="px-2 py-1 text-xs text-fw-accent hover:underline" disabled={loading} onClick={() => void load('later')}>{t('timeline.activity.later')}</button>}
        </SteadyDetails>
      </div>}
      {expanded && <button type="button" data-activity-toggle="bottom" aria-expanded="true" aria-controls={detailsId} aria-label={t('timeline.activity.collapse')}
        className="mt-1 inline-flex items-center gap-2 rounded px-2 py-1 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline focus-visible:outline-fw-focus-ring"
        onClick={() => { prepare(); onToggle(identityKey, false); requestAnimationFrame(() => toggleRef.current?.focus({ preventScroll: true })) }}>
        <ChevronRight size={13} className="-rotate-90" aria-hidden="true"/>{t('timeline.activity.collapse')}
      </button>}
      {showImages && <div data-activity-images className="px-2 pb-3 pt-1"><ImageStrip images={images} /></div>}
      {activity.files && <TurnFilesLine files={activity.files} isMobile={!!rowProps.isMobile} onOpenCodeFile={rowProps.onOpenCodeFile} onResize={prepareDetails} />}
      {showPreview && <div data-conversation-preview data-search-row={row.key} data-quote-source={quoteSource(preview.message)} className="min-w-0">
        <AssistantTextCard sessionId={rowProps.sessionId} conversation text={preview.message.parts[preview.partIndex].text || ''} message={preview.message} searchPartIndex={preview.partIndex} searchReveal={rowProps.searchTarget?.rowKey === row.key} onOpenCodeCommit={rowProps.onOpenCodeCommit} onOpenCodeFile={rowProps.onOpenCodeFile} />
      </div>}
    </div>
  )
})

const TimelineTimeSeparator = memo(function TimelineTimeSeparator({ marker }: { marker: TimelineTimeMarker }) {
  useI18n()
  const { text, title } = formatTimelineTimeMarker(marker)
  return (
    <div data-timeline-time-separator className="my-3 w-full text-center text-[11px] text-fw-text-muted">
      <time dateTime={new Date(marker.timestamp).toISOString()} title={title} className="tabular-nums">{text}</time>
    </div>
  )
})

// Only a conversation that needed a connection loads the card.
const ConnectionCard = lazy(() => import('./ConnectionCard'))

const NO_GALLERY_ENTRIES: readonly ImageGalleryEntry[] = []

type MessageImage = { part: Message['parts'][number]; index: number; title: string }
const messageImageCache = new WeakMap<Message, MessageImage[]>()
/**
 * A message's images in display order with their labels, cached per message object: a user
 * message's attachment grid first (named), then its other images, numbered like ImageParts
 * within the message's own images and within each tool's.
 */
function messageImages(message: Message): MessageImage[] {
  const cached = messageImageCache.get(message)
  if (cached) return cached
  const images: MessageImage[] = []
  const associated = new Set<object>()
  if (message.role === 'user') {
    for (const item of findAttachmentCorrelations(message.parts).values()) {
      if (!item.imagePart) continue
      associated.add(item.imagePart)
      images.push({ part: item.imagePart, index: message.parts.indexOf(item.imagePart), title: item.name })
    }
  }
  const counters = new Map<string, number>()
  message.parts.forEach((part, index) => {
    if (!isImagePart(part) || associated.has(part)) return
    const group = part.toolUseId || ''
    const number = (counters.get(group) || 0) + 1
    counters.set(group, number)
    images.push({ part, index, title: t('timeline.attachments.image', { number }) })
  })
  messageImageCache.set(message, images)
  return images
}

/**
 * Every image the timeline presents, in display order, for the full-screen viewer to switch
 * between ([D-fullscreen-image-preview]). Built from the row model rather than the DOM, so
 * images in collapsed tool cards, collapsed groups and folded Conversation activity count,
 * while rows the view mode omits don't. Within a row: a user message's attachment grid,
 * then its other images, then the images of the tool responses its call card renders; each
 * reply-file grid follows the row it is placed after. Only loaded history and formats the
 * viewer renders inline are included.
 */
function buildTimelineImageGallery(messages: readonly Message[], groupedRows: readonly TimelineGroupRows[], replyFileSlots: ReadonlyMap<number, readonly ReplyFileGroup[]>, webUiSessionId: string | null) {
  const entries: ImageGalleryEntry[] = []
  const keys = new WeakMap<object, string>()
  const taken = new Set<object>()
  const indices = new Map(messages.map((message, index) => [message, index]))
  const addPart = (message: Message, { part, index, title }: MessageImage) => {
    if (taken.has(part)) return
    taken.add(part)
    const mimeType = imagePartMimeType(part)
    const src = imagePartSource(part, webUiSessionId)
    if (!src || !isSafeImagePreviewMime(mimeType)) return
    const key = `part:${getMessageStableKey(message, indices.get(message) ?? -1)}:${index}`
    keys.set(part, key)
    entries.push({ key, title, ...imagePreviewProps(part, src) })
  }
  const addMessage = (message: Message, only?: number) => {
    for (const image of messageImages(message)) {
      if (only === undefined || image.index === only && !image.part.toolUseId && !image.part.functionResponse) addPart(message, image)
    }
  }
  const replies = new Set<string>()
  const addReplyFiles = (slot: number) => {
    for (const group of replyFileSlots.get(slot) || []) {
      for (const file of group.files) {
        const entry = replyFileGalleryEntry(file)
        if (!entry || replies.has(entry.key)) continue
        replies.add(entry.key)
        entries.push(entry)
      }
    }
  }
  addReplyFiles(-1)
  groupedRows.forEach((item, slot) => {
    for (const row of item.rows) {
      if (row.communication || row.question) continue
      if (row.activity) { for (const source of row.msg.conversation?.attachments || []) addMessage(source) }
      else {
        addMessage(row.msg, row.msg.role === 'user' ? undefined : row.conversationPartIndex)
        if (row.pairedToolResponse && row.conversationPartIndex === undefined) addMessage(row.pairedToolResponse)
      }
    }
    addReplyFiles(slot)
  })
  return { entries, keys }
}

const SessionTimeline = memo(function SessionTimeline({ sessionId, messages, onExpandedLive, reasoningPresentation, isRunningTool = false, isMobile, timelineView, showInterAgentMessages = true, showCommentary = true, showUsageBadge, showTimeDividers = true, showUserMessageMetadata = false, onOpenCodeFile, onOpenCodeCommit, nestedDepth = 0, searchTarget, historyMessages, contextMessages, activityDetails, runtimeState, busyStartedAt, liveTiming = true, beforeQueue, renderMessageFooter, renderWindow, renderWindowState, openToolBatch: inheritedToolBatch }: ChatTimelineProps) {
  const { locale } = useI18n()
  const plainActivity = usePlainPresentation()
  const childView = useChildView()
  const communicationPeer = nestedDepth === 0 ? childView?.parentSessionId ?? null : null
  const childMode = nestedDepth === 0 && !!childView
  const activitiesOpen = childMode && !!childView?.activitiesExpanded
  // Activities whose disclosure the user flipped from the default (open in a running child view).
  const [flippedActivities, setFlippedActivities] = useState<Set<string>>(new Set())
  const toggleActivity = useCallback((key: string, expanded: boolean) => setFlippedActivities(prev => {
    const next = new Set(prev)
    if (expanded !== activitiesOpen) next.add(key); else next.delete(key)
    return next
  }), [activitiesOpen])
  useEffect(() => { setFlippedActivities(new Set()) }, [activitiesOpen])
  const hideMetrics = useMobileChatViewport()
  const [expandedToolGroups, setExpandedToolGroups] = useState<Set<string>>(new Set())
  const [expandedTools, setExpandedTools] = useState<ExpandedTools>(new Map())
  const [openOutputs] = useState(() => new Set<string>())
  const rowsCacheRef = useRef<TimelineRowsCache | null>(null)
  const [clockTick, setClockTick] = useState(0)
  const hasLinkBases = useHasCodeLinkBases()
  const loadedHistory = contextMessages ?? historyMessages ?? messages
  const showWebUiAuthor = useMemo(() => hasMultipleAuthors(loadedHistory), [loadedHistory])
  // File links resolve against the complete loaded history, plus any visible draft rows.
  const linkBaseMessages = useMemo(() => {
    if (!historyMessages) return contextMessages ?? messages
    const loaded = new Set(historyMessages)
    const extra = messages.filter(message => !loaded.has(message))
    return extra.length ? [...historyMessages, ...extra] : historyMessages
  }, [contextMessages, historyMessages, messages])

  const openBatchMeta = nestedDepth === 0 || activityDetails ? findOpenToolBatchMeta(messages) : inheritedToolBatch?.meta
  const openBatchBusy = nestedDepth === 0 || activityDetails ? !!runtimeState?.busy : !!inheritedToolBatch?.busy
  const openToolBatch = useMemo(() => openBatchMeta ? { meta: openBatchMeta, busy: openBatchBusy } : null, [openBatchMeta, openBatchBusy])

  const renderNestedMessages = useCallback((nestedMessages: Message[], keyPrefix: string, nextNestedDepth: number, overrideView?: TimelineView, nestedSearchTarget?: SessionSearchMatch | null) => (
    <ChatTimeline
      key={keyPrefix}
      sessionId={sessionId}
      messages={nestedMessages}
      historyMessages={overrideView ? historyMessages || messages : undefined}
      runtimeState={overrideView ? runtimeState : undefined}
      isMobile={isMobile}
      timelineView={overrideView || timelineView}
      showInterAgentMessages={showInterAgentMessages}
      showCommentary={showCommentary}
      activityDetails={overrideView !== undefined}
      searchTarget={nestedSearchTarget}
      // Expanded CTX-BLOCK archive messages follow the same usage-badge preference and rules as
      // active history. Activity detail transcripts stay badge-free.
      showUsageBadge={overrideView ? false : showUsageBadge}
      showTimeDividers={false}
      showUserMessageMetadata={showUserMessageMetadata}
      onOpenCodeFile={onOpenCodeFile}
      onOpenCodeCommit={onOpenCodeCommit}
      nestedDepth={nextNestedDepth}
      openToolBatch={openToolBatch}
    />
  ), [runtimeState, openToolBatch, timelineView, showInterAgentMessages, showCommentary, historyMessages, messages, isMobile, onOpenCodeCommit, onOpenCodeFile, sessionId, showUsageBadge, showUserMessageMetadata])

  const rows = useMemo(() => {
    const input = { messages, reasoningPresentation, isRunningTool, openToolBatch, timelineView, showInterAgentMessages, communicationPeer, showCommentary, plainActivity, showUsageBadge, showTimeDividers, nestedDepth, activityDetails, historyMessages, liveTiming: !!runtimeState && liveTiming, expandedGroupKeys: expandedToolGroups }
    let result = buildTimelineRows(input, rowsCacheRef.current)
    // A search reveal is transient: include only its owning group without changing manual expansion state.
    if (searchTarget && timelineView === 'grouped' && nestedDepth === 0) {
      const targetIndex = result.rows.findIndex(row => row.key === searchTarget.rowKey)
      const targetRow = result.rows[targetIndex]
      const groupKey = searchTarget.surface === 'reasoning' && targetRow?.hideFoldedThinking
        ? result.rows.slice(0, targetIndex).reverse().find(row => row.group?.summaryItems.length)?.group?.key
        : targetRow?.group?.key || searchTarget.groupKey
      if (groupKey && !expandedToolGroups.has(groupKey)) {
        result = buildTimelineRows({ ...input, expandedGroupKeys: new Set([...expandedToolGroups, groupKey]) }, result.cache)
      }
    }
    rowsCacheRef.current = result.cache
    return result.rows
  }, [expandedToolGroups, timelineView, showInterAgentMessages, communicationPeer, showCommentary, plainActivity, isRunningTool, openToolBatch, messages, reasoningPresentation, nestedDepth, activityDetails, historyMessages, clockTick, runtimeState, busyStartedAt, liveTiming, searchTarget, showUsageBadge, showTimeDividers, hideMetrics, locale])


  // A streamed answer or a queued input can follow the open work row.
  const live = onExpandedLive && rows.findLast(row => row.activity?.draft || row.activity?.dynamic)
  const liveOpen = !!live
    && (childMode ? activitiesOpen !== flippedActivities.has(live.key) : expandedToolGroups.has(live.key))
  useLayoutEffect(() => {
    if (!onExpandedLive) return
    onExpandedLive(liveOpen)
    return () => onExpandedLive(false)
  }, [liveOpen, onExpandedLive])
  const dynamicTiming = rows.some(row => row.activity?.dynamic)
  useEffect(() => {
    if (!dynamicTiming) return
    const interval = window.setInterval(() => setClockTick(value => value + 1), 1000)
    return () => window.clearInterval(interval)
  }, [dynamicTiming])

  const groupedRows = useMemo(() => {
    const result: TimelineGroupRows[] = []
    for (const row of rows) {
      const group = timelineView === 'grouped' && row.group && row.group.summaryItems.length > 0 ? row.group : null
      const previous = result[result.length - 1]
      if (group && previous?.group?.key === group.key) {
        previous.rows.push(row)
      } else {
        result.push({ key: group?.key || row.key, group, rows: [row] })
      }
    }
    return result
  }, [timelineView, rows])

  const handleGroupToggle = useCallback((groupKey: string, expanded: boolean) => {
    setExpandedToolGroups(prev => {
      const next = new Set(prev)
      if (expanded) next.add(groupKey)
      else next.delete(groupKey)
      return next
    })
  }, [])

  const handleToolToggle = useCallback<ToolToggleHandler>((messageKey, toolKey, expanded, groupKey) => {
    setExpandedTools(previous => {
      const keys = new Set(previous.get(messageKey))
      if (expanded) keys.add(toolKey)
      else keys.delete(toolKey)
      const next = new Map(previous)
      if (keys.size) next.set(messageKey, keys)
      else next.delete(messageKey)
      return next
    })
    // Only the user's open action opts the containing run into staying open.
    // Later group collapse must win even while a member retains its own choice.
    if (expanded && groupKey) handleGroupToggle(groupKey, true)
  }, [handleGroupToggle])

  // The last source message of each item, for what follows a turn: files, artifacts, the connection card.
  const slotMessages = useMemo(() => messages.some(message => message.conversation?.attachments)
    ? messages.flatMap(message => message.conversation?.attachments ?? [message]) : messages, [messages])
  const itemEnds = useMemo(() => {
    if (nestedDepth > 0 || activityDetails) return []
    const indices = new Map(slotMessages.map((message, index) => [message, index]))
    return groupedRows.map(item => {
      const owned = item.rows.map(row => indices.get(row.msg.conversation?.attachments?.at(-1) ?? row.msg)).filter((value): value is number => value !== undefined)
      return owned.length ? Math.max(...owned) : Infinity
    })
  }, [slotMessages, groupedRows, nestedDepth, activityDetails])
  const replyFileSlots = useMemo(() => {
    const slots = new Map<number, ReturnType<typeof buildReplyFileGroups>>()
    if (nestedDepth > 0 || activityDetails) return slots
    let slot = -1
    for (const group of buildReplyFileGroups(slotMessages, sessionId)) {
      while (slot + 1 < itemEnds.length && itemEnds[slot + 1] <= group.endIndex) slot++
      slots.set(slot, [...slots.get(slot) || [], group])
    }
    return slots
  }, [slotMessages, itemEnds, sessionId, nestedDepth, activityDetails])
  const renderReplyFiles = (slot: number) => (replyFileSlots.get(slot) || []).map(group => <ReplyFileGrid key={group.key} files={group.files} />)

  const artifactSlots = useMemo(() => {
    const slots = new Map<number, ReturnType<typeof buildArtifactGroups>>()
    if (nestedDepth > 0 || activityDetails) return slots
    let slot = -1
    for (const group of buildArtifactGroups(slotMessages, sessionId)) {
      while (slot + 1 < itemEnds.length && itemEnds[slot + 1] <= group.endIndex) slot++
      slots.set(slot, [...slots.get(slot) || [], group])
    }
    return slots
  }, [slotMessages, itemEnds, sessionId, nestedDepth, activityDetails])
  const renderArtifacts = (slot: number) => (artifactSlots.get(slot) || []).flatMap(group => group.artifacts.map(receipt => <ArtifactView key={`artifact:${receipt.artifactId}:${receipt.revision}`} receipt={receipt} />))

  const connectionHost = useContext(ConnectionCardContext)
  const connectionAtLatest = connectionHost && nestedDepth === 0 && !activityDetails ? connectionHost.atLatest : null
  const connectionNeed = useMemo(() => connectionAtLatest === null ? null : findConnectionNeed(slotMessages, connectionAtLatest), [connectionAtLatest, slotMessages])
  const connectionSlot = connectionNeed ? itemEnds.findLastIndex(end => end <= connectionNeed.endIndex) : null

  // The top-level timeline owns the Session's image sequence; nested timelines open into it.
  const ownsImageGallery = nestedDepth === 0 && !activityDetails
  const webUiImageSessionId = useContext(WebUiImageSessionContext)
  const imageGallery = useMemo(() => ownsImageGallery ? buildTimelineImageGallery(messages, groupedRows, replyFileSlots, webUiImageSessionId) : null, [ownsImageGallery, messages, groupedRows, replyFileSlots, webUiImageSessionId])
  const imageGalleryStore = useImageGalleryStore(imageGallery?.entries ?? NO_GALLERY_ENTRIES, imageGallery?.keys)

  const lastGroup = groupedRows[groupedRows.length - 1]
  const lastRow = lastGroup?.rows[lastGroup.rows.length - 1]
  const footerAlignment = lastRow?.msg.role === 'user' && !lastRow.systemLikeMessage && !lastRow.activity && !lastGroup.group ? 'right' : 'left'

  // Only the DOM is windowed: rows, groups, Activity, usage and reply files above are derived
  // from every loaded message, so a mounted row renders exactly as in the complete timeline.
  const windowed = !!renderWindow && nestedDepth === 0 && !activityDetails
  const itemSources = useMemo(() => {
    if (!windowed) return null
    const indices = new Map(messages.map((message, index) => [message, index]))
    const keys = new Map<string, number>()
    messages.forEach((message, index) => {
      const stable = getMessageStableKey(message, 0)
      if (!keys.has(stable)) keys.set(stable, index)
      const anchor = getMessageViewportAnchorKey(message)
      if (anchor && !keys.has(anchor)) keys.set(anchor, index)
    })
    const ranges = groupedRows.map(item => {
      let first = Infinity
      let last = -1
      for (const row of item.rows) {
        for (const message of [row.msg, ...(row.pairedToolResponse ? [row.pairedToolResponse] : [])]) {
          const index = indices.get(message)
          if (index === undefined) continue
          first = Math.min(first, index)
          last = Math.max(last, index)
        }
      }
      return { first, last }
    })
    return { keys, ranges }
  }, [windowed, messages, groupedRows])
  let windowStart = 0
  let windowEnd = groupedRows.length - 1
  if (windowed && itemSources && renderWindow && groupedRows.length) {
    const { key, before, after } = renderWindow
    const sourceIndex = key === null ? messages.length : key === TIMELINE_WINDOW_START ? 0 : itemSources.keys.get(key)
    if (sourceIndex !== undefined) {
      let item = key === null ? groupedRows.length : key === TIMELINE_WINDOW_START ? 0 : itemSources.ranges.findIndex(range => range.last >= sourceIndex)
      if (item < 0) item = groupedRows.length - 1
      windowStart = Math.max(0, item - Math.max(0, before))
      windowEnd = key === null || after === undefined ? groupedRows.length - 1 : Math.min(groupedRows.length - 1, item + Math.max(0, after))
    }
    // A selected Search or exec target is always mounted.
    const targetItem = searchTarget ? groupedRows.findIndex(candidate => candidate.rows.some(row => row.key === searchTarget.rowKey)) : -1
    if (targetItem >= 0) {
      windowStart = Math.min(windowStart, targetItem)
      windowEnd = Math.max(windowEnd, targetItem)
    }
  }
  const firstSource = itemSources?.ranges[windowStart]?.first
  const windowFirstKey = firstSource !== undefined && Number.isFinite(firstSource) ? getMessageStableKey(messages[firstSource], 0) : null
  useLayoutEffect(() => {
    if (!renderWindowState) return
    renderWindowState.current = {
      hiddenBefore: groupedRows.length ? windowStart : 0,
      hiddenAfter: groupedRows.length ? groupedRows.length - 1 - windowEnd : 0,
      mounted: groupedRows.length ? windowEnd - windowStart + 1 : 0,
      firstKey: windowFirstKey,
      groupAnchor: key => {
        const index = itemSources?.keys.get(key)
        if (!itemSources || index === undefined) return
        const item = itemSources.ranges.findIndex(range => range.first <= index && index <= range.last)
        if (item < windowStart || item > windowEnd) return
        return groupedRows[item]?.rows[0].anchorKey
      },
    }
  })

  const activityLive = !!runtimeState && !isRuntimeStateInactiveName(runtimeState.state)
  const rowProps = { hideMetrics, showUsageBadge, showWebUiAuthor, conversationDetails: activityDetails, neutralToolSuccess: timelineView === 'grouped', expandedTools, onToolToggle: handleToolToggle, isMobile, showUserMessageMetadata, sessionId, nestedDepth, onOpenCodeFile, onOpenCodeCommit, renderNestedMessages, searchTarget, activityLive }

  const selecting = useContext(SelectingMessagesContext) && nestedDepth === 0 && !activityDetails
  const renderFollowing = (slot: number) => {
    const following = [...renderReplyFiles(slot), ...renderArtifacts(slot)]
    return selecting && following.length ? [<InertRow key={`following:${slot}`}>{following}</InertRow>] : following
  }
  const queueStart = beforeQueue ? groupedRows.findIndex(item => item.rows[0].msg.__meta?.queuedPreview) : -1
  const timeline = (
    <div className="foxwarm-chat-timeline min-w-0 max-w-full">
      {windowStart === 0 && renderFollowing(-1)}
      {groupedRows.flatMap((item, index) => index < windowStart || index > windowEnd ? [] : [
        ...(index === queueStart ? [beforeQueue] : []),
        ...(item.rows[0].timeMarker ? [<TimelineTimeSeparator key={`${item.key}-time`} marker={item.rows[0].timeMarker} />] : []),
        item.rows[0].activity
          ? <TimelineActivity key={item.key} identityKey={item.key} row={item.rows[0]} rowProps={rowProps} expanded={childMode ? activitiesOpen !== flippedActivities.has(item.key) : expandedToolGroups.has(item.key)} onToggle={childMode ? toggleActivity : handleGroupToggle} />
          : item.group
          ? <TimelineGroup key={item.key} group={item.group} rows={item.rows} rowProps={rowProps} onToggle={handleGroupToggle} />
          : selecting
          ? <SelectableRow key={item.key} entry={selectionKey(item.rows[0].msg)}><MessageRow row={item.rows[0]} {...rowProps} /></SelectableRow>
          : <MessageRow key={item.key} row={item.rows[0]} {...rowProps} />,
        ...renderFollowing(index),
        ...(connectionNeed && connectionSlot === index ? [<Suspense key={connectionNeed.key} fallback={null}><ConnectionCard provider={connectionNeed.provider} repositoryId={connectionNeed.repositoryId} answered={connectionNeed.answered || connectionHost!.queued} /></Suspense>] : []),
      ])}
      {queueStart < 0 && beforeQueue}
      {windowEnd === groupedRows.length - 1 && renderMessageFooter?.(footerAlignment)}
    </div>
  )
  const rowsWithOutputs = <OpenOutputsContext.Provider value={openOutputs}>{timeline}</OpenOutputsContext.Provider>
  const content = ownsImageGallery ? <ImageGalleryContext.Provider value={imageGalleryStore}>{rowsWithOutputs}<ImageGalleryViewer gallery={imageGalleryStore} /></ImageGalleryContext.Provider> : rowsWithOutputs
  // Nested timelines read the bases of the enclosing complete timeline.
  return hasLinkBases ? content : <CodeLinkBaseProvider messages={linkBaseMessages}>{content}</CodeLinkBaseProvider>
})

const ChatTimeline = memo(function ChatTimeline(props: ChatTimelineProps) {
  return <SessionTimeline key={props.sessionId} {...props} />
})

export default ChatTimeline
