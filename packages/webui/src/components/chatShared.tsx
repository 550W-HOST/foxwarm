import * as Diff from 'diff'
import { t } from '../i18n/core'
import { isAppWindow, linkOpenConfirmation } from '../appWindow'
import type { CompactionTrigger } from '../sessionRuntimeState'
import type { ToolApprovalMeta } from '../sessionApprovals'
import type { ExecState } from '../toolCallActivity'
import {
  Brain,
  BookOpen,
  Bell,
  BellRing,
  Bot,
  Camera,
  CircleX,
  ClipboardList,
  GitFork,
  Info,
  Inbox,
  MessagesSquare,
  Pencil,
  Power,
  SeparatorHorizontal,
  ScrollText,
  Search,
  Target,
  Timer,
  Wrench,
  Workflow,
  Terminal,
  Zap,
} from 'lucide-react'
import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
export { formatCompactObjectPreview } from '../../../shared/src/toolResponseFormatting'
import { parseSessionLinkText } from '../../../shared/src/webuiToolRendering'
import { isTaskReminderMessage } from '../../../shared/src/sessionContinuation'
import { ctlCommandName, ctlConcrete } from '../ctlCall'
export {
  renderAssistantMarkdownSegments,
  renderAssistantMarkdownSegmentsWithSanitizer,
  renderMarkdown,
  renderMarkdownSegments,
  renderMarkdownSegmentsWithSanitizer,
  renderMarkdownWithSanitizer,
  type MarkdownRenderSegment,
} from './markdownRenderer'

export interface SlashCommandOption {
  name: string
  // Identifies the description for translations (i18n/commandCopy.ts).
  copyKey?: string
  description: string
  usage?: string | null
  requiresSession?: boolean
  showInTelegram?: boolean
  autocomplete?: SlashCommandAutocomplete | null
}

export interface SlashCommandAutocompleteNode {
  value: string
  kind?: 'literal' | 'placeholder'
  copyKey?: string
  description?: string
  usage?: string | null
  insertValue?: string
  children?: SlashCommandAutocompleteNode[]
}

export interface SlashCommandAutocomplete {
  children?: SlashCommandAutocompleteNode[]
}

export interface SlashCommandSuggestion {
  key: string
  label: string
  description?: string
  usage?: string | null
  insertValue: string
  requiresSession?: boolean
}

export interface SlashCommandHint {
  key: string
  label: string
  description?: string
  usage?: string | null
}

export interface SlashCommandCompletion {
  suggestions: SlashCommandSuggestion[]
  hints: SlashCommandHint[]
  tokens: string[]
  currentIndex: number
  trailingSpace: boolean
}

export type ViewMode = 'rendered' | 'raw'


export interface FunctionCall {
  id?: string
  name: string
  args: any
  rawArgsText?: string
  argsParseError?: string
}

const normalizeToolLabelValue = (value: unknown): string | null => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || null
  }
  if (value === undefined || value === null) return null
  return String(value)
}

export const formatToolLabel = (name: string, args?: any): string => {
  if (name === 'ctl') {
    // Commands show their command path (`memory edit`); `tool call` of an MCP or Node tool
    // shows that tool like a direct call; help, discovery and malformed commands stay ctl.
    const command = ctlCommandName(args)
    if (command) return command
    const concrete = ctlConcrete({ name, args })
    return formatToolLabel(concrete.name, concrete.args)
  }
  if (name === 'call_tool') {
    const toolId = normalizeToolLabelValue(args?.toolId)
    if (toolId) {
      return `tool:${toolId}`
    }

    const source = normalizeToolLabelValue(args?.source)
    const tool = normalizeToolLabelValue(args?.name)
    if (source && tool) {
      const scope = normalizeToolLabelValue(args?.server) || normalizeToolLabelValue(args?.nodeId)
      return scope ? `tool:${source}:${scope}:${tool}` : `tool:${source}:${tool}`
    }
  }

  if (name === 'search_tools') {
    const sources = Array.isArray(args?.sources) ? args.sources.join(',') : normalizeToolLabelValue(args?.sources)
    return ['search_tools', sources].filter(Boolean).join(':')
  }

  return name
}

export interface FunctionResponse {
  tool_use_id?: string
  executionTiming?: { startedAt: number; completedAt: number; durationMs: number }
  __meta?: {
    resolvedPaths?: Array<{ raw: string; resolved: string; nodeId: string }>
    replacedLines?: Array<{ editIndex: number; startLine: number; endLine: number }>
    toolScriptSubCalls?: ToolScriptSubCall[]
    sessionMessages?: SessionDeliveryRecord[]
    approval?: ToolApprovalMeta
    /** What the call resolved to; `node` is its execution Node for `source: 'node'`. */
    target?: { source?: string; name?: string; node?: string }
    /** `outputTruncated`: the log holds more than the result; `omittedLines` how many whole lines, when counted. */
    exec?: { nodeId?: string; cwd?: string; sessionCwd?: string; finalCwd?: string; logPath?: string; state?: ExecState; exitCode?: number; outputTruncated?: true; omittedLines?: number }
    /** The Session's Node and cwd once the call settled, as later file links resolve. */
    placementAfter?: { node?: string; cwd?: string }
    /** Present only when the call moved the Session to another Node: its Node before the call. */
    placementBefore?: { node?: string }
  }
  name: string
  response: any
}

/**
 * Shared semantic status for tool cards and non-card timeline summaries. A call failed exactly when
 * its result carries a top-level `error`: the current string or the legacy `{type, message}` object.
 * Success text is the tool's own receipt and is never compared.
 */
export const getToolResponseStatus = (resp: FunctionResponse): 'success' | 'error' =>
  resp.response?.error !== undefined && resp.response?.error !== null ? 'error' : 'success'

