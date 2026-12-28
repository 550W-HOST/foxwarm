import { memo, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { normalizeCodePath } from '../vscodeWeb'
import { isAgentFolderNode } from '../codeFileLinks'
import type { ReactNode } from 'react'
import { FileJson, Download, Timer, Copy, Check, Image as ImageIcon, Music } from 'lucide-react'
import {
  IconToggleButton,
  copyTextToClipboard,
  MiniToggleButton,
  ToolTag,
  ToolTagList,
  THREAD_CARD_HEADER_PREVIEW_CLASS,
  THREAD_CARD_HEADER_ROW_CLASS,
  SessionHashLink,
  buildPatchHunkSnippets,
  clampContentStyle,
  formatToolLabel,
  getToolResponseStatus,
  formatCompactObjectPreview,
  renderSystemTextWithSessionLinks,
  summarizeToolTagCounts,
  parseApplyPatchPreview,
  type FunctionCall,
  type FunctionResponse,
  type Message,
  type MessagePart,
  type ToolScriptSubCall,
  type ToolTagItem,
} from './chatShared'
import { ToolCallActivityContext } from './ToolCallActivityContext'
import { ToolScriptProgressContext } from './ToolScriptProgressContext'
import FileViewerDialog from './FileViewerDialog'
import { toolActivitySummary, toolActivityTarget } from '../../../shared/src/toolActivity'
import { isStreamingAssistantDraftMeta, shouldUseStreamingToolPlaceholder } from '../../../shared/src/webuiToolRendering'
import { dumpToolYaml } from '../../../shared/src/toolResponseYaml'
import { formatToolArguments, formatToolArgumentValue, formatToolResponsePayload, formatToolScriptExecutionResponse } from '../../../shared/src/toolResponseFormatting'
import ImageParts from './ImageParts'
import AudioParts, { isAudioPart } from './AudioParts'
import { SyntaxHighlightedText } from './SyntaxHighlightedText'
import { requestAgentFileDownloadUrl, requestPathDownloadUrl, triggerBrowserDownload } from './downloadShared'
import { getSendFileDownload, type ToolDownload } from './sendFileDownload'
import { LimitedDiffs, getUnifiedDiffSearchText, type DiffItem } from './DiffPreview'
import { ExecCommandText, ExecOutputText } from './ToolExecText'
import { LimitedText, OpenOutputsContext, OutputCardContext, matchAfter, type OutputMatch } from './LimitedOutput'
import { ansiText } from './outputWindow'
import { withLeadingExecLink } from './execLinks'
import { CodeFileLink, type OpenCodeFileHandler, type ResolvedCodePath } from './CodeFileLink'
import { useCodeLinkMenu } from './CodeLinkMenu'
import ThreadLineButton from './ThreadLineButton'
import { quoteSource } from './MessageQuote'
import { formatCompactDuration } from '../usageTiming'
import type { SessionSearchMatch } from './chatSessionSearch'
import { getLegacyEditLineCounts } from './legacyEditCounts'
import { useThreadCardOverflowFade } from './useThreadCardOverflowFade'
import { useThreadCardHeightTransition } from './useThreadCardHeightTransition'
import ReasoningTokenBadge from './ReasoningTokenBadge'
import { AskUserToolCard } from './QuestionCard'
import { ToolApprovalNotice } from './ApprovalCard'
import { useSessionQuestionsContext } from '../sessionQuestionsState'
import { isAskUserCall } from '../sessionQuestions'
import type { ReasoningBadgeInfo } from './reasoningParts'
import { SentVersionButton, sentVersionTargets } from './SentVersionDialog'
import { ctlAsUnified, ctlCommandText, ctlConcrete, ctlSummary } from '../ctlCall'
import { useI18n } from '../i18n/react'
import { t } from '../i18n/core'
import { toolCallStatedSummary, toolCallTitleSource, useToolCardTitleMode } from '../toolCardTitles'

// The same text the model receives for this result (see the shared formatter).
const formatToolResponseText = (resp: FunctionResponse): string => resp.__meta?.toolScriptSubCalls !== undefined
  ? formatToolScriptExecutionResponse(resp.response)
  : formatToolResponsePayload(resp.response)

// A non-blank string stays raw; anything else is an argument value in YAML flow (`''`, `{TOKEN: gh}`).
const argumentValue = (value: unknown): string => typeof value !== 'string'
  ? formatToolArgumentValue(value)
  : value.trim().length > 0 ? value : dumpToolYaml(value, 0)

// The ToolScript input is the one large nested argument, so it is block YAML under its label.
// `yaml` is false for unparsable `argsJson`, which stays its raw text.
const toolScriptInputText = (key: string, value: unknown): { text: string; yaml: boolean } => {
  if (key === 'argsJson' && typeof value === 'string') {
    try { return { text: dumpToolYaml({ [key]: JSON.parse(value) }, -1), yaml: true } } catch { return { text: `${key}: ${argumentValue(value)}`, yaml: false } }
  }
  return { text: dumpToolYaml({ [key]: value === undefined ? null : value }, -1), yaml: true }
}

/** Whether `formatToolArguments(args)` writes YAML: several arguments, or a sole value that isn't a string. */
const isYamlArgumentsText = (args: unknown): boolean => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args !== undefined && typeof args !== 'string'
  const values = Object.values(args)
  return values.length > 1 || (values.length === 1 && values[0] !== undefined && typeof values[0] !== 'string')
}

/** A long text of an expanded call: its start, and the rest on request. */
const CallText = ({ text, match, slot = 'text', className = 'whitespace-pre-wrap break-all cursor-text', inset, words, language, filePath }: { text: string; match?: OutputMatch | null; slot?: string; className?: string; inset?: number; words?: boolean; language?: 'yaml'; filePath?: string }) => (
  <LimitedText text={text} match={match} slot={slot} inset={inset} words={words} render={(start, end) => <pre className={className}>{language || filePath ? <SyntaxHighlightedText text={text.slice(start, end)} language={language} filePath={filePath} /> : text.slice(start, end)}</pre>} />
)
/** Files wrap between words; a line without any breaks where it has to. */
const FILE_TEXT_CLASS = 'whitespace-pre-wrap [overflow-wrap:anywhere] text-xs bg-fw-surface dark:bg-fw-canvas p-2 rounded border border-fw-border-strong dark:border-fw-border-strong cursor-text'
/** Padding and borders of the framed text above. */
const FILE_TEXT_INSET = 18

/** Expanded argument text, highlighted where it is YAML; the text itself is `formatToolArguments`'. */
const ToolArgumentsText = memo(function ToolArgumentsText({ args, match }: { args: unknown; match?: OutputMatch | null }) {
  const text = formatToolArguments(args)
  return <div className="foxwarm-tool-args-text"><CallText text={text} match={match} language={isYamlArgumentsText(args) ? 'yaml' : undefined} /></div>
})

/** One argument value: a string as it is, anything else highlighted as the YAML flow it is written in. */
const ArgumentValueText = ({ value }: { value: unknown }) => {
  const text = argumentValue(value)
  return typeof value === 'string' && value.trim().length > 0 ? <>{text}</> : <SyntaxHighlightedText text={text} language="yaml" />
}

/** One argument partition shared by expanded rendering and its search projection. */
const executionArguments = (call: FunctionCall) => {
  const args = call.args
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { fallback: argumentValue(args) }
  const purpose = typeof args.summary === 'string' && args.summary.trim() ? args.summary as string : undefined
  const sourceKey = call.name === 'exec' ? 'command' : typeof args.code === 'string' ? 'code' : 'filePath'
  const source = typeof args[sourceKey] === 'string' ? { key: sourceKey, text: args[sourceKey] as string } : undefined
  const fields = Object.entries(args)
    .filter(([key]) => !(purpose !== undefined && key === 'summary') && key !== source?.key)
    .map(([key, value]) => key === 'args' || key === 'argsJson'
      ? { key, value, ...toolScriptInputText(key, value) }
      : { key, value, text: `${key}: ${argumentValue(value)}`, yaml: false })
  return {
    purpose,
    source,
    inputs: fields.filter(field => field.key === 'args' || field.key === 'argsJson'),
    options: fields.filter(field => field.key !== 'args' && field.key !== 'argsJson'),
  }
}

const executionArgumentsSearchText = (call: FunctionCall): string => {
  const sections = executionArguments(call)
  if (sections.fallback !== undefined) return sections.fallback
  return [
    sections.purpose,
    sections.source && (sections.source.key === 'filePath' ? `filePath: ${argumentValue(sections.source.text)}` : sections.source.text),
    ...[...sections.inputs!, ...sections.options!].map(field => field.text),
  ].filter(value => value !== undefined).join('\u0000')
}

const executionCallPreview = (call: { name: string; args?: Record<string, unknown> }, purposeOnly: boolean): string => {
  if (purposeOnly) return toolActivitySummary(call)
  const args = call.args || {}
  const source = call.name === 'exec' ? args.command
    : typeof args.code === 'string' && args.code.trim() ? args.code
    : args.filePath !== undefined ? args.filePath : args.code
  if (source === undefined) return toolActivitySummary(call)
  const text = argumentValue(source).replace(/\s+/g, ' ').trim()
  const end = /[\uD800-\uDBFF]/.test(text[198] || '') ? 198 : 199
  return text.length > 200 ? text.slice(0, end) + '…' : text
}

const CollapsedExecutionCode = ({ text, script }: { text: string; script: boolean }) => (
  <span className="whitespace-nowrap">
    {script ? <SyntaxHighlightedText text={text} filePath="script.py" /> : <ExecCommandText command={text} heredocBodyBlock={false} />}
  </span>
)

/** The command or script, highlighted; a call still being generated has no copy action yet. */
const ExecutionCode = ({ text, script, partial = false, match }: { text: string; script: boolean; partial?: boolean; match?: OutputMatch | null }) => {
  useI18n()
  const [copied, setCopied] = useState(false)
  return <div className="foxwarm-tool-execution-code relative min-w-0">
    {!partial && <div data-search-exclude className="absolute right-0 top-0">
      <IconToggleButton active={copied} title={copied ? t('common.copied') : script ? t('tools.copyScript') : t('tools.copyCommand')} onClick={async event => {
        event.stopPropagation()
        try { await copyTextToClipboard(text); setCopied(true) } catch (error) { console.error('Failed to copy tool source', error) }
      }}>{copied ? <Check size={13} /> : <Copy size={13} />}</IconToggleButton>
    </div>}
    <LimitedText text={text} match={match} slot="source" inset={partial ? 0 : 32} render={(start, end) => <pre className={`m-0 whitespace-pre-wrap break-all font-mono text-xs cursor-text ${partial ? '' : 'pr-8'}`}>{script
      ? <SyntaxHighlightedText text={text.slice(start, end)} filePath="script.py" />
      : <ExecCommandText command={text.slice(start, end)} heredocBodyBlock={false} />}</pre>} />
  </div>
}

