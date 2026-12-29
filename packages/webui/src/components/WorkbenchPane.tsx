import { useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import { useDndContext, useDroppable } from '@dnd-kit/core'
import { ArrowDownToLine, ArrowLeftToLine, ArrowRightToLine, ArrowUpToLine, Columns2, Minus, MoreHorizontal, PanelLeftOpen, PanelTopOpen, RotateCcw, Rows2, X } from 'lucide-react'
import WorkbenchTabs, { moveTabFocus, TabIcon, type WorkbenchTabRevealRequest } from './WorkbenchTabs'
import WorkbenchPaneDragArea from './WorkbenchPaneDragArea'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import type { WorkbenchPaneEdge, WorkbenchPaneRect, WorkbenchTab } from '../workbench/types'
import { getEdgeNeighborPosition } from '../workbench/utils'
import { useI18n } from '../i18n/react'
import { isHistoryButton } from '../workbenchShortcuts'

/** A pane that this pane can merge into: it shares `edge`, and `title` names the tab it shows. */
export type WorkbenchPaneMergeTarget = { paneId: string; edge: WorkbenchPaneEdge; title: string }

/** The rendered box of every pane, for telling which panes actually touch. */
export function measurePaneRects(): Map<string, WorkbenchPaneRect> {
  const rects = new Map<string, WorkbenchPaneRect>()
  document.querySelectorAll<HTMLElement>('[data-pane-id]').forEach((element) => {
    const box = element.getBoundingClientRect()
    if (element.dataset.paneId) rects.set(element.dataset.paneId, { left: box.left, top: box.top, right: box.right, bottom: box.bottom })
  })
  return rects
}

export interface WorkbenchPaneProps {
  paneId: string
  collapseDirection: 'row' | 'column'
  tabs: WorkbenchTab[]
  activeTabId: string | null
  revealRequest?: WorkbenchTabRevealRequest | null
  collapsed: boolean
  focused: boolean
  emphasizeFocus?: boolean
  dragEnabled?: boolean
  /** The mobile shell has no tab strip. */
  hideTabStrip?: boolean
  /** The workbench has more than one pane. */
  multiPane: boolean
  contentSlot: ReactNode
  onFocusPane: (paneId: string) => void
  onSetCollapsed: (paneId: string, collapsed: boolean) => void
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onKeepTab: (tabId: string) => void
  onMoveTabToNewWindow: (tabId: string) => void
  canMoveTabToNewWindow: (tabId: string) => boolean
  onCloseOtherTabs: (tabId: string) => void
  onCloseAllTabs: () => void
  canReopenClosedTabs: boolean
  onReopenClosedTabs: () => void
  onSplitRight: () => void
  onSplitDown: () => void
  /** Read when the pane menu opens, so that it reflects the layout on screen. */
  getMergeTargets: () => WorkbenchPaneMergeTarget[]
  onMergePane: (targetPaneId: string) => void
}

const toolbarButtonClass = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-fw-border bg-fw-surface text-fw-text transition hover:bg-fw-hover hover:text-fw-text-strong disabled:cursor-not-allowed disabled:opacity-40 dark:border-fw-border dark:bg-fw-surface dark:text-fw-text dark:hover:bg-fw-hover'

function ToolbarButton({ title, disabled, onClick, children, collapseMarker }: { title: string; disabled?: boolean; onClick: () => void; children: ReactNode; collapseMarker?: string }) {
  return (
    <button
      type="button"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={onClick}
      disabled={disabled}
      data-workbench-pane-collapse={collapseMarker}
      className={toolbarButtonClass}
      data-tooltip
      aria-label={title}
    >
      {children}
    </button>
  )
}

// Panes beside a left or right edge stack top to bottom; above or below, they run left to right.
const STACKED = { start: 'workbench.pane.position.top', end: 'workbench.pane.position.bottom', nth: 'workbench.pane.position.fromTop' } as const
const SIDE_BY_SIDE = { start: 'workbench.pane.position.left', end: 'workbench.pane.position.right', nth: 'workbench.pane.position.fromLeft' } as const
const MERGE_ITEMS = {
  left: { label: 'workbench.pane.mergeLeft', places: STACKED, Icon: ArrowLeftToLine },
  right: { label: 'workbench.pane.mergeRight', places: STACKED, Icon: ArrowRightToLine },
  top: { label: 'workbench.pane.mergeUp', places: SIDE_BY_SIDE, Icon: ArrowUpToLine },
  bottom: { label: 'workbench.pane.mergeDown', places: SIDE_BY_SIDE, Icon: ArrowDownToLine },
} as const

export type WorkbenchPaneToolbarProps = {
  paneId: string
  collapsed: boolean
  verticalRail: boolean
  multiPane: boolean
  tabs: WorkbenchTab[]
  activeTabId: string | null
  onSetCollapsed: (paneId: string, collapsed: boolean) => void
  onSelectTab: (tabId: string) => void
  getMergeTargets: () => WorkbenchPaneMergeTarget[]
  onMergePane: (targetPaneId: string) => void
  onCloseAllTabs: () => void
  canReopenClosedTabs: boolean
  onReopenClosedTabs: () => void
  onSplitRight: () => void
  onSplitDown: () => void
}

/** Whether a pane's tab list is scrolled because its tabs don't all fit. */
function paneTabsOverflow(anchor: HTMLElement): boolean {
  const pane = anchor.closest<HTMLElement>('[data-pane-id]')
  if (!pane) return false
  const row = pane.querySelector<HTMLElement>('.foxwarm-workbench-tab-row')
  if (row) return row.scrollWidth > row.clientWidth + 1
  const list = pane.querySelector<HTMLElement>('[role="tablist"]')
  return !!list && (list.scrollWidth > list.clientWidth + 1 || list.scrollHeight > list.clientHeight + 1)
}

/**
 * The pane's own actions, apart from the tabs' Close: splitting off the shown tab and merging its
 * tabs into a neighboring pane, which only rearrange tabs, and closing all of its tabs.
 */
function PaneActionsMenu({ tabs, activeTabId, getMergeTargets, onMergePane, onCloseAllTabs, onSplitRight, onSplitDown, onSelectTab, canReopenClosedTabs, onReopenClosedTabs }: Omit<WorkbenchPaneToolbarProps, 'paneId' | 'collapsed' | 'verticalRail' | 'multiPane' | 'onSetCollapsed'>) {
  const { t } = useI18n()
  const [menu, setMenu] = useState<{ anchor: HTMLElement; keyboard: boolean; targets: WorkbenchPaneMergeTarget[]; tabsOverflow: boolean } | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const tabCount = tabs.length
  const entries = useMemo<ContextMenuEntry[]>(() => {
    if (!menu) return []
    // Splitting moves the shown tab into the new pane, so this one must keep another.
    const splittable = tabCount > 1
    const result: ContextMenuEntry[] = [
      { key: 'split-right', label: t('workbench.pane.splitRight'), icon: <Columns2 className="h-4 w-4" />, disabled: !splittable, disabledNote: 'split-note', onSelect: onSplitRight },
      { key: 'split-down', label: t('workbench.pane.splitDown'), icon: <Rows2 className="h-4 w-4" />, disabled: !splittable, disabledNote: 'split-note', onSelect: onSplitDown },
      ...(splittable ? [] : [{ key: 'split-note', type: 'note' as const, label: t('workbench.pane.splitNeedsTab') }]),
    ]
    if (menu.targets.length) result.push({ key: 'separator-merge', type: 'separator' })
    result.push(...menu.targets.map((target) => {
      const item = MERGE_ITEMS[target.edge]
      const action = t(item.label)
      // Several panes along one edge are told apart by their place on screen, which holds even when
      // their tabs share a title or a header doesn't show it; the title helps where it is shown.
      const along = menu.targets.filter((other) => other.edge === target.edge)
      let label = action
      if (along.length > 1) {
        const place = getEdgeNeighborPosition(along.indexOf(target), along.length)
        const position = typeof place === 'number' ? t(item.places.nth, { index: place })
          : place === 'middle' ? t('workbench.pane.position.middle')
          : t(place === 'start' ? item.places.start : item.places.end)
        label = target.title
          ? t('workbench.pane.mergeAtNamed', { action, position, title: target.title })
          : t('workbench.pane.mergeAt', { action, position })
      }
      return {
        key: `merge:${target.paneId}`,
        label: <span className="block max-w-[18rem] truncate">{label}</span>,
        title: label === action ? undefined : label,
        icon: <item.Icon className="h-4 w-4" />,
        onSelect: () => onMergePane(target.paneId),
      }
    }))
    // Only tabs that don't all fit in the strip need the menu's list; every tab stays selectable.
    if (menu.tabsOverflow && tabCount > 0) {
      result.push({ key: 'tabs-header', type: 'header', label: t('workbench.pane.tabsList') })
      result.push(...tabs.map((tab) => ({
        key: `tab:${tab.id}`,
        label: <span className="block max-w-[18rem] truncate">{tab.title}</span>,
        title: tab.title,
        icon: <TabIcon tab={tab} />,
        checked: tab.id === activeTabId,
        selection: 'radio' as const,
        onSelect: () => onSelectTab(tab.id),
      })))
    }
    if (tabCount > 1 || canReopenClosedTabs) result.push({ key: 'separator-close', type: 'separator' })
    if (tabCount > 1) {
      result.push({
        key: 'close-tabs',
        label: t('workbench.pane.closeTabs', { count: tabCount }),
        icon: <X className="h-4 w-4" />,
        onSelect: onCloseAllTabs,
      })
    }
    if (canReopenClosedTabs) {
      result.push({
        key: 'reopen-closed-tab',
        label: t('workbench.menu.reopenClosed'),
        icon: <RotateCcw className="h-4 w-4" />,
        onSelect: onReopenClosedTabs,
      })
    }
    return result
  }, [menu, activeTabId, canReopenClosedTabs, onCloseAllTabs, onMergePane, onReopenClosedTabs, onSelectTab, onSplitDown, onSplitRight, t, tabs, tabCount])

  const open = (anchor: HTMLElement, keyboard: boolean) => setMenu({ anchor, keyboard, targets: getMergeTargets(), tabsOverflow: paneTabsOverflow(anchor) })
  const title = t('workbench.pane.actions')
  // The menu renders in a portal but its events still pass through the pane in React; they must not
  // focus the pane or start a pane drag before an item acts.
  const stop = (event: SyntheticEvent) => event.stopPropagation()
  return (
    <span className="contents" onPointerDown={stop} onMouseDown={stop}>
      <button
        ref={buttonRef}
        type="button"
        data-workbench-pane-actions
        className={`${toolbarButtonClass} ${menu ? 'bg-fw-hover text-fw-text-strong' : ''}`}
        data-tooltip
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        // A keyboard-activated click has no pointer position (detail 0).
        onClick={(event) => { if (menu) setMenu(null); else open(event.currentTarget, event.detail === 0) }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' || menu) return
          event.preventDefault()
          open(event.currentTarget, true)
        }}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      <ContextMenu
        open={!!menu}
        anchor={menu?.anchor}
        preferredPlacement="bottom-end"
        focusOnOpen={menu?.keyboard}
        trigger={menu?.anchor}
        entries={entries}
        onClose={() => {
          const keyboard = menu?.keyboard
          setMenu(null)
          if (keyboard && buttonRef.current?.isConnected) buttonRef.current.focus({ preventScroll: true })
        }}
      />
    </span>
  )
}