export interface OpenAIResponsesAnnotation {
  type?: string
  start_index?: number
  end_index?: number
  url?: string
  title?: string
  url_citation?: {
    url?: string
    title?: string
    start_index?: number
    end_index?: number
  }
}

export interface MessagePartProviderMeta {
  anthropic?: {
    sourceModelId?: string
    contentBlocks?: Record<string, any>[]
  }
  thinkingSummaries?: string[]
  encryptedThinking?: string
  encryptedThinkingLength?: number
  redactedThinking?: string
  redactedThinkingLength?: number
  openaiResponses?: {
    annotations?: OpenAIResponsesAnnotation[]
    imageGenerationFailure?: Record<string, unknown>
    outputItem?: Record<string, unknown>
    sourceModelId?: string
  }
}

export interface MessagePart {
  phase?: 'commentary' | 'final_answer'
  text?: string
  system?: string
  /** Request bookkeeping replayed by per-message-effort models; never displayed. */
  effortChange?: { modelId: string; previousEffort: string; effort: string }
  thinking?: string
  providerMeta?: MessagePartProviderMeta
  functionCall?: FunctionCall
  functionResponse?: FunctionResponse
  toolUseId?: string
  inlineData?: {
    data: string
    mimeType: string
    /** An object URL of the browser's own file, on a pending send row only. */
    url?: string
  }
  inlineDataUnavailable?: {
    mimeType?: string
    mime_type?: string
    unavailable: true
  }
  inlineDataRef?: {
    mimeType?: string
    imageId?: string
    blobId?: string
    apiPath?: string
    byteLength?: number
    width?: number
    height?: number
  }
  /** A stored audio clip; the browser plays it through its authenticated route. */
  audioRef?: {
    audioId?: string
    blobId?: string
    mimeType?: string
    apiPath?: string
    sizeBytes?: number
    durationMs?: number
    omitted?: string
  }
  audioMeta?: { name?: string; node?: string; path?: string }
}

/** UI-only evidence of one committed Session-sourced delivery; `task` describes a Task notification. */
export interface SessionDeliveryRecord {
  id: string
  targetSessionId: string
  message: string
  truncated?: boolean
  deliverySeq?: string
  task?: { taskId: string; event: string; title?: string; recipient: string }
}

export interface ToolScriptSubCall {
  /** Rows written before delivery lists kept one delivery. */
  sessionMessage?: { targetSessionId: string; message: string; truncated?: boolean };
  sessionMessages?: SessionDeliveryRecord[];
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  startedAt: number
  completedAt?: number
  durationMs?: number
  error?: string
  argsSummary?: string
}

export interface ModelStreamToolCall {
  index: number
  id?: string
  name?: string
  arguments?: string
}

export interface ModelStreamTextDelta {
  offset: number
  text: string
}

export interface ModelStreamToolCallDelta {
  index: number
  id?: string
  name?: string
  argumentsDelta?: ModelStreamTextDelta
}

export interface ModelStreamPart {
  outputIndex: number
  kind: 'reasoning' | 'text' | 'tool-call' | 'image-generation'
  contentIndex?: number
  summaryIndex?: number
  text?: string
  phase?: 'commentary' | 'final_answer'
  status?: string
}

export interface ModelStreamPartDelta extends Omit<ModelStreamPart, 'text'> {
  added?: true
  textDelta?: ModelStreamTextDelta
}

export interface ContextBlockMessageMeta {
  id: number
  level: number
  rawStartSeq: number
  rawEndSeq: number
  sourceKind?: 'message' | 'block'
  sourceStart?: number
  sourceEnd?: number
  sourceBlockIds?: number[]
  rawStartTimestamp?: number
  rawEndTimestamp?: number
  createdAt?: number
  sourceSessionId?: string
  inherited?: boolean
}

export interface SessionStreamEvent {
  type: 'model-stream-reset' | 'model-stream-update' | 'toolscript-progress'
  streamId?: string
  iteration?: number
  streamVersion?: 2
  sequenceStart?: number
  sequence?: number
  startedAt?: number
  llmRequestId?: string
  reasoningDelta?: ModelStreamTextDelta
  textDelta?: ModelStreamTextDelta
  toolCallDeltas?: ModelStreamToolCallDelta[]
  partDeltas?: ModelStreamPartDelta[]
  trimBeforeOutputIndex?: number
  reasoning?: string
  text?: string
  toolCalls?: ModelStreamToolCall[]
  runId?: string
  toolUseId?: string
  subCalls?: ToolScriptSubCall[]
}

export type PatchPreviewHunk = {
  anchors: string[]
  lines: string[]
}

export type PatchPreviewOperation =
  | { action: 'update'; filePath: string; hunks: PatchPreviewHunk[] }
  | { action: 'add'; filePath: string; lines: string[] }
  | { action: 'delete'; filePath: string }

export interface MessageCompaction {
  trigger?: CompactionTrigger
  blocks?: { id: number; level: number }[]
  /** Estimated model-visible history plus memory snapshot immediately before and after the commit. */
  estimatedTokens?: { before?: number; after?: number }
  planner?: {
    steps?: number
    toolCalls?: string[]
    messages?: Message[]
    usage?: { inputTokens?: number; cachedTokens?: number; outputTokens?: number; reasoningTokens?: number }
  }
}

export interface Message {
  conversation?: import('./conversationActivity').DisplayPosition
  compaction?: MessageCompaction
  role: 'user' | 'model' | 'tool'
  modelVisible?: boolean
  parts: MessagePart[]
  __meta?: {
    timestamp?: number
    llmRequestTiming?: {
      startedAt: number
      completedAt: number
      durationMs: number
    }
    llmSegment?: { outputStart: number; outputEndExclusive: number; complete: boolean }
    contextBlock?: ContextBlockMessageMeta
    pruningEstimate?: { seq: number; before: number; after: number }
    preservedFromBlockId?: number
    [key: string]: any
  }
}

