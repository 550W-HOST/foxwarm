import { useCallback, useEffect, useRef } from 'react'
import { create } from 'zustand'
import { API_BASE_PATH } from './config'
import { parseAgentDefaultNode, parseWebUiNodeTargets, type WebUiNodeTarget } from './nodeTargets'
import { parseNodePreviewSupport, type NodePreviewSupport } from './nodePreviews'
import { recordDirectoryMasterNode } from './masterNode'

// One directory per page. The workbench reads it on demand; Management and remote
// Node pickers also refresh it while visible. Pending approvals and credentials stay separate.
export const useNodeDirectoryState = create<{
  nodes: WebUiNodeTarget[]
  agentDefaultNode: string | null
  previewSupport: NodePreviewSupport
  error: string
  loaded: boolean
}>(() => ({ nodes: [], agentDefaultNode: null, previewSupport: parseNodePreviewSupport(null), error: '', loaded: false }))

let requested = 0
let published = 0

export async function refreshNodeDirectory(signal?: AbortSignal): Promise<WebUiNodeTarget[] | null> {
  const request = ++requested
  try {
    const response = await fetch(`${API_BASE_PATH}/nodes`, { signal })
    const payload = await response.json()
    if (!response.ok) throw new Error(payload.error || 'Could not load Nodes.')
    if (signal?.aborted) return null
    if (request < published) {
      const current = useNodeDirectoryState.getState()
      return current.error ? null : current.nodes
    }
    published = request
    recordDirectoryMasterNode(payload)
    const nodes = parseWebUiNodeTargets(payload)
    const support = parseNodePreviewSupport(payload)
    useNodeDirectoryState.setState(({ previewSupport }) => ({
      nodes, agentDefaultNode: parseAgentDefaultNode(payload), error: '', loaded: true,
      previewSupport: support.enabled === previewSupport.enabled && support.master === previewSupport.master ? previewSupport : support,
    }))
    return nodes
  } catch (error) {
    if (!signal?.aborted && request > published) {
      published = request
      useNodeDirectoryState.setState({ error: error instanceof Error ? error.message : 'Could not load Nodes.' })
    }
    return null
  }
}

export function useNodeDirectory({ enabled = true }: { enabled?: boolean } = {}) {
  const directory = useNodeDirectoryState()
  const requestRef = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    if (document.hidden) return
    requestRef.current?.abort()
    const request = new AbortController()
    requestRef.current = request
    await refreshNodeDirectory(request.signal)
    if (requestRef.current === request) requestRef.current = null
  }, [])

  useEffect(() => {
    if (!enabled) return undefined
    void reload()
    const timer = window.setInterval(() => { if (!requestRef.current) void reload() }, 30_000)
    const visibility = () => {
      if (document.hidden) {
        requestRef.current?.abort()
        requestRef.current = null
      } else void reload()
    }
    document.addEventListener('visibilitychange', visibility)
    return () => {
      requestRef.current?.abort()
      requestRef.current = null
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [enabled, reload])

  return { ...directory, reload }
}