export function WorkbenchPaneToolbar({ paneId, collapsed, verticalRail, multiPane, onSetCollapsed, ...menu }: WorkbenchPaneToolbarProps) {
  const { t } = useI18n()
  return (
    <>
      {(multiPane || collapsed) && (
        <ToolbarButton
          title={collapsed ? t('workbench.pane.expand') : t('workbench.pane.collapse')}
          collapseMarker={paneId}
          onClick={() => onSetCollapsed(paneId, !collapsed)}
        >
          {collapsed
            ? verticalRail ? <PanelLeftOpen className="h-4 w-4" /> : <PanelTopOpen className="h-4 w-4" />
            : <Minus className="h-4 w-4" />}
        </ToolbarButton>
      )}
      <PaneActionsMenu {...menu} />
    </>
  )
}

function PaneDropZone({ paneId, edge, className }: { paneId: string; edge?: 'left' | 'right' | 'top' | 'bottom'; className: string }) {
  const { setNodeRef, isOver } = useDroppable({
    id: edge ? `pane-edge:${paneId}:${edge}` : `pane-center:${paneId}`,
    data: edge ? { type: 'pane-edge', paneId, edge } : { type: 'pane-center', paneId },
  })
  return (
    <div
      ref={setNodeRef}
      data-workbench-pane-drop={edge || 'center'}
      className={`${className} border-2 border-transparent ${isOver ? 'border-fw-accent-border/70 bg-fw-accent/10 dark:border-fw-accent-border/60' : ''}`}
    />
  )
}

