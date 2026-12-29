import { useMemo, useState, type MouseEvent } from 'react'
import { Bookmark, Copy, ExternalLink, ListX, RotateCcw, SquareX, X } from 'lucide-react'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import type { WorkbenchTab } from '../workbench/types'
import { useI18n } from '../i18n/react'

export interface WorkbenchTabMenuOptions {
  tabs: WorkbenchTab[]
  onCloseTab: (tabId: string) => void
  onKeepTab: (tabId: string) => void
  onMoveTabToNewWindow: (tabId: string) => void
  canMoveTabToNewWindow: (tabId: string) => boolean
  onCloseOtherTabs: (tabId: string) => void
  onCloseAllTabs: () => void
  canReopenClosedTabs: boolean
  onReopenClosedTabs: () => void
}

interface TabContextMenuState {
  tabId: string
  point?: { x: number; y: number }
  anchor?: HTMLElement
  preferredPlacement?: 'point' | 'bottom-start' | 'bottom-end'
}

async function copyTextToClipboard(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fallback below
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', 'true')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  document.execCommand('copy')
  document.body.removeChild(textarea)
}

function getTabCopyId(tab: WorkbenchTab) {
  if (tab.type === 'chat') return tab.sessionId
  return tab.id
}

function getTabCopyPath(tab: WorkbenchTab) {
  if (tab.type === 'terminal') return tab.cwd || null
  return null
}

export function useWorkbenchTabMenu({ tabs, onCloseTab, onKeepTab, onMoveTabToNewWindow, canMoveTabToNewWindow, onCloseOtherTabs, onCloseAllTabs, canReopenClosedTabs, onReopenClosedTabs }: WorkbenchTabMenuOptions) {
  const { t } = useI18n()
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(null)
  const contextMenuTab = useMemo(
    () => (contextMenu ? tabs.find((tab) => tab.id === contextMenu.tabId) || null : null),
    [contextMenu, tabs],
  )

  const menuEntries = useMemo<ContextMenuEntry[]>(() => {
    if (!contextMenuTab) return []

    const entries: ContextMenuEntry[] = []
    const copyPath = getTabCopyPath(contextMenuTab)

    if (contextMenuTab.type === 'chat' && contextMenuTab.preview) {
      entries.push({
        key: 'keep',
        label: t('workbench.menu.keep'),
        icon: <Bookmark className="h-4 w-4" />,
        onSelect: () => onKeepTab(contextMenuTab.id),
      })
    }

    entries.push({
      key: 'copy-id',
      label: t('workbench.menu.copyId'),
      icon: <Copy className="h-4 w-4" />,
      onSelect: () => {
        void copyTextToClipboard(getTabCopyId(contextMenuTab))
      },
    })

    if (copyPath) {
      entries.push({
        key: 'copy-path',
        label: t('workbench.menu.copyPath'),
        icon: <Copy className="h-4 w-4" />,
        onSelect: () => {
          void copyTextToClipboard(copyPath)
        },
      })
    }

    entries.push({ key: 'separator-window', type: 'separator' })
    entries.push({
      key: 'move-new-window',
      label: t('workbench.menu.moveToWindow'),
      icon: <ExternalLink className="h-4 w-4" />,
      disabled: !canMoveTabToNewWindow(contextMenuTab.id),
      onSelect: () => onMoveTabToNewWindow(contextMenuTab.id),
    })

    // Closing a tab loses nothing (the Session or file stays), so it isn't a danger action. The
    // three closes form one group; with one tab in the pane, Close already says it all.
    entries.push({ key: 'separator-close', type: 'separator' })
    entries.push({
      key: 'close',
      label: t('common.close'),
      icon: <X className="h-4 w-4" />,
      onSelect: () => onCloseTab(contextMenuTab.id),
    })
    if (tabs.length > 1) {
      entries.push({
        key: 'close-others',
        label: t('workbench.menu.closeOthers'),
        icon: <SquareX className="h-4 w-4" />,
        onSelect: () => onCloseOtherTabs(contextMenuTab.id),
      })
      entries.push({
        key: 'close-all',
        label: t('workbench.menu.closeAll'),
        icon: <ListX className="h-4 w-4" />,
        onSelect: onCloseAllTabs,
      })
    }
    if (canReopenClosedTabs) {
      entries.push({
        key: 'reopen-closed-tab',
        label: t('workbench.menu.reopenClosed'),
        icon: <RotateCcw className="h-4 w-4" />,
        onSelect: onReopenClosedTabs,
      })
    }

    return entries
  }, [canMoveTabToNewWindow, canReopenClosedTabs, contextMenuTab, onCloseAllTabs, onCloseOtherTabs, onCloseTab, onKeepTab, onMoveTabToNewWindow, onReopenClosedTabs, tabs.length, t])

  const openContextMenu = (tabId: string, event: MouseEvent<HTMLElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setContextMenu({
      tabId,
      point: { x: event.clientX, y: event.clientY },
      preferredPlacement: 'point',
    })
  }

  const openMenuAtElement = (tabId: string, element: HTMLElement) => {
    setContextMenu({ tabId, anchor: element, preferredPlacement: 'bottom-start' })
  }

  return {
    openContextMenu,
    openMenuAtElement,
    menuTabId: contextMenuTab?.id ?? null,
    menu: (
      <ContextMenu
        open={!!contextMenuTab}
        entries={menuEntries}
        point={contextMenu?.point ?? null}
        anchor={contextMenu?.anchor ?? null}
        preferredPlacement={contextMenu?.preferredPlacement || 'point'}
        focusOnOpen={!!contextMenu?.anchor}
        onClose={() => {
          setContextMenu(null)
          // Opened from the keyboard: back to the tab.
          contextMenu?.anchor?.focus({ preventScroll: true })
        }}
      />
    ),
  }
}
