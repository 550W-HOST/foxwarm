import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Server, ServerOff } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { describeExecutionNodeProblem } from '../nodeTargets'
import { useNodeDirectory } from '../useNodeDirectory'
import { listenForFocusIntoFrame } from './menuPositioning'
import { useI18n } from '../i18n/react'

type NodeOption = { id: string; label: string; selectable: boolean; reason: string | null; hint?: string | null }

export default function NodePicker({ sessionId, currentNode = 'master', disabled, compact = false, onChangeNode }: {
  sessionId: string
  /** A narrow chat: master shows only its icon; a remote Node keeps its truncated name. */
  compact?: boolean
  // Null is a Session without a Node, which only a runtime without master has.
  currentNode?: string | null
  disabled: boolean
  onChangeNode: (nodeId: string, signal: AbortSignal) => Promise<void>
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [nodes, setNodes] = useState<NodeOption[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [popupStyle, setPopupStyle] = useState<React.CSSProperties>({ position: 'fixed' })
  const buttonRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const centeredRef = useRef(false)
  const pendingRef = useRef<AbortController | null>(null)
  const wasOpenRef = useRef(false)
  const none = currentNode === null
  const remote = currentNode !== null && currentNode !== 'master'
  // The trigger names the current Node; only master in a narrow chat, and no Node, are icon-only.
  const named = remote || (currentNode !== null && !compact)
  // Master is the Main server itself; only remote placements need live status.
  const directory = useNodeDirectory({ enabled: remote })
  // A live editor workspace only appears in the Session's choices. Refresh it
  // on the page directory's cadence without making it a global Node.
  const scopedRefresh = directory.loaded && currentNode?.startsWith('acp-workspace/') && !directory.nodes.some(node => node.id === currentNode)
    ? directory.nodes : null
  const [workspace, setWorkspace] = useState<{ session: string; node: string; online: boolean } | null>(null)
  const workspaceOffline = workspace?.session === sessionId && workspace.node === currentNode && !workspace.online
  const problem = remote && directory.loaded && !directory.error
    ? scopedRefresh ? (workspaceOffline ? t('common.unavailable') : null) : describeExecutionNodeProblem(directory.nodes, currentNode)
    : null
  const triggerLabel = none ? t('composer.node.none') : problem ? t('composer.node.triggerProblem', { node: currentNode, problem }) : t('composer.node.trigger', { node: currentNode })
  const TriggerIcon = problem || none ? ServerOff : Server

  const positionPopup = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(320, Math.max(0, window.innerWidth - 16))
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
    const above = Math.max(0, rect.top - 16)
    const below = Math.max(0, window.innerHeight - rect.bottom - 16)
    const openAbove = above >= 180 || above >= below
    const maxHeight = Math.min(360, openAbove ? above : below)
    setPopupStyle({
      position: 'fixed', left, width, maxHeight,
      ...(openAbove ? { bottom: window.innerHeight - rect.top + 8 } : { top: rect.bottom + 8 }),
    })
  }, [])

  useLayoutEffect(() => {
    if (open) positionPopup()
  }, [open, currentNode, positionPopup])

  useLayoutEffect(() => {
    if (!open) {
      centeredRef.current = false
      return
    }
    if (loading || centeredRef.current) return
    centeredRef.current = true
    const list = listRef.current
    const selected = list?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (list && selected) {
      const rowRect = selected.getBoundingClientRect()
      const listRect = list.getBoundingClientRect()
      list.scrollTop += rowRect.top + rowRect.height / 2 - (listRect.top + list.clientTop + list.clientHeight / 2)
    }
  })

  useEffect(() => () => pendingRef.current?.abort(), [])

  useEffect(() => {
    if (!open && !scopedRefresh) return
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/nodes`, { signal: controller.signal })
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || t('composer.node.loadFailed'))
        if (controller.signal.aborted) return
        if (scopedRefresh && currentNode) setWorkspace({
          session: sessionId, node: currentNode,
          online: data.nodes.some((node: NodeOption) => node.id === currentNode && node.selectable),
        })
        if (open) setNodes(data.nodes)
      } catch (error) {
        if (!controller.signal.aborted) {
          setWorkspace(null)
          if (open) setError(error instanceof Error ? error.message : t('composer.node.loadFailed'))
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => controller.abort()
  }, [open, sessionId, currentNode, scopedRefresh])

  useEffect(() => {
    if (!open) return
    const outside = (event: MouseEvent) => {
      const target = event.target as Node
      if (!buttonRef.current?.contains(target) && !popupRef.current?.contains(target)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setOpen(false) }
    }
    document.addEventListener('mousedown', outside, true)
    document.addEventListener('keydown', escape)
    const stopFrameFocus = listenForFocusIntoFrame(() => setOpen(false))
    window.addEventListener('resize', positionPopup)
    window.addEventListener('scroll', positionPopup, true)
    const observer = new ResizeObserver(positionPopup)
    const anchor = buttonRef.current?.closest('.foxwarm-chat-root') || buttonRef.current
    if (anchor) observer.observe(anchor)
    return () => {
      observer.disconnect()
      stopFrameFocus()
      document.removeEventListener('mousedown', outside, true)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('resize', positionPopup)
      window.removeEventListener('scroll', positionPopup, true)
    }
  }, [open, positionPopup])

  useEffect(() => {
    if (open) popupRef.current?.focus({ preventScroll: true })
    else if (wasOpenRef.current) buttonRef.current?.focus({ preventScroll: true })
    wasOpenRef.current = open
  }, [open])

  const selectNode = async (nodeId: string) => {
    if (disabled || pendingRef.current || nodeId === currentNode) return
    const controller = new AbortController()
    pendingRef.current = controller
    setSaving(true)
    setError(null)
    try {
      await onChangeNode(nodeId, controller.signal)
      if (!controller.signal.aborted) setOpen(false)
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : t('chat.error.switchNode'))
    } finally {
      pendingRef.current = null
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  const options = currentNode === null || nodes.some(node => node.id === currentNode) || loading ? nodes : [
    ...nodes, { id: currentNode, label: currentNode, selectable: false, reason: t('common.unavailable') },
  ]

  return (
    <div className={`foxwarm-node-picker-root flex ${named ? 'min-w-10 max-w-[10rem] shrink' : 'shrink-0'}`}>
      <button
        ref={buttonRef}
        type="button"
        className={`foxwarm-node-picker-trigger foxwarm-touch-target inline-flex h-8 min-w-0 items-center rounded-lg text-[13px] text-fw-text-muted transition hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring disabled:opacity-50 dark:hover:bg-fw-hover ${named ? 'gap-1.5 px-2.5' : 'foxwarm-touch-target-32 w-8 justify-center'}`}
        disabled={disabled || saving}
        aria-label={triggerLabel}
        title={triggerLabel}
        data-node-status={problem ? 'problem' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            setNodes([])
            setLoading(true)
            setError(null)
            positionPopup()
            if (remote) void directory.reload()
          }
          setOpen(value => !value)
        }}
      >
        <TriggerIcon size={14} strokeWidth={2} className={`shrink-0 ${problem ? 'text-fw-warning' : remote ? 'text-fw-accent' : ''}`} aria-hidden="true" />
        {named && <span data-node-picker-name className="truncate">{currentNode}</span>}
        {problem && <span data-node-picker-status className="shrink-0 font-medium text-fw-warning">{problem}</span>}
      </button>
      {open && createPortal(
        <div
          ref={popupRef}
          tabIndex={-1}
          role="dialog"
          aria-label={t('composer.node.title')}
          data-node-picker-popup="true"
          style={popupStyle}
          className="z-50 flex flex-col overflow-hidden rounded-lg border border-fw-border bg-fw-surface text-sm text-fw-text shadow-lg outline-none dark:bg-fw-canvas"
        >
          <div className="shrink-0 border-b border-fw-border px-3 py-2 font-medium">{t('composer.node.title')}</div>
          {loading && <div className="px-3 py-2 text-fw-text-muted">{t('composer.node.loading')}</div>}
          {error && <div role="alert" className="px-3 py-2 text-fw-danger">{error}</div>}
          <div ref={listRef} className="min-h-0 overflow-y-auto">
            {options.map(node => (
              <button
                key={node.id}
                type="button"
                data-node-option={node.id}
                aria-pressed={node.id === currentNode}
                disabled={disabled || saving || !node.selectable}
                title={node.reason || node.hint || node.label}
                onClick={() => void selectNode(node.id)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Check size={14} className={`shrink-0 text-fw-accent ${node.id === currentNode ? '' : 'invisible'}`} aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{node.id}</span>
                  {(node.reason || node.hint || node.label !== node.id) && <span className="block truncate text-xs text-fw-text-muted">{node.reason || node.hint || node.label}</span>}
                </span>
              </button>
            ))}
          </div>
          {saving && <div role="status" className="shrink-0 px-3 py-2 text-fw-text-muted">{t('composer.node.switching')}</div>}
        </div>, document.body,
      )}
    </div>
  )
}
