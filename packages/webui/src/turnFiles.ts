import { fileBaseName } from './nodeFiles'

/** A file a turn changed through file tools, as a Conversation page reports it. */
export interface TurnFile {
  nodeId: string
  path: string
  /** Written as a new file during the turn. */
  created?: boolean
  deleted?: boolean
  /** An Agent memory file: `path` is its name, `fullPath` where Code finds it. */
  memory?: boolean
  fullPath?: string
  /** False for a path the call could not make absolute: it opens nothing. */
  located?: boolean
}
/** `count` covers every file; `items` holds the newest ones the server sends. */
export interface TurnFiles { count: number; items: TurnFile[] }

const VIEWER = new Set(['md', 'markdown', 'mdx', 'txt', 'csv', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'mp4', 'm4v', 'webm', 'mov', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac'])
const BROWSER = new Set(['html', 'htm', 'pdf', 'svg', 'docx', 'xlsx', 'pptx'])
const extension = (path: string) => /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''

/** `viewer`: opens in the file viewer. `document`: worth reading, but opened or downloaded from the file menu. */
export const turnFileKind = (path: string): 'viewer' | 'document' | 'code' =>
  VIEWER.has(extension(path)) ? 'viewer' : BROWSER.has(extension(path)) ? 'document' : 'code'

/** What a reader can look at first, then code and configuration, each newest first. */
export function groupTurnFiles(files: readonly TurnFile[]): { readable: TurnFile[]; code: TurnFile[] } {
  const readable = files.filter(file => turnFileKind(file.path) !== 'code')
  return { readable, code: files.filter(file => turnFileKind(file.path) === 'code') }
}

/** The one or two names the collapsed line shows. */
export function turnFileNames(files: readonly TurnFile[]): string[] {
  const { readable, code } = groupTurnFiles(files)
  return [...readable, ...code].slice(0, 2).map(file => fileBaseName(file.path))
}

/** A file's last two folders, enough to tell files of one name apart. */
export function shortFolder(path: string): string {
  const folders = path.split(/[\\/]/).slice(0, -1)
  return folders.length > 3 ? `…/${folders.slice(-2).join('/')}/` : path.slice(0, path.length - fileBaseName(path).length)
}