const ExecutionArguments = ({ call, partial = false, match }: { call: FunctionCall; partial?: boolean; match?: OutputMatch | null }) => {
  // The input's YAML is written again only when the arguments change, not on every card render.
  const sections = useMemo(() => executionArguments(call), [call])
  if (sections.fallback !== undefined) return <CallText text={sections.fallback} match={match} />
  const { inputs = [], options = [] } = sections
  // In the order of `executionArgumentsSearchText`.
  const beforeInputs = [sections.purpose ?? '', sections.source?.text ?? '']
  return <div className="foxwarm-tool-execution-args space-y-2 min-w-0">
    {sections.purpose !== undefined && <div className="whitespace-pre-wrap break-all">{sections.purpose}</div>}
    {sections.source && (sections.source.key === 'filePath'
      ? <div className="whitespace-pre-wrap break-all">filePath: {argumentValue(sections.source.text)}</div>
      : <ExecutionCode text={sections.source.text} script={call.name === 'run_script'} partial={partial} match={matchAfter(match, beforeInputs[0])} />)}
    {inputs.map((field, index) => <CallText key={field.key} slot={field.key} text={field.text} match={matchAfter(match, [...beforeInputs, ...inputs.slice(0, index).map(item => item.text)].join('\u0000'))} className="foxwarm-tool-execution-input m-0 whitespace-pre-wrap break-all cursor-text" language={field.yaml ? 'yaml' : undefined} />)}
    {options.length > 0 && <div className="foxwarm-tool-execution-options flex flex-wrap gap-x-4 gap-y-1 text-fw-text-muted">{options.map(field => <div key={field.key} className="whitespace-pre-wrap break-all"><span className="text-fw-syntax-property">{field.key}</span>: <ArgumentValueText value={field.value} /></div>)}</div>}
  </div>
}

/** Search the same expanded text surfaces as a Tool card, never its raw JSON view or response metadata. */
export const getToolCallSearchText = (stored: FunctionCall): string => {
  const command = ctlCommandText(stored)
  const call = ctlConcrete(stored)
  const summary = ctlSummary(stored)
  if (command && call.name !== 'ctl') return `${summary !== undefined ? `${summary}\u0000` : ''}ctl ${command}\u0000${getToolCallSearchText(call)}`
  if (call.argsParseError && typeof call.rawArgsText === 'string') return call.rawArgsText
  const args = call.args || {}
  if (call.name === 'read') return `${args.filePath || ''}${args.startLine || args.endLine ? ` (lines ${args.startLine || 1}-${args.endLine || 'end'})` : ''}`
  if (call.name === 'write') return [args.filePath, args.content].filter(value => typeof value === 'string').join('\u0000')
  if (hasEditBatch(call)) return [args.filePath, ...args.edits.map((edit: EditItem) => getUnifiedDiffSearchText(edit.oldText, edit.newText, edit.oldTextEnd))].join('\u0000')
  if (isLegacyDiffToolName(call.name) && hasLegacyDiffPayload(call)) return [args.filePath, getUnifiedDiffSearchText(args.oldText, args.newText, args.oldTextEnd)].join('\u0000')
  if (isPatchCall(call)) {
    try {
      return parseApplyPatchPreview(patchText(call)).flatMap(operation => [
        operation.filePath,
        ...(operation.action === 'update' ? operation.hunks.flatMap(hunk => {
          const snippets = buildPatchHunkSnippets(hunk)
          return [...hunk.anchors, getUnifiedDiffSearchText(snippets.oldText, snippets.newText)]
        }) : operation.action === 'add' ? operation.lines : []),
      ]).join('\u0000')
    } catch { return String(patchText(call) || formatToolArguments(args)) }
  }
  if (call.name === 'exec' || call.name === 'run_script') return executionArgumentsSearchText(call)
  if (call.name === 'send_to_session') return [args.sessionId, formatToolArgumentValue(args.message)].join('\u0000')
  if (call.name === 'create_child_session') return [args.suffix, args.taskId, args.agentName, args.displayName, args.node, args.currentSessionTurnAction ?? args.afterSend, typeof args.model === 'object' ? formatToolArgumentValue(args.model) : args.model, typeof args.forceModel === 'object' ? formatToolArgumentValue(args.forceModel) : args.forceModel, args.message].filter(value => typeof value === 'string').join('\u0000')
  return formatToolArguments(call.name === 'session' ? call.args || { action: 'status' } : mcpToolArgs(call) ?? call.args)
}

export const getToolResponseSearchText = (stored: FunctionResponse, call?: FunctionCall): string => {
  const concrete = stored.name === 'ctl' && call ? ctlConcrete(call) : undefined
  const resp = concrete && concrete.name !== 'ctl' ? { ...stored, name: concrete.name } : stored
  if (resp.name === 'read') {
    const content = resp.response?.content ?? resp.response?.output
    return typeof content === 'string' ? content : content !== undefined ? formatCompactObjectPreview(content) : formatToolResponseText(resp)
  }
  if (resp.name === 'exec' && typeof resp.response?.output === 'string') {
    return resp.response.output.replace(/\x1b\[[0-9;]+m/g, '')
  }
  if (TOOLSCRIPT_TOOL_NAMES.has(resp.name) || resp.__meta?.toolScriptSubCalls !== undefined) return formatToolResponseText({ ...resp, response: stripToolScriptSubCallsFromResponse(resp.response) })
  return formatToolResponseText(resp)
}

const getToolInvocationDuration = (timing: FunctionResponse['executionTiming']): number | null => {
  if (!timing || typeof timing !== 'object'
    || typeof timing.startedAt !== 'number' || !Number.isFinite(timing.startedAt) || timing.startedAt < 0
    || typeof timing.completedAt !== 'number' || !Number.isFinite(timing.completedAt) || timing.completedAt < timing.startedAt
    || typeof timing.durationMs !== 'number' || !Number.isFinite(timing.durationMs) || timing.durationMs < 0) return null
  return timing.durationMs
}

const ToolDownloadButton = memo(function ToolDownloadButton({ url, fileName, agentFile }: ToolDownload) {
  useI18n()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const download = async () => {
    if (pending) return
    setPending(true); setError('')
    try {
      triggerBrowserDownload(await (agentFile ? requestAgentFileDownloadUrl(url) : requestPathDownloadUrl(url)), fileName)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('timeline.files.downloadUnavailable'))
    } finally {
      setPending(false)
    }
  }
  return (
    <span>
      <button
        type="button"
        data-search-exclude
        disabled={pending}
        onClick={(e) => {
          e.stopPropagation()
          void download()
        }}
        className="inline-flex items-center gap-1 rounded-lg border border-fw-accent-border bg-fw-accent-surface px-2 py-1 text-xs font-medium text-fw-accent hover:bg-fw-accent-surface dark:border-fw-accent-border dark:bg-fw-accent-surface-strong/20 dark:text-fw-accent dark:hover:bg-fw-accent-surface-strong/30"
      >
        <Download size={12} />
        <span>{fileName ? t('timeline.files.download', { name: fileName }) : t('tools.downloadFile')}</span>
      </button>
      {error && <span role="alert" className="ml-2 text-xs text-fw-warning">{error}</span>}
    </span>
  )
})

type ToolThreadTone = 'neutral' | 'success' | 'error'

const toolThreadLineToneClasses: Record<ToolThreadTone, string> = {
  neutral: 'text-fw-text hover:text-fw-text-muted focus-visible:text-fw-text-muted dark:text-fw-text dark:hover:text-fw-text-muted dark:focus-visible:text-fw-text-muted',
  success: 'text-fw-tool hover:text-fw-tool focus-visible:text-fw-tool dark:text-fw-tool dark:hover:text-fw-tool dark:focus-visible:text-fw-tool',
  error: 'text-fw-danger hover:text-fw-danger focus-visible:text-fw-danger dark:text-fw-danger dark:hover:text-fw-danger dark:focus-visible:text-fw-danger',
}

const toolSurfaceToneClasses: Record<ToolThreadTone, string> = {
  neutral: 'my-0.5 bg-fw-neutral-surface/45 dark:bg-fw-surface/20',
  success: 'my-0.5 bg-fw-tool-surface/55 dark:bg-fw-tool-surface/10',
  error: 'my-0.5 bg-fw-danger-surface/55 dark:bg-fw-danger-surface-strong/10',
}

const toolHeaderToneClasses: Record<ToolThreadTone, string> = {
  neutral: '-ml-2 bg-fw-neutral-border/80 pl-2 pr-0 py-1 dark:bg-fw-surface-raised/25',
  success: '-ml-2 bg-fw-tool-surface/80 pl-2 pr-0 py-1 dark:bg-fw-tool-surface/20',
  error: '-ml-2 bg-fw-danger-surface/85 pl-2 pr-0 py-1 dark:bg-fw-danger-surface-strong/20',
}

export const ToolGroupSummaryCard = memo(function ToolGroupSummaryCard({ items, onExpand, expanded = false, headerEnd, children }: {
  items: ToolTagItem[]
  /** Ends the header line: the collapsed group's usage badge. */
  headerEnd?: ReactNode
  onExpand: () => void
  expanded?: boolean
  children?: ReactNode
}) {
  useI18n()
  const countedItems = useMemo(() => summarizeToolTagCounts(items).map(item => item.toolCall && item.tone === 'success' ? { ...item, tone: 'neutral' as const } : item), [items])
  return (
    <div
      data-tool-group-card
      data-group-expanded={expanded}
      className={`foxwarm-tool-card foxwarm-tool-group-card foxwarm-tool-tone-neutral group relative min-w-0 max-w-full pl-2 pr-2 text-xs text-fw-text-muted ${expanded ? 'pb-1' : 'cursor-pointer hover:text-fw-text-muted dark:hover:text-fw-text-strong [&_*]:cursor-pointer'} ${toolSurfaceToneClasses.neutral}`}
      onClick={!expanded ? onExpand : undefined}
    >
      <ThreadLineButton
        expanded={expanded}
        onToggle={onExpand}
        label={expanded ? t('tools.collapseGroup') : t('tools.expandGroup')}
        className={toolThreadLineToneClasses.neutral}
      />
      <div
        data-tool-header-tone="neutral"
        className={`foxwarm-tool-header foxwarm-tool-group-header -ml-2 -mr-2 flex min-w-0 items-start gap-2 pr-2 ${toolHeaderToneClasses.neutral} ${expanded ? 'cursor-pointer' : ''}`}
        onClick={expanded ? (event) => { event.stopPropagation(); onExpand() } : undefined}
      >
        <ToolTagList items={countedItems} />
        {headerEnd && <span className="ml-auto flex shrink-0 items-center">{headerEnd}</span>}
      </div>
      {expanded && <div className="foxwarm-tool-group-body mt-1 min-w-0 max-w-full pl-2">{children}</div>}
    </div>
  )
})

