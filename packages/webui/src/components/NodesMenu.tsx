// The Sidebar's Nodes menu: Node rows with Code and Terminal actions, pending approvals, running
// terminals and the way to System › Nodes. The expanded Sidebar's navigation row and the collapsed
// rail open the same popover.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ExternalLink, Network, Plus } from 'lucide-react'
import { MENU_SURFACE_CLASS } from './ContextMenu'
import NodeLaunchActions, { type NodeLaunchHandlers } from './NodeLaunchActions'
import NodeOnboardingModal, { useNodePendingApprovals } from './NodeOnboardingModal'
import NodePendingList from './NodePendingList'
import { NodeTargetStatus } from './StatusBadge'
import TerminalList, { type TerminalListOptions } from './TerminalList'
import { getNodeTargetAvailability, type WebUiNodeTarget } from '../nodeTargets'
import { filterNodeLaunchTargets, nodeLaunchDefaultPath, orderNodeLaunchTargets, type NodeLaunchContext } from '../nodeLaunch'
import { normalizeCodePath } from '../vscodeWeb'
import { newWindowCopy, useAppWindow } from '../appWindow'
import { usePrimaryPointerCoarse } from '../pointerQueries'
import { listenForFocusIntoFrame, MENU_VIEWPORT_GUTTER } from './menuPositioning'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'

export type NodePendingApprovals = ReturnType<typeof useNodePendingApprovals>

export interface NodesMenuOptions extends NodeLaunchHandlers {
  nodeTargets: readonly WebUiNodeTarget[]
  nodeTargetsError?: string
  /** The first Node directory load has completed or failed; until then the current Node, if missing, is loading. */
  nodeTargetsLoaded: boolean
  onRefreshNodeTargets: () => void
  /** The current Session's Node and cwd: its Node is listed first and opens at the cwd. */
  current: NodeLaunchContext
  openInNewWindow: boolean
  onOpenInNewWindowChange: (enabled: boolean) => void
  terminalList?: TerminalListOptions
  pending: NodePendingApprovals
  onNodesChanged: () => Promise<void>
  onOpenAllNodes: () => void
  /** Opens Management › Config file from New nodes' address notice. */
  onOpenConfig?: () => void
  /** The focused workbench tab is Code or a terminal. */
  active: boolean
  /** No listed Node can host a terminal and the runtime offers no master. */
  noTerminalNode?: boolean
}

const POPOVER_WIDTH = 340

export const pendingApprovalsLabel = (total: number) => t('nodes.pendingApprovals', { count: total })

/** Owns the popover and onboarding-modal state for one Nodes trigger. */
export function useNodesMenu(options: NodesMenuOptions, placement: 'below' | 'beside') {
  const [open, setOpen] = useState(false)
  const [onboarding, setOnboarding] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const refreshRef = useRef<() => void>(() => {})
  refreshRef.current = () => { options.onRefreshNodeTargets(); options.terminalList?.onRefresh() }
  const toggle = useCallback(() => setOpen(value => {
    if (!value) refreshRef.current()
    return !value
  }), [])
  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }, [])
  const pendingTotal = options.pending.error ? 0 : options.pending.total
  const element = (
    <>
      {open ? <NodesPopover options={options} anchorRef={triggerRef} placement={placement} onClose={close} onOpenOnboarding={() => { setOpen(false); setOnboarding(true) }} /> : null}
      {onboarding ? <NodeOnboardingModal pending={options.pending} onClose={() => setOnboarding(false)} onNodesChanged={options.onNodesChanged} nodes={options.nodeTargets} onOpenConfig={options.onOpenConfig} /> : null}
    </>
  )
  return { open, toggle, triggerRef, element, pendingTotal }
}

/** Dot on the Nodes button while Node approvals are waiting; the count is spoken, not shown. */
export function PendingApprovalsDot({ total, className = '' }: { total: number; className?: string }) {
  useI18n()
  if (total <= 0) return null
  return (
    <span data-nodes-pending-dot={total} className={`pointer-events-none absolute h-2 w-2 rounded-full bg-fw-warning ring-2 ring-fw-sidebar-surface ${className}`}>
      <span className="sr-only">{pendingApprovalsLabel(total)}</span>
    </span>
  )
}

function placePopover(anchor: DOMRect, size: { width: number; height: number }, placement: 'below' | 'beside') {
  const gutter = MENU_VIEWPORT_GUTTER
  const maxLeft = Math.max(gutter, window.innerWidth - size.width - gutter)
  const maxTop = Math.max(gutter, window.innerHeight - size.height - gutter)
  const left = placement === 'beside' ? anchor.right + 8 : anchor.left
  const top = placement === 'beside' ? anchor.top : anchor.bottom + 6
  return { left: Math.min(Math.max(gutter, left), maxLeft), top: Math.min(Math.max(gutter, top), maxTop) }
}

