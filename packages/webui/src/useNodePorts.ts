import { useCallback, useEffect, useRef, useState } from 'react'
import type { PlainMessageKey } from './i18n'
import { fetchNodePorts, openNodePreview, openPendingPreviewWindow, previewErrorKey, type NodePorts } from './nodePreviews'

/**
 * A Node's listening ports and previews, read while `enabled` and again when `revision` changes,
 * and opening one in a new window. `initial` shows until the first read finishes.
 */
export function useNodePorts(nodeId: string, { enabled = true, revision = 0, initial = null, onData }: { enabled?: boolean; revision?: number; initial?: NodePorts | null; onData?: (data: NodePorts) => void } = {}) {
  const mounted = useRef(false)
  const request = useRef<AbortController | null>(null)
  const [data, setData] = useState<NodePorts | null>(initial)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<PlainMessageKey | ''>('')
  const [error, setError] = useState<PlainMessageKey | ''>('')
  const [opening, setOpening] = useState<number | null>(null)
  const onDataRef = useRef(onData)
  onDataRef.current = onData

  const reload = useCallback(async () => {
    request.current?.abort()
    const current = new AbortController()
    request.current = current
    setLoading(true)
    try {
      const result = await fetchNodePorts(nodeId, current.signal)
      if (request.current === current) { setData(result); setLoadError(''); onDataRef.current?.(result) }
    } catch (failure) {
      if (request.current === current && !current.signal.aborted) setLoadError(previewErrorKey(failure, 'previews.loadFailed'))
    } finally {
      if (request.current === current) { request.current = null; setLoading(false) }
    }
  }, [nodeId])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (!enabled) return
    void reload()
    return () => { request.current?.abort(); request.current = null }
  }, [enabled, reload, revision])

  // Must run synchronously from the click so the browser treats the window as user-initiated.
  const open = (port: number) => {
    setError('')
    const target = openPendingPreviewWindow()
    if (!target) { setError('previews.blocked'); return }
    const existing = data?.previews.find(preview => preview.port === port)
    setOpening(port)
    void openNodePreview(target, nodeId, port, existing)
      .then(preview => {
        if (!mounted.current || existing || !data) return
        const next = { ...data, previews: [...data.previews.filter(own => own.id !== preview.id), preview] }
        setData(next)
        onDataRef.current?.(next)
      })
      .catch(failure => { if (mounted.current) setError(previewErrorKey(failure, 'previews.openFailed')) })
      .finally(() => { if (mounted.current) setOpening(null) })
  }

  return { data, setData, loading, loadError, error, setError, opening, open, reload, mounted }
}
