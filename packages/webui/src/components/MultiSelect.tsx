import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type TouchEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Search, X } from 'lucide-react'
import { useBackdropDismiss } from './backdropDismiss'
import { MENU_SURFACE_CLASS, SelectionMark } from './ContextMenu'
import { clampAnchoredMenuHorizontally, menuPortalContainer, placeAnchoredMenuVertically, readHorizontalViewportBounds, useAnchorBox, useMenuDismissal } from './menuPositioning'
import { firstEnabledIndex, lastEnabledIndex, SELECT_PAGE_STEP, stepEnabledIndex } from './selectKeyboard'
import { createSelectFilter } from './selectSearch'
import type { SelectOption } from './Select'
import { usePrimaryPointerCoarse } from '../pointerQueries'
import { useI18n } from '../i18n/react'

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }

export type MultiSelectProps = DataAttributes & {
  /** The chosen values, shown as chips in this order. */
  value: readonly string[]
  /** What can be chosen; chosen options stay in the list, checked. `group` heads consecutive options. */
  options: readonly SelectOption[]
  /** The whole new selection after a check, an uncheck or a chip's remove button. */
  onChange: (next: string[]) => void
  /** Names the list, and titles the sheet on phones. */
  'aria-label': string
  'aria-describedby'?: string
  id?: string
  /** The field's prompt, such as "Add an Agent…". */
  placeholder: string
  searchPlaceholder?: string
  /** Supply more matches from a bounded catalog as the search changes. */
  onSearchChange?: (query: string) => void
  disabled?: boolean
  /** A change is being saved: the list stays open, but checks and removals wait until it ends. */
  busy?: boolean
  /** A chip's text when the value isn't among `options` (or needs other wording). */
  chipLabel?: (value: string) => { label: string; detail?: string }
  /** A value that can't be removed here: its chip shows this note instead of a remove button. */
  lockedNote?: (value: string) => string | undefined
  /** Shown in the list when there are no options at all. */
  emptyLabel?: string
  className?: string
}

const PANEL_MAX_HEIGHT = 360
// Keys the search field leaves to the list; the rest edit the query.
const LIST_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', 'Enter', 'Escape', 'Tab'])

/**
 * Picks several items from a list: the chosen ones are chips inside the field, each with a remove
 * button, and the field opens a searchable list of checkable rows that stays open while the user
 * checks and unchecks. With a fine pointer the list is anchored under the field; with a coarse one
 * it is a full-screen sheet with a Done button. Keyboard: the field opens on Enter, Space, Down or
 * typing; in the list Up and Down move, Enter checks or unchecks, Escape and Tab close.
 */