export interface SystemMessageKind {
  /** Stable lower-case metadata value used as the visual thread-card tag. */
  kind: string
  source: 'foxwarm-system' | 'foxwarm-message' | 'legacy'
}

export interface SystemMessagePreviewDescriptor extends SystemMessageKind {
  /** Optional metadata prefix for the collapsed card preview only. */
  previewPrefix: string
  /** Session identity represented by the inter-agent collapsed-preview prefix. */
  previewSessionId?: string
  /** Presentation-only body for message kinds whose source text contains a transport prefix. */
  bodyText?: string
  completionMarker?: { line: string; currentNode?: string; cwd?: string }
  /** Count of logical body lines for a counted thread-card tag. */
  lineCount?: number
}

/** Click handler for markdown containers: intercepts link clicks with a confirmation dialog */
export const handleMarkdownLinkClick = (e: MouseEvent<HTMLDivElement>) => {
  const target = e.target as HTMLElement
  const anchor = target.closest('a')
  if (!anchor) return

  const href = anchor.getAttribute('href')
  if (!href) return

  e.preventDefault()
  e.stopPropagation()

  if (window.confirm(linkOpenConfirmation(href, isAppWindow(), window.location.href))) {
    window.open(href, '_blank', 'noopener,noreferrer')
  }
}

export const IconToggleButton = ({ active, title, onClick, children, ...attributes }: { active: boolean; title: string; onClick: (e: MouseEvent<HTMLButtonElement>) => void; children: ReactNode; 'aria-label'?: string } & { [data: `data-${string}`]: string | boolean | undefined }) => (
  <button
    type="button"
    {...attributes}
    onClick={onClick}
    aria-label={attributes['aria-label'] ?? title}
    data-tooltip={title}
    data-active={active}
    className={`p-0.5 rounded ${active ? 'bg-fw-accent text-fw-accent-text' : 'bg-fw-neutral-border dark:bg-fw-surface-raised text-fw-text-muted hover:bg-fw-border-strong dark:hover:bg-fw-hover'}`}
  >
    {children}
  </button>
)

export const MiniToggleButton = ({ active, onClick, children }: { active: boolean; onClick: (e: MouseEvent<HTMLButtonElement>) => void; children: ReactNode }) => (
  <button
    onClick={onClick}
    data-active={active}
    className={`px-1.5 py-0.5 text-[10px] rounded ${active ? 'bg-fw-accent text-fw-accent-text' : 'bg-fw-neutral-border dark:bg-fw-surface-raised text-fw-text-muted hover:bg-fw-border-strong dark:hover:bg-fw-hover'}`}
  >
    {children}
  </button>
)

export const copyTextToClipboard = async (text: string) => {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  textarea.focus()
  textarea.select()

  const copied = document.execCommand('copy')
  document.body.removeChild(textarea)

  if (!copied) {
    throw new Error(t('timeline.copyRejected'))
  }
}

export const FOXWARM_METADATA_LINE_RE = /^\s*<\/?foxwarm-(system|metadata|message|image|file)\b/i
const FOXWARM_TAG_LINE_RE = /^\s*<\/?foxwarm-([a-zA-Z0-9_-]+)\b([^>]*)\/?\s*>\s*$/i

export const isFoxwarmMetadataLine = (text: string): boolean => FOXWARM_METADATA_LINE_RE.test(text)

export const parseFoxwarmMetadataLine = (text: string): { tagName: string; closing: boolean; attrs: Record<string, string> } | null => {
  const firstLine = text.split('\n')[0] || text
  const match = firstLine.match(FOXWARM_TAG_LINE_RE)
  if (!match) return null

  const attrs: Record<string, string> = {}
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*"([^"]*)"/g
  let attrMatch: RegExpExecArray | null
  while ((attrMatch = attrRe.exec(match[2] || '')) !== null) {
    attrs[attrMatch[1]] = attrMatch[2]
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
  }

  return {
    tagName: `foxwarm-${match[1].toLowerCase()}`,
    closing: /^\s*<\//.test(firstLine),
    attrs,
  }
}

export const isLightweightFoxwarmMetadataLine = (text: string): boolean => {
  const tag = parseFoxwarmMetadataLine(text)
  if (!tag) return false
  if (tag.closing) return true
  if (tag.tagName === 'foxwarm-image' || tag.tagName === 'foxwarm-file') return true
  if (tag.tagName === 'foxwarm-message') return tag.attrs.type === 'channel'
  if (tag.tagName === 'foxwarm-metadata') return true
  if (tag.tagName !== 'foxwarm-system') return false

  const kind = tag.attrs.kind || ''
  return kind === 'time'
    || kind === 'session'
    || kind === 'channel-mode'
    // Marks an ordinary user message that answered an ask_user question.
    || kind === 'question-answer'
}

/**
 * Runtime bookkeeping that is written for the model, not for the person reading the
 * conversation: model/Node selection changes and the first-run opening that precedes the
 * prepared welcome. Conversation omits them; technical views and Session debug retain them.
 */
const isInternalSystemPart = (part: MessagePart): boolean => {
  if (typeof part.system !== 'string' || Object.keys(part).some(key => key !== 'system')) return false
  const tag = parseFoxwarmMetadataLine(part.system.split('\n', 1)[0])
  if (!tag || tag.closing || tag.tagName !== 'foxwarm-system') return false
  return tag.attrs.kind === 'session-settings-changed'
    || (tag.attrs.kind === 'session-boundary' && tag.attrs.event === 'first-run')
}

/** A recorded effort change renders nothing for the model and has no timeline row in any view. */
export const isEffortChangeMessage = (message: Message): boolean => (
  message.role === 'user' && message.modelVisible === false && message.parts.length === 1 && !!message.parts[0].effortChange
)

