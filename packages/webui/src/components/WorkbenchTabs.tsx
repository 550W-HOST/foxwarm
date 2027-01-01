import { forwardRef, useCallback, useEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { useDroppable } from '@dnd-kit/core'
import { CSS } from '@dnd-kit/utilities'
import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { Code2, LayoutDashboard, MessageSquareText, NotebookText, Search, SquareTerminal, X } from 'lucide-react'
import { useHeldTabWidths } from './useHeldTabWidths'
import { useWorkbenchTabMenu, type WorkbenchTabMenuOptions } from './useWorkbenchTabMenu'
import type { WorkbenchTab } from '../workbench/types'
import WorkbenchPaneDragArea from './WorkbenchPaneDragArea'
import { SECTION_ICONS } from '../management/icons'
import { useI18n } from '../i18n/react'

export interface WorkbenchTabRevealRequest {
  tabId: string
}

interface WorkbenchTabsProps extends WorkbenchTabMenuOptions {
  paneId: string
  activeTabId: string | null
  revealRequest?: WorkbenchTabRevealRequest | null
  focused?: boolean
  toolbar?: ReactNode
  dragEnabled?: boolean
  paneDragEnabled?: boolean
  onSelectTab: (tabId: string) => void
}

export function TabIcon({ tab }: { tab: WorkbenchTab }) {
  const { type } = tab
  if (type === 'brief') return <NotebookText className="h-4 w-4 shrink-0" />
  if (type === 'chat') return <MessageSquareText className="h-4 w-4 shrink-0" />
  if (type === 'vscode') return <Code2 className="h-4 w-4 shrink-0" />
  if (type === 'agents') return <LayoutDashboard className="h-4 w-4 shrink-0" />
  if (tab.type === 'manage') {
    const Icon = SECTION_ICONS[tab.section]
    return <Icon className="h-4 w-4 shrink-0" />
  }
  if (type === 'search') return <Search className="h-4 w-4 shrink-0" />
  return <SquareTerminal className="h-4 w-4 shrink-0" />
}

/**
 * The tab as drawn in a strip, shared by the real tab and the drag overlay so they cannot drift.
 * Without `onClose` the close control is drawn but inert, which is what the overlay uses; the real
 * tab passes its interactive props (handlers, drag attributes, ref) through.
 */
export const WorkbenchTabVisual = forwardRef<HTMLDivElement, {
  tab: WorkbenchTab
  active: boolean
  dragging?: boolean
  onClose?: () => void
  closeTabIndex?: number
} & HTMLAttributes<HTMLDivElement>>(function WorkbenchTabVisual({ tab, active, dragging, onClose, closeTabIndex, className, ...rest }, ref) {
  const { t } = useI18n()
  const isPreview = tab.type === 'chat' && tab.preview
  const closeClassName = 'foxwarm-workbench-tab-close rounded p-0.5 text-fw-text-muted opacity-70 hover:bg-fw-overlay/5 hover:text-fw-text group-hover:opacity-100 dark:hover:bg-fw-surface/10 dark:hover:text-fw-text-strong'
  return (
    <div
      ref={ref}
      data-tab-active={active || undefined}
      className={`foxwarm-workbench-tab group relative -mb-px flex min-w-[88px] max-w-[12rem] shrink-0 cursor-pointer items-center gap-1.5 rounded-t-lg border border-b-0 px-2.5 py-2 text-sm transition-colors ${active ? 'border-fw-border bg-fw-surface text-fw-accent shadow-sm dark:border-fw-border dark:bg-fw-surface dark:text-fw-accent' : 'border-transparent bg-fw-neutral-border/70 text-fw-text hover:bg-fw-surface/70 dark:bg-fw-surface/70 dark:text-fw-text dark:hover:bg-fw-hover'} ${dragging ? 'opacity-50' : ''} ${className || ''}`}
      {...rest}
    >
      <TabIcon tab={tab} />
      <span className={`min-w-0 flex-1 truncate text-left ${isPreview ? 'italic' : ''}`}>{tab.title}</span>
      {onClose ? (
        <button
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            onClose()
          }}
          tabIndex={closeTabIndex}
          className={closeClassName}
          data-tooltip
          aria-label={t('workbench.closeTab')}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : (
        <span className={closeClassName}><X className="h-3.5 w-3.5" /></span>
      )}
    </div>
  )
})

/** Non-interactive drag overlay for a tab, or for a pane through its shown tab and a `+N` count of the others. */
export function WorkbenchTabDragPreview({ tab, active, more = 0, ...rest }: { tab: WorkbenchTab; active: boolean; more?: number } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      aria-hidden="true"
      data-workbench-tab-overlay
      className="pointer-events-none inline-flex cursor-grabbing select-none items-end gap-1 overflow-hidden rounded-lg bg-fw-surface shadow-lg ring-1 ring-fw-border"
      {...rest}
    >
      <WorkbenchTabVisual tab={tab} active={active} />
      {more > 0 && <span className="self-center px-1.5 text-xs text-fw-text-muted">+{more}</span>}
    </div>
  )
}

