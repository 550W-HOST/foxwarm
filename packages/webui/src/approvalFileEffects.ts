// What a pending file change does, file by file, for the list an approver reads before its text: the text
// below it folds, these lines never do. Everything comes from the call's own arguments.
import { getLegacyEditLineCounts } from './components/legacyEditCounts'
import { t } from './i18n/core'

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

/** The files of a patch, split by its headers as the runtime does, also when the preview can't read a hunk. */
function patchEffects(input: string): ApprovalFileEffect[] {
  const text = input.replace(/\r\n/g, '\n')
  const begin = text.indexOf('*** Begin Patch'), end = text.lastIndexOf('*** End Patch')
  const files: ApprovalFileEffect[] = []
  for (const line of (begin >= 0 && end > begin ? text.slice(begin, end) : text).split('\n')) {
    const header = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(line)
    const file = files.at(-1)
    if (header) files.push({ action: header[1].toLowerCase() as 'update' | 'add' | 'delete', path: header[2].trim(), notes: [], ...(header[1] === 'Delete' ? {} : { added: 0, removed: 0 }) })
    else if (file?.added !== undefined && line.startsWith('+')) file.added++
    else if (file?.removed !== undefined && line.startsWith('-')) file.removed++
  }
  for (const file of files) if (file.action === 'add' && !file.added) file.notes.push(t('approvals.file.empty'))
  return files
}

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
export function approvalFileEffects({ name, args }: { name: string; args: Record<string, unknown> }): { files: ApprovalFileEffect[]; other: Record<string, unknown> | null } {
  const path = typeof args.filePath === 'string' ? args.filePath : ''
  const patch = name === 'edit' ? args.apply_patch : args.input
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
  else if (typeof patch === 'string') files = patchEffects(patch)
  else files = [editEffects(path, (Array.isArray(args.edits) ? args.edits : [args]) as Edit[])]
  if (typeof args.agentName === 'string' && args.agentName) for (const file of files) file.notes.push(t('approvals.file.agentMemory', { agent: args.agentName }))
  const rest = Object.entries(args).filter(([key]) => !KNOWN.includes(key))
  return { files, other: rest.length ? Object.fromEntries(rest) : null }
}