export const isInternalTimelineMessage = (message: Message): boolean => {
  if (message.__meta?.synthetic === 'persistentMemorySnapshot') return true
  if (isTaskReminderMessage(message)) return true
  if (message.role !== 'user' || message.parts.length === 0) return false
  let internal = false
  for (const part of message.parts) {
    if (isInternalSystemPart(part)) internal = true
    else if (typeof part.system !== 'string' || Object.keys(part).some(key => key !== 'system') || !isLightweightFoxwarmMetadataLine(part.system)) return false
  }
  return internal
}

export const formatStructuredSystemText = (system: string): string => (
  isFoxwarmMetadataLine(system) ? system : (system.startsWith('FROM:') ? `[${system}]` : `[SYSTEM: ${system}]`)
)

export const isSystemLikeText = (text: string): boolean => (
  text.startsWith('[SYSTEM:') || text.startsWith('[FROM:') || isFoxwarmMetadataLine(text)
)

export const isLightweightStructuredSystem = (system: string): boolean => (
  (isFoxwarmMetadataLine(system) && isLightweightFoxwarmMetadataLine(system)) ||
  system.startsWith('FROM:') ||
  system.startsWith('The following message is a direct user message via channel;') ||
  system.startsWith('current time =') ||
  system.startsWith('current session ID =')
)

export const isLightweightSystemTextLine = (text: string): boolean => (
  (isFoxwarmMetadataLine(text) && isLightweightFoxwarmMetadataLine(text)) ||
  text.startsWith('[FROM:') ||
  text.startsWith('[SYSTEM: The following message is a direct user message via channel;') ||
  text.startsWith('[SYSTEM: current time') ||
  text.startsWith('[SYSTEM: current session ID =')
)

export const isHeavySystemTextLine = (text: string): boolean => (
  (text.startsWith('[SYSTEM:') || isFoxwarmMetadataLine(text)) && !isLightweightSystemTextLine(text)
)

/** Same predicate as `isHeavySystemTextLine`, named for the user-text collapse caller. */
export const isCollapsibleSystemText = isHeavySystemTextLine

const normalizeSystemMessageKind = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized && normalized.length <= 80 ? normalized : null
}

const getSystemMessagePreviewAttribute = (value: unknown): string => (
  typeof value === 'string' ? value.trim() : ''
)

export interface LlmErrorMessageDetails {
  bodyText: string
  lineCount: number
}

const LLM_ERROR_PREFIX = '⚠️ LLM Error: '

/**
 * Recognizes the persisted display-only model-text shape used for LLM retry notices.
 * The notice metadata is authoritative; the warning prefix is presentation text only.
 * Mixed model parts, user text, and tool responses stay ordinary content.
 */
export const getLlmErrorMessageDetails = (message: Message): LlmErrorMessageDetails | null => {
  if (message.role !== 'model' || message.__meta?.noticeType !== 'llm-retry' || !Array.isArray(message.parts) || message.parts.length !== 1) return null
  const part = message.parts[0]
  if (!part || typeof part !== 'object'
    || typeof part.text !== 'string'
    || part.system !== undefined
    || part.thinking !== undefined
    || part.functionCall !== undefined
    || part.functionResponse !== undefined
    || part.toolUseId !== undefined
    || part.inlineData !== undefined
    || part.inlineDataRef !== undefined
    || part.inlineDataUnavailable !== undefined) return null

  const bodyText = part.text.startsWith(LLM_ERROR_PREFIX)
    ? part.text.slice(LLM_ERROR_PREFIX.length)
    : part.text
  const logicalBody = bodyText.trim()

  return {
    bodyText,
    lineCount: logicalBody ? logicalBody.split(/\r\n|\r|\n/).length : 1,
  }
}

/**
 * Finds a heavy system card's stable kind plus its collapsed-preview metadata.
 * A real foxwarm-system kind wins over a direct channel wrapper or a
 * non-channel foxwarm-message type, keeping corrupted mixed history readable
 * as the actual event it contains.
 */
export const getSystemMessagePreviewDescriptor = (message: Message): SystemMessagePreviewDescriptor => {
  const llmError = getLlmErrorMessageDetails(message)
  if (llmError) {
    return {
      kind: 'llm error',
      source: 'legacy',
      previewPrefix: '',
      bodyText: llmError.bodyText,
      lineCount: llmError.lineCount,
    }
  }

  if (message.__meta?.synthetic === 'persistentMemorySnapshot') {
    return {
      kind: 'snapshot',
      source: 'foxwarm-system',
      previewPrefix: '',
      bodyText: message.parts.map(part => part.text ?? '').join(''),
    }
  }

  // Its body follows the opening tag on the same line, so the line-based scan below cannot classify it.
  if (isTaskReminderMessage(message)) {
    const system = message.parts[0].system!
    return {
      kind: 'task-reminder',
      source: 'foxwarm-system',
      previewPrefix: '',
      bodyText: system.slice(system.indexOf('>') + 1, -'</foxwarm-system>'.length),
    }
  }

  let messageType: { kind: string; attrs: Record<string, string> } | null = null

  for (const part of message.parts) {
    const text = part.system || part.text || ''
    for (const line of text.split('\n')) {
      const tag = parseFoxwarmMetadataLine(line)
      if (!tag || tag.closing) continue

      if (tag.tagName === 'foxwarm-system' && !isLightweightFoxwarmMetadataLine(line)) {
        const kind = normalizeSystemMessageKind(tag.attrs.kind)
        if (kind) {
          const previewValue = kind === 'session-boundary'
            ? getSystemMessagePreviewAttribute(tag.attrs.event)
            : kind === 'event'
              ? getSystemMessagePreviewAttribute(tag.attrs.type)
              : kind === 'external-input' && getSystemMessagePreviewAttribute(tag.attrs.webhook)
                ? [tag.attrs.webhook, tag.attrs.event].map(getSystemMessagePreviewAttribute).filter(Boolean).join(' · ')
                : ''
          return {
            kind, source: 'foxwarm-system', previewPrefix: previewValue ? `${previewValue}: ` : '',
            ...(kind === 'session-boundary' && previewValue === 'compact-completed'
              ? { completionMarker: { line: line.trim(), currentNode: tag.attrs.currentNode, cwd: tag.attrs.cwd } } : {}),
          }
        }
      }

      if (tag.tagName === 'foxwarm-message' && tag.attrs.type !== 'channel') {
        const kind = normalizeSystemMessageKind(tag.attrs.type)
        if (kind && !messageType) messageType = { kind, attrs: tag.attrs }
      }
    }
  }

  if (messageType) {
    const previewValue = messageType.kind === 'inter-agent'
      ? getSystemMessagePreviewAttribute(messageType.attrs.sourceSessionId)
      : ''
    return {
      kind: messageType.kind,
      source: 'foxwarm-message',
      previewPrefix: previewValue ? `${t('timeline.system.from', { session: previewValue })} ` : '',
      ...(previewValue ? { previewSessionId: previewValue } : {}),
    }
  }
  return { kind: 'system', source: 'legacy', previewPrefix: '' }
}