function isHorizontallyFullyVisible(element: HTMLElement, container: HTMLElement) {
  const elementRect = element.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()

  return elementRect.left >= containerRect.left - 1 && elementRect.right <= containerRect.right + 1
}

/** Arrow keys, Home and End move focus along a tab list; Enter or Space then selects. */
export function moveTabFocus(event: KeyboardEvent<HTMLElement>) {
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
  const index = tabs.indexOf(event.target as HTMLElement)
  if (index < 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : ['ArrowRight', 'ArrowDown'].includes(event.key) ? (index + 1) % tabs.length
    : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? (index - 1 + tabs.length) % tabs.length : -1
  if (next < 0) return
  event.preventDefault()
  tabs[next].focus()
}

function getNormalizedWheelDelta(event: React.WheelEvent<HTMLDivElement>, container: HTMLDivElement) {
  if (event.deltaMode === 1) {
    return event.deltaY * 16
  }

  if (event.deltaMode === 2) {
    return event.deltaY * container.clientWidth
  }

  return event.deltaY
}

function TabStripRow({
  paneId,
  dragEnabled,
  tabs,
  activeTabId,
  revealRequest,
  onSelectTab,
  onCloseTab,
  onKeepTab,
  onOpenContextMenu,
  onOpenMenuAt,
  menuTabId,
}: {
  paneId: string
  dragEnabled: boolean
  tabs: WorkbenchTab[]
  activeTabId: string | null
  revealRequest?: WorkbenchTabRevealRequest | null
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onKeepTab: (tabId: string) => void
  onOpenContextMenu: (tabId: string, event: React.MouseEvent<HTMLDivElement>) => void
  onOpenMenuAt: (tabId: string, element: HTMLElement) => void
  menuTabId: string | null
}) {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const { held, hold, onPointerEnter, onPointerLeave } = useHeldTabWidths(containerRef, tabs.map(tab => tab.id))
  const tabRefs = useRef<Map<string, HTMLDivElement | null>>(new Map())
  // The tab reached with the arrow keys, while focus is on it.
  const [focusedTabId, setFocusedTabId] = useState<string | null>(null)
  const tabStop = [focusedTabId, activeTabId].find(id => id && tabs.some(tab => tab.id === id)) ?? tabs[0]?.id
  const latest = useRef({ activeTabId, held: false })
  latest.current = { activeTabId, held: !!held }
  // Whether the current tab stays in view when the strip or its tabs change size; a reader who
  // scrolled away from it isn't taken back.
  const followsActive = useRef(false)
  const settledSize = useRef('')
  const rowSize = (container: HTMLElement) => `${container.clientWidth}/${container.scrollWidth}`
  const revealActive = useCallback(() => {
    const container = containerRef.current
    const element = latest.current.activeTabId ? tabRefs.current.get(latest.current.activeTabId) : null
    if (container && element && !isHorizontallyFullyVisible(element, container)) element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [])
  const [scrollMetrics, setScrollMetrics] = useState({ left: 0, max: 0, thumb: 0 })
  const updateScrollMetrics = () => {
    const container = containerRef.current
    if (!container) return
    const next = { left: container.scrollLeft, max: Math.max(0, container.scrollWidth - container.clientWidth), thumb: Math.max(24, container.clientWidth * container.clientWidth / Math.max(1, container.scrollWidth)) }
    setScrollMetrics(current => current.left === next.left && current.max === next.max && current.thumb === next.thumb ? current : next)
  }
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const observer = new ResizeObserver(() => {
      if (followsActive.current && !latest.current.held) revealActive()
      settledSize.current = rowSize(container)
      updateScrollMetrics()
    })
    observer.observe(container)
    for (const child of container.children) observer.observe(child)
    updateScrollMetrics()
    return () => observer.disconnect()
  }, [revealActive, tabs])
  const middlePressedTab = useRef<string | null>(null)
  useEffect(() => {
    const clearMiddlePress = () => { middlePressedTab.current = null }
    document.addEventListener('mouseup', clearMiddlePress)
    document.addEventListener('pointercancel', clearMiddlePress)
    window.addEventListener('blur', clearMiddlePress)
    return () => {
      document.removeEventListener('mouseup', clearMiddlePress)
      document.removeEventListener('pointercancel', clearMiddlePress)
      window.removeEventListener('blur', clearMiddlePress)
    }
  }, [])
  const { setNodeRef, isOver } = useDroppable({
    id: `tab-row:${paneId}`,
    data: {
      type: 'tab-row',
      paneId,
    },
  })

  const activeTabAvailable = !!activeTabId && tabs.some((tab) => tab.id === activeTabId)
  const activeRevealRequest = revealRequest?.tabId === activeTabId ? revealRequest : null
  const lastReveal = useRef<{ tabId: string; request: WorkbenchTabRevealRequest | null } | null>(null)
  useEffect(() => {
    if (!activeTabId || !activeTabAvailable) {
      lastReveal.current = null
      return
    }
    // Scrolling now would move another tab under the pointer; it waits until the pointer leaves.
    if (held) return
    if (lastReveal.current?.tabId === activeTabId
      && (!activeRevealRequest || lastReveal.current.request === activeRevealRequest)) return

    const container = containerRef.current
    const activeTabElement = tabRefs.current.get(activeTabId)

    if (!container || !activeTabElement) return

    const frame = window.requestAnimationFrame(() => {
      // Consume only a completed reveal, so effect cleanup/StrictMode cannot lose it.
      lastReveal.current = { tabId: activeTabId, request: activeRevealRequest }
      followsActive.current = true
      revealActive()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [activeTabId, activeTabAvailable, activeRevealRequest, held, revealActive])

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const container = containerRef.current

    if (!container || Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) {
      return
    }

    const maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth)
    if (maxScrollLeft === 0) {
      return
    }

    const delta = getNormalizedWheelDelta(event, container)
    const nextScrollLeft = Math.min(maxScrollLeft, Math.max(0, container.scrollLeft + delta))

    if (nextScrollLeft !== container.scrollLeft) {
      event.preventDefault()
      container.scrollLeft = nextScrollLeft
    }
  }

  return (
    <div
      ref={setNodeRef}
      data-workbench-pane-drag-blank
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={`foxwarm-workbench-tab-drop-row relative pb-px ${isOver ? 'rounded-lg bg-fw-accent/5 dark:bg-fw-accent/10' : ''}`}
    >
      <SortableContext items={tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
        <div
          ref={containerRef}
          data-workbench-pane-drag-blank
          onWheel={handleWheel}
          onScroll={() => {
            const container = containerRef.current
            const element = activeTabId ? tabRefs.current.get(activeTabId) : null
            // A scroll the browser made to fit a new size isn't the reader's.
            if (container && element && settledSize.current === rowSize(container)) followsActive.current = isHorizontallyFullyVisible(element, container)
            updateScrollMetrics()
          }}
          role="tablist"
          aria-label={t('workbench.pane.tabs')}
          onKeyDown={moveTabFocus}
          onFocus={event => setFocusedTabId((event.target as HTMLElement).closest<HTMLElement>('[data-tab-id]')?.dataset.tabId ?? null)}
          onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTabId(null) }}
          onPointerDownCapture={hold}
          style={held?.spare ? { paddingRight: held.spare } : undefined}
          onMouseDownCapture={(event) => {
            middlePressedTab.current = event.button === 1
              ? (event.target as HTMLElement).closest<HTMLElement>('[data-tab-id]')?.dataset.tabId || null
              : null
            if (event.button === 1) event.preventDefault()
          }}
          onMouseDown={(event) => {
            if (event.button === 1) event.stopPropagation()
          }}
          className="foxwarm-workbench-tab-row flex min-w-0 items-end gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain"
        >
          {tabs.map((tab) => (
            <SortableTab
              key={tab.id}
              paneId={paneId}
              dragEnabled={dragEnabled}
              tab={tab}
              active={tab.id === activeTabId}
              width={held?.widths[tab.id]}
              tabStop={tab.id === tabStop}
              menuOpen={tab.id === menuTabId}
              setTabRef={(node) => {
                if (node) {
                  tabRefs.current.set(tab.id, node)
                } else {
                  tabRefs.current.delete(tab.id)
                }
              }}
              onSelectTab={onSelectTab}
              onKeepTab={onKeepTab}
              onOpenContextMenu={onOpenContextMenu}
              onOpenMenuAt={onOpenMenuAt}
              onCloseTab={onCloseTab}
              onMiddleCloseTab={(tabId) => {
                const pressedTabId = middlePressedTab.current
                middlePressedTab.current = null
                if (pressedTabId === tabId) onCloseTab(tabId)
              }}
            />
          ))}
        </div>
      </SortableContext>
      {scrollMetrics.max > 0 && <input
        type="range" min={0} max={scrollMetrics.max} step={1} value={scrollMetrics.left}
        aria-label={t('workbench.scrollTabs')} className="foxwarm-tab-overflow"
        style={{ '--foxwarm-tab-scroll-thumb': `${scrollMetrics.thumb}px` } as CSSProperties}
        onPointerDown={event => event.stopPropagation()}
        onMouseDown={event => event.stopPropagation()}
        onKeyDown={event => event.stopPropagation()}
        onChange={event => {
          if (containerRef.current) containerRef.current.scrollLeft = Number(event.target.value)
          updateScrollMetrics()
        }}
      />}
    </div>
  )
}

