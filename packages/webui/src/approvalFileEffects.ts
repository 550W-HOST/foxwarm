// What a pending file change does, file by file, for the list an approver reads before its text: the text
// below it folds, these lines never do. Everything comes from the call's own arguments; a patch is read by
// the server, with the parser that runs it.
import { getLegacyEditLineCounts, isEditBatch } from './components/legacyEditCounts'
import { t } from './i18n/core'
import type { ApprovalPatch } from './sessionApprovals'

export type ApprovalFileEffect = {
  action: 'write' | 'add' | 'update' | 'delete'
  path: string
  /** Absent when the arguments don't tell, as for a replacement of every match. */
  added?: number
  removed?: number
  notes: string[]
}

type Edit = { oldText: string; newText: string; oldTextEnd?: unknown; replaceAll?: unknown }

const lineCount = (text: string) => text ? text.replace(/\r?\n$/, '').split('\n').length : 0

function editEffects(path: string, edits: Edit[]): ApprovalFileEffect {
  const every = edits.filter(edit => edit.replaceAll).length
  const spans = edits.some(edit => typeof edit.oldTextEnd === 'string')
  const counts = every || spans ? {} : edits.reduce((sum, edit) => {
    const { added, removed } = getLegacyEditLineCounts(edit.oldText, edit.newText)
    return { added: sum.added + added, removed: sum.removed + removed }
  }, { added: 0, removed: 0 })
  return { action: 'update', path, ...counts, notes: [
    ...(edits.length > 1 ? [t('tools.replacements', { count: edits.length })] : []),
    ...(every ? [every === edits.length ? t('approvals.file.replaceAll') : t('approvals.file.replaceAllSome', { count: every })] : []),
    ...(spans ? [t('approvals.file.span')] : []),
  ] }
}

const KNOWN = ['filePath', 'content', 'contentRef', 'overwrite', 'createDirs', 'oldText', 'oldTextEnd', 'newText', 'replaceAll', 'edits', 'apply_patch', 'input', 'agentName']

/** Each file with its action, and any argument the list and the text don't show. */
export function approvalFileEffects({ name, args }: { name: string; args: Record<string, unknown> }, patch?: ApprovalPatch): { files: ApprovalFileEffect[]; other: Record<string, unknown> | null } {
  const path = typeof args.filePath === 'string' ? args.filePath : ''
  let files: ApprovalFileEffect[]
  if (name === 'write') {
    const content = typeof args.content === 'string' ? args.content : undefined
    files = [{ action: 'write', path, ...(content ? { added: lineCount(content) } : {}), notes: [
      ...(args.overwrite ? [t('approvals.file.overwrite')] : []),
      ...(content === '' ? [t('approvals.file.empty')] : []),
      ...(typeof args.contentRef === 'string' && args.contentRef ? [t('approvals.file.contentRef')] : []),
      ...(args.createDirs ? [t('approvals.file.createDirs')] : []),
    ] }]
  } else if (name === 'delete_memory') files = [{ action: 'delete', path, notes: [] }]
  else if (typeof (name === 'edit' ? args.apply_patch : args.input) === 'string') files = (patch?.files || []).map(({ action, path, added, removed, empty }) => ({ action, path, ...(action === 'delete' ? {} : { added, removed }), notes: empty ? [t('approvals.file.empty')] : [] }))
  else files = [editEffects(path, (name === 'edit' && isEditBatch(args.edits) ? args.edits : [args]) as Edit[])]
  if (typeof args.agentName === 'string' && args.agentName) for (const file of files) file.notes.push(t('approvals.file.agentMemory', { agent: args.agentName }))
  const rest = Object.entries(args).filter(([key]) => !KNOWN.includes(key))
  return { files, other: rest.length ? Object.fromEntries(rest) : null }
}
