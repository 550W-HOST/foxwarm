import { createRef, useEffect, useRef } from 'react'
import { useDndContext } from '@dnd-kit/core'
import { useTheme } from '../theme'
import { CODE_BRIDGE_CHANNEL, CODE_BRIDGE_VERSION, type CodeOpenRequest } from '../vscodeWeb'
import { listenForCloseWindow } from '../workbenchShortcuts'
import { t } from '../i18n'

type PendingRequest = {
  request: CodeOpenRequest
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer?: number
}

export function createCodeFrame(src: string) {
  const iframeRef = createRef<HTMLIFrameElement>()
  const pending = new Map<string, PendingRequest>()
  let phase: 'loading' | 'ready' | 'failed' = 'loading'
  let startupTimer: number | undefined
  const failLoad = () => {
    window.clearTimeout(startupTimer)
    phase = 'failed'
    for (const entry of pending.values()) {
      window.clearTimeout(entry.timer)
      entry.reject(new Error(t('workbench.code.loadFailed')))
    }
    pending.clear()
  }
  const beginLoad = () => {
    phase = 'loading'
    window.clearTimeout(startupTimer)
    for (const [id, entry] of pending) {
      if (entry.timer === undefined) continue
      window.clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(new Error(t('workbench.code.reloaded')))
    }
  }
  let sequence = 0
  let stopListening = () => {}
  const flush = () => {
    const target = iframeRef.current?.contentWindow
    if (phase !== 'ready' || !target) return
    for (const [requestId, entry] of pending) {
      if (entry.timer !== undefined) continue
      target.postMessage({ channel: CODE_BRIDGE_CHANNEL, version: CODE_BRIDGE_VERSION, type: 'request', requestId, request: entry.request }, window.location.origin)
      entry.timer = window.setTimeout(() => {
        pending.delete(requestId)
        entry.reject(new Error(t('workbench.code.noResponse')))
      }, 30_000)
    }
  }
  return {
    src,
    started: false,
    iframeRef,
    request(request: CodeOpenRequest): Promise<unknown> {
      const requestId = `code-${++sequence}`
      return new Promise((resolve, reject) => {
        if (phase === 'failed') return reject(new Error(t('workbench.code.loadFailed')))
        pending.set(requestId, { request, resolve, reject })
        flush()
      })
    },
    receive(event: MessageEvent, open: (request: CodeOpenRequest) => void) {
      if (event.origin !== window.location.origin || event.source !== iframeRef.current?.contentWindow) return
      const message = event.data
      if (!message || message.channel !== CODE_BRIDGE_CHANNEL || message.version !== CODE_BRIDGE_VERSION) return
      if (message.type === 'open' && message.request?.kind === 'openManagedRoot'
        && message.request.nodeId === 'master' && (message.request.root === 'app' || message.request.root === 'data')
        && typeof message.request.path === 'string' && message.request.path.startsWith('/')) {
        open(message.request)
      } else if (message.type === 'open' && message.request?.kind === 'openInViewer'
        && typeof message.request.nodeId === 'string' && typeof message.request.path === 'string' && message.request.path.startsWith('/')) {
        open(message.request)
      } else if (message.type === 'ready') {
        window.clearTimeout(startupTimer)
        phase = 'ready'
        flush()
      } else if (message.type === 'response' && typeof message.requestId === 'string') {
        const entry = pending.get(message.requestId)
        if (entry?.timer === undefined) return
        pending.delete(message.requestId)
        window.clearTimeout(entry.timer)
        if (message.ok === true) entry.resolve(message.result)
        else entry.reject(new Error(typeof message.error === 'string' ? message.error : t('workbench.code.openFailed')))
      }
    },
    onError: failLoad,
    onLoad() {
      beginLoad()
      // The module blocks load. Once loaded, the document announces ready on its next turn.
      startupTimer = window.setTimeout(failLoad, 30_000)
      stopListening()
      const target = iframeRef.current?.contentWindow
      const stopShortcuts = listenForCloseWindow(target)
      // The WindowProxy survives navigation. Stop posting as soon as its document leaves.
      try { target?.addEventListener('pagehide', beginLoad) } catch { /* Browser error document. */ }
      stopListening = () => {
        stopShortcuts()
        try { target?.removeEventListener('pagehide', beginLoad) } catch { /* Navigated away. */ }
      }
    },
    dispose() {
      window.clearTimeout(startupTimer)
      phase = 'loading'
      stopListening()
      for (const entry of pending.values()) {
        window.clearTimeout(entry.timer)
        entry.reject(new DOMException('Code frame was closed before the open request completed.', 'AbortError'))
      }
      pending.clear()
    },
  }
}

export type CodeFrame = ReturnType<typeof createCodeFrame>

// Controllers exist before first-visible iframe admission so initial requests can queue.
export function useCodeFrames(open: (request: CodeOpenRequest) => void) {
  const openRef = useRef(open)
  openRef.current = open
  const frames = useRef(new Map<string, CodeFrame>()).current
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      for (const frame of frames.values()) frame.receive(event, request => openRef.current(request))
    }
    window.addEventListener('message', receive)
    return () => {
      window.removeEventListener('message', receive)
      for (const frame of frames.values()) frame.dispose()
    }
  }, [frames])
  return frames
}

export default function VscodeWebFrameHost({ frame, nodeId, title }: { frame: CodeFrame; nodeId?: string; title: string }) {
  const { active } = useDndContext()
  const { effectiveMode } = useTheme()
  return (
    <iframe
      ref={frame.iframeRef}
      src={frame.src}
      title={title}
      allow="clipboard-read; clipboard-write"
      className="relative h-full w-full border-0 bg-fw-canvas"
      style={{ zIndex: 35, colorScheme: effectiveMode, pointerEvents: active ? 'none' : undefined }}
      onLoad={frame.onLoad}
      onError={frame.onError}
      data-foxwarm-vscode-web-frame="true"
      data-code-node={nodeId}
    />
  )
}
