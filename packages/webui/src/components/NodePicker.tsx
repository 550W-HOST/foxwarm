import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { Check, Server, ServerOff } from 'lucide-react'
import { MENU_SURFACE_CLASS } from './ContextMenu'
import { moveNodeMenuFocus, NodeMenuFilter, NodeMenuRow, useSteadyNodeRows } from './NodeMenuList'
import { filterNodeLaunchTargets, orderNodeRows } from '../nodeLaunch'
import { usePrimaryPointerCoarse } from '../pointerQueries'
import { API_BASE_PATH } from '../config'
import { useNodeDirectory, useSessionNodeProblem } from '../useNodeDirectory'
import { listenForFocusIntoFrame } from './menuPositioning'
import { useI18n } from '../i18n/react'
import BottomSheet from './BottomSheet'

type NodeOption = { id: string; label: string; online: boolean; selectable: boolean; reason: string | null; hint?: string | null; missing?: boolean }

export default function NodePicker({ sessionId, currentNode = 'master', disabled, compact = false, phone = false, openRef, onChangeNode }: {
  sessionId: string
  /** A narrow chat: master shows only its icon; a remote Node keeps its truncated name. */
  compact?: boolean
  /** The phone layout: the Session menu names the Node and opens the choices, as a sheet; the trigger only appears as a warning. */
  phone?: boolean
  openRef?: Ref<() => void>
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
  const pendingRef = useRef<AbortController | null>(null)
  const wasOpenRef = useRef(false)
  const none = currentNode === null
  const remote = currentNode !== null && currentNode !== 'master'
  // The trigger names the current Node; only master in a narrow chat, and no Node, are icon-only.
  const named = !phone && (remote || (currentNode !== null && !compact))
  // Master is the Main server itself; only remote placements need live status.
  const directory = useNodeDirectory({ enabled: remote })
  const { problem, workspaceRead } = useSessionNodeProblem(sessionId, currentNode, directory)
  const triggerLabel = none ? t('composer.node.none') : problem ? t('composer.node.triggerProblem', { node: currentNode, problem }) : t('composer.node.trigger', { node: currentNode })
  const TriggerIcon = problem || none ? ServerOff : Server

  const positionPopup = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(340, Math.max(0, window.innerWidth - 16))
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

  const show = () => {
    setNodes([])
    setLoading(true)
    setError(null)
    positionPopup()
    if (remote) void directory.reload()
    setOpen(true)
  }
  useImperativeHandle(openRef, () => () => { if (!disabled && !saving) show() })

  useLayoutEffect(() => {
    if (open) positionPopup()
  }, [open, currentNode, positionPopup])

  useEffect(() => () => pendingRef.current?.abort(), [])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/nodes`, { signal: controller.signal })
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || t('composer.node.loadFailed'))
        if (controller.signal.aborted) return
        setNodes(data.nodes)
      } catch (error) {
        if (!controller.signal.aborted) {
          setError(error instanceof Error ? error.message : t('composer.node.loadFailed'))
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => controller.abort()
  }, [open, sessionId, currentNode, workspaceRead])

  useEffect(() => {
    if (!open) return
    const outside = (event: MouseEvent) => {
      // The sheet's backdrop closes it.
      if (phone) return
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
    const anchor = buttonRef.current?.closest('.foxwarm-chat-conversation') || buttonRef.current
    if (anchor) observer.observe(anchor)
    return () => {
      observer.disconnect()
      stopFrameFocus()
      document.removeEventListener('mousedown', outside, true)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('resize', positionPopup)
      window.removeEventListener('scroll', positionPopup, true)
    }
  }, [open, phone, positionPopup])

  useEffect(() => {
    if (phone) return
    if (!open && wasOpenRef.current) buttonRef.current?.focus({ preventScroll: true })
    wasOpenRef.current = open
  }, [open, phone])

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
    ...nodes, { id: currentNode, label: currentNode, online: false, selectable: false, reason: null, missing: true },
  ]

  const choices = <NodeChoices options={options} currentNode={currentNode} loading={loading} error={error} saving={saving} disabled={disabled} focus={!phone} onSelect={selectNode} />

  // Without a problem the phone shows nothing here: the Session menu has the Node.
  return (phone && !problem && !open) ? null : (
    <div className={`foxwarm-node-picker-root flex ${named ? 'min-w-10 max-w-[10rem] shrink' : 'shrink-0'}`}>
      {(!phone || problem) && <button
        ref={buttonRef}
        type="button"
        className={`foxwarm-node-picker-trigger foxwarm-touch-target inline-flex h-8 min-w-0 items-center rounded-lg text-[13px] text-fw-text-muted transition hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring disabled:opacity-50 dark:hover:bg-fw-hover ${named ? 'gap-1.5 px-2.5' : 'foxwarm-touch-target-32 w-8 justify-center'}`}
        disabled={disabled || saving}
        aria-label={triggerLabel}
        data-tooltip
        data-node-status={problem ? 'problem' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => { if (open) setOpen(false); else show() }}
      >
        <TriggerIcon size={14} strokeWidth={2} className={`shrink-0 ${problem ? 'text-fw-warning' : remote ? 'text-fw-accent' : ''}`} aria-hidden="true" />
        {named && <span data-node-picker-name className="truncate">{currentNode}</span>}
        {problem && !phone && <span data-node-picker-status className="shrink-0 font-medium text-fw-warning">{problem}</span>}
      </button>}
      {open && phone && <BottomSheet panelRef={popupRef} onClose={() => setOpen(false)} aria-label={t('composer.node.title')} data-node-picker-popup="true" focusPanel
        heading={<div className="shrink-0 truncate border-b border-fw-border px-4 pb-2 pt-1 text-fw-control font-medium text-fw-text-muted">{t('composer.node.title')}</div>}>
        {choices}
      </BottomSheet>}
      {open && !phone && createPortal(
        <div
          ref={popupRef}
          tabIndex={-1}
          role="dialog"
          aria-label={t('composer.node.title')}
          data-node-picker-popup="true"
          style={popupStyle}
          className={`z-50 flex flex-col overflow-hidden outline-none ${MENU_SURFACE_CLASS}`}
        >
          {choices}
        </div>, document.body,
      )}
    </div>
  )
}

/** The rows of the Sidebar's Nodes menu, as choices for the Session. Mounted per opening. */
function NodeChoices({ options, currentNode, loading, error, saving, disabled, focus, onSelect }: {
  options: NodeOption[]
  currentNode: string | null
  loading: boolean
  error: string | null
  saving: boolean
  disabled: boolean
  /** Takes focus on opening; a sheet does this itself. */
  focus: boolean
  onSelect: (nodeId: string) => Promise<void>
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const coarse = usePrimaryPointerCoarse()
  const panelRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const centeredRef = useRef(false)
  const byId = new Map(options.map(option => [option.id, option]))
  const ordered = orderNodeRows(options.map(option => ({
    id: option.id, type: '', displayName: option.label, online: option.online, services: {},
    unavailable: option.missing, availability: option.online && !option.selectable ? 'unavailable' as const : undefined,
  })), currentNode)
  const rows = filterNodeLaunchTargets(useSteadyNodeRows(ordered, !loading), query)

  // As in the Nodes menu, only fine pointers focus the filter: a phone would raise its keyboard.
  useLayoutEffect(() => {
    if (!focus) return
    if (coarse) panelRef.current?.focus({ preventScroll: true })
    else filterRef.current?.focus({ preventScroll: true })
  }, [])

  useLayoutEffect(() => {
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

  return (
    <div ref={panelRef} tabIndex={-1} onKeyDown={moveNodeMenuFocus} className="flex min-h-0 flex-col outline-none">
      <NodeMenuFilter value={query} onChange={setQuery} inputRef={filterRef} />
      {loading && <p role="status" className="px-3 pb-2 text-fw-small text-fw-text-muted">{t('composer.node.loading')}</p>}
      {error && <p role="alert" className="px-3 pb-2 text-fw-small text-fw-danger">{error}</p>}
      <ul ref={listRef} className="min-h-0 overflow-y-auto px-1 pb-1 pt-0.5" data-nodes-list>
        {rows.map(node => {
          const option = byId.get(node.id)!
          const current = node.id === currentNode
          // The status already says offline or unavailable; other reasons add something.
          const reason = node.online && option.reason !== 'Unavailable' ? option.reason : null
          return <li key={node.id}>
            <NodeMenuRow
              node={node}
              data-node-option={node.id}
              aria-pressed={current}
              disabled={disabled || saving || !option.selectable}
              onClick={() => void onSelect(node.id)}
              detail={reason || option.hint || (option.label !== node.id ? node.id : null)}
              mark={<Check size={14} strokeWidth={2.5} aria-hidden="true" className={`shrink-0 text-fw-accent ${current ? '' : 'invisible'}`} />}
            />
          </li>
        })}
      </ul>
      {saving && <p role="status" className="shrink-0 px-3 py-2 text-fw-small text-fw-text-muted">{t('composer.node.switching')}</p>}
    </div>
  )
}