export default function MultiSelect({
  value,
  options,
  onChange,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  id,
  placeholder,
  searchPlaceholder,
  onSearchChange,
  disabled = false,
  busy = false,
  chipLabel,
  lockedNote,
  emptyLabel,
  className = '',
  ...rest
}: MultiSelectProps) {
  const { t } = useI18n()
  const sheet = usePrimaryPointerCoarse()
  const baseId = useId()
  const listId = `${baseId}-list`
  const sheetId = `${baseId}-sheet`
  const optionId = (index: number) => `${baseId}-option-${index}`
  const fieldRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const sheetRef = useRef<HTMLDialogElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeValue, setActiveValue] = useState<string | null>(null)
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number; maxHeight: number; side: 'below' | 'above' } | null>(null)
  useEffect(() => { onSearchChange?.(query) }, [onSearchChange, query])

  const chosen = useMemo(() => new Set(value), [value])
  const filter = useMemo(() => createSelectFilter(options), [options])
  const shown = useMemo(() => open ? filter(query) : options, [filter, open, query, options])
  // A chosen value that can't be removed here is as unavailable as a disabled option, for the
  // pointer, the keyboard and assistive technology alike.
  const isLocked = (item: string) => chosen.has(item) && !!lockedNote?.(item)
  const navigable = shown.map(option => option.disabled || !isLocked(option.value) ? option : { ...option, disabled: true })
  const keptIndex = activeValue === null ? -1 : navigable.findIndex(option => option.value === activeValue)
  const active = !open ? -1 : keptIndex >= 0 && !navigable[keptIndex].disabled ? keptIndex : firstEnabledIndex(navigable)
  const setActive = (index: number) => setActiveValue(index >= 0 ? navigable[index]?.value ?? null : null)
  const dataAttributes = Object.fromEntries(Object.entries(rest).filter(([key]) => key.startsWith('data-')))

  const close = useCallback((restoreFocus = false) => {
    if (sheetRef.current?.open) sheetRef.current.close()
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
    setOpen(false)
    setQuery('')
    setActiveValue(null)
    setPlacement(null)
  }, [])
  const show = (initialQuery = '') => {
    if (disabled) return
    setQuery(initialQuery)
    setActiveValue(null)
    setOpen(true)
  }
  useEffect(() => { if (disabled && open) close() }, [close, disabled, open])

  const toggle = (next: string) => {
    if (busy) return
    if (chosen.has(next)) {
      if (lockedNote?.(next)) return
      onChange(value.filter(item => item !== next))
    } else onChange([...value, next])
  }

  // Both forms close on history navigation and when their owner is hidden (a retained Management
  // page); the phone sheet stays open while an on-screen keyboard resizes the viewport.
  useMenuDismissal({ open, menuRef: sheet ? sheetRef : panelRef, insideRefs: [fieldRef], onDismiss: close, escape: false, resize: !sheet })
  // Desktop: an anchored panel under (or above) the whole field, as wide as the field.
  const anchor = useAnchorBox(fieldRef.current, open && !sheet)
  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!open || sheet || !anchor || !panel) return
    const viewport = readHorizontalViewportBounds()
    const horizontal = clampAnchoredMenuHorizontally({ anchorLeft: anchor.left, anchorRight: anchor.right, menuWidth: Math.max(anchor.width, 260), viewport, align: 'start' })
    // The panel keeps the height it opened with, so filtering and checking don't move its field.
    const height = placement?.maxHeight ?? Math.min(PANEL_MAX_HEIGHT, panel.scrollHeight)
    const vertical = placeAnchoredMenuVertically({ anchorTop: anchor.top, anchorBottom: anchor.bottom, menuHeight: height, viewportHeight: window.innerHeight, shrinkToFit: true, gap: 4 })
    setPlacement({
      left: horizontal.left,
      top: vertical.top,
      side: vertical.side,
      width: Math.min(Math.max(anchor.width, 260), horizontal.maxWidth),
      maxHeight: Math.min(height, vertical.maxHeight ?? height),
    })
  }, [open, anchor, sheet])
  useLayoutEffect(() => {
    if (open && !sheet && placement) inputRef.current?.focus({ preventScroll: true })
  }, [open, sheet, placement !== null])

  // Phones: a modal sheet that keeps focus inside and closes on the platform's close request.
  useLayoutEffect(() => {
    const dialog = sheetRef.current
    if (!open || !sheet || !dialog) return
    if (!dialog.open) dialog.showModal()
    listRef.current?.focus({ preventScroll: true })
    return () => { if (dialog.open) dialog.close() }
  }, [open, sheet])
  const sheetBackdrop = useBackdropDismiss(() => close(true))

  // Keep the highlighted row in view.
  useLayoutEffect(() => {
    const list = listRef.current
    if (!open || !list || active < 0) return
    const row = list.querySelector<HTMLElement>(`[data-multi-select-index="${active}"]`)
    if (!row) return
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
  }, [open, active])

  const handleTriggerKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || open) return
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault()
      show()
    } else if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      show(event.key)
    }
  }

  const handleListKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) {
      if (event.key === 'Escape') event.preventDefault()
      return
    }
    if (!LIST_KEYS.has(event.key) || (sheet && event.key === 'Tab')) return
    // Tab moves on from the field, as from a closed Select: focus returns to the trigger first.
    if (event.key === 'Tab') { close(true); return }
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') { close(true); return }
    if (event.key === 'Enter') {
      const option = navigable[active]
      if (option && !option.disabled) toggle(option.value)
      return
    }
    const next = event.key === 'Home' ? firstEnabledIndex(navigable)
      : event.key === 'End' ? lastEnabledIndex(navigable)
      : stepEnabledIndex(navigable, active, event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : event.key === 'PageDown' ? SELECT_PAGE_STEP : -SELECT_PAGE_STEP)
    setActive(next)
  }

  // Presses inside the list keep focus where it is and aren't outside presses for an enclosing dialog.
  const ownPresses = {
    onMouseDown: (event: MouseEvent) => {
      if (event.target !== inputRef.current) event.preventDefault()
      event.stopPropagation()
    },
    onPointerDown: (event: PointerEvent) => event.stopPropagation(),
    onTouchStart: (event: TouchEvent) => event.stopPropagation(),
    onClick: (event: MouseEvent) => event.stopPropagation(),
  }

  const chips = value.map(item => {
    const option = options.find(candidate => candidate.value === item)
    const { label, detail } = chipLabel?.(item) ?? { label: option?.label ?? item, detail: undefined }
    const locked = lockedNote?.(item)
    return (
      <li key={item} data-multi-select-chip={item} title={detail ? `${label}\n${detail}` : label}
        className={`flex max-w-full min-w-0 items-center gap-1 rounded-[var(--foxwarm-chip-radius)] bg-fw-neutral-surface pl-2 text-fw-control text-fw-text-strong ${sheet ? 'min-h-9' : 'min-h-7'} ${locked ? 'pr-2' : 'pr-0.5'}`}>
        <span className="min-w-0 truncate">{label}</span>
        {detail ? <span className="min-w-0 max-w-[10rem] shrink truncate text-fw-small text-fw-text-muted">{detail}</span> : null}
        {locked ? <span className="shrink-0 text-fw-small text-fw-text-muted">{locked}</span> : (
          <button type="button" data-multi-select-remove={item} aria-label={t('common.removeItem', { name: label })} title={t('common.removeItem', { name: label })} disabled={disabled || busy}
            // With the list open the search keeps the focus, so Escape still closes only the list.
            onMouseDown={event => { if (open) event.preventDefault() }}
            onClick={event => {
              event.stopPropagation()
              toggle(item)
              // The button leaves with its chip; focus stays in the field.
              ;(open && !sheet ? inputRef : triggerRef).current?.focus({ preventScroll: true })
            }}
            className={`flex shrink-0 items-center justify-center rounded-[max(0px,calc(var(--foxwarm-chip-radius)-2px))] text-fw-text-muted transition-colors duration-fw hover:bg-fw-text-strong/10 hover:text-fw-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring disabled:cursor-not-allowed ${sheet ? 'h-9 w-9' : 'h-6 w-6'}`}>
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        )}
      </li>
    )
  })

  const rows = open ? shown.map((option, index) => {
    const checked = chosen.has(option.value)
    const unavailable = !!navigable[index].disabled
    return (
      <div key={option.value} className="contents">
        {option.group && option.group !== shown[index - 1]?.group ? <div role="presentation" className="fw-menu-header truncate">{option.group}</div> : null}
        <div
          id={optionId(index)}
          role="option"
          aria-selected={checked}
          aria-disabled={unavailable || undefined}
          data-multi-select-option={option.value}
          data-multi-select-index={index}
          data-active={index === active ? 'true' : undefined}
          title={option.detail ? `${option.label}\n${option.detail}` : option.label}
          onMouseMove={() => { if (!unavailable && index !== active) setActive(index) }}
          onClick={() => { if (!unavailable) { setActive(index); toggle(option.value) } }}
          className={`fw-menu-item ${sheet ? 'py-2.5' : ''}`}
        >
          <span className="min-w-0 flex-1">
            <span data-menu-label className="block truncate">{option.label}</span>
            {option.detail ? <span className="block truncate text-fw-small text-fw-text-muted">{option.detail}</span> : null}
          </span>
          {option.tag ? <span className="shrink-0 rounded-fw-tag bg-fw-accent-surface px-1.5 py-0.5 text-fw-caption font-medium text-fw-accent">{option.tag}</span> : null}
          <SelectionMark checked={checked} kind="toggle" />
        </div>
      </div>
    )
  }) : null

  const searchLabel = searchPlaceholder ?? t('common.search')
  const searchInput = (
    <input
      ref={inputRef}
      data-bare-field
      type="text"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded="true"
      aria-controls={listId}
      aria-activedescendant={active >= 0 ? optionId(active) : undefined}
      aria-label={searchLabel}
      placeholder={searchLabel}
      autoComplete="off"
      autoCorrect="off"
      spellCheck={false}
      enterKeyHint="done"
      data-multi-select-search
      value={query}
      onChange={event => { setQuery(event.currentTarget.value); setActiveValue(null); if (listRef.current) listRef.current.scrollTop = 0 }}
      onKeyDown={handleListKey}
      onBlur={event => {
        if (sheet) return
        const next = event.relatedTarget
        if (next instanceof Node && (panelRef.current?.contains(next) || fieldRef.current?.contains(next))) return
        close()
      }}
      className="h-10 min-w-0 flex-1 bg-transparent text-fw-control text-fw-text-strong outline-none placeholder:text-fw-text-muted"
    />
  )
  const empty = open && shown.length === 0
    ? <p role="status" data-multi-select-empty className="px-3 py-6 text-center text-fw-control text-fw-text-muted">{options.length === 0 ? emptyLabel ?? t('common.noOptions') : t('common.noMatches')}</p>
    : null
  const listbox = (className: string) => (
    <div ref={listRef} id={listId} role="listbox" aria-multiselectable="true" aria-label={ariaLabel} aria-busy={busy || undefined} tabIndex={-1} data-multi-select-list
      aria-activedescendant={sheet && active >= 0 ? optionId(active) : undefined}
      onKeyDown={sheet ? handleListKey : undefined} className={className}>
      {rows}
    </div>
  )

  let popup: ReactNode = null
  if (open && sheet) {
    popup = (
      <dialog ref={sheetRef} id={sheetId} aria-label={ariaLabel} data-multi-select-sheet {...ownPresses}
        // The platform's close request (Back, a swipe, Escape) closes only the sheet: React would
        // pass the cancel on to an enclosing form dialog, which would discard its draft.
        onCancel={event => { event.preventDefault(); event.stopPropagation(); close(true) }}
        className="fixed bottom-auto left-0 right-0 m-0 h-auto max-h-none w-full max-w-none overflow-hidden border-0 bg-transparent p-0 text-fw-text backdrop:bg-fw-overlay/40"
        style={{ top: 'var(--foxwarm-app-top-offset, 0px)', height: 'var(--foxwarm-app-height, 100dvh)' }}>
        <div className="flex h-full w-full sm:items-center sm:justify-center sm:p-6" {...sheetBackdrop}>
          <div className="flex h-full w-full flex-col bg-fw-surface sm:h-[min(40rem,100%)] sm:max-w-lg sm:overflow-hidden sm:rounded-fw-lg sm:border sm:border-fw-border sm:shadow-fw-float">
            <div className="flex shrink-0 items-center gap-2 pb-2 pl-4 pr-2" style={{ paddingTop: 'max(var(--foxwarm-safe-area-top, 0px), 10px)' }}>
              <h2 className="min-w-0 flex-1 truncate text-fw-title font-semibold text-fw-text-strong">{ariaLabel}</h2>
              <button type="button" data-multi-select-done onClick={() => close(true)} className="fw-button fw-button-ghost h-11 px-3 font-semibold text-fw-accent">{t('common.done')}</button>
            </div>
            <div className="shrink-0 px-4 pb-3">
              <label className="fw-field flex items-center gap-2 !h-11">
                <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-fw-text-muted" />
                {searchInput}
              </label>
            </div>
            {listbox('fw-menu-list relative min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-fw-border focus:outline-none')}
            {empty}
            <div aria-hidden="true" className="shrink-0 sm:hidden" style={{ height: 'var(--foxwarm-app-safe-area-bottom, 0px)' }} />
          </div>
        </div>
      </dialog>
    )
  } else if (open) {
    popup = (
      <div ref={panelRef} data-multi-select-panel {...ownPresses}
        className={`fixed z-[1200] flex flex-col overflow-hidden ${MENU_SURFACE_CLASS}`}
        style={placement
          ? { left: placement.left, top: placement.top, width: placement.width, ...(placement.side === 'below' ? { maxHeight: placement.maxHeight } : { height: placement.maxHeight }) }
          : { left: 0, top: 0, maxHeight: PANEL_MAX_HEIGHT, visibility: 'hidden' }}>
        <div className="fw-menu-search">
          <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-fw-text-muted" />
          {searchInput}
        </div>
        {listbox('fw-menu-list relative min-h-0 flex-1 overflow-y-auto overscroll-contain')}
        {empty}
      </div>
    )
  }

  return (
    <>
      <div
        ref={fieldRef}
        data-multi-select-field
        aria-disabled={disabled || undefined}
        className={`fw-field flex flex-wrap items-center gap-1 px-1 py-1 ${disabled ? '' : 'cursor-text'} ${className}`}
        onMouseDown={event => {
          // A press on the field's empty space opens the list, as one on the prompt does.
          if (disabled || event.button !== 0 || event.target !== event.currentTarget) return
          event.preventDefault()
          triggerRef.current?.focus({ preventScroll: true })
          if (open) close(); else show()
        }}
        {...dataAttributes}
      >
        {chips.length ? <ul aria-label={ariaLabel} className="contents">{chips}</ul> : null}
        <button
          ref={triggerRef}
          type="button"
          id={id}
          role="combobox"
          aria-haspopup={sheet ? 'dialog' : 'listbox'}
          aria-expanded={open}
          aria-controls={open ? sheet ? sheetId : listId : undefined}
          aria-label={value.length ? `${ariaLabel}: ${placeholder}` : undefined}
          aria-describedby={ariaDescribedBy}
          disabled={disabled}
          data-multi-select-trigger
          onMouseDown={event => {
            if (event.button !== 0 || disabled || sheet) return
            event.preventDefault()
            triggerRef.current?.focus({ preventScroll: true })
            if (open) close(); else show()
          }}
          onClick={event => { if (sheet && event.detail > 0 && !open && !disabled) show() }}
          onKeyDown={handleTriggerKey}
          className={`flex min-w-[8rem] flex-1 items-center gap-2 rounded-[max(0px,calc(var(--foxwarm-field-radius)-3px))] px-2 text-left text-fw-control text-fw-text-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring disabled:cursor-not-allowed ${sheet ? 'min-h-9' : 'min-h-7'}`}
        >
          <span className="min-w-0 flex-1 truncate">{placeholder}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        </button>
      </div>
      {popup ? createPortal(popup, menuPortalContainer(fieldRef.current)) : null}
    </>
  )
}