export const clampContentStyle = (lines: number, extraHeightRem = 0): CSSProperties => ({
  lineHeight: '1.3em',
  maxHeight: extraHeightRem > 0
    ? `calc(1.3em * ${lines} + ${extraHeightRem}rem)`
    : `calc(1.3em * ${lines})`,
  overflow: 'hidden',
})

/** Shared collapsed-header geometry for tool-like cards in the chat timeline. */
export const THREAD_CARD_HEADER_ROW_CLASS = 'flex min-w-0 items-center gap-2 leading-[18px]'
export const THREAD_CARD_HEADER_PREVIEW_CLASS = 'min-w-0 flex-1 truncate text-[13px] leading-[18px]'

const isSlashCommandValue = (value: string): boolean => {
  if (!value || value.includes('\n') || /^\s/.test(value)) {
    return false
  }

  return value.trimStart().startsWith('/')
}

const findAutocompleteNodeMatch = (nodes: SlashCommandAutocompleteNode[], token: string): SlashCommandAutocompleteNode | null => {
  const normalizedToken = token.toLowerCase()
  const exactLiteral = nodes.find((node) => (node.kind ?? 'literal') === 'literal' && node.value.toLowerCase() === normalizedToken)
  if (exactLiteral) return exactLiteral

  return nodes.find((node) => (node.kind ?? 'literal') === 'placeholder') || null
}

export const getSlashCommandCompletion = (value: string, commands: SlashCommandOption[]): SlashCommandCompletion | null => {
  if (!isSlashCommandValue(value)) {
    return null
  }

  const trailingSpace = /\s$/.test(value)
  const trimmed = value.trim()
  if (!trimmed.startsWith('/')) return null

  const tokens = trimmed.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null

  const currentIndex = trailingSpace ? tokens.length : tokens.length - 1
  const currentToken = trailingSpace ? '' : (tokens[currentIndex] || '')

  if (currentIndex === 0) {
    const normalizedPrefix = currentToken.toLowerCase()
    const suggestions = commands
      .filter((command) => command.name.toLowerCase().startsWith(normalizedPrefix))
      .map((command) => ({
        key: command.name,
        label: command.name,
        description: command.description,
        usage: command.usage,
        insertValue: command.name,
        requiresSession: command.requiresSession,
      }))

    return {
      suggestions,
      hints: [],
      tokens,
      currentIndex,
      trailingSpace,
    }
  }

  const command = commands.find((item) => item.name.toLowerCase() === tokens[0].toLowerCase())
  if (!command) {
    return {
      suggestions: [],
      hints: [],
      tokens,
      currentIndex,
      trailingSpace,
    }
  }

  let candidateNodes = command.autocomplete?.children || []
  let matchedNode: SlashCommandAutocompleteNode | null = null

  for (const token of tokens.slice(1, currentIndex)) {
    const nextNode = findAutocompleteNodeMatch(candidateNodes, token)
    if (!nextNode) {
      candidateNodes = []
      matchedNode = null
      break
    }
    matchedNode = nextNode
    candidateNodes = nextNode.children || []
  }

  const normalizedPrefix = currentToken.toLowerCase()
  const suggestions = candidateNodes
    .filter((node) => (node.kind ?? 'literal') === 'literal')
    .filter((node) => node.value.toLowerCase().startsWith(normalizedPrefix))
    .map((node) => ({
      key: `${tokens[0]}:${node.value}`,
      label: node.value,
      description: node.description,
      usage: node.usage || null,
      insertValue: node.insertValue || node.value,
    }))

  const placeholderHints = candidateNodes
    .filter((node) => (node.kind ?? 'literal') === 'placeholder')
    .map((node) => ({
      key: `${tokens[0]}:hint:${node.value}`,
      label: node.value,
      description: node.description,
      usage: node.usage || null,
    }))

  const fallbackHints = placeholderHints.length === 0 && suggestions.length === 0 && (matchedNode?.usage || command.usage)
    ? [{
        key: `${tokens[0]}:usage`,
        label: t('composer.commands.usage'),
        description: matchedNode?.description || command.description,
        usage: matchedNode?.usage || command.usage || null,
      }]
    : []

  return {
    suggestions,
    hints: placeholderHints.length > 0 ? placeholderHints : fallbackHints,
    tokens,
    currentIndex,
    trailingSpace,
  }
}

const isRestPlaceholder = (node: SlashCommandAutocompleteNode) => /\.\.\.[>\]]*$/.test(node.value)

/**
 * Whether the text already is a whole command the server can run: a known head, every typed word
 * a command word, option or argument, an executable command reached, no required argument and
 * no option value still missing. Enter then runs it instead of applying the highlighted
 * suggestion. Words are matched exactly; anything unsure counts as not complete.
 */