export function PaneDropTargets({ paneId, onOverlayMount }: { paneId: string; onOverlayMount?: (element: HTMLDivElement | null) => void }) {
  const { active } = useDndContext()
  if (!active) return null
  const draggingPane = active.data.current?.type === 'pane'
  if (draggingPane && active.data.current?.paneId === paneId) return null
  return (
    <div ref={onOverlayMount} data-workbench-pane-drop-overlay className="pointer-events-none absolute inset-0 z-[80]">
      {!draggingPane && <PaneDropZone paneId={paneId} className="absolute inset-3 rounded-xl" />}
      <PaneDropZone paneId={paneId} edge="left" className="absolute inset-y-0 left-0 w-14 max-w-[25%] rounded-l-xl" />
      <PaneDropZone paneId={paneId} edge="right" className="absolute inset-y-0 right-0 w-14 max-w-[25%] rounded-r-xl" />
      {draggingPane && <PaneDropZone paneId={paneId} edge="top" className="absolute inset-x-0 top-0 h-12 max-h-[25%] rounded-t-xl" />}
      <PaneDropZone paneId={paneId} edge="bottom" className="absolute inset-x-0 bottom-0 h-12 max-h-[25%] rounded-b-xl" />
    </div>
  )
}

export default function WorkbenchPane({
  paneId,
  collapseDirection,
  tabs,
  activeTabId,
  revealRequest,
  collapsed,
  focused,
  emphasizeFocus = true,
  dragEnabled = true,
  hideTabStrip = false,
  multiPane,
  contentSlot,
  onFocusPane,
  onSetCollapsed,
  onSelectTab,
  onCloseTab,
  onKeepTab,
  onMoveTabToNewWindow,
  canMoveTabToNewWindow,
  onCloseOtherTabs,
  onCloseAllTabs,
  canReopenClosedTabs,
  onReopenClosedTabs,
  onSplitRight,
  onSplitDown,
  getMergeTargets,
  onMergePane,
}: WorkbenchPaneProps) {
  const { t } = useI18n()
  const verticalRail = collapseDirection === 'row'
  const containerChromeClass = emphasizeFocus
    ? 'border-fw-border'
    : 'border-transparent shadow-none'
  const paneControls = (
    <WorkbenchPaneToolbar
      paneId={paneId}
      collapsed={collapsed}
      verticalRail={verticalRail}
      multiPane={multiPane}
      tabs={tabs}
      activeTabId={activeTabId}
      onSetCollapsed={onSetCollapsed}
      onSelectTab={onSelectTab}
      getMergeTargets={getMergeTargets}
      onMergePane={onMergePane}
      onCloseAllTabs={onCloseAllTabs}
      canReopenClosedTabs={canReopenClosedTabs}
      onReopenClosedTabs={onReopenClosedTabs}
      onSplitRight={onSplitRight}
      onSplitDown={onSplitDown}
    />
  )

  return (
    <WorkbenchPaneDragArea
      paneId={paneId}
      enabled={collapsed && multiPane && dragEnabled}
      data-pane-id={paneId}
      data-workbench-focused={focused || undefined}
      data-workbench-collapsed-pane={collapsed ? 'true' : undefined}
      className={`foxwarm-workbench-panel relative flex min-h-0 min-w-0 overflow-hidden border ${containerChromeClass} ${collapsed ? verticalRail ? 'h-full w-12 flex-col' : 'h-10 w-full flex-row items-center' : 'h-full flex-col'}`}
      onMouseDown={event => { if (!isHistoryButton(event.button)) onFocusPane(paneId) }}
    >
      {collapsed ? (
        <>
          <div
            role="tablist"
            aria-label={t('workbench.pane.tabs')}
            onKeyDown={moveTabFocus}
            aria-orientation={verticalRail ? 'vertical' : 'horizontal'}
            data-workbench-pane-drag-blank
            className={`flex min-h-0 min-w-0 flex-1 gap-1 bg-fw-neutral-surface dark:bg-fw-canvas ${verticalRail ? 'flex-col items-center overflow-y-auto px-1 py-2' : 'items-center overflow-x-auto px-2'}`}
          >
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={tab.id === activeTabId}
                title={t('workbench.pane.expandTab', { title: tab.title })}
                data-workbench-collapsed-tab={tab.id}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={() => {
                  onSetCollapsed(paneId, false)
                  onSelectTab(tab.id)
                }}
                className={`flex shrink-0 items-center justify-center rounded-md px-2 text-xs transition ${tab.id === activeTabId ? 'bg-fw-accent/15 font-semibold text-fw-accent' : 'text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'} ${verticalRail ? 'min-h-9 w-full py-2' : 'h-8 max-w-48'}`}
              >
                <span className={verticalRail ? 'text-center [writing-mode:vertical-rl]' : 'truncate'}>{tab.title}</span>
              </button>
            ))}
          </div>
          <div data-workbench-pane-drag-blank className={`flex shrink-0 items-center gap-1 p-1 ${verticalRail ? 'flex-col' : ''}`}>
            {paneControls}
          </div>
        </>
      ) : (
        <>
          {!hideTabStrip && (
            <WorkbenchTabs
              paneId={paneId}
              tabs={tabs}
              activeTabId={activeTabId}
              revealRequest={revealRequest}
              focused={focused}
              dragEnabled={dragEnabled}
              paneDragEnabled={multiPane && dragEnabled}
              toolbar={paneControls}
              onSelectTab={onSelectTab}
              onCloseTab={onCloseTab}
              onKeepTab={onKeepTab}
              onMoveTabToNewWindow={onMoveTabToNewWindow}
              canMoveTabToNewWindow={canMoveTabToNewWindow}
              onCloseOtherTabs={onCloseOtherTabs}
              onCloseAllTabs={onCloseAllTabs}
              canReopenClosedTabs={canReopenClosedTabs}
              onReopenClosedTabs={onReopenClosedTabs}
            />
          )}
          <div className="foxwarm-workbench-pane-body min-h-0 flex-1 overflow-hidden bg-fw-canvas">
            {contentSlot}
          </div>
        </>
      )}
      {(collapsed || !activeTabId) && <PaneDropTargets paneId={paneId} />}
    </WorkbenchPaneDragArea>
  )
}
