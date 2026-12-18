import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject, type TouchEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Search, X } from 'lucide-react'
import { MENU_SURFACE_CLASS, SelectionMark } from './ContextMenu'
import { clampAnchoredMenuHorizontally, menuPortalContainer, placeAnchoredMenuVertically, readHorizontalViewportBounds, useAnchorBox, useMenuDismissal } from './menuPositioning'
import { firstEnabledIndex, reduceSelectKey, type SelectKeyInput } from './selectKeyboard'
import { createSelectFilter } from './selectSearch'
import { usePrimaryPointerCoarse } from '../pointerQueries'
import { useI18n } from '../i18n/react'

export type SelectOption = {
  value: string
  label: string
  disabled?: boolean
  /** Secondary text: a second line in the list, and muted after the label in a wide trigger. */
  detail?: string
  /** A short note at the end of the option's row, such as "This device". */
  tag?: string
  /** More text a searchable Select matches, besides the label, detail and tag. */
  keywords?: string
}

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }

export type SelectProps = DataAttributes & {
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  /**
   * `field` sits among form inputs and takes their look from `className`;
   * `toolbar` is the compact filter control used in view toolbars.
   */
  variant?: 'field' | 'toolbar'
  className?: string
  /** Leading icon inside the trigger. */
  icon?: ReactNode
  id?: string
  disabled?: boolean
  title?: string
  'aria-label'?: string
  'aria-describedby'?: string
  /**
   * For long lists: a search field heads the list and narrows it as the user types. With a
   * coarse pointer the list opens as a full-screen sheet, since the system picker can't search.
   */
  searchable?: boolean
  /** The search field's placeholder and accessible name; "Search" by default. */
  searchPlaceholder?: string
}

const TOOLBAR_CLASS = 'h-9 rounded-lg border border-fw-border bg-fw-surface px-3 text-xs text-fw-text-strong outline-none hover:bg-fw-hover focus-visible:border-fw-accent-border disabled:cursor-not-allowed disabled:opacity-50'
const LIST_MAX_HEIGHT = 320
const SEARCH_LIST_MAX_HEIGHT = 400
const TYPEAHEAD_RESET_MS = 600
// Keys the search field leaves to the list; the rest edit the query.
const SEARCH_LIST_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Enter', 'Escape', 'Tab'])

/**
 * The WebUI's one choice control. With a fine pointer the trigger opens a drawn
 * list; with a coarse pointer a transparent native select covers the same
 * trigger, so phones show their system picker while the closed state matches.
 * A searchable Select draws its list with either pointer: anchored with a fine
 * pointer, as a full-screen sheet with a coarse one.
 */