function SortableTab({
  paneId,
  dragEnabled,
  tab,
  active,
  width,
  tabStop,
  menuOpen,
  setTabRef,
  onSelectTab,
  onKeepTab,
  onOpenContextMenu,
  onOpenMenuAt,
  onCloseTab,
  onMiddleCloseTab,
}: {
  paneId: string
  dragEnabled: boolean
  tab: WorkbenchTab
  active: boolean
  width?: number
  tabStop: boolean
  menuOpen: boolean
  setTabRef: (node: HTMLDivElement | null) => void
  onSelectTab: (tabId: string) => void
  onKeepTab: (tabId: string) => void
  onOpenContextMenu: (tabId: string, event: React.MouseEvent<HTMLDivElement>) => void
  onOpenMenuAt: (tabId: string, element: HTMLElement) => void
  onCloseTab: (tabId: string) => void
  onMiddleCloseTab: (tabId: string) => void
}) {
  const isPreview = tab.type === 'chat' && tab.preview
  const select = () => onSelectTab(tab.id)
  const keep = () => onKeepTab(tab.id)
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.id,
    disabled: !dragEnabled,
    data: {
      type: 'tab',
      paneId,
      label: tab.title,
      onClick: select,
      onDoubleClick: keep,
    },
  })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    ...(width ? { width, minWidth: width, maxWidth: width } : {}),
  }

  return (
    <WorkbenchTabVisual
      ref={(node) => {
        setNodeRef(node)
        setTabRef(node)
      }}
      tab={tab}
      active={active}
      dragging={isDragging}
      onClose={() => onCloseTab(tab.id)}
      closeTabIndex={tabStop ? 0 : -1}
      data-tab-id={tab.id}
      style={style}
      onClick={select}
      onDoubleClick={keep}
      onContextMenu={(event) => onOpenContextMenu(tab.id, event)}
      onMouseUp={(event) => {
        if (event.button === 1) {
          event.preventDefault()
          onMiddleCloseTab(tab.id)
        }
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault()
        }
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelectTab(tab.id)
        } else if (event.key === 'Delete') {
          event.preventDefault()
          onCloseTab(tab.id)
        } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          onOpenMenuAt(tab.id, event.currentTarget)
        }
      }}
      title={isPreview ? `${tab.title} (preview)` : tab.title}
      {...attributes}
      {...listeners}
      // A tab, not dnd-kit's sortable button, which would also announce a phone's tabs as disabled.
      role="tab"
      tabIndex={tabStop ? 0 : -1}
      aria-selected={active}
      aria-disabled={undefined}
      aria-roledescription={undefined}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
    />
  )
}

