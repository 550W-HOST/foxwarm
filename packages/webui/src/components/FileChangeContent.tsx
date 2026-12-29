// File changes as tool calls state them: the written text as code, edits and patches as diffs. Shared by
// the timeline's tool cards and the approval review; everything comes from the call's own arguments.
import { memo, useMemo, type ReactNode } from 'react'
import { normalizeCodePath } from '../vscodeWeb'
import { isAgentFolderNode } from '../codeFileLinks'
import { formatToolArguments } from '../../../shared/src/toolResponseFormatting'
import { buildPatchHunkSnippets, parseApplyPatchPreview, type FunctionCall, type FunctionResponse } from './chatShared'
import { CodeFileLink, type OpenCodeFileHandler, type ResolvedCodePath } from './CodeFileLink'
import { useCodeLinkMenu } from './CodeLinkMenu'
import { LimitedDiffs, type DiffItem } from './DiffPreview'
import { LimitedText, matchAfter, type OutputMatch } from './LimitedOutput'
import { getLegacyEditLineCounts } from './legacyEditCounts'
import { SyntaxHighlightedText } from './SyntaxHighlightedText'
import { useThreadCardOverflowFade } from './useThreadCardOverflowFade'
import type { ApprovalPatch } from '../sessionApprovals'
import { useI18n } from '../i18n/react'
import { t } from '../i18n/core'

export const CallText = ({ text, match, note, slot = 'text', className = 'whitespace-pre-wrap break-all cursor-text', inset, words, language, filePath }: { text: string; match?: OutputMatch | null; note?: ReactNode; slot?: string; className?: string; inset?: number; words?: boolean; language?: 'yaml'; filePath?: string }) => (
  <LimitedText text={text} match={match} note={note} slot={slot} inset={inset} words={words} render={(start, end) => <pre className={className}>{language || filePath ? <SyntaxHighlightedText text={text.slice(start, end)} language={language} filePath={filePath} /> : text.slice(start, end)}</pre>} />
)
/** Files wrap between words; a line without any breaks where it has to. */
export const FILE_TEXT_CLASS = 'whitespace-pre-wrap [overflow-wrap:anywhere] text-xs bg-fw-surface dark:bg-fw-canvas p-2 rounded border border-fw-border-strong dark:border-fw-border-strong cursor-text'
/** Padding and borders of the framed text above. */
export const FILE_TEXT_INSET = 18


type DisplayResolvedPaths = NonNullable<FunctionResponse['__meta']>['resolvedPaths']
export type EditItem = { oldText: string; oldTextEnd?: string; newText: string; replaceAll?: boolean }
export type CallDisplayOptions = {
  partial?: boolean
  purposeOnly?: boolean
  onOpenCodeFile?: OpenCodeFileHandler
  resolvedPaths?: DisplayResolvedPaths
  replacedLines?: NonNullable<FunctionResponse['__meta']>['replacedLines']
}

export const spanLineCount = (ranges: CallDisplayOptions['replacedLines'], index: number): number | undefined => {
  const range = ranges?.find(item => item?.editIndex === index)
  return range && Number.isSafeInteger(range.startLine) && Number.isSafeInteger(range.endLine)
    && range.startLine > 0 && range.endLine >= range.startLine ? range.endLine - range.startLine + 1 : undefined
}

export const editLineCounts = (edit: EditItem, removed?: number) => {
  if (typeof edit.oldTextEnd !== 'string') return getLegacyEditLineCounts(edit.oldText, edit.newText)
  if (removed === undefined) return { removed: 0, added: 0 }
  return { removed, added: getLegacyEditLineCounts('', edit.newText.replace(/\r\n?/g, '\n')).added }
}

