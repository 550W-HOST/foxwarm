import { useCallback, useEffect, useState } from 'react'
import { API_BASE_PATH } from './config'
import type { WebUiNodeTarget } from './nodeTargets'

// A member sees only launch actions on the current work Session. The directory
// (and its master fallback) is an administrator surface.
export function useMemberNode(sessionId: string, node: string | null | undefined, cwd: string | null | undefined) {
  const [launch, setLaunch] = useState<{ target: WebUiNodeTarget; cwd: string }>()
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useEffect(() => {
    if (!node) return
    const controller = new AbortController()
    const load = async () => {
      try {
        const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/node-access`, { signal: controller.signal })
        const data = response.ok && await response.json()
        if (!controller.signal.aborted) setLaunch(data.nodeId === node && (data.code || data.terminal) ? {
          target: { id: node, displayName: node, type: 'session', online: true,
            services: { 'vscode-fs': data.code ? 1 : 0, 'vscode-pty': data.terminal ? 1 : 0 } },
          cwd: data.cwd,
        } : undefined)
      } catch {
        if (!controller.signal.aborted) setLaunch(undefined)
      }
    }
    void load()
    window.addEventListener('focus', refresh)
    return () => { controller.abort(); window.removeEventListener('focus', refresh) }
  }, [sessionId, node, cwd, refresh, revision])
  return node && launch?.target.id === node ? { ...launch, refresh } : undefined
}