const getToolDisplayLabel = (call: FunctionCall): string => formatToolLabel(call.name, call.args)

const getToolPairStatus = (responses: FunctionResponse[], imageParts: MessagePart[] = []): 'success' | 'error' | 'neutral' => {
  if (responses.some((resp) => getToolResponseStatus(resp) === 'error')) {
    return 'error'
  }
  if (responses.length > 0 || imageParts.length > 0) {
    return 'success'
  }
  return 'neutral'
}

const COLLAPSED_TOOL_RESULT_PREVIEW_MAX_CHARS = 800

const truncateToolResultPreview = (text: string): string => {
  if (text.length <= COLLAPSED_TOOL_RESULT_PREVIEW_MAX_CHARS) return text
  return `${text.slice(0, COLLAPSED_TOOL_RESULT_PREVIEW_MAX_CHARS)}...`
}

const renderTextResult = (text: string, expanded: boolean, match?: OutputMatch | null): ReactNode => expanded
  ? <LimitedText slot="result" keepEnd text={text} match={match} className="whitespace-pre-wrap break-all cursor-text" render={(start, end) => text.slice(start, end)} />
  : <div className="whitespace-pre-wrap break-all cursor-text">{truncateToolResultPreview(text)}</div>

/** An exec result: styled output, with the exec ID at its start as a link. */
const ExecResult = ({ output, command, match }: { output: string; command?: string; match?: OutputMatch | null }) => {
  const { text, styled } = useMemo(() => ansiText(output), [output])
  return <LimitedText slot="result" keepEnd text={text} match={match} className="whitespace-pre-wrap break-all cursor-text" style={{ lineHeight: '1.3em' }} render={(start, end) => {
    const part = styled(start, end), content = (rest: string) => <ExecOutputText text={rest} source={output} command={command} />
    return start === 0 ? withLeadingExecLink(part, 'receipt', content) : content(part)
  }} />
}

export type { OpenCodeFileHandler } from './CodeFileLink'

type DisplayResolvedPaths = NonNullable<FunctionResponse['__meta']>['resolvedPaths']
type EditItem = { oldText: string; oldTextEnd?: string; newText: string; replaceAll?: boolean }
type CallDisplayOptions = {
  partial?: boolean
  purposeOnly?: boolean
  onOpenCodeFile?: OpenCodeFileHandler
  resolvedPaths?: DisplayResolvedPaths
  replacedLines?: NonNullable<FunctionResponse['__meta']>['replacedLines']
}

const spanLineCount = (ranges: CallDisplayOptions['replacedLines'], index: number): number | undefined => {
  const range = ranges?.find(item => item?.editIndex === index)
  return range && Number.isSafeInteger(range.startLine) && Number.isSafeInteger(range.endLine)
    && range.startLine > 0 && range.endLine >= range.startLine ? range.endLine - range.startLine + 1 : undefined
}

const editLineCounts = (edit: EditItem, removed?: number) => {
  if (typeof edit.oldTextEnd !== 'string') return getLegacyEditLineCounts(edit.oldText, edit.newText)
  if (removed === undefined) return { removed: 0, added: 0 }
  return { removed, added: getLegacyEditLineCounts('', edit.newText.replace(/\r\n?/g, '\n')).added }
}

/** The file a path resolved to; null for a file in the Agent's folder (`@agent`), which is no Node's. */
const resolvedCodePath = (paths: DisplayResolvedPaths | undefined, raw: unknown, index = 0): ResolvedCodePath | null | undefined => {
  if (typeof raw !== 'string') return undefined
  const match = paths?.[index]
  if (!match || match.raw !== raw) return undefined
  if (isAgentFolderNode(match.nodeId)) return null
  if (typeof match.resolved !== 'string' || !normalizeCodePath(match.resolved)
    || typeof match.nodeId !== 'string') return undefined
  return { nodeId: match.nodeId, resolvedPath: match.resolved }
}

/**
 * A direct file-tool path. Collapsed headers keep plain text so the whole surface toggles the
 * card; in an expanded card the path itself is the Code link.
 */
const ToolCodePath = memo(function ToolCodePath({ filePath, lines, onOpenCodeFile, target, prefix, collapsed = false }: {
  filePath?: unknown
  lines?: { startLine?: number; endLine?: number }
  onOpenCodeFile?: OpenCodeFileHandler
  // null: an Agent-folder file, shown as a plain path.
  target?: ResolvedCodePath | null
  prefix?: string
  collapsed?: boolean
}) {
  useI18n()
  const pathFade = useThreadCardOverflowFade<HTMLSpanElement>('right', collapsed)
  const codeLinks = useCodeLinkMenu(onOpenCodeFile)
  const displayPath = typeof filePath === 'string' ? filePath : t('tools.pathUnavailable')
  const canOpenCode = !collapsed && target !== null && typeof filePath === 'string' && !!codeLinks.activate && (!!target || !!normalizeCodePath(filePath))
  const layoutClass = collapsed
    ? 'foxwarm-tool-code-path-collapsed min-w-0 max-w-full truncate whitespace-nowrap'
    : 'min-w-0 max-w-full whitespace-normal break-words'
  const pathClass = collapsed
    ? 'foxwarm-tool-code-path min-w-0 truncate whitespace-nowrap'
    : 'foxwarm-tool-code-path whitespace-normal break-words'
  if (!canOpenCode) return <span ref={pathFade.ref} {...pathFade.overflowFadeProps} className={`${layoutClass} ${pathClass}`}>{prefix && <span data-search-exclude>{prefix}</span>}{displayPath}</span>
  const definedLines = lines && (lines.startLine !== undefined || lines.endLine !== undefined)
    ? { ...(lines.startLine !== undefined ? { startLine: lines.startLine } : {}), ...(lines.endLine !== undefined ? { endLine: lines.endLine } : {}) }
    : undefined
  return (
    <span className={layoutClass}>
      {prefix && <span data-search-exclude>{prefix}</span>}
      <CodeFileLink label={displayPath} lines={definedLines} target={target} onActivate={codeLinks.activate!} className={pathClass}>{displayPath}</CodeFileLink>
      {codeLinks.element}
    </span>
  )
})


const isLegacyDiffToolName = (name: string): boolean => name === 'edit' || name === 'edit_memory'
const isPatchCall = (call: FunctionCall): boolean => call.name === 'apply_patch' || call.name === 'apply_patch_memory' || (call.name === 'edit' && typeof call.args?.apply_patch === 'string')
const patchText = (call: FunctionCall): string => call.name === 'edit' ? call.args.apply_patch : call.args.input
const hasEditBatch = (call: FunctionCall): boolean => call.name === 'edit' && Array.isArray(call.args?.edits) && call.args.edits.every((item: any) => item && typeof item.oldText === 'string' && typeof item.newText === 'string')
const isInterSessionToolName = (name: string): boolean => name === 'send_to_session' || name === 'create_child_session'
const isSpecialSessionAlias = (sessionId: string): boolean => sessionId === '<main>' || sessionId === '<parent>'

const hasLegacyDiffPayload = (call: FunctionCall): boolean => (
  typeof call.args.oldText === 'string' && typeof call.args.newText === 'string'
)

/** The arguments of the MCP tool a unified call names, shown as a direct call shows its own. */
const mcpToolArgs = (call: FunctionCall): Record<string, unknown> | undefined => {
  if (call.name !== 'call_tool' || !call.args || typeof call.args !== 'object') return undefined
  const toolId = typeof call.args.toolId === 'string' ? call.args.toolId.trim() : ''
  if (!(toolId ? toolId.startsWith('mcp:') : call.args.source === 'mcp')) return undefined
  const target = toolActivityTarget(call)
  return target === call ? undefined : target.args ?? {}
}