function NodesPopover({ options, anchorRef, placement, onClose, onOpenOnboarding }: {
  options: NodesMenuOptions
  anchorRef: RefObject<HTMLButtonElement | null>
  placement: 'below' | 'beside'
  onClose: (restoreFocus: boolean) => void
  onOpenOnboarding: () => void
}) {
  const { t } = useI18n()
  const panelRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const coarse = usePrimaryPointerCoarse()
  const copy = newWindowCopy(useAppWindow())
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [draftPath, setDraftPath] = useState('')
  const [pathError, setPathError] = useState('')
  const currentNode = options.current.nodeId
  const rows = useMemo(() => filterNodeLaunchTargets(orderNodeLaunchTargets(options.nodeTargets, currentNode, options.nodeTargetsLoaded), query), [options.nodeTargets, options.nodeTargetsLoaded, currentNode, query])
  const pendingTotal = options.pending.error ? 0 : options.pending.total
  const watchPending = options.pending.watch
  useEffect(() => watchPending(), [watchPending])
  // Once shown, the approvals stay while the menu is open, so an approval's result stays visible
  // after the last request is gone.
  const [pendingShown, setPendingShown] = useState(pendingTotal > 0)
  useEffect(() => { if (pendingTotal > 0) setPendingShown(true) }, [pendingTotal])

  const place = useCallback(() => {
    const anchor = anchorRef.current?.getBoundingClientRect()
    const panel = panelRef.current
    if (!anchor || !panel) return
    setPosition(placePopover(anchor, { width: panel.offsetWidth, height: panel.offsetHeight }, placement))
  }, [anchorRef, placement])
  useLayoutEffect(place, [place, rows.length, editing, options.terminalList?.terminals?.length, pendingTotal])
  useEffect(() => {
    const observer = new ResizeObserver(place)
    if (panelRef.current) observer.observe(panelRef.current)
    window.addEventListener('resize', place)
    return () => { observer.disconnect(); window.removeEventListener('resize', place) }
  }, [place])

  // Phones and tablets would raise the keyboard, so only fine pointers focus the filter.
  useEffect(() => {
    if (!position) return
    if (!coarse) filterRef.current?.focus({ preventScroll: true })
    else panelRef.current?.focus({ preventScroll: true })
  }, [!!position])

  useEffect(() => {
    const inside = (target: EventTarget | null) => target instanceof Node && (panelRef.current?.contains(target) || anchorRef.current?.contains(target))
    const pointer = (event: MouseEvent | TouchEvent) => { if (!inside(event.target)) onClose(false) }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      onClose(true)
    }
    document.addEventListener('mousedown', pointer)
    document.addEventListener('touchstart', pointer)
    document.addEventListener('keydown', key)
    const stopFrameFocus = listenForFocusIntoFrame(() => onClose(false))
    return () => { stopFrameFocus(); document.removeEventListener('mousedown', pointer); document.removeEventListener('touchstart', pointer); document.removeEventListener('keydown', key) }
  }, [anchorRef, onClose])

  const launch: NodeLaunchHandlers = {
    onOpenCode: (nodeId, path) => { options.onOpenCode(nodeId, path); onClose(false) },
    onOpenTerminal: (nodeId, path) => { options.onOpenTerminal(nodeId, path); onClose(false) },
  }

  const toggleEditor = (node: WebUiNodeTarget) => {
    setPathError('')
    if (editing === node.id) { setEditing(null); return }
    setEditing(node.id)
    setDraftPath(nodeLaunchDefaultPath(node.id, options.current))
  }
  const openCustomCode = (node: WebUiNodeTarget) => {
    const normalized = normalizeCodePath(draftPath)
    if (!normalized) { setPathError(t('nodes.pathInvalid')); return }
    launch.onOpenCode(node.id, normalized)
  }
  const openCustomTerminal = (node: WebUiNodeTarget) => launch.onOpenTerminal(node.id, draftPath.trim() || '/')

  // Up and Down move between the filter and the Node names.
  const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const stops = [filterRef.current, ...panelRef.current!.querySelectorAll<HTMLElement>('[data-nodes-row-name]')].filter((item): item is HTMLElement => !!item)
    const index = stops.indexOf(document.activeElement as HTMLElement)
    if (index < 0) return
    event.preventDefault()
    stops[(index + (event.key === 'ArrowDown' ? 1 : stops.length - 1)) % stops.length].focus()
  }

  const sectionClass = 'border-t border-fw-border px-2 py-2'
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={t('nodes.title')}
      tabIndex={-1}
      data-nodes-popover
      onKeyDown={moveFocus}
      className={`fixed z-[80] flex max-h-[min(640px,calc(100dvh-16px))] flex-col overflow-hidden focus:outline-none ${MENU_SURFACE_CLASS}`}
      style={{ width: `min(${POPOVER_WIDTH}px, calc(100vw - ${MENU_VIEWPORT_GUTTER * 2}px))`, ...(position ? { left: position.left, top: position.top } : { left: 0, top: 0, visibility: 'hidden' }) }}
    >
      {pendingTotal > 0 || pendingShown ? <NodePendingList variant="menu" pending={options.pending} onNodesChanged={options.onNodesChanged} onShowAll={onOpenOnboarding} /> : null}
      <div className="shrink-0 p-2">
        <input
          ref={filterRef}
          type="search"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder={t('nodes.filter')}
          aria-label={t('nodes.filter')}
          data-nodes-filter
          className="w-full rounded-lg border border-fw-border-strong bg-fw-surface px-2.5 py-1.5 text-sm text-fw-text-strong placeholder:text-fw-text-muted focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/40 dark:bg-fw-canvas"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {options.nodeTargetsError ? <p role="alert" className="px-3 pb-2 text-xs text-fw-danger">{options.nodeTargetsError}</p> : null}
        <ul className="px-1 pb-1" data-nodes-list>
          {rows.map(node => {
            const isCurrent = node.id === currentNode
            const path = nodeLaunchDefaultPath(node.id, options.current)
            const name = node.displayName || node.id
            const fullName = name === node.id ? node.id : `${name} (${node.id})`
            const open = editing === node.id
            return (
              <li key={node.id} data-nodes-row={node.id} data-current={isCurrent || undefined} className="rounded-lg">
                <div className="fw-panel-row flex min-w-0 items-center gap-1.5 pr-1">
                  <button
                    type="button"
                    data-nodes-row-name
                    aria-expanded={open}
                    onClick={() => toggleEditor(node)}
                    title={fullName}
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40"
                  >
                    <span className="min-w-0 truncate text-sm font-medium text-fw-text-strong">{name}</span>
                    {isCurrent ? <span data-nodes-current className="shrink-0 rounded bg-fw-accent-surface px-1.5 py-px text-[10px] font-medium text-fw-accent dark:bg-fw-accent-surface-strong/40">{t('nodes.currentSession')}</span> : null}
                  </button>
                  <span className="shrink-0 text-[11px]"><NodeTargetStatus node={node} /></span>
                  <NodeLaunchActions node={node} path={path} {...launch} />
                </div>
                {open ? (
                  <div className="mx-2 mb-2 mt-1 space-y-2" data-nodes-row-editor={node.id}>
                    <label className="block text-xs font-medium text-fw-text-muted">
                      {t('nodes.path')}
                      <input
                        value={draftPath}
                        onChange={event => { setDraftPath(event.target.value); setPathError('') }}
                        aria-invalid={pathError ? 'true' : undefined}
                        data-nodes-path
                        className="mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-surface px-2.5 py-1.5 font-mono text-sm text-fw-text-strong focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/40 dark:bg-fw-canvas"
                      />
                    </label>
                    {pathError ? <div className="text-xs text-fw-danger">{pathError}</div> : null}
                    <div className="flex justify-end gap-2">
                      {(['code', 'terminal'] as const).map(action => {
                        const availability = getNodeTargetAvailability(node, action === 'code' ? 'vscode-fs' : 'vscode-pty')
                        return (
                          <button key={action} type="button" data-nodes-path-open={action}
                            aria-disabled={!availability.available || undefined}
                            {...tooltip({ detail: availability.available ? undefined : availability.reason })}
                            onClick={() => { if (availability.available) { if (action === 'code') openCustomCode(node); else openCustomTerminal(node) } }}
                            className="rounded-lg border border-fw-border-strong px-2.5 py-1.5 text-xs font-medium text-fw-text-strong hover:bg-fw-hover aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent">
                            {action === 'code' ? t('nodes.openCode') : t('nodes.newTerminal')}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
        {options.noTerminalNode && !query.trim() ? <p data-terminal-no-node className="px-3 pb-2 text-sm text-fw-text-muted">{t('workbench.terminal.noNode')}</p> : null}
      </div>
      <label className={`flex shrink-0 cursor-pointer items-center justify-between gap-3 text-sm text-fw-text-strong ${sectionClass}`}>
        <span className="inline-flex items-center gap-2 px-1"><ExternalLink className="h-3.5 w-3.5 text-fw-text-muted" aria-hidden="true" />{copy.codeOption}</span>
        <input type="checkbox" checked={options.openInNewWindow} onChange={event => options.onOpenInNewWindowChange(event.target.checked)} className="mr-1 h-4 w-4 rounded border-fw-border-strong text-fw-accent" data-nodes-new-window />
      </label>
      {options.terminalList ? (
        <div className={`shrink-0 ${sectionClass}`}>
          <TerminalList
            terminals={options.terminalList.terminals}
            openTerminalIds={options.terminalList.openTerminalIds}
            onOpen={terminal => { onClose(false); options.terminalList!.onOpen(terminal) }}
            onKill={options.terminalList.onKill}
          />
        </div>
      ) : null}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-fw-border px-2 py-1.5" data-nodes-footer>
        <FooterButton onClick={onOpenOnboarding} data="new"><Plus className="h-3.5 w-3.5" aria-hidden="true" />{t('nodes.addNodes')}</FooterButton>
        <FooterButton onClick={() => { onClose(false); options.onOpenAllNodes() }} data="all"><Network className="h-3.5 w-3.5" aria-hidden="true" />{t('nodes.allNodes')}</FooterButton>
      </div>
    </div>,
    document.body,
  )
}

function FooterButton({ children, onClick, data }: { children: ReactNode; onClick: () => void; data: string }) {
  return (
    <button type="button" onClick={onClick} data-nodes-footer-action={data}
      className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
      {children}
    </button>
  )
}