export const isSlashCommandComplete = (value: string, commands: SlashCommandOption[]): boolean => {
  if (!isSlashCommandValue(value)) return false
  const tokens = value.trim().split(/\s+/).filter(Boolean)
  const command = commands.find(item => item.name === tokens[0])
  if (!command) return false
  let executable = !!command.usage
  let level = command.autocomplete?.children || []
  // An option that takes a value, waiting for it.
  let pendingOption: SlashCommandAutocompleteNode | null = null
  const isLiteral = (node: SlashCommandAutocompleteNode) => (node.kind ?? 'literal') === 'literal'
  // A listed value must be given whole; a free value needs only to be there.
  const fitsOption = (option: SlashCommandAutocompleteNode, value: string) => {
    const values = (option.children || []).filter(isLiteral)
    return values.length > 0 ? values.some(node => node.value === value) : value.length > 0
  }
  for (const token of tokens.slice(1)) {
    if (pendingOption) {
      if (!fitsOption(pendingOption, token)) return false
      pendingOption = null
      continue
    }
    const literal = level.find(node => isLiteral(node) && node.value === token)
    if (literal?.value.startsWith('--')) {
      if ((literal.children?.length ?? 0) > 0) pendingOption = literal
      continue
    }
    if (literal) {
      executable ||= !!literal.usage
      level = literal.children || []
      continue
    }
    if (token.startsWith('--')) {
      // `--name=value` gives an option and its value in one word.
      const separator = token.indexOf('=')
      const option = separator > 0 ? level.find(node => isLiteral(node) && node.value === token.slice(0, separator)) : undefined
      if (option && fitsOption(option, token.slice(separator + 1))) continue
      return false
    }
    const placeholder = level.find(node => node.kind === 'placeholder')
    if (!placeholder) return false
    if (isRestPlaceholder(placeholder)) return executable
    level = placeholder.children || []
  }
  return executable && !pendingOption
    && !level.some(node => node.kind === 'placeholder' && !node.value.startsWith('['))
}

/**
 * The suggestion highlighted when the slash text changes: the one that is exactly the word being
 * typed, so Enter runs what is highlighted; none after a whole command and a space, where Enter
 * runs the command; otherwise the first.
 */
export const defaultSlashSuggestionIndex = (completion: SlashCommandCompletion, complete: boolean): number => {
  if (completion.suggestions.length === 0) return 0
  if (completion.trailingSpace) return complete ? -1 : 0
  const exact = completion.suggestions.findIndex(item => item.insertValue === completion.tokens[completion.currentIndex])
  return exact >= 0 ? exact : 0
}

/**
 * Whether Enter runs the slash text rather than applying the highlighted suggestion: the text is a
 * whole command, the user has not chosen a suggestion with the arrow keys, and nothing else is
 * highlighted (no suggestion, or exactly the word already typed).
 */
export const slashEnterRunsCommand = (completion: SlashCommandCompletion, complete: boolean, highlightedIndex: number, chosen: boolean): boolean => {
  if (!complete || chosen) return false
  const highlighted = completion.suggestions[highlightedIndex]
  return !highlighted || (!completion.trailingSpace && highlighted.insertValue === completion.tokens[completion.currentIndex])
}

export const applySlashCommandSuggestion = (completion: SlashCommandCompletion, suggestion: SlashCommandSuggestion): string => {
  const nextTokens = completion.trailingSpace
    ? [...completion.tokens, suggestion.insertValue]
    : [...completion.tokens.slice(0, completion.currentIndex), suggestion.insertValue]

  return `${nextTokens.join(' ')} `
}

export const getCollapsedReasoningPreview = (thinking: string): string => {
  const lines = thinking
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)

  return lines.length > 0 ? lines[lines.length - 1] : thinking.trim()
}

