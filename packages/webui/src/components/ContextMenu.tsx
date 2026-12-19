import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronLeft, ChevronRight } from 'lucide-react'
import { MENU_VIEWPORT_GUTTER, placeAnchoredMenuVertically, useAnchorBox, useMenuDismissal } from './menuPositioning'
import { useMobileChatViewport } from '../chatPreferences'
import { useI18n } from '../i18n/react'
import BottomSheet from './BottomSheet'

export type ContextMenuItem = {
  key: string
  label: ReactNode
  icon?: ReactNode
  title?: string
  /** A short muted second line under the label. */
  detail?: ReactNode
  /** A submenu's current choice, muted before its arrow. */
  value?: ReactNode
  onSelect?: () => void
  disabled?: boolean
  danger?: boolean
  /** Selection state; drawn as a trailing check. */
  checked?: boolean
  /** `radio`: one choice in its section (`menuitemradio`); `toggle` (default): independent on/off. */
  selection?: 'radio' | 'toggle'
  /** Keeps the menu open after selecting this item. */
  keepOpen?: boolean
  /** Child entries rendered in an attached submenu (a second level of the sheet on a phone). */
  submenu?: ContextMenuEntry[]
}

export type ContextMenuEntry =
  | ContextMenuItem
  | { key: string; type: 'separator' }
  /** A section title; the menu draws a separator above it unless it comes first. */
  | { key: string; type: 'header'; label: ReactNode }
  /** A short sentence that explains the items around it, such as why one is unavailable. */
  | { key: string; type: 'note'; label: ReactNode }

interface ContextMenuProps {
  open: boolean
  entries: ContextMenuEntry[]
  /** Opens at this viewport point and stays there. */
  point?: { x: number; y: number } | null
  /** Opens below (or above) this trigger and follows it while open; takes precedence over `point`. */
  anchor?: Element | null
  /** Horizontal alignment to `anchor`. */
  preferredPlacement?: 'point' | 'bottom-start' | 'bottom-end'
  /** Move focus to the first enabled item once the menu is placed, for menus opened from the keyboard. */
  focusOnOpen?: boolean
  /** The button that opens and closes this menu: a press on it doesn't dismiss the menu, its click toggles it. */
  trigger?: Element | null
  /** What the menu acts on; the phone sheet shows it as its title. */
  title?: ReactNode
  /** `auto` (default) shows a bottom sheet in the phone layout and a popover elsewhere. */
  presentation?: 'auto' | 'popover'
  onClose: () => void
}

const MENU_ITEM_SELECTOR = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)'

const VIEWPORT_PADDING = MENU_VIEWPORT_GUTTER
// A menu taller than the viewport (a phone held sideways) scrolls inside it.
const MENU_MAX_HEIGHT = `calc(100dvh - ${2 * VIEWPORT_PADDING}px)`

/** Popup surface shared by context menus, the Select list and the Nodes menu: the theme's radius, fill and floating shadow. */
export const MENU_SURFACE_CLASS = 'rounded-fw-md border border-fw-border bg-fw-surface-raised shadow-fw-float'