const renderToolCallPreview = (original: FunctionCall, options: CallDisplayOptions = {}): ReactNode => {
  const call = options.partial ? original : ctlAsUnified(original)
  if (call.name === 'ctl' && typeof call.args?.command === 'string') {
    const command = call.args.command.replace(/\s+/g, ' ').trim()
    return <span className="truncate font-mono" title={command}>{command}</span>
  }
  if (typeof call.argsParseError === 'string' && typeof call.rawArgsText === 'string') {
    const preview = call.rawArgsText.length > 200 ? `${call.rawArgsText.slice(0, 200)}...` : call.rawArgsText
    return <span className="truncate break-all whitespace-pre-wrap font-mono text-fw-text-muted">{preview}</span>
  }
  // A call still being generated: its raw text until it reads as arguments, then exec and run_script
  // show their purpose or source as they will, and other tools their one-line arguments.
  if (options.partial && (typeof call.args === 'string' || (call.name !== 'exec' && call.name !== 'run_script'))) {
    // A file tool shows its path as text; it becomes a link once the call is final.
    if ((call.name === 'read' || call.name === 'write' || call.name === 'edit') && typeof call.args?.filePath === 'string') {
      return <span className="truncate" title={call.args.filePath}>{call.args.filePath}</span>
    }
    const argsFormatted = typeof call.args === 'string' ? call.args : formatToolArguments(mcpToolArgs(call) ?? call.args, { singleLine: true })
    const preview = argsFormatted.length > 200 ? `${argsFormatted.slice(0, 200)}...` : argsFormatted
    return <span className="truncate break-all text-fw-text-muted">{preview || t('tools.streaming')}</span>
  }

  const target = toolActivityTarget(call)
  const mcpArgs = mcpToolArgs(call)
  if (mcpArgs) {
    const argsFormatted = formatToolArguments(mcpArgs, { singleLine: true })
    return <span className="truncate break-all">{argsFormatted.length > 200 ? `${argsFormatted.substring(0, 200)}...` : argsFormatted}</span>
  }
  if (call.name === 'call_tool' && target.name !== 'call_tool') {
    const summary = target.name === 'exec' || target.name === 'run_script' ? executionCallPreview(target, !!options.purposeOnly) : toolActivitySummary(target)
    if (original.name === 'ctl' && target.name !== 'exec' && target.name !== 'run_script') {
      const command = String(original.args?.command ?? '').replace(/\s+/g, ' ').trim()
      return <span className="truncate" title={command}>{summary || command}</span>
    }
    if (target.name === 'exec' || target.name === 'run_script') {
      return options.purposeOnly
        ? <span className="truncate" title={summary}>{summary}</span>
        : <span className="truncate" title={summary}><CollapsedExecutionCode text={summary} script={target.name === 'run_script'} /></span>
    }
    return <span className="truncate" title={summary}>{summary}</span>
  }
  if (call.name === 'exec' || call.name === 'run_script') {
    const summary = executionCallPreview(call, !!options.purposeOnly)
    return options.purposeOnly
      ? <span className="truncate" title={summary}>{summary}</span>
      : <span className="truncate" title={summary}><CollapsedExecutionCode text={summary} script={call.name === 'run_script'} /></span>
  }

  if (call.name === 'read') {
    const extra = (call.args.startLine || call.args.endLine)
      ? ` (lines ${call.args.startLine || 1}-${call.args.endLine || 'end'})`
      : ''
    return <span title={`${call.args.filePath}${extra}`} className="flex min-w-0 max-w-full flex-1 items-center gap-x-1 overflow-hidden whitespace-nowrap leading-[18px]"><ToolCodePath collapsed filePath={call.args.filePath} lines={{ startLine: call.args.startLine, endLine: call.args.endLine }} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} />{extra && <span className="foxwarm-tool-read-range shrink-0">{extra}</span>}</span>
  }

  if (call.name === 'write') {
    return <ToolCodePath collapsed filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} />
  }

  if (hasEditBatch(call)) {
    return <span className="flex items-center gap-2 min-w-0"><span className="shrink-0 text-fw-small text-fw-text-muted">{t('tools.replacements', { count: call.args.edits.length })}</span><ToolCodePath collapsed filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /></span>
  }

  if (isLegacyDiffToolName(call.name) && !isPatchCall(call)) {
    const hasLegacyDiff = hasLegacyDiffPayload(call)
    const lineCounts = hasLegacyDiff ? editLineCounts(call.args, spanLineCount(options.replacedLines, 0)) : null
    return (
      <span className="flex items-center gap-2 min-w-0">
        {lineCounts ? (
          (lineCounts.removed > 0 || lineCounts.added > 0) && (
            <span className="shrink-0 text-xs">
              {lineCounts.removed > 0 && <span className="foxwarm-diff-removed-count text-fw-diff-removed-text">-{lineCounts.removed}</span>}
              {lineCounts.removed > 0 && lineCounts.added > 0 && <span className="foxwarm-diff-count-separator mx-1 text-fw-text-muted">/</span>}
              {lineCounts.added > 0 && <span className="foxwarm-diff-added-count text-fw-diff-added-text">+{lineCounts.added}</span>}
            </span>
          )
        ) : (
          <span className="shrink-0 text-xs text-fw-text-muted">{t('tools.legacyUnavailable')}</span>
        )}
        {call.name === 'edit' ? <ToolCodePath collapsed filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /> : <span className="truncate">{call.args.filePath}</span>}
      </span>
    )
  }

  if (isPatchCall(call)) {
    try {
      const operations = parseApplyPatchPreview(patchText(call))
      const totalHunks = operations.reduce((sum, operation) => sum + (operation.action === 'update' ? operation.hunks.length : 0), 0)
      const fileSummary = operations.length === 1 ? operations[0].filePath : t('tools.patch.moreFiles', { path: operations[0].filePath, count: operations.length - 1 })
      return (
        <span className="flex items-center gap-2 min-w-0">
          <span className="shrink-0 text-xs text-fw-text-muted">{totalHunks > 0 ? t('tools.patch.opsHunks', { ops: t('tools.patch.ops', { count: operations.length }), hunks: t('tools.patch.hunks', { count: totalHunks }) }) : t('tools.patch.ops', { count: operations.length })}</span>
          {call.name !== 'apply_patch_memory' && operations.length === 1
            ? <ToolCodePath collapsed filePath={operations[0].filePath} target={resolvedCodePath(options.resolvedPaths, operations[0].filePath)} onOpenCodeFile={options.onOpenCodeFile} />
            : <span className="truncate">{fileSummary}</span>}
        </span>
      )
    } catch {
      return <span className="text-fw-danger">{t('tools.patch.invalid')}</span>
    }
  }

  if (call.name === 'send_to_session') {
    const targetSessionId = String(call.args.sessionId || '')
    const message = formatToolArgumentValue(call.args.message, { singleLine: true })
    const preview = message.length > 160 ? `${message.slice(0, 160)}...` : message
    return (
      <span className="flex items-center gap-1 min-w-0" title={`${targetSessionId}: ${message}`}>
        <span className="foxwarm-tool-session-prefix shrink-0">{t('timeline.communication.to')}</span>
        <span className="shrink-0">{isSpecialSessionAlias(targetSessionId) ? <span className="font-mono">{targetSessionId}</span> : <SessionHashLink sessionId={targetSessionId} />}</span>
        <span className="truncate">: {preview}</span>
      </span>
    )
  }

  if (call.name === 'session') {
    const action = typeof call.args?.action === 'string' && call.args.action.trim() ? call.args.action.trim() : 'status'
    const suffix = action === 'list'
      ? ` start=${call.args?.start ?? 0} count=${call.args?.count ?? 20}`
      : ''
    return <span className="truncate font-mono">session {action}{suffix}</span>
  }

  if (call.name === 'create_child_session') {
    const suffix = typeof call.args.suffix === 'string' && call.args.suffix.trim() ? call.args.suffix.trim() : '[auto]'
    const fork = !!call.args.fork
    const hasInitialMessage = typeof call.args.message === 'string' && call.args.message.trim().length > 0
    const taskId = typeof call.args.taskId === 'string' && call.args.taskId.trim() ? call.args.taskId.trim() : undefined
    return (
      <span className="flex items-center gap-1 min-w-0" title={taskId
        ? hasInitialMessage ? t(fork ? 'tools.child.titleForkTaskMessage' : 'tools.child.titleNewTaskMessage', { suffix, taskId }) : t(fork ? 'tools.child.titleForkTask' : 'tools.child.titleNewTask', { suffix, taskId })
        : hasInitialMessage ? t(fork ? 'tools.child.titleForkMessage' : 'tools.child.titleNewMessage', { suffix }) : t(fork ? 'tools.child.titleFork' : 'tools.child.titleNew', { suffix })}>
        <span className="shrink-0 text-fw-text-muted">{t('tools.child.label')}</span>
        <span className="truncate font-mono">{suffix}</span>
        <span className="shrink-0 text-fw-text-muted">{t('tools.child.modes', { modes: [fork ? t('tools.child.fork') : t('tools.child.new'), ...(taskId ? [t('tools.child.task')] : []), ...(hasInitialMessage ? [t('tools.child.message')] : [])].join(t('tools.listSeparator')) })}</span>
      </span>
    )
  }

  const argsFormatted = formatToolArguments(call.args, { singleLine: true })
  const preview = argsFormatted.length > 200 ? `${argsFormatted.substring(0, 200)}...` : argsFormatted
  return <span className="truncate break-all">{preview}</span>
}

