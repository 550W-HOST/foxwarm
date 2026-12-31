import { useCallback, useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'
import { describeExecutionNodeProblem, isEditorWorkspaceNode, parseAgentDefaultNode, parseWebUiNodeTargets, type WebUiNodeTarget } from './nodeTargets'
import { canPreviewNode, parseNodePreviewSupport, type NodePreviewSupport } from './nodePreviews'
import { recordDirectoryMasterNode } from './masterNode'
import { webUiRealtime } from './realtime'

// One directory per page. The workbench reads it on demand; Management and remote
// Node pickers also refresh it while visible. Pending approvals and credentials stay separate.
const emptyDirectory: {
  nodes: WebUiNodeTarget[]
  agentDefaultNode: string | null
  previewSupport: NodePreviewSupport
  error: string
  loaded: boolean
} = { nodes: [], agentDefaultNode: null, previewSupport: parseNodePreviewSupport(null), error: '', loaded: false }

export const useNodeDirectoryState = create(() => emptyDirectory)
const reportWorkbenchError = (error: string) => useNodeDirectoryState.setState({ error })

let requested = 0
let published = 0

export async function refreshNodeDirectory(signal?: AbortSignal, reportError = reportWorkbenchError): Promise<WebUiNodeTarget[] | null> {
  const request = ++requested
  try {
    const response = await fetch(`${API_BASE_PATH}/nodes`, { signal })
    const payload = await response.json().catch(() => null)
    if (!response.ok || !payload) throw new Error(payload?.error || t('composer.node.loadFailed'))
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
      reportError(error instanceof Error ? error.message : t('composer.node.loadFailed'))
    }
    return null
  }
}

// Prompted rereads: one at a time per page. A request while one runs rereads once more after it,
// and requests within 200 ms share one read; each read lists every Provider.
let promptedTimer: number | null = null
let promptedRunning = false
let promptedAgain = false

/** Rereads the page directory soon, because something suggests a Node came or went. */
export function requestNodeDirectoryRefresh() {
  if (promptedRunning) { promptedAgain = true; return }
  if (promptedTimer !== null) return
  promptedTimer = window.setTimeout(() => {
    promptedTimer = null
    promptedRunning = true
    void refreshNodeDirectory().finally(() => {
      promptedRunning = false
      if (promptedAgain) { promptedAgain = false; requestNodeDirectoryRefresh() }
    })
  }, 200)
}

/**
 * Rereads the page directory on Main's `nodes-changed` notice, sent when a Node connects,
 * disconnects or its trust changes, and after a realtime reconnect. One caller per page.
 */
export function useNodeDirectoryUpdates(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return undefined
    return webUiRealtime.subscribeSessionList([], {
      // Changes during a disconnect have no notice; reread once the subscription is in place.
      onOpen: requestNodeDirectoryRefresh,
      onMessage: message => { if (message.type === 'nodes-changed') requestNodeDirectoryRefresh() },
    })
  }, [enabled])
}

/** The Node when its ports can be previewed right now, from the page directory; otherwise null. */
export function usePreviewNode(nodeId: string | null | undefined): WebUiNodeTarget | null {
  return useNodeDirectoryState(state => {
    const node = nodeId && state.previewSupport.enabled ? state.nodes.find(item => item.id === nodeId) : undefined
    return node && canPreviewNode(node, state.previewSupport) ? node : null
  })
}

/**
 * Why a Session's remote Node can't run tools right now; null while it can or before that is known.
 * An editor project only appears in the Session's own choices, which are read again each time the
 * page directory is. `workspaceRead` changes with those reads and is null for other Nodes.
 */
export function useSessionNodeProblem(sessionId: string, nodeId: string | null | undefined, directory: { nodes: WebUiNodeTarget[]; loaded: boolean; error: string }) {
  const remote = !!nodeId && nodeId !== 'master'
  const workspaceRead = remote && directory.loaded && isEditorWorkspaceNode(directory.nodes, nodeId) ? directory.nodes : null
  const [workspace, setWorkspace] = useState<{ session: string; node: string; online: boolean } | null>(null)
  useEffect(() => {
    if (!workspaceRead || !nodeId) return
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/nodes`, { signal: controller.signal })
        const data = await response.json()
        if (!response.ok) throw new Error()
        if (!controller.signal.aborted) setWorkspace({
          session: sessionId, node: nodeId,
          online: data.nodes.some((node: { id: string; selectable: boolean }) => node.id === nodeId && node.selectable),
        })
      } catch {
        if (!controller.signal.aborted) setWorkspace(null)
      }
    })()
    return () => controller.abort()
  }, [sessionId, nodeId, workspaceRead])
  const problem = !remote || !directory.loaded || directory.error ? null
    : !workspaceRead ? describeExecutionNodeProblem(directory.nodes, nodeId)
    : workspace?.session === sessionId && workspace.node === nodeId && !workspace.online ? t('common.unavailable') : null
  return { problem, workspaceRead }
}

export function useNodeDirectory({ enabled = true }: { enabled?: boolean } = {}) {
  // Only share successful snapshots. Each view waits for its first read and owns its errors.
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const directory = useNodeDirectoryState(state => loaded ? state : emptyDirectory)
  const requestRef = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    if (document.hidden) return
    requestRef.current?.abort()
    const request = new AbortController()
    requestRef.current = request
    const nodes = await refreshNodeDirectory(request.signal, setError)
    if (requestRef.current !== request) return
    requestRef.current = null
    if (nodes) {
      setLoaded(true)
      setError('')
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

  return { ...directory, loaded, error, reload }
}
