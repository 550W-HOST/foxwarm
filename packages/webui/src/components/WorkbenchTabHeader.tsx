import { createContext, useContext, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react'
import { useDraggable } from '@dnd-kit/core'
import { X } from 'lucide-react'
import type { WorkbenchTab } from '../workbench/types'
import WorkbenchPaneDragArea from './WorkbenchPaneDragArea'
import { useI18n } from '../i18n/react'

export interface WorkbenchTabHeaderValue {
  tab: WorkbenchTab
  paneId: string
  dragEnabled: boolean
  canMovePane: boolean
  paneControls: ReactNode
  onCloseTab: (tabId: string) => void
  onKeepTab: (tabId: string) => void
  openContextMenu: (tabId: string, event: MouseEvent<HTMLElement>) => void
  openMenuAtElement: (tabId: string, element: HTMLElement) => void
  menuOpen: boolean
}

const WorkbenchTabHeaderContext = createContext<WorkbenchTabHeaderValue | null>(null)
export const WorkbenchTabHeaderProvider = WorkbenchTabHeaderContext.Provider
export const useWorkbenchTabHeader = () => useContext(WorkbenchTabHeaderContext)

export function WorkbenchHeaderDragArea(props: HTMLAttributes<HTMLDivElement>) {
  const header = useWorkbenchTabHeader()
  return <WorkbenchPaneDragArea {...props} paneId={header?.paneId || null} enabled={!!header?.canMovePane && header.dragEnabled} />
}

export function WorkbenchPaneControls() {
  const header = useWorkbenchTabHeader()
  return header ? <div className="ml-auto flex shrink-0 items-center gap-1" data-workbench-pane-controls>{header.paneControls}</div> : null
}

export function WorkbenchTabClose({ className, iconClassName = 'h-5 w-5' }: { className: string; iconClassName?: string }) {
  const { t } = useI18n()
  const header = useWorkbenchTabHeader()
  if (!header) return null
  return (
    <button
      type="button"
      data-workbench-tab-close={header.tab.id}
      className={className}
      data-tooltip
      aria-label={t('workbench.closeTab')}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => { event.stopPropagation(); header.onCloseTab(header.tab.id) }}
    >
      <X className={iconClassName} />
    </button>
  )
}

function TabDragHandle({ header, children, className }: { header: WorkbenchTabHeaderValue; children: ReactNode; className?: string }) {
  const { t } = useI18n()
  const { attributes, listeners, setNodeRef } = useDraggable({
    id: header.tab.id,
    disabled: !header.dragEnabled,
    data: { type: 'tab', paneId: header.paneId, label: header.tab.title },
  })
  return (
    <button
      type="button"
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      data-workbench-tab-handle={header.tab.id}
      className={`${className || ''} shrink-0 touch-none select-none ${header.dragEnabled ? 'cursor-grab active:cursor-grabbing' : ''}`}
      data-tooltip={t('workbench.tabActions')}
      aria-label={t('workbench.tabActionsFor', { title: header.tab.title })}
      aria-haspopup="menu"
      aria-expanded={header.menuOpen}
      aria-disabled={false}
      onClick={event => { event.stopPropagation(); header.openMenuAtElement(header.tab.id, event.currentTarget) }}
      onContextMenu={event => header.openContextMenu(header.tab.id, event)}
      onDoubleClick={() => header.onKeepTab(header.tab.id)}
      onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          event.stopPropagation()
          header.openMenuAtElement(header.tab.id, event.currentTarget)
        }
      }}
    >
      {children}
    </button>
  )
}

export function WorkbenchTabIcon({ children, className }: { children: ReactNode; className?: string }) {
  const header = useWorkbenchTabHeader()
  return header
    ? <TabDragHandle header={header} className={className}>{children}</TabDragHandle>
    : <div className={className}>{children}</div>
}