const Select = forwardRef<HTMLElement, SelectProps>(function Select({
  value,
  options,
  onChange,
  variant = 'field',
  className = '',
  icon,
  id,
  disabled = false,
  title,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  searchable = false,
  searchPlaceholder,
  ...rest
}, forwardedRef) {
  const coarse = usePrimaryPointerCoarse()
  const native = coarse && !searchable
  const triggerRef = useRef<HTMLButtonElement>(null)
  const nativeRef = useRef<HTMLSelectElement>(null)
  useImperativeHandle(forwardedRef, () => (native ? nativeRef.current : triggerRef.current) as HTMLElement, [native])

  const selectedIndex = options.findIndex(option => option.value === value)
  const shown = options[selectedIndex >= 0 ? selectedIndex : 0]
  const dataAttributes = Object.fromEntries(Object.entries(rest).filter(([key]) => key.startsWith('data-')))
  const triggerClass = `foxwarm-select relative inline-flex min-w-0 items-center gap-2 text-left ${variant === 'toolbar' ? TOOLBAR_CLASS : ''} ${className}`

  // Every label sizes the trigger, as with a native select, so the control
  // keeps its width when the value changes. The sizers draw their label as
  // generated content, so it stays out of the trigger's text. A searchable
  // Select's list is long, so it takes its width from the layout instead.
  const content = (
    <>
      {icon ? <span aria-hidden="true" className="flex shrink-0 items-center text-fw-text-muted">{icon}</span> : null}
      <span className="grid min-w-0 flex-1">
        {searchable ? null : options.map(option => <span key={option.value} aria-hidden="true" data-label={option.label} className="foxwarm-select-sizer invisible col-start-1 row-start-1 truncate whitespace-nowrap" />)}
        <span data-select-value aria-hidden={native || undefined} className="col-start-1 row-start-1 truncate whitespace-nowrap">{shown?.label ?? ''}</span>
      </span>
      {shown?.detail ? <span data-select-detail aria-hidden={native || undefined} className="hidden max-w-[45%] shrink-0 truncate whitespace-nowrap text-fw-text-muted sm:block">{shown.detail}</span> : null}
      <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" />
    </>
  )

  if (native) {
    return (
      <span className={`${triggerClass} ${disabled ? 'cursor-not-allowed opacity-60' : ''}`} data-select-variant={variant} data-select-mode="native" title={title}>
        {content}
        <select
          ref={nativeRef}
          id={id}
          value={value}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          onChange={event => onChange(event.currentTarget.value)}
          className="absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0 disabled:cursor-not-allowed"
          {...dataAttributes}
        >
          {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
        </select>
      </span>
    )
  }

  return (
    <SelectList
      triggerRef={triggerRef}
      triggerClass={triggerClass}
      content={content}
      variant={variant}
      value={value}
      options={options}
      selectedIndex={selectedIndex}
      onChange={onChange}
      id={id}
      disabled={disabled}
      title={title}
      ariaLabel={ariaLabel}
      ariaDescribedBy={ariaDescribedBy}
      dataAttributes={dataAttributes}
      searchable={searchable}
      sheet={coarse}
      searchPlaceholder={searchPlaceholder}
    />
  )
})

export default Select

function SelectList({ triggerRef, triggerClass, content, variant, value, options, selectedIndex, onChange, id, disabled, title, ariaLabel, ariaDescribedBy, dataAttributes, searchable, sheet, searchPlaceholder }: {
  triggerRef: RefObject<HTMLButtonElement>
  triggerClass: string
  content: ReactNode
  variant: 'field' | 'toolbar'
  value: string
  options: readonly SelectOption[]
  selectedIndex: number
  onChange: (value: string) => void
  id?: string
  disabled: boolean
  title?: string
  ariaLabel?: string
  ariaDescribedBy?: string
  dataAttributes: Record<string, unknown>
  searchable: boolean
  /** Only with `searchable`: the list is a full-screen sheet rather than anchored to the trigger. */
  sheet: boolean
  searchPlaceholder?: string
}) {
  const { t } = useI18n()
  const baseId = useId()
  const listId = `${baseId}-list`
  const optionId = (index: number) => `${baseId}-option-${index}`
  const listRef = useRef<HTMLDivElement>(null)
  // A searchable list sits in a panel with its search field.
  const panelRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const popupRef = searchable ? panelRef : listRef
  const asSheet = searchable && sheet
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [query, setQuery] = useState('')
  const [placement, setPlacement] = useState<{ left: number; top: number; side: 'below' | 'above'; width: number; minWidth: number; maxWidth: number; maxHeight: number } | null>(null)
  const typeaheadRef = useRef('')
  const typeaheadTimer = useRef<number | null>(null)
  const centerActive = useRef(false)
  const scrollToTop = useRef(false)

  const filter = useMemo(() => createSelectFilter(options), [options])
  const shown = searchable ? filter(query) : options
  const shownSelected = searchable ? shown.findIndex(option => option.value === value) : selectedIndex

  /** Closes the list; `restoreFocus` returns focus to the trigger from the search field or sheet. */
  const close = useCallback((restoreFocus = false) => {
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
    setOpen(false)
    setActive(-1)
    setPlacement(null)
    setQuery('')
    typeaheadRef.current = ''
  }, [triggerRef])

  const show = useCallback((index: number, initialQuery = '') => {
    centerActive.current = true
    setQuery(initialQuery)
    setActive(index)
    setOpen(true)
  }, [])

  const commit = (index: number | undefined, restoreFocus: boolean) => {
    const option = index === undefined ? undefined : shown[index]
    close(restoreFocus)
    if (option && !option.disabled && option.value !== value) onChange(option.value)
  }

  useEffect(() => () => { if (typeaheadTimer.current !== null) window.clearTimeout(typeaheadTimer.current) }, [])
  useEffect(() => { if (disabled && open) close() }, [close, disabled, open])

  // A sheet covers the page, so presses on its backdrop are its own; it stays open when an
  // on-screen keyboard resizes the viewport.
  useMenuDismissal({ open, menuRef: popupRef, insideRefs: [triggerRef], onDismiss: close, escape: false, resize: !asSheet })
  // The list follows its trigger while open, for example when the page scrolls underneath.
  const anchor = useAnchorBox(triggerRef.current, open && !asSheet)

  useLayoutEffect(() => {
    const popup = popupRef.current
    const list = listRef.current
    if (!open || asSheet || !anchor || !popup || !list) return
    const viewport = readHorizontalViewportBounds()
    // A search panel keeps the width and the height limit it opened with, so filtering doesn't
    // move its field.
    const kept = searchable ? placement : null
    const naturalWidth = kept ? kept.width : Math.max(anchor.width, popup.scrollWidth)
    const horizontal = clampAnchoredMenuHorizontally({ anchorLeft: anchor.left, anchorRight: anchor.right, menuWidth: naturalWidth, viewport, align: 'start' })
    const limit = searchable ? SEARCH_LIST_MAX_HEIGHT : LIST_MAX_HEIGHT
    const naturalHeight = kept
      ? kept.maxHeight
      : Math.min(limit, searchable ? popup.offsetHeight - list.clientHeight + list.scrollHeight : list.scrollHeight)
    const vertical = placeAnchoredMenuVertically({ anchorTop: anchor.top, anchorBottom: anchor.bottom, menuHeight: naturalHeight, viewportHeight: window.innerHeight, shrinkToFit: true, gap: 4 })
    setPlacement({
      left: horizontal.left,
      top: vertical.top,
      side: vertical.side,
      width: Math.min(naturalWidth, horizontal.maxWidth),
      minWidth: Math.min(anchor.width, horizontal.maxWidth),
      maxWidth: horizontal.maxWidth,
      maxHeight: Math.min(searchable ? naturalHeight : limit, vertical.maxHeight ?? limit),
    })
  }, [open, anchor])

  // Keep the active option visible: centered when the list opens, at the top when a search
  // changes the matches, nearest edge afterwards. Following the trigger doesn't scroll the
  // list back to the active option.
  const placed = asSheet || placement !== null
  useLayoutEffect(() => {
    const list = listRef.current
    if (!open || !placed || !list) return
    if (scrollToTop.current) {
      scrollToTop.current = false
      list.scrollTop = 0
      return
    }
    if (active < 0) return
    const option = list.querySelector<HTMLElement>(`[data-select-index="${active}"]`)
    if (!option) return
    if (centerActive.current) {
      centerActive.current = false
      list.scrollTop = Math.max(0, option.offsetTop - (list.clientHeight - option.offsetHeight) / 2)
      return
    }
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight
  }, [active, open, placed, query])

  // The anchored search field takes focus once the panel is visible. A sheet takes focus
  // itself, so a phone doesn't raise its keyboard over the list until the field is tapped.
  useLayoutEffect(() => {
    if (!open || !placed || !searchable) return
    if (asSheet) panelRef.current?.querySelector<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true })
    else inputRef.current?.focus({ preventScroll: true })
  }, [open, placed, searchable, asSheet])

  const handleKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    const input: SelectKeyInput = { key: event.key, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey }
    if (searchable && !open && event.key.length === 1 && event.key !== ' ' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      // Typing on a closed searchable trigger starts a search with that character.
      event.preventDefault()
      event.stopPropagation()
      show(firstEnabledIndex(filter(event.key)), event.key)
      return
    }
    const result = reduceSelectKey({ open, active, selected: shownSelected, typeahead: typeaheadRef.current }, input, shown)
    if (result.handled) {
      event.preventDefault()
      event.stopPropagation()
    }
    typeaheadRef.current = result.typeahead
    if (typeaheadTimer.current !== null) window.clearTimeout(typeaheadTimer.current)
    if (result.typeahead) typeaheadTimer.current = window.setTimeout(() => { typeaheadRef.current = '' }, TYPEAHEAD_RESET_MS)
    if (!result.open) {
      if (open) {
        if (result.commit !== undefined) commit(result.commit, searchable)
        else close(searchable)
      }
      return
    }
    if (!open) show(result.active)
    else setActive(result.active)
  }

  const handleSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || !SEARCH_LIST_KEYS.has(event.key)) return
    const input: SelectKeyInput = { key: event.key, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey }
    const result = reduceSelectKey({ open: true, active, selected: shownSelected, typeahead: '' }, input, shown)
    if (result.handled) {
      event.preventDefault()
      event.stopPropagation()
    }
    if (result.open) setActive(result.active)
    // Enter without a match keeps the search open.
    else if (event.key === 'Enter' && result.commit === undefined) return
    // Tab closes without a change; focus moves on from the trigger.
    else if (result.commit !== undefined) commit(result.commit, true)
    else close(true)
  }

  const portalTarget = open ? menuPortalContainer(triggerRef.current) : null
  const activeId = open && active >= 0 && active < shown.length ? optionId(active) : undefined
  const placeholder = searchPlaceholder ?? t('common.search')
  // The popup belongs to the Select: presses inside it keep focus where it is (the trigger or
  // the search field) and are not outside presses for an enclosing popover or dialog.
  const ownPresses = {
    onMouseDown: (event: MouseEvent) => {
      if (event.target !== inputRef.current) event.preventDefault()
      event.stopPropagation()
    },
    onPointerDown: (event: PointerEvent) => event.stopPropagation(),
    onTouchStart: (event: TouchEvent) => event.stopPropagation(),
    onClick: (event: MouseEvent) => event.stopPropagation(),
  }

  const rows = shown.map((option, index) => {
    const selected = option.value === value
    return (
      <div
        key={option.value}
        id={optionId(index)}
        role="option"
        aria-selected={selected}
        aria-disabled={option.disabled || undefined}
        data-select-option={option.value}
        data-select-index={index}
        data-active={index === active ? 'true' : undefined}
        title={option.detail ? `${option.label}\n${option.detail}` : option.label}
        onMouseMove={() => { if (!option.disabled && index !== active) setActive(index) }}
        onClick={() => { if (!option.disabled) commit(index, searchable) }}
        className={`flex min-w-0 cursor-default select-none items-center gap-2.5 px-3 ${asSheet ? 'py-2.5' : 'py-2'} text-sm ${option.disabled ? 'opacity-50' : index === active ? 'bg-fw-hover text-fw-text-strong dark:bg-fw-hover/70' : 'text-fw-text-strong'}`}
      >
        {option.detail ? (
          <span className="min-w-0 flex-1">
            <span className={`block truncate ${selected ? 'font-medium text-fw-accent' : ''}`}>{option.label}</span>
            <span className="block truncate text-xs text-fw-text-muted">{option.detail}</span>
          </span>
        ) : <span className={`min-w-0 flex-1 truncate ${selected ? 'font-medium text-fw-accent' : ''}`}>{option.label}</span>}
        {option.tag ? <span data-select-tag className="shrink-0 rounded-md bg-fw-accent-surface px-1.5 py-0.5 text-[11px] font-medium text-fw-accent">{option.tag}</span> : null}
        <SelectionMark checked={selected} kind="radio" />
      </div>
    )
  })

  const searchInput = (
    <input
      ref={inputRef}
      type="text"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded="true"
      aria-controls={listId}
      aria-activedescendant={activeId}
      aria-label={placeholder}
      placeholder={placeholder}
      autoComplete="off"
      autoCorrect="off"
      spellCheck={false}
      enterKeyHint="go"
      data-select-search
      value={query}
      onChange={event => {
        const next = event.currentTarget.value
        const matches = filter(next)
        const selectedMatch = matches.findIndex(option => option.value === value)
        setQuery(next)
        if (next.trim()) {
          scrollToTop.current = true
          setActive(firstEnabledIndex(matches))
        } else {
          centerActive.current = true
          setActive(selectedMatch >= 0 && !matches[selectedMatch].disabled ? selectedMatch : firstEnabledIndex(matches))
        }
      }}
      onKeyDown={handleSearchKey}
      onBlur={event => {
        // An anchored list closes when focus leaves it and its trigger, as the trigger's blur does.
        if (asSheet) return
        const next = event.relatedTarget
        if (next instanceof Node && (panelRef.current?.contains(next) || triggerRef.current?.contains(next))) return
        close()
      }}
      className="h-10 min-w-0 flex-1 bg-transparent text-sm text-fw-text-strong outline-none placeholder:text-fw-text-muted"
    />
  )
  const listbox = (className: string) => (
    <div ref={listRef} id={listId} role="listbox" aria-label={ariaLabel} data-select-list tabIndex={-1} className={className}>
      {rows}
    </div>
  )
  const noMatches = shown.length === 0
    ? <p role="status" data-select-empty className="flex-1 px-3 py-6 text-center text-sm text-fw-text-muted">{t('common.noMatches')}</p>
    : null

  let popup: ReactNode = null
  if (open && portalTarget) {
    if (asSheet) {
      popup = (
        <div
          ref={panelRef}
          data-select-sheet
          className="fixed inset-0 z-[1200] flex bg-fw-surface sm:items-center sm:justify-center sm:bg-fw-overlay/40 sm:p-6"
          {...ownPresses}
          onClick={event => {
            event.stopPropagation()
            if (event.target === event.currentTarget) close(true)
          }}
          onKeyDown={event => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            close(true)
          }}
        >
          <div role="dialog" aria-modal="true" aria-label={ariaLabel} tabIndex={-1} className="flex h-full w-full flex-col bg-fw-surface outline-none sm:h-[min(40rem,85vh)] sm:max-w-lg sm:overflow-hidden sm:rounded-2xl sm:border sm:border-fw-border sm:shadow-2xl">
            <div className="flex shrink-0 items-center gap-2 pb-2 pl-4 pr-2" style={{ paddingTop: 'max(var(--foxwarm-safe-area-top, 0px), 10px)' }}>
              <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-fw-text-strong">{ariaLabel}</h2>
              <button type="button" aria-label={t('common.close')} data-select-sheet-close onClick={() => close(true)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-fw-text-muted hover:bg-fw-hover">
                <X aria-hidden="true" className="h-5 w-5" />
              </button>
            </div>
            <div className="shrink-0 px-4 pb-3">
              <label className="flex items-center gap-2 rounded-xl border border-fw-border bg-fw-surface px-3 focus-within:border-fw-accent-border">
                <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-fw-text-muted" />
                {searchInput}
              </label>
            </div>
            {listbox(`relative min-h-0 ${noMatches ? '' : 'flex-1'} overflow-y-auto overscroll-contain border-t border-fw-border py-1`)}
            {noMatches}
            <div aria-hidden="true" className="shrink-0" style={{ height: 'var(--foxwarm-safe-area-bottom, 0px)' }} />
          </div>
        </div>
      )
    } else if (searchable) {
      popup = (
        <div
          ref={panelRef}
          data-select-panel
          className={`fixed z-[1200] flex flex-col overflow-hidden ${MENU_SURFACE_CLASS}`}
          style={placement
            // Below its trigger the panel shrinks to fewer matches; above it, it keeps its height
            // so the field stays where it opened.
            ? { left: placement.left, top: placement.top, width: placement.width, ...(placement.side === 'below' ? { maxHeight: placement.maxHeight } : { height: placement.maxHeight }) }
            : { left: 0, top: 0, maxHeight: SEARCH_LIST_MAX_HEIGHT, visibility: 'hidden' }}
          {...ownPresses}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-fw-border px-3">
            <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-fw-text-muted" />
            {searchInput}
          </div>
          {listbox(`relative min-h-0 ${noMatches ? '' : 'flex-1'} overflow-y-auto overscroll-contain py-1.5`)}
          {noMatches}
        </div>
      )
    } else {
      popup = (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          data-select-list
          tabIndex={-1}
          className={`fixed z-[1200] overflow-y-auto overscroll-contain py-1.5 ${MENU_SURFACE_CLASS}`}
          style={placement
            ? { left: placement.left, top: placement.top, minWidth: placement.minWidth, maxWidth: placement.maxWidth, maxHeight: placement.maxHeight }
            : { left: 0, top: 0, maxHeight: LIST_MAX_HEIGHT, visibility: 'hidden' }}
          {...ownPresses}
        >
          {rows}
        </div>
      )
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup={asSheet ? 'dialog' : 'listbox'}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={searchable ? undefined : activeId}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        value={value}
        disabled={disabled}
        title={title}
        data-select-variant={variant}
        data-select-mode={asSheet ? 'sheet' : 'list'}
        className={triggerClass}
        onMouseDown={event => {
          if (event.button !== 0 || disabled) return
          // Like a native select: the press opens or closes the list and focuses the trigger.
          event.preventDefault()
          triggerRef.current?.focus({ preventScroll: true })
          if (open) close()
          else show(shownSelected >= 0 && !shown[shownSelected].disabled ? shownSelected : firstEnabledIndex(shown))
        }}
        // A label click activates the trigger without a press: focus only, as a native select
        // does. The press that opened a search leaves focus in its field.
        onClick={() => { if (!popupRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true }) }}
        onKeyDown={handleKey}
        onBlur={() => { if (open && !searchable) close() }}
        {...dataAttributes}
      >
        {content}
      </button>
      {popup && portalTarget ? createPortal(popup, portalTarget) : null}
    </>
  )
}
