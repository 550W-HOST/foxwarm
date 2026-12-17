import { useCallback, useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import { parseAgentDefaultNode, parseWebUiNodeTargets, type WebUiNodeTarget } from './nodeTargets'
import { parseNodePreviewSupport, type NodePreviewSupport } from './nodePreviews'
import { recordDirectoryMasterNode } from './masterNode'

/**
 * Directory/status only; pending approvals and setup credentials have separate owners.
 * `enabled: false` performs no reads and keeps the last published result. A successful read also
 * records the runtime's master capability (`masterNode.ts`); a failed one leaves it as it was.
 */
export function useNodeDirectory({ enabled = true }: { enabled?: boolean } = {}) {
  const [nodes, setNodes] = useState<WebUiNodeTarget[]>([])
  const [agentDefaultNode, setAgentDefaultNode] = useState<string | null>(null)
  const [previewSupport, setPreviewSupport] = useState<NodePreviewSupport>(() => parseNodePreviewSupport(null))
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const requestRef = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    if (document.hidden) return
    requestRef.current?.abort()
    const request = new AbortController()
    requestRef.current = request
    try {
      const response = await fetch(`${API_BASE_PATH}/nodes`, { signal: request.signal })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || 'Could not load Nodes.')
      if (requestRef.current === request) {
        recordDirectoryMasterNode(payload)
        setNodes(parseWebUiNodeTargets(payload))
        setAgentDefaultNode(parseAgentDefaultNode(payload))
        setPreviewSupport(current => {
          const next = parseNodePreviewSupport(payload)
          return next.enabled === current.enabled && next.master === current.master ? current : next
        })
        setError('')
        setLoaded(true)
      }
    } catch (error) {
      if (requestRef.current === request && !request.signal.aborted) setError(error instanceof Error ? error.message : 'Could not load Nodes.')
    } finally {
      if (requestRef.current === request) requestRef.current = null
    }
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

  return { nodes, agentDefaultNode, previewSupport, error, loaded, reload }
}