const renderToolCallExpandedContent = (call: FunctionCall, diffViewMode: 'unified' | 'split', options: CallDisplayOptions = {}, match: OutputMatch | null = null) => {
  if (typeof call.argsParseError === 'string' && typeof call.rawArgsText === 'string') {
    return <CallText text={call.rawArgsText} match={match} className="whitespace-pre-wrap break-all text-xs font-mono text-fw-text-muted" />
  }
  if (options.partial) {
    // Text that doesn't read as arguments yet stays raw. Recovered arguments render without
    // links, copy actions, diffs or patch parsing until the call is final.
    if (!call.args || typeof call.args !== 'object') return <CallText text={typeof call.args === 'string' ? call.args : ''} className="whitespace-pre-wrap break-all text-xs text-fw-text-muted" />
    if (call.name === 'exec' || call.name === 'run_script') return <ExecutionArguments call={call} partial />
    if (call.name === 'write' && typeof call.args.content === 'string') {
      const filePath = typeof call.args.filePath === 'string' ? call.args.filePath : undefined
      const keys = Object.keys(call.args)
      // Only the last argument received can still be growing; its extension can't pick a language yet.
      const language = filePath !== undefined && keys[keys.length - 1] !== 'filePath' ? filePath : undefined
      return (
        <div className="space-y-2">
          {filePath !== undefined && <div className="whitespace-pre-wrap break-all">{filePath}</div>}
          <CallText text={call.args.content} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} filePath={language} />
        </div>
      )
    }
    return <ToolArgumentsText args={mcpToolArgs(call) ?? call.args} match={match} />
  }

  if (call.name === 'read') {
    const extra = (call.args.startLine || call.args.endLine)
      ? ` (lines ${call.args.startLine || 1}-${call.args.endLine || 'end'})`
      : ''
    return <div className="flex items-center gap-2 whitespace-pre-wrap break-all"><ToolCodePath filePath={call.args.filePath} lines={{ startLine: call.args.startLine, endLine: call.args.endLine }} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} />{extra && <span className="text-fw-text-muted">{extra}</span>}</div>
  }

  if (call.name === 'write') {
    return (
      <div className="space-y-2">
        <div className="whitespace-pre-wrap break-all"><ToolCodePath filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /></div>
        {typeof call.args.content === 'string' && (
          <CallText text={call.args.content} match={matchAfter(match, String(call.args.filePath ?? ''))} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} filePath={typeof call.args.filePath === 'string' ? call.args.filePath : undefined} />
        )}
      </div>
    )
  }

  if (hasEditBatch(call)) {
    return <div className="space-y-2">
      <div className="text-xs text-fw-text"><ToolCodePath filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /></div>
      <LimitedDiffs slot="diff" diffViewMode={diffViewMode} match={matchAfter(match, String(call.args.filePath ?? ''))} items={call.args.edits.flatMap((edit: EditItem, index: number): DiffItem[] => [
        ...(edit.replaceAll ? [{ key: `all-${index}`, className: 'mt-2', searchText: '', node: <div data-search-exclude className="text-xs text-fw-text-muted">{t('tools.replaceAll')}</div> }] : []),
        { key: `edit-${index}`, className: edit.replaceAll ? undefined : 'mt-2', diff: { oldText: edit.oldText, oldTextEnd: edit.oldTextEnd, replacedLineCount: spanLineCount(options.replacedLines, index), newText: edit.newText }, filePath: call.args.filePath },
      ])} />
    </div>
  }

  if (isLegacyDiffToolName(call.name) && !isPatchCall(call)) {
    const hasLegacyDiff = hasLegacyDiffPayload(call)
    return hasLegacyDiff ? (
      <div className="space-y-2">
        <div className="text-xs text-fw-text">{call.name === 'edit' ? <ToolCodePath filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /> : call.args.filePath}</div>
        {call.args.replaceAll && <div className="text-xs text-fw-text-muted">{t('tools.replaceAll')}</div>}
        <LimitedDiffs slot="diff" diffViewMode={diffViewMode} match={matchAfter(match, String(call.args.filePath ?? ''))} items={[{ key: 'edit', diff: { oldText: call.args.oldText, oldTextEnd: call.args.oldTextEnd, replacedLineCount: spanLineCount(options.replacedLines, 0), newText: call.args.newText }, filePath: call.args.filePath }]} />
      </div>
    ) : (
      <CallText text={formatToolArguments(call.args)} match={match} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} />
    )
  }

  if (isPatchCall(call)) {
    try {
      const items = parseApplyPatchPreview(patchText(call)).flatMap((operation, index): DiffItem[] => {
        const path = (prefix: string) => <ToolCodePath prefix={prefix} filePath={operation.filePath} target={resolvedCodePath(options.resolvedPaths, operation.filePath, index)} onOpenCodeFile={call.name !== 'apply_patch_memory' ? options.onOpenCodeFile : undefined} />
        const header = { key: `${index}`, className: 'mt-4', searchText: operation.filePath }
        if (operation.action === 'add') return [
          { ...header, node: <div className="mb-1 text-xs font-semibold text-fw-diff-added-text">{path('Add ')}</div> },
          { key: `${index}-added`, diff: { oldText: '', newText: operation.lines.join('\n') }, filePath: operation.filePath },
        ]
        if (operation.action !== 'update') return [{ ...header, node: <div className="rounded border border-fw-danger-border dark:border-fw-danger-border bg-fw-danger-surface dark:bg-fw-danger-surface-strong/20 px-3 py-2 text-xs text-fw-danger dark:text-fw-danger"><span data-search-exclude>Delete </span>{operation.filePath}</div> }]
        return [
          { ...header, node: <div className="text-xs font-semibold text-fw-text">{path('Update ')}</div> },
          ...operation.hunks.flatMap((hunk, hunkIndex): DiffItem[] => {
            const { oldText, newText } = buildPatchHunkSnippets(hunk), key = `${index}-${hunkIndex}`
            return [
              ...hunk.anchors.map((anchor, anchorIndex) => ({ key: `${key}-anchor-${anchorIndex}`, searchText: anchor, node: <div className="text-[11px] text-fw-text-muted"><span data-search-exclude>@@ </span>{anchor}</div> })),
              oldText || newText ? { key, className: hunk.anchors.length ? 'mt-1' : undefined, diff: { oldText, newText }, filePath: operation.filePath }
                : { key, searchText: '', node: <div data-search-exclude className="rounded border border-fw-border-strong bg-fw-surface-sunken px-2 py-1 font-mono text-[11px] text-fw-text-muted dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-muted">{t('tools.patch.anchorOnly')}</div> },
            ]
          }),
        ]
      })
      return <LimitedDiffs slot="diff" diffViewMode={diffViewMode} match={match} items={items} />
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      return <div className="space-y-2"><div data-search-exclude className="whitespace-pre-wrap break-all">{error}</div><CallText text={String(patchText(call) || formatToolArguments(call.args))} match={match} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} /></div>
    }
  }

  if (call.name === 'exec' || call.name === 'run_script') return <ExecutionArguments call={call} match={match} />

  if (call.name === 'send_to_session') {
    const targetSessionId = String(call.args.sessionId || '')
    const message = formatToolArgumentValue(call.args.message)
    return (
      <div className="space-y-1">
        <div className="whitespace-pre-wrap break-all"><span className="foxwarm-tool-session-prefix mr-1 whitespace-nowrap">{t('timeline.communication.to')}</span>{isSpecialSessionAlias(targetSessionId) ? <span className="font-mono">{targetSessionId}</span> : <SessionHashLink sessionId={targetSessionId} />}<span>:</span></div>
        <CallText text={message} match={matchAfter(match, targetSessionId)} />
      </div>
    )
  }

  if (call.name === 'session') {
    return <ToolArgumentsText args={call.args || { action: 'status' }} match={match} />
  }

  if (call.name === 'create_child_session') {
    const suffix = typeof call.args.suffix === 'string' && call.args.suffix.trim() ? call.args.suffix.trim() : '[auto]'
    const mode = call.args.fork ? t('tools.child.forkedFromParent') : t('tools.child.newSession')
    const initialMessage = typeof call.args.message === 'string' ? call.args.message : ''
    const optionalFields = ([
      [t('tools.child.taskId'), call.args.taskId],
      ['Agent', call.args.agentName],
      [t('tools.child.displayName'), call.args.displayName],
      [t('runtimeStatus.detail.node'), call.args.node],
      [t('runtimeStatus.detail.model'), call.args.model],
      [t('tools.child.forceModel'), call.args.forceModel],
      // Calls persisted before the rename recorded afterSend.
      [t('tools.child.turnAction'), call.args.currentSessionTurnAction ?? call.args.afterSend],
    ] as Array<[string, unknown]>).filter(([, value]) => value !== undefined && value !== null && value !== '')
    return (
      <div className="space-y-1">
        <div className="whitespace-pre-wrap break-all"><span className="mr-1 text-fw-text-muted">{t('tools.child.suffix')}</span><span className="font-mono">{suffix}</span><span className="ml-1 text-fw-text-muted">{t('tools.child.modes', { modes: mode })}</span></div>
        {optionalFields.map(([label, value]) => <div key={label} className="whitespace-pre-wrap break-all"><span className="mr-1 text-fw-text-muted">{t('tools.fieldLabel', { label })}</span>{typeof value === 'string' ? value : <SyntaxHighlightedText text={formatToolArgumentValue(value)} language="yaml" />}</div>)}
        {initialMessage && <div className="whitespace-pre-wrap break-all"><span className="mr-1 text-fw-text-muted">{t('tools.child.initialMessage')}</span><CallText text={initialMessage} match={matchAfter(match, getToolCallSearchText(call).slice(0, -initialMessage.length))} /></div>}
      </div>
    )
  }

  return <ToolArgumentsText args={mcpToolArgs(call) ?? call.args} match={match} />
}

const renderToolResponseContent = (resp: FunctionResponse, expanded: boolean, call?: FunctionCall, match?: OutputMatch | null): ReactNode | null => {
  if (resp.name === 'read') {
    const rawContent = resp.response?.content ?? resp.response?.output
    const fileContent = typeof rawContent === 'string'
      ? rawContent
      : rawContent !== undefined
        ? formatCompactObjectPreview(rawContent)
        : formatToolResponseText(resp)
    return expanded
      ? <CallText slot="result" text={fileContent} match={match} words className="whitespace-pre-wrap [overflow-wrap:anywhere] text-xs cursor-text" filePath={typeof call?.args?.filePath === 'string' ? call.args.filePath : undefined} />
      : <div className="whitespace-pre-wrap break-all cursor-text">{fileContent ? <SyntaxHighlightedText text={truncateToolResultPreview(fileContent)} filePath={call?.args?.filePath} /> : t('tools.completed')}</div>
  }

  if (resp.name === 'edit' && getToolResponseStatus(resp) !== 'success') {
    const raw = formatToolResponseText(resp)
    return <div className="text-fw-danger">{renderTextResult(raw, expanded, match)}</div>
  }

  if (resp.name === 'exec') {
    if (typeof resp.response?.output === 'string') {
      const output = resp.response.output
      if (expanded) return <ExecResult output={output} command={call?.args?.command} match={match} />
      return <div className="whitespace-pre-wrap break-all cursor-text" style={{ lineHeight: '1.3em' }}>{withLeadingExecLink(truncateToolResultPreview(output), 'receipt', rest => <ExecOutputText text={rest} command={call?.args?.command} />)}</div>
    }
    return renderTextResult(formatToolResponseText(resp), expanded, match)
  }

  const download = getSendFileDownload(call, resp)
  const primaryText = formatToolResponseText(resp)
  if (primaryText && isInterSessionToolName(resp.name)) {
    return expanded
      ? <LimitedText slot="result" keepEnd text={primaryText} match={match} className="whitespace-pre-wrap break-all cursor-text" render={(start, end) => renderSystemTextWithSessionLinks(primaryText.slice(start, end))} />
      : <div className="whitespace-pre-wrap break-all cursor-text">{renderSystemTextWithSessionLinks(truncateToolResultPreview(primaryText))}</div>
  }

  if (download) {
    return (
      <div className="space-y-2">
        <ToolDownloadButton url={download.url} fileName={download.fileName} agentFile={download.agentFile} />
        {primaryText ? renderTextResult(primaryText, expanded, match) : null}
      </div>
    )
  }

  if (primaryText) {
    return renderTextResult(primaryText, expanded, match)
  }

  if (getToolResponseStatus(resp) === 'success') {
    return expanded ? <div className="text-fw-text-muted">{t('tools.completed')}</div> : <div>{t('tools.completed')}</div>
  }

  return renderTextResult(formatToolResponseText(resp), expanded, match)
}

// run_skill (`ctl skill run`) starts an ordinary run, so its card shows the run's subcalls too.
const TOOLSCRIPT_TOOL_NAMES = new Set(['run_script', 'start_toolscript_run', 'continue_script', 'run_skill'])

const isToolScriptCall = (original: FunctionCall): boolean => {
  const call = ctlAsUnified(original)
  if (TOOLSCRIPT_TOOL_NAMES.has(call.name)) return true
  if (call.name !== 'call_tool') return false
  const args = call.args || {}
  if (typeof args.toolId === 'string') return args.toolId.startsWith('builtin:') && TOOLSCRIPT_TOOL_NAMES.has(args.toolId.slice(8))
  return args.source === 'builtin' && TOOLSCRIPT_TOOL_NAMES.has(args.name)
}

const ToolScriptSubCallTag = ({ subCall, neutralSuccess }: { subCall: ToolScriptSubCall; neutralSuccess?: boolean }) => (
  <>
    {subCall.status === 'running' && (
      <span className="animate-pulse w-1.5 h-1.5 rounded-full bg-fw-accent shrink-0" />
    )}
    <ToolTag
      toolCall
      name={subCall.name}
      label={subCall.name}
      tone={subCall.status === 'failed' ? 'error' : subCall.status === 'completed' && !neutralSuccess ? 'success' : 'neutral'}
    />
  </>
)

