// Folders of a Node: listings for the composer's @ menu and the folder picker, and the check of a typed path.
import { API_BASE_PATH } from './config'
import { parseDirectoryEntries, type DirectoryEntry } from './composerMentions'
import { nativeFilePath } from './nodeFiles'
import { normalizeCodePath } from './vscodeWeb'

export const FOLDER_TIMEOUT_MS = 15_000
/** Lists the home directory; the answer names its absolute path. */
export const HOME = '~'
/** How long a form waits for a Node before it goes on without its answer. */
const CHECK_TIMEOUT_MS = 8_000

/** The folder above a normalized path; null at the top. */
export const parentFolder = (path: string) => path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/'
/** A normalized path as the Node's own system writes it; a drive keeps its separator (`C:\\`). */
export const writtenPath = (path: string) => /^\/[A-Za-z]:$/.test(path) ? `${path.slice(1)}\\` : nativeFilePath(path)

async function request(operation: string, node: string, path: string, init: RequestInit): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${API_BASE_PATH}/vscode-web/fs/${operation}?${new URLSearchParams({ nodeId: node, path })}`, { credentials: 'same-origin', ...init })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw Object.assign(new Error(typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`), { code: String(payload?.code ?? '') })
  return payload
}

/** `unknown`: the Node didn't answer or can't show its files. */
export type FolderState = 'folder' | 'missing' | 'notFolder' | 'noAccess' | 'unknown'

const codeOf = (cause: unknown) => (cause as { code?: unknown } | null)?.code

async function folderState(node: string, path: string): Promise<FolderState> {
  try {
    const stat = await request('stat', node, path, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
    // A link to a folder has both bits.
    return typeof stat?.type !== 'number' ? 'unknown' : stat.type & 2 ? 'folder' : 'notFolder'
  } catch (cause) {
    const code = codeOf(cause)
    return code === 'FileNotFound' ? 'missing' : code === 'FileNotADirectory' ? 'notFolder' : code === 'NoPermissions' ? 'noAccess' : 'unknown'
  }
}

/**
 * A typed path with `~` written out as the home directory of the account Foxwarm runs as on that
 * Node, or null when it can't be asked. Any other path comes back as it is.
 */
export async function expandHome(node: string | null, typed: string, signal: AbortSignal = AbortSignal.timeout(CHECK_TIMEOUT_MS)): Promise<string | null> {
  const path = typed.trim()
  if (!/^~(?:$|[\\/])/.test(path)) return path
  const home = node && await readFolder(node, HOME, null, signal).then(listing => normalizeCodePath(listing.path), () => null)
  if (!home) return null
  // Only Windows separates folders with a backslash.
  const rest = path.slice(1)
  return writtenPath(normalizeCodePath(`${home}/${/^\/[A-Za-z]:/.test(home) ? rest.replaceAll('\\', '/') : rest}`)!)
}

/** Looks at a typed folder before it is saved. `path` is what to save. `noHome`: `~` can't be written out. */
export async function checkFolder(node: string | null, typed: string): Promise<{ state: FolderState | 'noHome'; path: string }> {
  const path = await expandHome(node, typed)
  if (path === null) return { state: 'noHome', path: typed.trim() }
  const normalized = normalizeCodePath(path)
  return { state: node && normalized ? await folderState(node, normalized) : 'unknown', path }
}

/** Makes a folder and those above it that are missing. `made` only once the Node confirmed that it is there. */
export async function createFolder(node: string, path: string): Promise<'made' | 'noAccess' | 'notMade'> {
  const missing = [normalizeCodePath(path)!]
  for (let parent = parentFolder(missing[0]); parent && await folderState(node, parent) === 'missing'; parent = parentFolder(parent)) missing.unshift(parent)
  try {
    for (const folder of missing) {
      await request('create-directory', node, folder, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(FOLDER_TIMEOUT_MS) })
        // Someone else may have made it meanwhile.
        .catch(cause => { if (codeOf(cause) !== 'FileExists') throw cause })
    }
  } catch (cause) {
    if (codeOf(cause) === 'NoPermissions') return 'noAccess'
    // The answer may be what was lost.
  }
  return await folderState(node, missing.at(-1)!) === 'folder' ? 'made' : 'notMade'
}

export async function readFolder(node: string, path: string, memberSession: string | null, signal: AbortSignal): Promise<{ path: string; entries: DirectoryEntry[] }> {
  const params = new URLSearchParams({ nodeId: node, path, ...(memberSession ? { sessionId: memberSession } : {}) })
  const response = await fetch(`${API_BASE_PATH}/vscode-web/fs/read-directory?${params}`, { credentials: 'same-origin', signal })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw Object.assign(new Error(typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`), { code: String(payload?.code ?? '') })
  return { path: typeof payload?.path === 'string' ? payload.path : path, entries: parseDirectoryEntries(payload) }
}
