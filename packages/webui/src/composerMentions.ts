// The @ menu's rules that need no browser: where an @ starts a mention, what the text after it
// asks for, and how a directory listing is filtered. `components/useComposerMentions.ts` holds
// the menu's state and requests.
import { nativeFilePath } from './nodeFiles'
import { normalizeCodePath } from './vscodeWeb'

/** An @ being written: `from` is the @, `to` the caret, `query` the text between them. */
export type MentionTrigger = { from: number; to: number; query: string }

// A mention starts after nothing, whitespace, opening or separating punctuation, or Chinese,
// Japanese and Korean text. Not after Latin letters, digits, `/`, `.`, `-` or `_`: those are
// e-mail addresses, URLs and package paths.
const BEFORE = /[\s([{<"',;:!?\u2014\u2018-\u201d\u2026\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]$/u
const LONGEST_QUERY = 512

/** The mention the caret is in, given the text before it on its line (`offset` is where that text starts). */
export function findMentionTrigger(text: string, offset = 0): MentionTrigger | null {
  for (let at = text.lastIndexOf('@'); at >= 0; at = at > 0 ? text.lastIndexOf('@', at - 1) : -1) {
    if (at > 0 && !BEFORE.test(text.slice(Math.max(0, at - 2), at))) continue
    const query = text.slice(at + 1)
    // Names and paths may hold spaces. The menu decides whether anything still matches.
    if (query.length > LONGEST_QUERY || /^\s/.test(query)) return null
    return { from: offset + at, to: offset + text.length, query }
  }
  return null
}

const NODE = '[A-Za-z0-9][A-Za-z0-9._:/-]*?'
const PATH = new RegExp(`^(?:(${NODE}):)?((?:~|\\.{1,2})[/\\\\]|/|[A-Za-z]:[/\\\\]|~$)`)

const DRIVE = /^()?[A-Za-z]:[/\\]/

/**
 * Whether moving the caret from `previous` to `next` of one @ keeps its menu. Text after a space is
 * mostly the sentence going on, so returning from it to the name must not open the menu again.
 */
export const caretKeepsMention = (previous: string, next: string) => next === previous || !/\s/.test(previous) || PATH.test(previous)

const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/** Whether a name holds the text, spaces included, from the start of a word: `Test su` in `Test suite`. */
export function holdsWords(name: string, text: string): boolean {
  const from = name.toLowerCase(), needle = text.toLowerCase()
  for (let at = from.indexOf(needle); at >= 0; at = from.indexOf(needle, at + 1)) {
    if (at === 0 || CJK.test(needle) || !/[\p{L}\p{N}]$/u.test(from.slice(0, at))) return true
  }
  return false
}

/**
 * Whether text that matches nothing may still be a name someone is looking for, not a sentence:
 * Chinese goes on without a space.
 */
export const mayBeName = (text: string) => !/[\s，。！？、；：,;!?]/.test(text) && text.length <= (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) ? 8 : 32)

/** `docs/che` as a path from the working directory, if `docs` is a directory among its entries. */
export function relativeMentionPath(text: string, entries: readonly DirectoryEntry[]): { directory: string; filter: string } | null {
  const [, first, separator] = /^([^/\\]+)([/\\])/.exec(text) ?? []
  if (!first || !entries.some(entry => entry.directory && entry.name === first)) return null
  const cut = Math.max(text.lastIndexOf('/'), separator === '\\' ? text.lastIndexOf('\\') : -1)
  return { directory: `./${text.slice(0, cut + 1)}`, filter: text.slice(cut + 1) }
}

export type MentionQuery =
  /** `inside`: the text also reads as a path from the working directory. */
  | { mode: 'search'; text: string; inside?: { directory: string; filter: string } }
  /**
   * A path, typed as far as `directory` (with its separator); `filter` is the name begun after it.
   * `node` is null for the Session's own Node. `prefix` is what stands before the path. `search` is
   * the text of a path that began with a folder's name: Session IDs look the same.
   */
  | { mode: 'path'; node: string | null; prefix: string; directory: string; filter: string; search?: string }

export function parseMentionQuery(query: string, isNode: (id: string) => boolean): MentionQuery {
  // `C:\\work` is a drive unless a Node is called C.
  let match = PATH.exec(query)
  if (match?.[1] !== undefined && !isNode(match[1])) match = DRIVE.exec(query)
  const node = match?.[1]
  if (!match || (node !== undefined && !isNode(node))) {
    const chosen = query.endsWith(':') && isNode(query.slice(0, -1)) ? query.slice(0, -1) : null
    return chosen ? { mode: 'path', node: chosen, prefix: query, directory: '~/', filter: '' } : { mode: 'search', text: query }
  }
  const prefix = node === undefined ? '' : `${node}:`
  const path = query.slice(prefix.length)
  if (path === '~') return { mode: 'path', node: node ?? null, prefix, directory: '~/', filter: '' }
  const cut = Math.max(path.lastIndexOf('/'), /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('~\\') || /^\.{1,2}\\/.test(path) ? path.lastIndexOf('\\') : -1)
  return { mode: 'path', node: node ?? null, prefix, directory: path.slice(0, cut + 1), filter: path.slice(cut + 1) }
}

/**
 * The absolute Code path (`/C:/dir` for a drive) of a typed directory, or what is missing to know
 * it. Neither the home nor the working directory is ever guessed.
 */
export function resolveMentionDirectory(directory: string, home: string | null, cwd: string | null): { path: string } | { needs: 'home' | 'cwd' } {
  const typed = directory.replaceAll('\\', '/')
  if (typed.startsWith('~/')) return home === null ? { needs: 'home' } : { path: normalizeCodePath(`${home}/${typed.slice(2)}`) ?? home }
  if (typed.startsWith('.')) {
    const base = cwd && normalizeCodePath(cwd)
    return base ? { path: normalizeCodePath(`${base}/${typed}`) ?? base } : { needs: 'cwd' }
  }
  return { path: normalizeCodePath(typed) ?? '/' }
}

/** The typed directory one level up, or null at its start (`/`, `~/`, `./`, `C:/`). */
export function parentMentionDirectory(directory: string): string | null {
  const parent = directory.replace(/[^/\\]+[/\\]$/, '')
  return parent && parent !== directory && !/^(?:~|\.{1,2}|[A-Za-z]:)[/\\]$/.test(directory) ? parent : null
}

/** The reference path of a listed directory (with its closing separator) or file. */
export function referencePath(path: string, directory: boolean): string {
  const native = nativeFilePath(path)
  if (!directory) return native
  const separator = /^[A-Za-z]:/.test(native) ? '\\' : '/'
  return native.endsWith(separator) ? native : native + separator
}

/** A path as people write it: under the home directory with `~`, without a directory's closing separator. */
export function shownPath(path: string, home: string | null): string {
  const base = home?.replace(/\/+$/, '')
  if (base && path === base) return '~'
  if (base && path.startsWith(`${base}/`)) return `~${path.slice(base.length)}`
  return nativeFilePath(path)
}

export type DirectoryEntry = { name: string; directory: boolean }

/** The entries of a `read-directory` answer; symbolic links count as what they lead to. */
export function parseDirectoryEntries(payload: unknown): DirectoryEntry[] {
  const entries = (payload as { entries?: unknown } | null)?.entries
  return Array.isArray(entries) ? entries.flatMap(entry => {
    const { name, type } = (entry ?? {}) as { name?: unknown; type?: unknown }
    return typeof name === 'string' && name ? [{ name, directory: typeof type === 'number' && (type & 2) !== 0 }] : []
  }) : []
}

const byName = new Intl.Collator(undefined, { numeric: true })
/** A listing is sorted once; its latest filter answers again while other groups refresh. */
const filtered = new WeakMap<readonly DirectoryEntry[], { byName: DirectoryEntry[]; filter: string | null; result: DirectoryEntry[] }>()

/**
 * Entries whose name holds `filter`, those starting with it first; then directories before files,
 * and by name. Hidden entries come last until the filter starts with a dot. A space right after the
 * folder ends the path unless a name starts with one.
 */
export function filterEntries(entries: readonly DirectoryEntry[], filter: string): DirectoryEntry[] {
  let known = filtered.get(entries)
  if (!known) filtered.set(entries, known = { byName: [...entries].sort((left, right) => byName.compare(left.name, right.name)), filter: null, result: [] })
  if (known.filter === filter) return known.result
  const needle = filter.toLowerCase()
  const rank = ({ name, directory }: DirectoryEntry) => (needle && !name.toLowerCase().startsWith(needle) ? 4 : 0)
    + (name.startsWith('.') && !needle.startsWith('.') ? 2 : 0) + (directory ? 0 : 1)
  const ranks: DirectoryEntry[][] = Array.from({ length: 8 }, () => [])
  const matches = /^\s/.test(needle) ? (name: string) => name.startsWith(needle) : (name: string) => name.includes(needle)
  for (const entry of known.byName) if (matches(entry.name.toLowerCase())) ranks[rank(entry)].push(entry)
  known.filter = filter
  return known.result = ranks.flat()
}

/** The Windows list of drives: a place to pick from, not a directory of its own. */
export const isDriveList = (path: string, entries: readonly DirectoryEntry[]) =>
  path === '/' && entries.length > 0 && entries.every(entry => /^[A-Za-z]:$/.test(entry.name))