const ToolScriptSubCallsTags = memo(function ToolScriptSubCallsTags({ subCalls, neutralSuccess }: { subCalls: ToolScriptSubCall[]; neutralSuccess?: boolean }) {
  return (
    <div className="flex min-h-[18px] min-w-0 flex-wrap items-center gap-1">
      {subCalls.map((sc) => (
        <span key={sc.id} className="inline-flex items-center gap-0.5">
          <ToolScriptSubCallTag subCall={sc} neutralSuccess={neutralSuccess} />
        </span>
      ))}
    </div>
  )
})

const ToolScriptSubCallsList = memo(function ToolScriptSubCallsList({ subCalls, neutralSuccess }: { subCalls: ToolScriptSubCall[]; neutralSuccess?: boolean }) {
  return (
    <div className="ml-3 border-l-2 border-fw-accent-border dark:border-fw-accent-border pl-2 space-y-0.5 py-1">
      {subCalls.map((sc) => (
        <div key={sc.id} className="flex items-center gap-2 text-xs">
          <ToolScriptSubCallTag subCall={sc} neutralSuccess={neutralSuccess} />
          {sc.argsSummary && (
            <span className="min-w-0 flex-1 text-fw-text-muted truncate">{sc.argsSummary}</span>
          )}
          {sc.error && (
            <span className="text-fw-danger dark:text-fw-danger truncate max-w-[150px]">{sc.error}</span>
          )}
          {sc.durationMs !== undefined && (
            <span className="ml-auto text-fw-text-muted shrink-0">{sc.durationMs}ms</span>
          )}
        </div>
      ))}
    </div>
  )
})

const stripToolScriptSubCallsFromResponse = (response: unknown): unknown => {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return response
  }
  const { subCalls: _subCalls, ...rest } = response as Record<string, unknown>
  return rest
}

const renderToolScriptResultContent = (resp: FunctionResponse, match?: OutputMatch | null): ReactNode | null => {
  const strippedResponse = stripToolScriptSubCallsFromResponse(resp.response)
  const primaryText = formatToolResponseText({ ...resp, response: strippedResponse })
  if (!primaryText) {
    return null
  }
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-fw-text-muted">{t('tools.toolScriptResult')}</div>
      <LimitedText slot="result" keepEnd text={primaryText} match={match} className="whitespace-pre-wrap break-all cursor-text" render={(start, end) => {
        const part = primaryText.slice(start, end)
        return start === 0 ? withLeadingExecLink(part, 'receipt', rest => rest) : part
      }} />
    </div>
  )
}

/** Collapsed-header mark for a result that carries audio clips; the count is in its label. */
const ToolAudioIndicator = ({ count }: { count: number }) => {
  const label = t('tools.audio', { count })
  return (
    <span data-tool-audio-indicator={count} role="img" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] tabular-nums text-fw-text-muted">
      <Music aria-hidden="true" size={11} />
      {count > 1 && <span aria-hidden="true">{count}</span>}
    </span>
  )
}

/** Collapsed-header mark for a result that carries images; the count is in its label. */
const ToolImageIndicator = ({ count }: { count: number }) => {
  const label = t('tools.images', { count })
  return (
    <span data-tool-image-indicator={count} role="img" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] tabular-nums text-fw-text-muted">
      <ImageIcon aria-hidden="true" size={11} />
      {count > 1 && <span aria-hidden="true">{count}</span>}
    </span>
  )
}