/** The file a path resolved to; null for a file in the Agent's folder (`@agent`), which is no Node's. */
export const resolvedCodePath = (paths: DisplayResolvedPaths | undefined, raw: unknown, index = 0): ResolvedCodePath | null | undefined => {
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
export const ToolCodePath = memo(function ToolCodePath({ filePath, lines, onOpenCodeFile, target, prefix, collapsed = false }: {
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


export const isLegacyDiffToolName = (name: string): boolean => name === 'edit' || name === 'edit_memory'
export const isPatchCall = (call: FunctionCall): boolean => call.name === 'apply_patch' || call.name === 'apply_patch_memory' || (call.name === 'edit' && typeof call.args?.apply_patch === 'string')
export const patchText = (call: FunctionCall): string => call.name === 'edit' ? call.args.apply_patch : call.args.input
export const hasEditBatch = (call: FunctionCall): boolean => call.name === 'edit' && Array.isArray(call.args?.edits) && call.args.edits.every((item: any) => item && typeof item.oldText === 'string' && typeof item.newText === 'string')
export const hasLegacyDiffPayload = (call: FunctionCall): boolean => (
  typeof call.args.oldText === 'string' && typeof call.args.newText === 'string'
)

/** Removed and added lines of an edit, summed over all its replacements. */
export const EditCounts = memo(function EditCounts({ call, replacedLines }: { call: FunctionCall; replacedLines?: CallDisplayOptions['replacedLines'] }) {
  const { removed, added } = useMemo(() => {
    // The arguments a caller checked: a batch, else one replacement (beside `edits` that are none).
    const edits = (hasEditBatch(call) ? call.args.edits : [call.args]) as EditItem[]
    return edits.map((edit, index) => editLineCounts(edit, spanLineCount(replacedLines, index)))
      .reduce((sum, item) => ({ removed: sum.removed + item.removed, added: sum.added + item.added }), { removed: 0, added: 0 })
  }, [call, replacedLines])
  if (!removed && !added) return null
  return <span data-edit-counts className="shrink-0 text-xs">
    {removed > 0 && <span className="foxwarm-diff-removed-count text-fw-diff-removed-text">-{removed}</span>}
    {removed > 0 && added > 0 && <span className="foxwarm-diff-count-separator mx-1 text-fw-text-muted">/</span>}
    {added > 0 && <span className="foxwarm-diff-added-count text-fw-diff-added-text">+{added}</span>}
  </span>
})

/** Whether a complete call writes or edits files, as `FileChangeContent` shows it. */
export const isFileChangeCall = (call: FunctionCall): boolean => call.name === 'write' || isLegacyDiffToolName(call.name) || isPatchCall(call)

const PatchSource = ({ call }: { call: FunctionCall }) => <CallText text={patchText(call)} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} />

/**
 * The text of a file change. `review` is for a person deciding on it, below a list of what happens to each
 * file: only the texts are shown, and each file of a patch folds by itself. A patch this preview reads
 * differently from the server is shown as written.
 */
export function FileChangeContent({ call, diffViewMode, options = {}, match = null, review }: { call: FunctionCall; diffViewMode: 'unified' | 'split'; options?: CallDisplayOptions; match?: OutputMatch | null; review?: { patch?: ApprovalPatch } }) {
  if (call.name === 'write') {
    if (review && !call.args.content) return null
    return (
      <div className="space-y-2">
        {!review && <div className="whitespace-pre-wrap break-all"><ToolCodePath filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /></div>}
        {typeof call.args.content === 'string' && (
          <CallText text={call.args.content} match={matchAfter(match, String(call.args.filePath ?? ''))} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} filePath={typeof call.args.filePath === 'string' ? call.args.filePath : undefined} />
        )}
      </div>
    )
  }

  if (hasEditBatch(call)) {
    return <div className="space-y-2">
      {!review && <div className="text-xs text-fw-text"><ToolCodePath filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /></div>}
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
        {!review && <div className="text-xs text-fw-text">{call.name === 'edit' ? <ToolCodePath filePath={call.args.filePath} target={resolvedCodePath(options.resolvedPaths, call.args.filePath)} onOpenCodeFile={options.onOpenCodeFile} /> : call.args.filePath}</div>}
        {!review && call.args.replaceAll && <div className="text-xs text-fw-text-muted">{t('tools.replaceAll')}</div>}
        <LimitedDiffs slot="diff" diffViewMode={diffViewMode} match={matchAfter(match, String(call.args.filePath ?? ''))} items={[{ key: 'edit', diff: { oldText: call.args.oldText, oldTextEnd: call.args.oldTextEnd, replacedLineCount: spanLineCount(options.replacedLines, 0), newText: call.args.newText }, filePath: call.args.filePath }]} />
      </div>
    ) : (
      <CallText text={formatToolArguments(call.args)} match={match} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} />
    )
  }

  if (isPatchCall(call)) {
    try {
      const operations = parseApplyPatchPreview(patchText(call))
      const listed = review?.patch?.files
      if (review && !(listed?.length === operations.length && operations.every((operation, index) => operation.action === listed[index].action && operation.filePath === listed[index].path))) return <PatchSource call={call} />
      const files = operations.map((operation, index): DiffItem[] => {
        const path = (prefix: string) => <ToolCodePath prefix={prefix} filePath={operation.filePath} target={resolvedCodePath(options.resolvedPaths, operation.filePath, index)} onOpenCodeFile={call.name !== 'apply_patch_memory' ? options.onOpenCodeFile : undefined} />
        const header = { key: `${index}`, className: 'mt-4', searchText: operation.filePath }
        if (operation.action === 'add') return [
          { ...header, node: <div className="mb-1 text-xs font-semibold text-fw-diff-added-text">{path(review ? '' : 'Add ')}</div> },
          { key: `${index}-added`, diff: { oldText: '', newText: operation.lines.join('\n') }, filePath: operation.filePath },
        ]
        if (operation.action !== 'update') return review ? [] : [{ ...header, node: <div className="rounded border border-fw-danger-border dark:border-fw-danger-border bg-fw-danger-surface dark:bg-fw-danger-surface-strong/20 px-3 py-2 text-xs text-fw-danger dark:text-fw-danger"><span data-search-exclude>Delete </span>{operation.filePath}</div> }]
        return [
          { ...header, node: <div className="text-xs font-semibold text-fw-text">{path(review ? '' : 'Update ')}</div> },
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
      return review ? <div className="space-y-3">{files.map((items, index) => items.length > 0 && <LimitedDiffs key={index} slot={`diff-${index}`} diffViewMode={diffViewMode} items={files.length > 1 ? items : items.slice(1)} />)}</div>
        : <LimitedDiffs slot="diff" diffViewMode={diffViewMode} match={match} items={files.flat()} />
    } catch (e) {
      if (review) return <PatchSource call={call} />
      const error = e instanceof Error ? e.message : String(e)
      return <div className="space-y-2"><div data-search-exclude className="whitespace-pre-wrap break-all">{error}</div><CallText text={String(patchText(call) || formatToolArguments(call.args))} match={match} words className={FILE_TEXT_CLASS} inset={FILE_TEXT_INSET} /></div>
    }
  }

  return null
}