export default function ContextMenu({
  open,
  entries,
  point,
  anchor,
  preferredPlacement = 'point',
  focusOnOpen = false,
  trigger,
  title,
  presentation = 'auto',
  onClose,
}: ContextMenuProps) {
  const { t } = useI18n()
  const phone = useMobileChatViewport()
  const sheet = presentation === 'auto' && phone
  const menuRef = useRef<HTMLDivElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const submenuTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const openedByHoverRef = useRef<string | null>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const [openSubmenuKey, setOpenSubmenuKey] = useState<string | null>(null)
  const [submenuPosition, setSubmenuPosition] = useState<{ left: number; top: number } | null>(null)

  const visibleEntries = useMemo(() => entries.filter(Boolean), [entries])
  const parentHasIcons = useMemo(
    () => visibleEntries.some(entry => !('type' in entry) && Boolean(entry.icon)),
    [visibleEntries],
  )
  const activeSubmenuEntry = useMemo(() => {
    if (!openSubmenuKey) return null
    for (const entry of visibleEntries) {
      if (!('type' in entry) && entry.key === openSubmenuKey && !entry.disabled && entry.submenu?.length) {
        return entry
      }
    }
    return null
  }, [openSubmenuKey, visibleEntries])

  useEffect(() => {
    if (!open) {
      openedByHoverRef.current = null
      setOpenSubmenuKey(null)
      setSubmenuPosition(null)
    }
  }, [open])

  useEffect(() => {
    if (openSubmenuKey && !activeSubmenuEntry) {
      setOpenSubmenuKey(null)
      setSubmenuPosition(null)
    }
  }, [activeSubmenuEntry, openSubmenuKey])

  // Scrolling and updates underneath never close the menu: an anchored menu
  // follows its trigger, a point menu stays where it opened. The sheet's backdrop
  // closes it on its own click, so the tap can't reach what lies under it.
  const triggerRef = useRef<Element | null>(null)
  triggerRef.current = trigger ?? null
  useMenuDismissal({
    open,
    menuRef,
    insideRefs: [submenuRef, triggerRef, backdropRef],
    onDismiss: onClose,
    // A phone's on-screen keyboard resizes the viewport; the sheet doesn't depend on its size.
    resize: !sheet,
  })
  const anchorRect = useAnchorBox(sheet ? null : anchor, open)

  useLayoutEffect(() => {
    if (!open || !menuRef.current || sheet) {
      setPosition(null)
      return
    }
    // The anchor's first box arrives in the same commit, before paint.
    if (anchor && !anchorRect) return

    const rect = menuRef.current.getBoundingClientRect()
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight

    let left = point?.x ?? anchorRect?.left ?? VIEWPORT_PADDING
    let top = point?.y ?? anchorRect?.bottom ?? VIEWPORT_PADDING

    if (anchorRect) {
      if (preferredPlacement === 'bottom-end') {
        left = anchorRect.right - rect.width
      } else {
        left = anchorRect.left
      }
      top = placeAnchoredMenuVertically({ anchorTop: anchorRect.top, anchorBottom: anchorRect.bottom, menuHeight: rect.height, viewportHeight }).top
    }

    left = Math.min(Math.max(VIEWPORT_PADDING, left), Math.max(VIEWPORT_PADDING, viewportWidth - rect.width - VIEWPORT_PADDING))
    top = Math.min(Math.max(VIEWPORT_PADDING, top), Math.max(VIEWPORT_PADDING, viewportHeight - rect.height - VIEWPORT_PADDING))

    setPosition({ left, top })
  }, [anchor, anchorRect, open, point, preferredPlacement, visibleEntries.length, sheet])

  const placed = sheet || position !== null
  useEffect(() => {
    if (!open || !focusOnOpen || !placed) return
    menuRef.current?.querySelector<HTMLElement>(MENU_ITEM_SELECTOR)?.focus({ preventScroll: true })
  }, [open, focusOnOpen, placed])

  // The sheet shows one level at a time: moving into or out of a submenu focuses its first item.
  const sheetLevel = sheet ? activeSubmenuEntry?.key ?? '' : null
  const sheetLevelRef = useRef<string | null>(null)
  useEffect(() => {
    if (sheetLevel === null || !open) { sheetLevelRef.current = null; return }
    if (sheetLevelRef.current !== null && sheetLevelRef.current !== sheetLevel) {
      menuRef.current?.querySelector<HTMLElement>(MENU_ITEM_SELECTOR)?.focus({ preventScroll: true })
    }
    sheetLevelRef.current = sheetLevel
  }, [sheetLevel, open])

  // Up/Down, Home and End move between the enabled items of the main menu.
  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (sheet && event.key === 'ArrowLeft' && activeSubmenuEntry) {
      event.preventDefault()
      setOpenSubmenuKey(null)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !menuRef.current) return
    const items = [...menuRef.current.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)]
    if (!items.length) return
    event.preventDefault()
    const index = items.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (index + 1) % items.length
      : (index <= 0 ? items.length - 1 : index - 1)
    items[next].focus({ preventScroll: true })
    // A menu taller than the viewport scrolls; keep the focused item in view.
    items[next].scrollIntoView({ block: 'nearest' })
  }

  useLayoutEffect(() => {
    if (sheet || !open || !activeSubmenuEntry || !submenuRef.current || !menuRef.current) {
      setSubmenuPosition(null)
      return
    }
    const trigger = submenuTriggerRefs.current.get(activeSubmenuEntry.key)
    if (!trigger) {
      setSubmenuPosition(null)
      return
    }
    const parentRect = menuRef.current.getBoundingClientRect()
    const triggerRect = trigger.getBoundingClientRect()
    const subRect = submenuRef.current.getBoundingClientRect()
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const gap = 4

    let left: number
    let top: number
    if (parentRect.right + gap + subRect.width <= viewportWidth - VIEWPORT_PADDING) {
      left = parentRect.right + gap
      top = triggerRect.top - 5
    } else if (parentRect.left - gap - subRect.width >= VIEWPORT_PADDING) {
      left = parentRect.left - gap - subRect.width
      top = triggerRect.top - 5
    } else {
      // Narrow viewport: overlap neatly inside the viewport bounds below the trigger row.
      left = Math.min(
        Math.max(VIEWPORT_PADDING, parentRect.right - subRect.width),
        Math.max(VIEWPORT_PADDING, viewportWidth - subRect.width - VIEWPORT_PADDING),
      )
      top = triggerRect.bottom + gap
    }

    left = Math.min(Math.max(VIEWPORT_PADDING, left), Math.max(VIEWPORT_PADDING, viewportWidth - subRect.width - VIEWPORT_PADDING))
    top = Math.min(Math.max(VIEWPORT_PADDING, top), Math.max(VIEWPORT_PADDING, viewportHeight - subRect.height - VIEWPORT_PADDING))
    setSubmenuPosition({ left, top })
  }, [activeSubmenuEntry, open, position, sheet])

  if (!open || visibleEntries.length === 0) {
    return null
  }

  const renderEntry = (entry: ContextMenuEntry, index: number, isSubmenu: boolean, showIconSlot: boolean) => {
    if ('type' in entry) {
      if (entry.type === 'header') {
        return (
          <div key={entry.key} role="presentation" data-context-menu-header className={`px-3 pb-1 pt-2 text-fw-small font-medium text-fw-text-muted ${index > 0 ? 'mt-1 border-t border-fw-border' : ''}`}>
            {entry.label}
          </div>
        )
      }
      if (entry.type === 'note') {
        return <div key={entry.key} role="presentation" data-context-menu-note className={`${sheet ? '' : 'max-w-[17rem]'} px-3 py-1.5 text-xs leading-5 text-fw-text-muted`}>{entry.label}</div>
      }
      return <div key={entry.key} role="separator" className="my-1 border-t border-fw-border" />
    }

    const toneClass = entry.danger
      ? 'text-fw-danger hover:bg-fw-danger-surface focus-visible:bg-fw-danger-surface dark:hover:bg-fw-danger-surface-strong/20'
      : 'text-fw-text-strong hover:bg-fw-hover focus-visible:bg-fw-hover dark:hover:bg-fw-hover/70'

    // In the sheet a submenu is a second level of the same panel.
    const hasSubmenu = !isSubmenu && !!entry.submenu?.length
    const submenuOpen = hasSubmenu && openSubmenuKey === entry.key
    const radio = entry.selection === 'radio'
    // A chosen radio reads in the accent color; a toggle's box carries its state.
    const accentLabel = entry.checked && radio && !entry.danger

    return (
      <button
        key={entry.key}
        ref={hasSubmenu ? (node => { if (node) submenuTriggerRefs.current.set(entry.key, node); else submenuTriggerRefs.current.delete(entry.key) }) : undefined}
        type="button"
        role={entry.checked === undefined ? 'menuitem' : radio ? 'menuitemradio' : 'menuitemcheckbox'}
        aria-checked={entry.checked}
        aria-haspopup={hasSubmenu ? 'menu' : undefined}
        aria-expanded={hasSubmenu ? submenuOpen : undefined}
        data-context-menu-submenu={hasSubmenu ? entry.key : undefined}
        data-context-menu-key={entry.key}
        title={entry.title}
        data-context-menu-checked={entry.checked === undefined ? undefined : entry.checked ? 'true' : 'false'}
        disabled={entry.disabled}
        onMouseEnter={!isSubmenu && !sheet ? () => {
          if (hasSubmenu) {
            if (!entry.disabled && openSubmenuKey !== entry.key) {
              openedByHoverRef.current = entry.key
              setOpenSubmenuKey(entry.key)
            }
          } else if (openSubmenuKey !== null) {
            openedByHoverRef.current = null
            setOpenSubmenuKey(null)
          }
        } : undefined}
        onKeyDown={hasSubmenu ? (event) => {
          if (entry.disabled) return
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            openedByHoverRef.current = null
            setOpenSubmenuKey(entry.key)
            if (!sheet) requestAnimationFrame(() => {
              submenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
            })
          } else if (event.key === 'ArrowLeft' && submenuOpen) {
            event.preventDefault()
            openedByHoverRef.current = null
            setOpenSubmenuKey(null)
          }
        } : undefined}
        onClick={() => {
          if (entry.disabled) return
          if (hasSubmenu) {
            if (openedByHoverRef.current === entry.key) {
              openedByHoverRef.current = null
              return
            }
            setOpenSubmenuKey(current => current === entry.key ? null : entry.key)
            return
          }
          entry.onSelect?.()
          if (!entry.keepOpen) onClose()
        }}
        className={`flex min-h-fw-menu-item w-full min-w-0 items-center gap-2.5 ${sheet ? 'px-4' : 'px-3'} py-1.5 text-left text-fw-control transition-colors focus:outline-none ${entry.disabled ? 'cursor-not-allowed opacity-50' : toneClass} ${submenuOpen && !sheet ? 'bg-fw-hover dark:bg-fw-hover/70' : ''}`}
      >
        {showIconSlot ? <span className={`flex h-4 w-4 shrink-0 items-center justify-center ${entry.detail ? 'self-start mt-0.5' : ''}`}>{entry.icon}</span> : null}
        <span className="min-w-0 flex-1">
          <span data-context-menu-label className={`block truncate ${accentLabel ? 'font-medium text-fw-accent' : ''}`}>{entry.label}</span>
          {entry.detail ? <span data-context-menu-detail className={`block text-fw-small text-fw-text-muted ${sheet ? '' : 'max-w-[10.5rem]'}`}>{entry.detail}</span> : null}
        </span>
        {hasSubmenu && entry.value ? <span data-context-menu-value className="shrink-0 text-fw-small text-fw-text-muted">{entry.value}</span> : null}
        {hasSubmenu ? <ChevronRight size={14} className="shrink-0 text-fw-text-muted" aria-hidden="true" /> : null}
        {!hasSubmenu && entry.checked !== undefined ? <SelectionMark checked={entry.checked} kind={entry.selection ?? 'toggle'} /> : null}
      </button>
    )
  }

  if (sheet) {
    // Phone layout: one bottom sheet, a submenu replacing the list with a way back.
    const levelEntries = activeSubmenuEntry?.submenu?.filter(Boolean) ?? visibleEntries
    const levelHasIcons = activeSubmenuEntry
      ? levelEntries.some(entry => !('type' in entry) && Boolean(entry.icon))
      : parentHasIcons
    const heading = activeSubmenuEntry ? activeSubmenuEntry.label : title
    return (
      <BottomSheet
        onClose={onClose}
        panelRef={menuRef}
        backdropRef={backdropRef}
        role="menu"
        aria-label={typeof heading === 'string' ? heading : undefined}
        data-context-menu-sheet=""
        data-context-menu-submenu-panel={activeSubmenuEntry?.key}
        onKeyDown={handleMenuKeyDown}
        heading={activeSubmenuEntry ? (
          <button type="button" data-context-menu-back="" onClick={() => setOpenSubmenuKey(null)} aria-label={t('common.back')}
            className="flex min-h-fw-menu-item w-full shrink-0 items-center gap-2 border-b border-fw-border px-3 py-1.5 text-left text-fw-control font-medium text-fw-text-strong focus:outline-none focus-visible:bg-fw-hover">
            <ChevronLeft size={16} aria-hidden="true" className="shrink-0 text-fw-text-muted" />
            <span className="min-w-0 truncate">{activeSubmenuEntry.label}</span>
          </button>
        ) : title ? (
          <div data-context-menu-title="" className="shrink-0 truncate border-b border-fw-border px-4 pb-2 pt-1 text-fw-control font-medium text-fw-text-muted">{title}</div>
        ) : null}
      >
        <div className="py-1">
          {levelEntries.map((entry, index) => renderEntry(entry, index, !!activeSubmenuEntry, levelHasIcons))}
        </div>
      </BottomSheet>
    )
  }

  return createPortal(
    <>
      <div
        ref={menuRef}
        className={`fixed z-[80] min-w-[220px] overflow-y-auto overscroll-contain py-1 ${MENU_SURFACE_CLASS}`}
        style={{ maxHeight: MENU_MAX_HEIGHT, ...(position ? { left: `${position.left}px`, top: `${position.top}px` } : { left: 0, top: 0, visibility: 'hidden' }) }}
        role="menu"
        onKeyDown={handleMenuKeyDown}
      >
        {visibleEntries.map((entry, index) => renderEntry(entry, index, false, parentHasIcons))}
      </div>
      {activeSubmenuEntry?.submenu ? (() => {
        const subEntries = activeSubmenuEntry.submenu.filter(Boolean)
        const subHasIcons = subEntries.some(entry => !('type' in entry) && Boolean(entry.icon))
        return (
          <div
            ref={submenuRef}
            data-context-menu-submenu-panel={activeSubmenuEntry.key}
            className={`fixed z-[85] min-w-[200px] overflow-y-auto overscroll-contain py-1 ${MENU_SURFACE_CLASS}`}
            style={{ maxHeight: MENU_MAX_HEIGHT, ...(submenuPosition ? { left: `${submenuPosition.left}px`, top: `${submenuPosition.top}px` } : { left: 0, top: 0, visibility: 'hidden' }) }}
            role="menu"
            aria-label={typeof activeSubmenuEntry.label === 'string' ? activeSubmenuEntry.label : undefined}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') {
                event.preventDefault()
                const key = activeSubmenuEntry.key
                setOpenSubmenuKey(null)
                submenuTriggerRefs.current.get(key)?.focus()
              }
            }}
          >
            {subEntries.map((entry, index) => renderEntry(entry, index, true, subHasIcons))}
          </div>
        )
      })() : null}
    </>,
    document.body,
  )
}

// A single choice shows a plain check on the chosen row; a toggle shows a small box, empty when off.
export function SelectionMark({ checked, kind }: { checked: boolean; kind: 'radio' | 'toggle' }) {
  if (kind === 'radio') {
    return <span aria-hidden="true" data-context-menu-mark="radio" className="flex h-4 w-4 shrink-0 items-center justify-center text-fw-accent">{checked ? <Check size={15} strokeWidth={2.5} /> : null}</span>
  }
  return (
    <span aria-hidden="true" data-context-menu-mark="toggle" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${checked ? 'border-fw-accent bg-fw-accent text-fw-accent-text' : 'border-fw-border-strong'}`}>
      {checked ? <Check size={12} strokeWidth={3} /> : null}
    </span>
  )
}
