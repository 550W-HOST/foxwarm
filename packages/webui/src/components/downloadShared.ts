import { API_BASE_PATH, makeApiUrl } from '../config'
import { t } from '../i18n/core'

export function buildPathDownloadUrl(filePath: string, options?: { fileName?: string; preview?: boolean }) {
  const params = new URLSearchParams({ path: filePath })
  if (options?.fileName) params.set('filename', options.fileName)
  if (options?.preview) params.set('preview', '1')
  return `${API_BASE_PATH.slice(0, -4)}/download?${params.toString()}`
}

/** Mint a fresh capability only for this browser action, never for saved history. */
export async function requestPathDownloadUrl(url: string, signal?: AbortSignal): Promise<string> {
  const resourceUrl = new URL(url, window.location.href)
  return requestSignedDownload(makeApiUrl('/download/sign'), resourceUrl, Object.fromEntries(resourceUrl.searchParams), signal, t('timeline.files.fileUnavailable'))
}

/** A file in an Agent's own store (hosted mode), served to the tenant administrator. */
export function buildAgentFileDownloadUrl(agent: string, filePath: string, options?: { fileName?: string; preview?: boolean }) {
  const params = new URLSearchParams({ path: filePath })
  if (options?.fileName) params.set('filename', options.fileName)
  if (options?.preview) params.set('preview', '1')
  return `${API_BASE_PATH}/agents/${encodeURIComponent(agent)}/files?${params.toString()}`
}

/** Mint a fresh Agent-file capability only for this browser action. */
export async function requestAgentFileDownloadUrl(url: string, signal?: AbortSignal): Promise<string> {
  const resourceUrl = new URL(url, window.location.href)
  const endpoint = new URL(resourceUrl)
  endpoint.pathname += '/download'
  endpoint.search = ''
  return requestSignedDownload(endpoint, resourceUrl, Object.fromEntries(resourceUrl.searchParams), signal, t('timeline.files.fileUnavailable'))
}

export async function requestImageDownloadUrl(src: string, fileName: string, signal?: AbortSignal): Promise<string> {
  if (/^(?:blob:|data:)/i.test(src)) return src
  const resourceUrl = new URL(src, window.location.href)
  const endpoint = new URL(resourceUrl)
  endpoint.pathname += '/download'
  endpoint.search = ''
  const archiveSeq = resourceUrl.searchParams.get('archiveSeq')
  return requestSignedDownload(endpoint, resourceUrl, { ...(archiveSeq ? { archiveSeq } : {}), filename: fileName, preview: '0' }, signal, t('timeline.files.imageUnavailable'))
}

async function requestSignedDownload(endpoint: URL, resourceUrl: URL, body: Record<string, string>, signal: AbortSignal | undefined, unavailable: string): Promise<string> {
  const response = await fetch(endpoint, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) throw new Error(response.status === 404 ? unavailable : t('timeline.files.downloadUnavailable'))
  const result = await response.json()
  return new URL(result.url, resourceUrl).toString()
}

export function triggerBrowserDownload(url: string, fileName?: string) {
  const link = document.createElement('a')
  link.href = url
  if (fileName) link.download = fileName
  link.rel = 'noreferrer noopener'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}