export default function WorkbenchTabs({
  paneId,
  tabs,
  activeTabId,
  revealRequest,
  focused: _focused = false,
  toolbar,
  dragEnabled = true,
  paneDragEnabled = false,
  onSelectTab,
  onCloseTab,
  onKeepTab,
  onMoveTabToNewWindow,
  canMoveTabToNewWindow,
  onCloseOtherTabs,
  onCloseAllTabs,
  canReopenClosedTabs,
  onReopenClosedTabs,
}: WorkbenchTabsProps) {
  const { openContextMenu, openMenuAtElement, menuTabId, menu } = useWorkbenchTabMenu({ tabs, onCloseTab, onKeepTab, onMoveTabToNewWindow, canMoveTabToNewWindow, onCloseOtherTabs, onCloseAllTabs, canReopenClosedTabs, onReopenClosedTabs })

  return (
    <WorkbenchPaneDragArea paneId={paneId} enabled={paneDragEnabled} frameRow className="foxwarm-workbench-tab-strip overflow-hidden border-b border-fw-border bg-fw-neutral-surface px-3 pt-2 dark:border-fw-border dark:bg-fw-canvas">
      <div data-workbench-pane-drag-blank className="flex items-start justify-between gap-3">
        <div data-workbench-pane-drag-blank data-frame-row-fill className="min-w-0 flex-1">
          <TabStripRow
            paneId={paneId}
            dragEnabled={dragEnabled}
            tabs={tabs}
            activeTabId={activeTabId}
            revealRequest={revealRequest}
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onKeepTab={onKeepTab}
            onOpenContextMenu={openContextMenu}
            onOpenMenuAt={openMenuAtElement}
            menuTabId={menuTabId}
          />
        </div>
        {toolbar && (
          <div data-workbench-pane-drag-blank className="foxwarm-workbench-tab-toolbar flex shrink-0 items-center gap-1">
            {toolbar}
          </div>
        )}
      </div>
      {menu}
    </WorkbenchPaneDragArea>
  )
}

export type { WorkbenchTab } from '../workbench/types'
