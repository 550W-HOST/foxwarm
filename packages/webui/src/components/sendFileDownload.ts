import { parseFileDeliveryArtifact } from '../../../shared/src/fileDelivery'
import { buildAgentFileDownloadUrl, buildPathDownloadUrl } from './downloadShared'
import type { FunctionCall, FunctionResponse } from './chatShared'

export interface ToolDownload { url: string; fileName?: string; agentFile?: boolean }

const absolutePath = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const pathDownload = (path: string): ToolDownload => ({ url: buildPathDownloadUrl(path), fileName: path.split(/[\\/]/).filter(Boolean).pop() })

/**
 * The download action of an expanded send_file row, from the location its result names: a
 * receipt's store location, a Main path (`fullPath`), or, in records from before `fullPath`
 * existed, the Main file the call named. A result that names no location has no action.
 */
export function getSendFileDownload(call: FunctionCall | undefined, resp: FunctionResponse): ToolDownload | null {
  if (resp.name !== 'send_file') return null
  const response = record(resp.response)
  if (response?.error || response?.isError || response?.canceled) return null

  const receipt = parseFileDeliveryArtifact(response?.fileDelivery)
  if (receipt?.location) {
    return { url: buildAgentFileDownloadUrl(receipt.location.agent, receipt.location.path, { fileName: receipt.fileName }), fileName: receipt.fileName, agentFile: true }
  }
  if (receipt) return pathDownload(receipt.downloadPath)
  if (typeof response?.fullPath === 'string' && response.fullPath.trim()) return pathDownload(response.fullPath.trim())

  // Results before 2026-04-17 had no `fullPath`: text, or a WebUI target's `webuiDownload` link.
  // Every later result names its location when it has one, and structured results (`delivered`,
  // since 2026-11-20) without one, such as external-channel sends without master, have none.
  if (response && ('delivered' in response || 'fileDelivery' in response)) return null
  const legacyUrl = record(response?.webuiDownload)?.url
  if (typeof legacyUrl === 'string') {
    const path = new URLSearchParams(legacyUrl.split('?')[1] ?? '').get('path')
    if (path && absolutePath.test(path)) return pathDownload(path)
  }
  // Only an absolute path on master names a file the path route can serve.
  const args = call?.args
  const node = typeof args?.node === 'string' ? args.node.trim() : ''
  const filePath = typeof args?.filePath === 'string' ? args.filePath.trim() : ''
  if ((node === '' || node === 'master') && absolutePath.test(filePath)) return pathDownload(filePath)
  return null
}