export const parseAnsi = (text: string): ReactNode[] => {
  const ansiRegex = /\x1b\[([0-9;]+)m/g
  const parts: ReactNode[] = []
  let lastIndex = 0
  let currentStyles: string[] = []

  const ansiToStyle = (code: string): string[] => {
    const codes = code.split(';').map(Number)
    const styles: string[] = []

    for (const c of codes) {
      if (c === 0) return []
      if (c === 1) styles.push('font-weight: bold')
      if (c === 3) styles.push('font-style: italic')
      if (c === 4) styles.push('text-decoration: underline')

      if (c === 30) styles.push('color: #000')
      if (c === 31) styles.push('color: #e74c3c')
      if (c === 32) styles.push('color: #2ecc71')
      if (c === 33) styles.push('color: #f39c12')
      if (c === 34) styles.push('color: #3498db')
      if (c === 35) styles.push('color: #9b59b6')
      if (c === 36) styles.push('color: #1abc9c')
      if (c === 37) styles.push('color: #bdc3c7')
      if (c === 39) styles.push('color: inherit')

      if (c === 90) styles.push('color: #7f8c8d')
      if (c === 91) styles.push('color: #ff6b6b')
      if (c === 92) styles.push('color: #51cf66')
      if (c === 93) styles.push('color: #ffd43b')
      if (c === 94) styles.push('color: #74c0fc')
      if (c === 95) styles.push('color: #da77f2')
      if (c === 96) styles.push('color: #3bc9db')
      if (c === 97) styles.push('color: #f1f3f5')
    }

    return styles
  }

  let match: RegExpExecArray | null
  while ((match = ansiRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const textBefore = text.substring(lastIndex, match.index)
      if (currentStyles.length > 0) {
        parts.push(
          <span key={parts.length} style={{ display: 'inline' }}>
            {textBefore.split('\n').map((line, idx) => (
              <span key={idx}>{line}{idx < textBefore.split('\n').length - 1 ? <br /> : null}</span>
            ))}
          </span>
        )
      } else {
        parts.push(textBefore.split('\n').map((line, idx) => (
          <span key={`${parts.length}-${idx}`}>{line}{idx < textBefore.split('\n').length - 1 ? <br /> : null}</span>
        )))
      }
    }

    const newStyles = ansiToStyle(match[1])
    currentStyles = newStyles.length === 0 ? [] : newStyles
    lastIndex = ansiRegex.lastIndex
  }

  if (lastIndex < text.length) {
    const remaining = text.substring(lastIndex)
    if (currentStyles.length > 0) {
      parts.push(
        <span key={parts.length} style={{ display: 'inline' }}>
          {remaining.split('\n').map((line, idx) => (
            <span key={idx}>{line}{idx < remaining.split('\n').length - 1 ? <br /> : null}</span>
          ))}
        </span>
      )
    } else {
      parts.push(remaining.split('\n').map((line, idx) => (
        <span key={`${parts.length}-${idx}`}>{line}{idx < remaining.split('\n').length - 1 ? <br /> : null}</span>
      )))
    }
  }

  return parts.length > 0 ? parts : [text]
}

const toolIcons: Record<string, LucideIcon> = {
  reasoning: Brain,
  'web-search': Search,
  'ctx-block': BookOpen,
  read: BookOpen,
  write: Pencil,
  edit: Pencil,
  apply_patch: Wrench,
  apply_patch_memory: Wrench,
  exec: Terminal,
  send_to_session: MessagesSquare,
  'system-event': Bell,
  'system-inter-agent': MessagesSquare,
  'system-timer': Timer,
  'system-trigger': Zap,
  'system-background': Bot,
  'system-onboot': Power,
  'system-snapshot': Camera,
  'system-session-boundary': SeparatorHorizontal,
  'system-goal-reminder': Target,
  'system-task-reminder': ClipboardList,
  'system-child-reminder': BellRing,
  'system-system-prompt': ScrollText,
  'system-managed-session': Workflow,
  'system-session-event': GitFork,
  'system-btw': MessagesSquare,
  'system-system-delivered': Inbox,
  'system-system': Info,
}

export const getToolIcon = (name: string, fallback: LucideIcon = Wrench) => toolIcons[name] || fallback

export type ToolTagTone = 'neutral' | 'success' | 'error' | 'system'

export interface ToolTagItem {
  name: string
  label?: string
  tone?: ToolTagTone
  toolCall?: boolean
}

const toolTagToneClasses: Record<ToolTagTone, string> = {
  neutral: 'border-fw-border-strong bg-fw-neutral-surface text-fw-text dark:border-fw-border-strong dark:bg-fw-canvas/60 dark:text-fw-text',
  success: 'border-fw-tool-border bg-fw-tool-surface text-fw-tool dark:border-fw-tool-border dark:bg-fw-tool-surface-strong/20 dark:text-fw-tool',
  error: 'border-fw-danger-border bg-fw-danger-surface text-fw-danger dark:border-fw-danger-border dark:bg-fw-danger-surface-strong/20 dark:text-fw-danger',
  system: 'border-fw-system-border bg-fw-system-surface-strong text-fw-system-accent dark:bg-fw-system-surface/20',
}

export const ToolTag = ({ name, label = name, tone = 'neutral', className = '', iconName, toolCall = false }: { name: string; label?: string; tone?: ToolTagTone; className?: string; iconName?: string; toolCall?: boolean }) => {
  const reasoningTag = name === 'reasoning' && !toolCall
  const visibleLabel = reasoningTag ? label.match(/×\d+$/)?.[0] : label
  const resolvedIconName = iconName || name
  // Failed calls carry a failure mark, not only the red tone.
  const failed = tone === 'error' && toolCall
  const Icon = failed ? CircleX : getToolIcon(resolvedIconName, iconName?.startsWith('system-') ? Bell : Wrench)
  const failedLabel = failed ? t('timeline.toolTag.failed', { label }) : undefined

  return (
    <span role={reasoningTag || failed ? 'img' : undefined} title={reasoningTag ? label : failedLabel} aria-label={reasoningTag ? label : failedLabel} data-tool-tag-tone={tone} data-tool-call-tag={toolCall || undefined} className={`inline-flex h-[18px] items-center gap-1 whitespace-nowrap rounded-md border px-1.5 text-[10px] font-semibold ${toolCall ? '' : 'uppercase'} tracking-wide leading-none align-middle ${toolTagToneClasses[tone]} ${className}`.trim()}>
      <Icon size={12} aria-hidden={reasoningTag || undefined} />
      {visibleLabel && <span>{visibleLabel}</span>}
    </span>
  )
}

export const ToolTagList = ({ items }: { items: ToolTagItem[] }) => (
  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
    {items.map((item, idx) => (
      <ToolTag key={`${item.name}-${idx}`} name={item.name} label={item.label} tone={item.tone} toolCall={item.toolCall} />
    ))}
  </div>
)

/** Collapses repeated tags of the same kind into `name ×N`, most frequent first. Errored calls count separately from successful ones. */
export const summarizeToolTagCounts = (items: ToolTagItem[]): ToolTagItem[] => {
  const order: string[] = []
  const byKey = new Map<string, { name: string; label: string; count: number; tone: ToolTagTone; toolCall?: boolean }>()

  items.forEach((item) => {
    const label = item.label || item.name
    const isError = item.tone === 'error'
    const key = `${item.toolCall ? 'tool' : 'thread'}:${isError ? 'error' : 'ok'}:${label}`
    const existing = byKey.get(key)
    if (!existing) {
      order.push(key)
      byKey.set(key, { name: item.name, label, count: 1, toolCall: item.toolCall, tone: isError ? 'error' : item.tone || 'neutral' })
      return
    }

    existing.count += 1
    if (!isError && item.tone === 'success' && existing.tone === 'neutral') {
      existing.tone = 'success'
    }
  })

  return order
    .map((key, idx) => ({ idx, entry: byKey.get(key)! }))
    .sort((a, b) => b.entry.count - a.entry.count || a.idx - b.idx)
    .map(({ entry }) => ({
      name: entry.name,
      label: `${entry.label} ×${entry.count}`,
      tone: entry.tone,
      toolCall: entry.toolCall,
    }))
}

export const SessionHashLink = ({ sessionId, displayName, className = '' }: { sessionId: string; displayName?: string; className?: string }) => (
  <a
    href={`#session/${encodeURIComponent(sessionId)}`}
    className={`foxwarm-session-hash-link ${displayName ? '' : 'font-mono'} underline decoration-dotted underline-offset-2 hover:text-fw-accent dark:hover:text-fw-accent ${className}`.trim()}
    title={t('timeline.openSession', { sessionId })}
  >
    {displayName || sessionId}
  </a>
)

export const renderSystemTextWithSessionLinks = (text: string) => {
  return parseSessionLinkText(text).map((segment, index) => {
    if (segment.type === 'text') {
      return segment.text
    }
    return (
      <span key={`session-link-${index}`}>
        {segment.text}<SessionHashLink sessionId={segment.sessionId} />
      </span>
    )
  })
}

const normalizePatchNewlines = (text: string) => text.replace(/\r\n/g, '\n')

const extractPatchEnvelope = (input: string): string => {
  const normalized = normalizePatchNewlines(input)
  const beginIndex = normalized.indexOf('*** Begin Patch')
  const endIndex = normalized.lastIndexOf('*** End Patch')

  if (beginIndex !== -1 && endIndex !== -1 && endIndex >= beginIndex) {
    return normalized.slice(beginIndex, endIndex + '*** End Patch'.length).trim()
  }

  return normalized.trim()
}

const parsePatchUpdateSection = (lines: string[], filePath: string): PatchPreviewHunk[] => {
  const hunks: PatchPreviewHunk[] = []
  let i = 0

  while (i < lines.length) {
    while (i < lines.length && lines[i].trim() === '') i++
    if (i >= lines.length) break

    const anchors: string[] = []
    while (i < lines.length && lines[i].startsWith('@@')) {
      anchors.push(lines[i].slice(2).trim())
      i++
    }

    const hunkLines: string[] = []

    while (i < lines.length) {
      const line = lines[i]

      if (line.startsWith('@@')) {
        break
      }

      if (line === '*** End of File') {
        i++
        break
      }

      if (line.trim() === '') {
        let j = i + 1
        while (j < lines.length && lines[j].trim() === '') j++
        if (j >= lines.length || lines[j].startsWith('@@')) {
          i = j
          break
        }
      }

      hunkLines.push(line)
      i++
    }

    if (anchors.length === 0 && hunkLines.length === 0) {
      throw new Error(`Invalid apply_patch input for ${filePath}: empty update hunk.`)
    }

    hunks.push({ anchors, lines: hunkLines })
  }

  if (hunks.length === 0) {
    throw new Error(`Invalid apply_patch input for ${filePath}: update section must include at least one hunk.`)
  }

  return hunks
}

const parsePatchAddSection = (lines: string[], filePath: string): string[] => {
  const contentLines: string[] = []

  for (const line of lines) {
    if (line === '') {
      contentLines.push('')
      continue
    }

    if (!line.startsWith('+')) {
      throw new Error(`Invalid apply_patch input for ${filePath}: add file lines must start with '+'.`)
    }

    contentLines.push(line.slice(1))
  }

  return contentLines
}

export const parseApplyPatchPreview = (input?: string): PatchPreviewOperation[] => {
  if (!input || typeof input !== 'string' || !input.trim()) {
    return []
  }

  const envelope = extractPatchEnvelope(input)
  const lines = envelope.split('\n')
  const hasEnvelope = lines[0] === '*** Begin Patch' && lines[lines.length - 1] === '*** End Patch'
  const body = hasEnvelope ? lines.slice(1, -1) : lines
  const operations: PatchPreviewOperation[] = []
  let i = 0

  const isFileHeader = (line: string) => (
    line.startsWith('*** Update File: ') ||
    line.startsWith('*** Add File: ') ||
    line.startsWith('*** Delete File: ')
  )

  while (i < body.length) {
    while (i < body.length && body[i].trim() === '') i++
    if (i >= body.length) break

    const match = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(body[i])
    if (!match) {
      throw new Error(`Invalid apply_patch input: expected file action header, got: ${body[i]}`)
    }

    const action = match[1].toLowerCase() as 'update' | 'add' | 'delete'
    const filePath = match[2].trim()
    i++

    const sectionLines: string[] = []
    while (i < body.length && !isFileHeader(body[i])) {
      sectionLines.push(body[i])
      i++
    }

    if (action === 'update') {
      operations.push({ action, filePath, hunks: parsePatchUpdateSection(sectionLines, filePath) })
    } else if (action === 'add') {
      operations.push({ action, filePath, lines: parsePatchAddSection(sectionLines, filePath) })
    } else {
      operations.push({ action, filePath })
    }
  }

  if (operations.length === 0) {
    throw new Error('Invalid apply_patch input: patch contains no file operations.')
  }

  return operations
}

export const buildPatchHunkSnippets = (hunk: PatchPreviewHunk): { oldText: string; newText: string } => {
  const oldLines: string[] = []
  const newLines: string[] = []

  for (const line of hunk.lines) {
    if (line.startsWith('-')) {
      oldLines.push(line.slice(1))
      continue
    }
    if (line.startsWith('+')) {
      newLines.push(line.slice(1))
      continue
    }

    const contextLine = line.startsWith(' ') ? line.slice(1) : line
    oldLines.push(contextLine)
    newLines.push(contextLine)
  }

  return {
    oldText: oldLines.join('\n'),
    newText: newLines.join('\n'),
  }
}

export { Diff }