const ToolCallResponseItem = memo(function ToolCallResponseItem({
  call: storedCall,
  responses: storedResponses,
  imageParts: mediaParts,
  modelMessage,
  responseMessage,
  runningTool = false,
  toolBatch,
  onOpenCodeFile,
  toolIndex,
  searchTarget,
  manualExpanded: controlledExpanded,
  onExpandedChange,
  hideCollapsedContent = false,
  neutralSuccess = false,
  reasoningBadges,
  headerEnd,
}: {
  call?: FunctionCall
  responses: FunctionResponse[]
  imageParts: MessagePart[]
  modelMessage?: Message
  /** The tool message holding `responses`, for the sent version. */
  responseMessage?: Message
  runningTool?: boolean
  /** The call is in the batch whose results aren't committed yet, of a busy or idle Session. */
  toolBatch?: 'busy' | 'idle'
  onOpenCodeFile?: OpenCodeFileHandler
  toolIndex: number
  searchTarget?: SessionSearchMatch | null
  manualExpanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  hideCollapsedContent?: boolean
  neutralSuccess?: boolean
  reasoningBadges?: readonly ReasoningBadgeInfo[]
  /** Ends the header line, after the duration; the call summary truncates first. */
  headerEnd?: ReactNode
}) {
  useI18n()
  // Result media: images and audio clips of this call.
  const imageParts = useMemo(() => mediaParts.filter(part => !isAudioPart(part)), [mediaParts])
  const audioParts = useMemo(() => mediaParts.filter(isAudioPart), [mediaParts])
  // A ctl command renders as the call it runs; the command stays visible beside it.
  const ctlCommand = ctlCommandText(storedCall)
  // Its own summary, unless the tool it runs states one; shown like an exec purpose.
  const ctlPurpose = ctlSummary(storedCall)
  const call = useMemo(() => storedCall && ctlConcrete(storedCall), [storedCall])
  // Detailed and Grouped headers show the summary a call states, unless the reader chose commands.
  const toolCardTitles = useToolCardTitleMode()
  const statedSummary = useMemo(() => storedCall && !hideCollapsedContent ? toolCallStatedSummary(storedCall) : undefined, [hideCollapsedContent, storedCall])
  const responses = useMemo(
    () => call && ctlCommand ? storedResponses.map(resp => resp.name === 'ctl' ? { ...resp, name: call.name } : resp) : storedResponses,
    [call, ctlCommand, storedResponses],
  )
  const [localExpanded, setLocalExpanded] = useState(false)
  const manualExpanded = controlledExpanded ?? localExpanded
  const setExpanded = onExpandedChange ?? setLocalExpanded
  const searchReveal = searchTarget?.toolIndex === toolIndex && (searchTarget.surface === 'call' || searchTarget.surface === 'response')
  const expanded = manualExpanded || searchReveal
  // Showing or collapsing a long output changes the card's height like opening the card does.
  const [outputRevision, setOutputRevision] = useState(0)
  const { ref: heightRef, prepare } = useThreadCardHeightTransition(`${expanded}:${outputRevision}`)
  const callKey = call?.id ?? responses[0]?.tool_use_id ?? null
  const outputCard = useMemo(() => ({ prepare, changed: () => setOutputRevision(revision => revision + 1), key: callKey }), [callKey, prepare])
  // A card that was closed opens limited again.
  const openOutputs = useContext(OpenOutputsContext)
  useEffect(() => {
    if (!expanded && callKey && openOutputs) for (const key of openOutputs) if (key.startsWith(`${callKey}:`)) openOutputs.delete(key)
  }, [callKey, expanded, openOutputs])
  // Counted from the arguments: a ctl call's searchable text starts with its summary and command.
  const callMatch = searchReveal && searchTarget.surface === 'call' && call && storedCall
    ? matchAfter(searchTarget, call === storedCall ? '' : getToolCallSearchText(storedCall).slice(0, -getToolCallSearchText(call).length || undefined)) : null
  const responseMatch = (index: number) => searchReveal && searchTarget.surface === 'response' && searchTarget.responseIndex === index ? searchTarget : null
  const toggle = () => { prepare(); setExpanded(!manualExpanded) }
  const [jsonSnapshot, setJsonSnapshot] = useState<string | null>(null)
  const headerFade = useThreadCardOverflowFade<HTMLDivElement>('right', !expanded && call?.name !== 'read' && call?.name !== 'write' && call?.name !== 'edit' && call?.name !== 'apply_patch')
  const resultFade = useThreadCardOverflowFade<HTMLDivElement>('bottom', !expanded)
  const [diffViewMode, setDiffViewMode] = useState<'unified' | 'split'>(() => {
    return (localStorage.getItem('diffViewMode') as 'unified' | 'split') || 'unified'
  })
  const displayedDiffViewMode = searchReveal ? 'unified' : diffViewMode

  const setDiffMode = useCallback((mode: 'unified' | 'split') => {
    setDiffViewMode(mode)
    localStorage.setItem('diffViewMode', mode)
  }, [])

  // ToolScript progress: show sub-calls when tool is still running (no response yet)
  // or persisted display metadata when completed (older results carry subCalls).
  const progressMap = useContext(ToolScriptProgressContext)
  const persistedSubCalls = responses[0]?.__meta?.toolScriptSubCalls
  const isToolScriptTool = !!call && (isToolScriptCall(call)
    || ((call.name === 'call_tool' || call.name === 'ctl') && (persistedSubCalls !== undefined || !!(call.id && progressMap[call.id]))))
  const responseSubCalls = isToolScriptTool && responses.length > 0
    ? persistedSubCalls ?? (responses[0]?.response as any)?.subCalls as ToolScriptSubCall[] | undefined
    : undefined
  const progressSubCalls = isToolScriptTool && call?.id ? progressMap[call.id] : undefined
  const toolScriptSubCalls = responseSubCalls || progressSubCalls
  const hasToolScriptProgress = !!toolScriptSubCalls && toolScriptSubCalls.length > 0

  const pairStatus = getToolPairStatus(responses, mediaParts)
  const isError = pairStatus === 'error'
  const tagTone = neutralSuccess && pairStatus === 'success' ? 'neutral' : pairStatus
  const partialToolCall = shouldUseStreamingToolPlaceholder({
    modelMessageMeta: modelMessage?.__meta,
    hasCall: !!call,
    responseCount: responses.length,
    imagePartCount: mediaParts.length,
  })
  const primaryResponse = responses[0]
  const displayOptions = {
    partial: partialToolCall, onOpenCodeFile, resolvedPaths: primaryResponse?.__meta?.resolvedPaths,
    replacedLines: isError ? undefined : primaryResponse?.__meta?.replacedLines,
  }
  // A purpose in place of the command: Conversation shows a ctl caption (its exec and script purposes
  // come from renderToolCallPreview), Detailed and Grouped any stated summary, the command as tooltip.
  const purposeTitle = hideCollapsedContent ? ctlPurpose
    : toolCardTitles === 'summary' && !(partialToolCall && typeof storedCall?.args !== 'object')
      && !(typeof storedCall?.argsParseError === 'string' && typeof storedCall.rawArgsText === 'string') ? statedSummary : undefined
  const invocationDurationMs = getToolInvocationDuration(primaryResponse?.executionTiming)
  const primaryName = call?.name || primaryResponse?.name || (imageParts.length > 0 ? 'image' : 'tool')
  // A ctl command is tagged with its command path; the icon stays the tool it runs.
  const primaryLabel = storedCall ? getToolDisplayLabel(storedCall) : primaryName
  const hasResponseContent = responses.length > 0 || mediaParts.length > 0
  const toolCallIds = useContext(ToolCallActivityContext)
  // Approval of this call: the Session's live record while it waits, then the stored outcome.
  const sessionQuestions = useSessionQuestionsContext()
  const liveApproval = call?.id && !hasResponseContent ? sessionQuestions?.approvalByCallId.get(call.id) : undefined
  const pendingApproval = liveApproval?.status === 'pending' ? liveApproval : undefined
  const approval = pendingApproval || primaryResponse?.__meta?.approval
  const approvalNotice = approval && (
    <ToolApprovalNotice approval={approval} onReview={pendingApproval && sessionQuestions && !sessionQuestions.readOnly ? () => sessionQuestions.requestDock(pendingApproval.id) : undefined} />
  )
  // One status line holds the result's place from the finalized call until its result arrives.
  // Without per-call activity only the legacy running label exists.
  // ToolScript sub-call tags take the line's place.
  const callStatus = !call || hasResponseContent || hasToolScriptProgress || partialToolCall ? undefined
    : !toolCallIds ? (runningTool ? 'running' : undefined)
      // Call IDs can repeat, so activity only marks the open batch.
      : !toolBatch ? undefined
        : call.id && toolCallIds.running.has(call.id) ? 'running'
          : call.id && toolCallIds.finished.has(call.id) ? 'done'
            : toolBatch === 'busy' && !approvalNotice ? 'pending' : undefined
  const statusLine = callStatus && (
    <div data-tool-status={callStatus} className={callStatus === 'running' ? 'text-fw-text-muted' : 'text-fw-text-subtle'}>
      {t(callStatus === 'running' ? 'tools.running' : callStatus === 'done' ? 'tools.done' : 'tools.pending')}
    </div>
  )
  const showDiffToggles = !!call && !partialToolCall && (isLegacyDiffToolName(call.name) || isPatchCall(call))

  const responsePreview = useMemo(() => {
    if (hideCollapsedContent) return null
    const firstResponse = responses[0]
    if (firstResponse) {
      const previewNode = renderToolResponseContent(firstResponse, false, call)
      if (responses.length > 1) {
        return (
          <div className="flex items-center gap-2 min-w-0">
            <div className="min-w-0 flex-1">{previewNode}</div>
            <span className="shrink-0 text-[11px] opacity-70">+{responses.length - 1} more</span>
          </div>
        )
      }
      return previewNode
    }
    if (imageParts.length > 0) {
      return <div>{t('tools.images', { count: imageParts.length })}</div>
    }
    if (audioParts.length > 0) {
      return <div>{t('tools.audio', { count: audioParts.length })}</div>
    }
    return null
  }, [audioParts.length, call, hideCollapsedContent, imageParts.length, responses])

  const baseTextClass = 'font-mono text-fw-text'
  // The status line, its result and ToolScript sub-call tags share one slot; tags are 18px tall.
  const resultSlotClass = isToolScriptTool ? 'min-h-[18px]' : 'min-h-4'
  const hasBody = expanded || !hideCollapsedContent && (!!responsePreview || hasToolScriptProgress || !!callStatus) || !!approvalNotice

  const actionButtonsToneClass = `foxwarm-tool-action-buttons-${tagTone}`
  const resultSeparatorClass = `pt-2 border-t ${isError ? 'border-fw-danger-border dark:border-fw-danger-border/40' : 'border-fw-tool-border dark:border-fw-tool-border/40'}`

  const expandedCallContent = call ? (
    <div className={`text-fw-text ${showDiffToggles ? 'relative' : ''}`}>
      {showDiffToggles && (
        <div data-search-exclude className={`foxwarm-tool-action-buttons ${actionButtonsToneClass} absolute top-1 right-0 flex gap-1`} onClick={(e) => e.stopPropagation()}>
          <MiniToggleButton onClick={(e) => { e.stopPropagation(); setDiffMode('unified') }} active={displayedDiffViewMode === 'unified'}>{t('tools.diffUnified')}</MiniToggleButton>
          <MiniToggleButton onClick={(e) => { e.stopPropagation(); setDiffMode('split') }} active={displayedDiffViewMode === 'split'}>{t('tools.diffSplit')}</MiniToggleButton>
        </div>
      )}
      {ctlPurpose !== undefined && call.name !== 'ctl' && <div data-ctl-summary className="mb-1 whitespace-pre-wrap break-all">{ctlPurpose}</div>}
      {ctlCommand && call.name !== 'ctl' && <div data-ctl-command className="mb-1 break-all font-mono text-fw-text-muted">ctl {ctlCommand}</div>}
      {renderToolCallExpandedContent(call, displayedDiffViewMode, displayOptions, callMatch)}
    </div>
  ) : null

  const viewButtons = (
    <div className={`foxwarm-tool-action-buttons ${actionButtonsToneClass} absolute right-0 top-1/2 -translate-y-1/2 flex gap-0.5 opacity-0 transition-opacity`}>
      <IconToggleButton onClick={(e) => { e.stopPropagation(); setJsonSnapshot(JSON.stringify({ modelMessage, call: storedCall, responses: storedResponses, imageParts: mediaParts }, null, 2)) }} active={jsonSnapshot !== null} title="JSON"><FileJson size={14} /></IconToggleButton>
      <SentVersionButton targets={sentVersionTargets([
        call?.id ? { meta: modelMessage?.__meta, callId: call.id } : undefined,
        responseMessage && (call?.id || responses[0]?.tool_use_id) ? { meta: responseMessage.__meta, callId: call?.id || responses[0]?.tool_use_id } : undefined,
      ])} size={13} />
    </div>
  )

  const header = (includeCallPreview = false, includeExpandedCall = false) => (
    <div data-tool-header-tone={tagTone} className={`foxwarm-tool-header min-w-0 ${toolHeaderToneClasses[tagTone]}`}>
      <div
        className={`foxwarm-tool-header-toggle cursor-pointer ${THREAD_CARD_HEADER_ROW_CLASS}`}
        onClick={expanded ? (e) => {
          e.stopPropagation()
          toggle()
        } : undefined}
      >
        <ToolTag toolCall={!!call || !!primaryResponse} name={primaryName} label={primaryLabel} tone={tagTone} className="foxwarm-tool-tag" />
        <div className="foxwarm-tool-call-header relative flex min-w-0 flex-1 items-center self-stretch">
          {includeCallPreview && call && <div ref={headerFade.ref} {...headerFade.overflowFadeProps} title={ctlCommand && call.name !== 'ctl' ? `ctl ${ctlCommand}` : undefined} className={`foxwarm-tool-call-summary min-w-0 max-w-full ${call.name === 'read' ? 'flex text-[13px] leading-[18px]' : THREAD_CARD_HEADER_PREVIEW_CLASS}`}>{purposeTitle !== undefined
            ? <span data-tool-summary-title={hideCollapsedContent ? undefined : ''} className="truncate" title={hideCollapsedContent ? undefined : toolCallTitleSource(storedCall!)}>{purposeTitle.replace(/\s+/g, ' ').trim()}</span>
            : renderToolCallPreview(call, { ...displayOptions, purposeOnly: hideCollapsedContent })}</div>}
          {viewButtons}
        </div>
        {!expanded && imageParts.length > 0 && <ToolImageIndicator count={imageParts.length} />}
        {!expanded && audioParts.length > 0 && <ToolAudioIndicator count={audioParts.length} />}
        {invocationDurationMs !== null && invocationDurationMs >= 1000 && <span data-tool-execution-time className="ml-auto inline-flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums text-fw-text-muted" title={t('tools.duration')}><Timer aria-hidden="true" size={11} />{formatCompactDuration(invocationDurationMs)}</span>}
        <ReasoningTokenBadge badges={reasoningBadges} />
        {headerEnd && <span className="ml-auto flex shrink-0 items-center">{headerEnd}</span>}
      </div>
      {includeExpandedCall && expandedCallContent && (
        <div data-search-surface="call" className="foxwarm-tool-call-args min-w-0 max-w-full pt-1 pr-2" onClick={(e) => e.stopPropagation()}>
          {expandedCallContent}
        </div>
      )}
    </div>
  )

  return (
    <OutputCardContext.Provider value={outputCard}><div
      ref={heightRef}
      data-search-tool-index={toolIndex}
      className={`foxwarm-tool-card foxwarm-tool-tone-${tagTone} min-w-0 max-w-full text-xs relative group pl-2 ${toolSurfaceToneClasses[tagTone]} ${hasBody ? 'pb-1' : ''} ${!expanded ? 'cursor-pointer [&_.cursor-text]:cursor-pointer' : ''}`}
      onClick={!expanded ? (event) => {
        if ((event.target as Element).closest('a, button')) return
        toggle()
      } : undefined}
    >
      <ThreadLineButton
        expanded={expanded}
        onToggle={toggle}
        label={expanded ? t('tools.collapse', { name: primaryLabel }) : t('tools.expand', { name: primaryLabel })}
        className={`foxwarm-tool-thread-line ${toolThreadLineToneClasses[tagTone]}`}
      />

      {!expanded ? (
        <div className={baseTextClass}>
          <div className="space-y-1">
            {header(true)}
            {approvalNotice}
            {!hideCollapsedContent && ((responsePreview && !hasToolScriptProgress) || callStatus) && <div ref={resultFade.ref} data-quote-source={responseMessage && quoteSource(responseMessage)} {...resultFade.overflowFadeProps} className={`foxwarm-tool-result-preview ${resultSlotClass} pr-2 text-fw-text`} style={{ ...clampContentStyle(3), ...resultFade.overflowFadeProps.style }}>{statusLine || responsePreview}</div>}
            {!hideCollapsedContent && hasToolScriptProgress && <ToolScriptSubCallsTags subCalls={toolScriptSubCalls!} neutralSuccess={neutralSuccess} />}
          </div>
        </div>
      ) : (
        <div className={baseTextClass}>
          {header(false, true)}
          {approvalNotice && <div className="mt-1">{approvalNotice}</div>}

          {(hasResponseContent || hasToolScriptProgress || callStatus) && (
            <div data-quote-source={responseMessage && quoteSource(responseMessage)} className={`foxwarm-tool-expanded-content foxwarm-tool-result-content mt-1 ${resultSlotClass} min-w-0 max-w-full cursor-default pr-2`} onClick={(e) => e.stopPropagation()}>
              {statusLine}
              {hasResponseContent && !hasToolScriptProgress && (
                <div className="text-fw-text">
                  {responses.length > 0 && responses.map((resp, idx) => (
                    <div key={`${resp.tool_use_id || call?.id || call?.name || resp.name}-${idx}`} data-search-surface="response" data-search-response-index={idx} className={idx > 0 ? resultSeparatorClass : ''}>
                      {renderToolResponseContent(resp, true, call, responseMatch(idx))}
                    </div>
                  ))}

                  {imageParts.length > 0 && (
                    <div className={responses.length > 0 ? resultSeparatorClass : ''}>
                      <ImageParts imageParts={imageParts} keyPrefix={`tool-pair-${call?.id || primaryName}`} />
                    </div>
                  )}
                  {audioParts.length > 0 && (
                    <div className={responses.length > 0 || imageParts.length > 0 ? resultSeparatorClass : ''}>
                      <AudioParts parts={audioParts} keyPrefix={`tool-pair-audio-${call?.id || primaryName}`} />
                    </div>
                  )}
                </div>
              )}

              {hasToolScriptProgress && <ToolScriptSubCallsList subCalls={toolScriptSubCalls!} neutralSuccess={neutralSuccess} />}

              {hasToolScriptProgress && hasResponseContent && (
                <div className="text-fw-text">
                  {responses.length > 0 && responses.map((resp, idx) => {
                    const content = renderToolScriptResultContent(resp, responseMatch(idx))
                    return content ? (
                      <div key={`${resp.tool_use_id || call?.id || call?.name || resp.name}-toolscript-result-${idx}`} data-search-surface="response" data-search-response-index={idx} className={idx > 0 ? resultSeparatorClass : ''}>
                        {content}
                      </div>
                    ) : null
                  })}

                  {imageParts.length > 0 && (
                    <ImageParts imageParts={imageParts} keyPrefix={`tool-pair-${call?.id || primaryName}`} />
                  )}
                  <AudioParts parts={audioParts} keyPrefix={`tool-pair-audio-${call?.id || primaryName}`} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {jsonSnapshot !== null && <FileViewerDialog title="JSON" content={{ kind: 'text', text: jsonSnapshot, language: 'json' }} onClose={() => setJsonSnapshot(null)} />}
    </div></OutputCardContext.Provider>
  )
})

interface ToolTimelineEntry {
  key: string
  call?: FunctionCall
  responses: FunctionResponse[]
  imageParts: MessagePart[]
  modelMessage?: Message
  responseMessage?: Message
}

export const getGroupedToolEntries = (msg: Message, nextMsg: Message, messageKeyPrefix: string): ToolTimelineEntry[] => {
  const functionCalls = msg.parts.filter(p => p.functionCall).map(p => p.functionCall!)
  const responseEntriesById = new Map<string, FunctionResponse[]>()
  const imageEntriesById = new Map<string, MessagePart[]>()
  const unmatchedResponses: FunctionResponse[] = []
  const unmatchedImageParts: MessagePart[] = []

  nextMsg.parts.filter(p => p.functionResponse).forEach((resp) => {
    const toolId = resp.functionResponse!.tool_use_id
    if (!toolId) {
      unmatchedResponses.push(resp.functionResponse!)
      return
    }
    const entries = responseEntriesById.get(toolId) || []
    entries.push(resp.functionResponse!)
    responseEntriesById.set(toolId, entries)
  })

  nextMsg.parts.filter(p => p.inlineData || p.inlineDataRef || p.inlineDataUnavailable || p.audioRef).forEach(part => {
    if (part.toolUseId) {
      const entries = imageEntriesById.get(part.toolUseId) || []
      entries.push(part)
      imageEntriesById.set(part.toolUseId, entries)
    } else {
      unmatchedImageParts.push(part)
    }
  })

  const callIds = new Set(functionCalls.map(call => call.id).filter((id): id is string => !!id))
  const orphanToolIds = Array.from(new Set([...responseEntriesById.keys(), ...imageEntriesById.keys()])).filter(toolId => !callIds.has(toolId))

  return [
    ...functionCalls.map((call, callIdx) => {
      const toolId = call.id
      return {
        key: `${messageKeyPrefix}-group-${toolId || callIdx}`,
        call,
        responses: toolId ? (responseEntriesById.get(toolId) || []) : [],
        imageParts: toolId ? (imageEntriesById.get(toolId) || []) : [],
        modelMessage: msg,
        responseMessage: nextMsg,
      }
    }),
    ...orphanToolIds.map((toolId) => ({
      key: `${messageKeyPrefix}-orphan-tool-${toolId}`,
      responses: responseEntriesById.get(toolId) || [],
      imageParts: imageEntriesById.get(toolId) || [],
      responseMessage: nextMsg,
    })),
    ...unmatchedResponses.map((resp, idx) => ({
      key: `${messageKeyPrefix}-orphan-resp-${idx}`,
      responses: [resp],
      imageParts: [],
    })),
    ...(unmatchedImageParts.length > 0 ? [{
      key: `${messageKeyPrefix}-orphan-image`,
      responses: [],
      imageParts: unmatchedImageParts,
    }] : []),
  ]
}

interface ToolDisclosureProps {
  /** The request's usage badge: it ends the header line of the first call card, an ask_user card included. */
  usageBadge?: ReactNode
  reasoningBadges?: readonly (readonly ReasoningBadgeInfo[] | undefined)[]
  hideCollapsedContent?: boolean
  neutralSuccess?: boolean
  expandedToolKeys?: ReadonlySet<string>
  onToolToggle?: (key: string, expanded: boolean) => void
}

const toolCallDisclosureKey = (call: FunctionCall, index: number): string => (
  call.id ? `call-id-${call.id}` : `call-index-${index}`
)

export const InterleavedToolGroup = memo(function InterleavedToolGroup({ msg, nextMsg, messageKeyPrefix, runningTool, onOpenCodeFile, searchTarget, expandedToolKeys, onToolToggle, hideCollapsedContent, neutralSuccess, reasoningBadges, usageBadge }: { msg: Message; runningTool?: boolean; nextMsg: Message; messageKeyPrefix: string; onOpenCodeFile?: OpenCodeFileHandler; searchTarget?: SessionSearchMatch | null } & ToolDisclosureProps) {
  useI18n()
  const entries = useMemo(() => getGroupedToolEntries(msg, nextMsg, messageKeyPrefix), [messageKeyPrefix, msg, nextMsg])
  const badgeIndex = entries.findIndex(entry => entry.call)

  return (
    <div>
      {entries.map((entry, index) => entry.call && isAskUserCall(entry.call) && !isStreamingAssistantDraftMeta(msg.__meta) ? (
        <AskUserToolCard key={entry.key} call={entry.call} response={entry.responses[0]} headerEnd={index === badgeIndex ? usageBadge : undefined} />
      ) : (
        <ToolCallResponseItem
          key={entry.key}
          headerEnd={index === badgeIndex ? usageBadge : undefined}
          reasoningBadges={entry.call ? reasoningBadges?.[index] : undefined}
          manualExpanded={expandedToolKeys?.has(entry.call ? toolCallDisclosureKey(entry.call, index) : entry.key)}
          onExpandedChange={onToolToggle ? expanded => onToolToggle(entry.call ? toolCallDisclosureKey(entry.call, index) : entry.key, expanded) : undefined}
          hideCollapsedContent={hideCollapsedContent}
          neutralSuccess={neutralSuccess}
          toolIndex={index}
          searchTarget={searchTarget}
          call={entry.call}
          responses={entry.responses}
          imageParts={entry.imageParts}
          modelMessage={entry.modelMessage}
          responseMessage={entry.responseMessage}
          runningTool={runningTool}
          onOpenCodeFile={onOpenCodeFile}
        />
      ))}
    </div>
  )
})

export const ToolCallsBlock = memo(function ToolCallsBlock({ msg, runningTool, toolBatch, onOpenCodeFile, searchTarget, expandedToolKeys, onToolToggle, hideCollapsedContent, neutralSuccess, reasoningBadges, usageBadge }: { msg: Message; runningTool?: boolean; toolBatch?: 'busy' | 'idle'; onOpenCodeFile?: OpenCodeFileHandler; searchTarget?: SessionSearchMatch | null } & ToolDisclosureProps) {
  useI18n()
  const functionCalls = useMemo(() => msg.parts.filter(p => p.functionCall).map(p => p.functionCall!), [msg.parts])
  if (functionCalls.length === 0) return null

  return (
    <div>
      {/* A question still being generated is an ordinary draft card: no answer, link or closed state yet. */}
      {functionCalls.map((call, callIdx) => isAskUserCall(call) && !isStreamingAssistantDraftMeta(msg.__meta) ? (
        <AskUserToolCard key={`call-${call.id || callIdx}`} call={call} headerEnd={callIdx === 0 ? usageBadge : undefined} />
      ) : (
        <ToolCallResponseItem
          key={`call-${call.id || callIdx}`}
          headerEnd={callIdx === 0 ? usageBadge : undefined}
          reasoningBadges={reasoningBadges?.[callIdx]}
          manualExpanded={expandedToolKeys?.has(toolCallDisclosureKey(call, callIdx))}
          onExpandedChange={onToolToggle ? expanded => onToolToggle(toolCallDisclosureKey(call, callIdx), expanded) : undefined}
          hideCollapsedContent={hideCollapsedContent}
          neutralSuccess={neutralSuccess}
          toolIndex={callIdx}
          searchTarget={searchTarget}
          call={call}
          responses={[]}
          imageParts={[]}
          modelMessage={msg}
          runningTool={runningTool}
          toolBatch={toolBatch}
          onOpenCodeFile={onOpenCodeFile}
        />
      ))}
    </div>
  )
})

export const ToolResponsesBlock = memo(function ToolResponsesBlock({ msg, searchTarget, expandedToolKeys, onToolToggle, hideCollapsedContent, neutralSuccess }: { msg: Message; searchTarget?: SessionSearchMatch | null } & ToolDisclosureProps) {
  useI18n()
  const functionResponses = useMemo(() => msg.parts.filter(p => p.functionResponse).map(p => p.functionResponse!), [msg.parts])
  if (functionResponses.length === 0) return null

  return (
    <div>
      {functionResponses.map((resp, respIdx) => (
        <ToolCallResponseItem
          key={`resp-${resp.tool_use_id || respIdx}`}
          manualExpanded={expandedToolKeys?.has(`response-${resp.tool_use_id || respIdx}`)}
          onExpandedChange={onToolToggle ? expanded => onToolToggle(`response-${resp.tool_use_id || respIdx}`, expanded) : undefined}
          hideCollapsedContent={hideCollapsedContent}
          neutralSuccess={neutralSuccess}
          toolIndex={respIdx}
          searchTarget={searchTarget}
          responses={[resp]}
          responseMessage={msg}
          imageParts={[]}
        />
      ))}
    </div>
  )
})
