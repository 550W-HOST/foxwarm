import { API_BASE_PATH } from './config'
import { AGENT_FILES_WORKSPACE } from '../../shared/src/codeFileTarget'
import { normalizeCodePath } from './vscodeWeb'
import { buildPathDownloadUrl, requestPathDownloadUrl, triggerBrowserDownload } from './components/downloadShared'

/**
 * A file or directory on a Node, as the file-link menu and the file viewer reach it: through the
 * administrator's Code file routes (`/api/vscode-web/fs/*`), which take the slash form of a path
 * (`/C:/dir` for a Windows drive path).
 */
export type NodeFileRef = { nodeId: string; path: string }

export type NodeFileStat = { kind: 'file' | 'directory' | 'unknown'; size?: number }

/** Code's read route serves files up to this size (`CodeFileOperations.MaxFileBytes`) and answers 413 above it. */
export const CODE_READ_LIMIT_BYTES = 50 * 1024 * 1024

/** Whether Code's read route (View, Open in new tab, and Download on other Nodes) refuses the file. */
export const overReadLimit = (size: number | undefined) => size !== undefined && size > CODE_READ_LIMIT_BYTES

/** Download on the Main server is the signed path download, which has no size limit; other Nodes use Code's read route. */
export const nodeDownloadOverLimit = (file: NodeFileRef, size: number | undefined) => file.nodeId !== 'master' && overReadLimit(size)

let rawViewAvailable = true
/** Whether Open in new tab can reach the raw view; the static demo has no server for it to open. */
export const rawFileViewAvailable = () => rawViewAvailable
export const disableRawFileView = () => { rawViewAvailable = false }

const query = (file: NodeFileRef, extra?: Record<string, string>) =>
  new URLSearchParams(file.nodeId === AGENT_FILES_WORKSPACE
    ? { agentFiles: file.path, ...extra }
    : { nodeId: file.nodeId, path: normalizeCodePath(file.path) ?? file.path, ...extra }).toString()

/** The file's bytes; `inline` asks for the browser-rendered raw view (new tab). */
export const nodeFileUrl = (file: NodeFileRef, options?: { inline?: boolean }) =>
  `${API_BASE_PATH}/vscode-web/fs/read-file?${query(file, options?.inline ? { inline: '1' } : undefined)}`

/** File, directory or unknown (unreadable, missing, or an answer without a type). */
export async function statNodeFile(file: NodeFileRef, signal?: AbortSignal): Promise<NodeFileStat> {
  try {
    const response = await fetch(`${API_BASE_PATH}/vscode-web/fs/stat?${query(file)}`, { credentials: 'same-origin', signal })
    if (!response.ok) return { kind: 'unknown' }
    const stat = await response.json().catch(() => null) as { type?: unknown; size?: unknown } | null
    const type = typeof stat?.type === 'number' ? stat.type : 0
    const size = typeof stat?.size === 'number' && Number.isFinite(stat.size) ? stat.size : undefined
    return { kind: type & 2 ? 'directory' : type & 1 ? 'file' : 'unknown', ...(size !== undefined ? { size } : {}) }
  } catch (error) {
    if (signal?.aborted) throw error
    return { kind: 'unknown' }
  }
}

/** A path as its own platform writes it: `/C:/dir/file` is `C:\dir\file`. */
export const nativeFilePath = (path: string): string =>
  /^\/[A-Za-z]:(?:\/|$)/.test(path) ? (path.slice(1).replaceAll('/', '\\') || path) : path

export const fileBaseName = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

/** The Main server's path download takes its own path form: `C:/dir`, not `/C:/dir`. */
const mainServerPath = (path: string) => /^\/[A-Za-z]:(?:\/|$)/.test(path) ? path.slice(1) : path

/**
 * A Main server file served inline with its media type (images, video, audio) by the path
 * download: any size, with byte ranges, cookie-authenticated like the Code routes.
 */
export const mainServerPreviewUrl = (file: NodeFileRef) =>
  buildPathDownloadUrl(mainServerPath(file.path), { fileName: fileBaseName(file.path), preview: true })

/**
 * Downloads a Node file. A file on the Main server takes the signed download route, which streams
 * any size; other Nodes go through the Code read route (cookie-authenticated, Code's size limit).
 */
export async function downloadNodeFile(file: NodeFileRef, signal?: AbortSignal): Promise<void> {
  const fileName = fileBaseName(file.path)
  if (file.nodeId === 'master') {
    const signed = await requestPathDownloadUrl(buildPathDownloadUrl(mainServerPath(file.path), { fileName }), signal)
    if (!signal?.aborted) triggerBrowserDownload(signed, fileName)
    return
  }
  triggerBrowserDownload(nodeFileUrl(file), fileName)
}
