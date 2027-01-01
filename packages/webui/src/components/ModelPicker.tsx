import { isMember } from '../memberAccess'
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, GitBranch, Globe, Link2, RefreshCw, Settings, SlidersHorizontal } from 'lucide-react'
import { t } from '../i18n/core'
import { useI18n } from '../i18n/react'
import { isPrimaryPointerCoarse } from '../pointerQueries'
import { useAnchorBox, useMenuDismissal } from './menuPositioning'
import { filterModelOptions, formatVirtualModelDetail, groupModelOptionsByProvider, resolveModelDisplayName, resolveModelTriggerDisplayName } from './modelFilter'
import { buildChildModelComposerState, type ChildPolicyChainEntry } from './childModelState'
import { CHATGPT_SERVICE } from '../chatGptAccount'
import { ModelFamilyMark, ServiceMark } from './BrandMarks'
import BottomSheet from './BottomSheet'
import { ManageUsageLink } from './ChatGptConnect'
import { RuntimeSwitchEntry } from './RuntimeSwitch'

export type ModelOption = {
  key: string
  label: string
  isDefault?: boolean
  contextLimit?: number | null
  providerKey?: string | null
  service?: string
  modelId?: string | null
  upstreamModelId?: string
  providerType?: string | null
  isVirtual?: boolean
  targets?: string[]
  allowedEfforts?: string[]
  defaultEffort?: string | null
  imageInput?: boolean
  audioInput?: boolean
}

export type ModelDefaults = {
  defaultKey?: string
  defaultEffort?: string | null
  defaultChildModel?: string | null
  defaultChildEffort?: string | null
}

const EFFORT_NAMES = {
  none: 'composer.effort.name.none', minimal: 'composer.effort.name.minimal', low: 'composer.effort.name.low', medium: 'composer.effort.name.medium',
  high: 'composer.effort.name.high', xhigh: 'composer.effort.name.xhigh', max: 'composer.effort.name.max', default: 'composer.effort.name.default',
} as const
const EFFORT_VALUES = {
  none: 'composer.effort.value.none', minimal: 'composer.effort.value.minimal', low: 'composer.effort.value.low', medium: 'composer.effort.value.medium',
  high: 'composer.effort.value.high', xhigh: 'composer.effort.value.xhigh', max: 'composer.effort.value.max',
} as const
const EFFORT_SHORT = {
  none: 'composer.effort.short.none', low: 'composer.effort.short.low', medium: 'composer.effort.short.medium',
  high: 'composer.effort.short.high', xhigh: 'composer.effort.short.xhigh', max: 'composer.effort.short.max',
} as const
const known = <Keys extends Record<string, string>>(keys: Keys, value: string): value is Extract<keyof Keys, string> => Object.hasOwn(keys, value)

/** An effort level as a label (`High`); a level this build doesn't know shows capitalized. */
export function formatEffortLabel(value: string): string {
  if (known(EFFORT_NAMES, value)) return t(EFFORT_NAMES[value])
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value
}

/** An effort level inside a sentence (`high`); unknown levels show as stored. */
function formatEffortValue(value: string): string {
  return known(EFFORT_VALUES, value) ? t(EFFORT_VALUES[value]) : value
}

type EffortPolicy = 'global' | 'model' | 'session' | 'parent'

function EffortRangeControl({
  child, policy, values, value, effectiveValue, automaticValue, staleLabel, busy, descriptionId, onCommit,
}: {
  child: boolean
  policy: EffortPolicy
  values: string[]
  value: string | null
  effectiveValue: string | null
  automaticValue: string | null
  staleLabel: string | null
  busy: boolean
  descriptionId: string
  onCommit: (value: string | null) => Promise<void>
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<{ value: string | null } | null>(null)
  const [saving, setSaving] = useState(false)
  const pendingRef = useRef(false)
  const draggingRef = useRef(false)
  const selectedValue = draft ? draft.value : value
  const isFollowing = selectedValue === null
  const resolvedValue = draft
    ? (draft.value ?? automaticValue)
    : effectiveValue
  const isStale = !draft && !!staleLabel
  const resolvedIndex = resolvedValue ? values.indexOf(resolvedValue) : -1
  const safeIndex = Math.max(0, resolvedIndex)
  const progress = values.length <= 1 ? 0 : safeIndex / (values.length - 1) * 100
  const policyLabel = policy === 'global' ? t('composer.model.useGlobalDefault')
    : policy === 'model' ? t('composer.effort.useModelDefault')
    : policy === 'parent' ? t('setup.models.followParent') : t('composer.effort.followSession')
  const shortValue = resolvedValue && known(EFFORT_SHORT, resolvedValue) ? t(EFFORT_SHORT[resolvedValue]) : t('composer.effort.short.auto')
  const levelText = resolvedValue ? formatEffortValue(resolvedValue) : t('composer.effort.perLeafDefault')
  const valueText = isStale ? staleLabel || '' : isFollowing ? t('composer.effort.following', { policy: policyLabel, value: levelText }) : levelText
  const description = child ? t('composer.effort.descriptionChild', { value: valueText }) : t('composer.effort.descriptionCurrent', { value: valueText })
  const PolicyIcon = policy === 'global' ? Globe : child ? Link2 : SlidersHorizontal
  const tone = `var(--foxwarm-color-${({ max: 'danger', xhigh: 'special', high: 'warning', medium: 'success', low: 'info', none: 'neutral' } as Record<string, string>)[resolvedValue || ''] || 'accent'})`

  const commit = async (nextValue: string | null) => {
    if (pendingRef.current || busy) return
    if (nextValue === value) { setDraft(null); return }
    pendingRef.current = true
    setDraft({ value: nextValue })
    setSaving(true)
    try {
      await onCommit(nextValue)
    } catch {
      // The parent exposes the server error; restore its last confirmed state.
    } finally {
      pendingRef.current = false
      setSaving(false)
      setDraft(null)
    }
  }
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <button
        type="button"
        disabled={busy || saving || (isFollowing && resolvedIndex < 0)}
        aria-pressed={isFollowing}
        onClick={() => void commit(isFollowing ? resolvedValue : null)}
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring ${isFollowing ? 'text-fw-accent' : 'text-fw-text-muted opacity-40'}`}
        data-tooltip={policyLabel}
        aria-label={child ? t('composer.effort.policyChild', { policy: policyLabel }) : t('composer.effort.policyCurrent', { policy: policyLabel })}
      >
        <PolicyIcon aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      <div
        className="foxwarm-effort-slider-wrap relative min-w-0 flex-1"
        style={{
          '--foxwarm-effort-progress': `${progress}%`,
          '--foxwarm-effort-color': tone,
        } as React.CSSProperties}
      >
        <span className="foxwarm-effort-slider-track" aria-hidden="true">
          <span className="foxwarm-effort-slider-fill" />
        </span>
        <input
          type="range"
          aria-label={child ? t('composer.effort.labelChild') : t('composer.effort.labelCurrent')}
          aria-describedby={descriptionId}
          aria-valuetext={description}
          data-unresolved={resolvedIndex < 0 ? "true" : undefined}
          min={0}
          max={Math.max(0, values.length - 1)}
          step={1}
          disabled={busy || saving || values.length === 0}
          value={safeIndex}
          onPointerDown={(event) => {
            draggingRef.current = true
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onInput={(event) => setDraft({ value: values[Number(event.currentTarget.value)] })}
          onPointerUp={(event) => {
            draggingRef.current = false
            void commit(values[Number(event.currentTarget.value)])
          }}
          onPointerCancel={() => {
            draggingRef.current = false
            setDraft(null)
          }}
          onKeyUp={(event) => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
              void commit(values[Number(event.currentTarget.value)])
            }
          }}
          className="foxwarm-model-effort-slider"
          title={description}
        />
      </div>
      <span
        className={`w-[5ch] shrink-0 text-right text-fw-small font-medium ${isStale ? 'text-fw-danger' : 'text-fw-text-strong'}`}
        title={description}
        data-model-effort-value="true"
      >
        {shortValue}
      </span>
      <span id={descriptionId} className="sr-only">{description}</span>
    </div>
  )
}

type ModelSelectorScope = 'current' | 'child'

function modelOptionMark(option: ModelOption, options: ModelOption[]) {
  if (option.isVirtual || option.providerType === 'alias') {
    const targets = option.targets
    const leaf = targets?.length === 1 && options.find(candidate => candidate.key === targets[0])
    if (!leaf) return <GitBranch aria-hidden="true" className="h-4 w-4 shrink-0 text-fw-text-muted" />
    option = leaf
  }
  return <ModelFamilyMark modelId={option.upstreamModelId || option.modelId} />
}

type PickerColumn = {
  title: string
  selected: string | null
  resolved: string | null
  fallback?: { label: string; target?: string; follow?: boolean }
  onSelect: (key: string | null) => void | Promise<void>
  effort?: {
    value?: string | null
    allowed: string[]
    effective?: string | null
    automatic?: string | null
    policy: EffortPolicy
    stale?: string | null
    disabled?: boolean
    onCommit: (value: string | null) => Promise<void> | void
  }
}

/** Shared trigger and popup. Chat can expand a second column; Setup edits one draft choice. */
export function ModelPicker({ options, current, child, childConfigured, compact, subject, busy = false, disabled,
  triggerName, triggerEffort, triggerChild, triggerAttributes, error, actions,
}: {
  options: ModelOption[]
  current: PickerColumn
  child?: PickerColumn
  childConfigured?: boolean
  compact?: boolean
  /** In the phone's Chat header the picker is the line below the title: this, then the model. Its choices open as a sheet. */
  subject?: string
  busy?: boolean
  disabled?: boolean
  triggerName: string
  triggerEffort?: string
  triggerChild?: ReactNode
  triggerAttributes?: Record<string, string | boolean>
  error?: string | null
  actions?: (close: () => void, trigger: HTMLButtonElement | null) => ReactNode
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [activeScope, setActiveScope] = useState<ModelSelectorScope>('current')
  const [childColumnRequested, setChildColumnRequested] = useState(false)
  const [filterQuery, setFilterQuery] = useState('')
  const [childFilterQuery, setChildFilterQuery] = useState('')
  const [popupStyle, setPopupStyle] = useState<React.CSSProperties>({ position: 'fixed', visibility: 'hidden' })
  // The popup is as tall as its lists need, up to the room it has. It's measured unfiltered, so
  // typing in a filter doesn't move the popup under the pointer.
  const [fitHeight, setFitHeight] = useState<number | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const popupRef = useRef<HTMLDivElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const sheet = subject !== undefined
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const childFilterInputRef = useRef<HTMLInputElement | null>(null)
  const centeredListsRef = useRef<Partial<Record<ModelSelectorScope, HTMLElement>>>({})
  const effortDescriptionId = useId()
  const filterComposingRef = useRef(false)
  const childColumnVisible = !!child && (!!childConfigured || childColumnRequested)
  const filteredOptions = useMemo(() => filterModelOptions(options, filterQuery), [options, filterQuery])
  const childFilteredOptions = useMemo(() => filterModelOptions(options, childFilterQuery), [options, childFilterQuery])
  const updatePopupPosition = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(!childColumnVisible || compact ? 360 : 720, Math.max(0, window.innerWidth - 16))
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
    const preferredMaxHeight = Math.min((compact ?? window.innerWidth <= 640) ? 560 : 400, Math.max(220, window.innerHeight - 24))
    const spaceAbove = Math.max(0, rect.top - 12)
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 12)
    const openAbove = spaceAbove >= 180 || spaceAbove >= spaceBelow
    const maxHeight = Math.max(180, Math.min(preferredMaxHeight, openAbove ? spaceAbove : spaceBelow || preferredMaxHeight))
    if (openAbove) {
      setPopupStyle({
        position: 'fixed',
        left,
        bottom: Math.max(8, window.innerHeight - rect.top + 8),
        width,
        maxHeight,
      })
    } else {
      setPopupStyle({
        position: 'fixed',
        left,
        top: Math.min(window.innerHeight - maxHeight - 8, rect.bottom + 8),
        width,
        maxHeight,
      })
    }
  }, [childColumnVisible, compact])

  const toggleOpen = useCallback(() => {
    if (open) {
      setOpen(false)
      return
    }
    setFilterQuery('')
    setChildFilterQuery('')
    filterComposingRef.current = false
    setActiveScope('current')
    setChildColumnRequested(false)
    updatePopupPosition()
    setOpen(true)
  }, [open, updatePopupPosition])

  const anchor = useAnchorBox(buttonRef.current, open)
  useLayoutEffect(() => {
    if (!open) return
    updatePopupPosition()
    window.addEventListener('resize', updatePopupPosition)
    return () => window.removeEventListener('resize', updatePopupPosition)
  }, [open, anchor, updatePopupPosition])

  useLayoutEffect(() => {
    if (!open) {
      centeredListsRef.current = {}
      return
    }
    for (const scope of ['current', 'child'] as const) {
      const list = popupRef.current?.querySelector<HTMLElement>(`[data-model-column="${scope}"] [data-model-selector-scroll]`)
      if (!list) {
        delete centeredListsRef.current[scope]
        continue
      }
      if (centeredListsRef.current[scope] === list) continue
      const selected = list.querySelector<HTMLElement>('[data-model-option-selected="true"]')
      // Wait for the initial options, but do not retry a missing selection on later refreshes.
      if (!selected && options.length === 0) continue
      centeredListsRef.current[scope] = list
      if (selected) {
        const rowRect = selected.getBoundingClientRect()
        const listRect = list.getBoundingClientRect()
        list.scrollTop += rowRect.top + rowRect.height / 2 - (listRect.top + list.clientTop + list.clientHeight / 2)
      }
    }
  })

  useLayoutEffect(() => {
    if (!open) { if (fitHeight !== null) setFitHeight(null); return }
    if (filterQuery || childFilterQuery || sheet) return
    const popup = popupRef.current
    const lists = popup ? [...popup.querySelectorAll<HTMLElement>('[data-model-selector-scroll]')] : []
    if (!popup || !lists.length) return
    // Use one coordinate system for both growing and shrinking. Rounded scrollHeight and
    // fractional row bounds can otherwise alternate between a clipped list and full height.
    const overflow = Math.max(...lists.map(list => {
      const box = list.getBoundingClientRect()
      const end = list.lastElementChild?.getBoundingClientRect().bottom ?? box.top
      return end + list.scrollTop - box.bottom
    }))
    const height = Math.ceil(popup.getBoundingClientRect().height + overflow)
    if (overflow > 0 || overflow <= -1) setFitHeight(height)
  })

  useMenuDismissal({
    open, menuRef: popupRef, insideRefs: [rootRef, backdropRef], returnFocusRef: buttonRef,
    onDismiss: () => setOpen(false), resize: false,
  })
  const closeFromKeyboard = () => {
    buttonRef.current?.focus({ preventScroll: true })
    setOpen(false)
  }
  useLayoutEffect(() => {
    // On a touch device focusing the filter would raise the on-screen keyboard.
    if (!open || isPrimaryPointerCoarse()) return
    const focusFrame = requestAnimationFrame(() => {
      const input = activeScope === 'child' && childColumnVisible ? childFilterInputRef : filterInputRef
      input.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(focusFrame)
  }, [open, activeScope, childColumnVisible])

  const select = (column: PickerColumn, key: string | null) => {
    if (!busy && !disabled) void column.onSelect(key)?.catch(() => {})
    if (sheet && column === current) setOpen(false)
  }

  const handleFilterKeyDown = (event: React.KeyboardEvent<HTMLInputElement>, scope: ModelSelectorScope) => {
    const matchingOptions = scope === 'current' ? filteredOptions : childFilteredOptions
    if (event.key !== 'Enter') return
    if (filterComposingRef.current || event.nativeEvent.isComposing) return
    if (busy || matchingOptions.length !== 1) return
    event.preventDefault()
    const key = matchingOptions[0].key
    select(scope === 'child' && child ? child : current, key)
    closeFromKeyboard()
  }

  const renderOptionRow = (params: {
    optionKey: string | null
    icon: ReactNode
    label: string
    selected: boolean
    title: string
    resolvedTarget?: string | null
    childMode?: 'follow'
    onSelect: () => void
  }) => (
    <button
      key={params.optionKey || '__default__'}
      type="button"
      disabled={busy}
      onClick={params.onSelect}
      title={params.title}
      aria-pressed={params.selected}
      data-model-option-row="true"
      data-model-child-mode={params.childMode}
      data-model-option-key={params.optionKey || '__default__'}
      data-model-option-selected={params.selected ? 'true' : 'false'}
      className="fw-menu-item gap-2"
    >
      {params.icon}
      <span data-menu-label data-selected={params.selected || undefined} className="min-w-0 flex-1 truncate">{params.label}</span>
      {params.resolvedTarget && (
        <span className="max-w-[45%] shrink-0 truncate text-fw-small text-fw-text-muted" data-model-option-target="true" title={params.resolvedTarget}>{params.resolvedTarget}</span>
      )}
      <Check aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 ${params.selected ? 'text-fw-accent' : 'text-transparent'}`} />
    </button>
  )

  const renderModelGroups = (selectedKey: string | null, onSelect: (key: string) => void, matchingOptions: ModelOption[]) => {
    const optionGroups = groupModelOptionsByProvider(matchingOptions)
    if (!optionGroups.length) return <div className="px-3 py-3 text-fw-control text-fw-text-muted">{t('composer.model.noMatches')}</div>
    return optionGroups.map(group => {
      const service = group.options[0].service
      return (
        <div key={group.provider || '__unscoped__'} data-model-option-group={group.provider || ''}>
          {group.provider && (
            <div className="mt-1 flex items-center gap-2 border-t border-fw-border-muted px-3 pb-0.5 pt-2 text-fw-caption font-medium text-fw-text-muted" data-model-group-heading>
              <ServiceMark size="inline" serviceId={group.options.every(option => option.service === service) ? service : null} />
              <span className="truncate" title={group.provider}>{group.provider}</span>
            </div>
          )}
          {group.options.map(option => renderOptionRow({
            optionKey: option.key,
            icon: modelOptionMark(option, options),
            label: resolveModelDisplayName(option.key, [option]),
            selected: selectedKey === option.key,
            title: option.key,
            resolvedTarget: formatVirtualModelDetail(option),
            onSelect: () => onSelect(option.key),
          }))}
        </div>
      )
    })
  }

  const renderEffort = (column: PickerColumn, scope: ModelSelectorScope) => {
    const setting = column.effort
    if (!setting) return null
    return (
      <div className="shrink-0 border-t border-fw-border px-3 pb-2 pt-1.5" data-model-effort-footer="true">
        <div className="pb-0.5 text-fw-caption text-fw-text-muted" aria-hidden="true" data-model-effort-title>{t('composer.effort.title')}</div>
        <EffortRangeControl
          key={`${scope}:${column.resolved}`}
          child={scope === 'child' || setting.policy === 'parent'}
          policy={setting.policy}
          values={setting.allowed}
          value={setting.value || null}
          effectiveValue={setting.effective && setting.allowed.includes(setting.effective) ? setting.effective : null}
          automaticValue={setting.automatic && setting.allowed.includes(setting.automatic) ? setting.automatic : null}
          staleLabel={setting.stale || null}
          busy={busy || !!setting.disabled}
          descriptionId={`${effortDescriptionId}-${scope}`}
          onCommit={async value => setting.onCommit(value)}
        />
        {setting.stale && <span className="sr-only">{setting.stale}</span>}
      </div>
    )
  }

  const choices = (<>
          <div className={`foxwarm-model-columns min-h-0 ${sheet ? 'flex-initial' : 'flex-1'}`} data-model-columns={childColumnVisible ? '2' : '1'}>
            {(['current', ...(childColumnVisible ? ['child'] : [])] as ModelSelectorScope[]).map(scope => {
              const isCurrent = scope === 'current'
              const column = isCurrent ? current : child!
              return (
                <section key={scope} className="foxwarm-model-column flex min-h-0 min-w-0 flex-col" data-model-column={scope} aria-label={column.title}>
                  <div className={`flex h-10 shrink-0 items-center justify-between gap-2 border-b border-fw-border px-3 ${sheet ? '' : 'bg-fw-surface-sunken'}`}>
                    <span className="text-fw-control font-semibold text-fw-text-strong">{column.title}</span>
                    {isCurrent && child && !childColumnVisible && (
                      <button type="button" data-model-child-mode="specific" onClick={() => {
                        setActiveScope('child')
                        setChildColumnRequested(true)
                      }} className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-fw-small text-fw-text-muted hover:bg-fw-hover">
                        <GitBranch className="h-3 w-3" aria-hidden="true" />{t('composer.model.childDefaults')}
                      </button>
                    )}
                  </div>
                  <div className="shrink-0 border-b border-fw-border px-2 py-1.5" data-model-selector-search="true">
                    <input
                      ref={isCurrent ? filterInputRef : childFilterInputRef}
                      type="search"
                      value={isCurrent ? filterQuery : childFilterQuery}
                      onChange={event => (isCurrent ? setFilterQuery : setChildFilterQuery)(event.target.value)}
                      onKeyDown={event => handleFilterKeyDown(event, scope)}
                      onCompositionStart={() => { filterComposingRef.current = true }}
                      onCompositionEnd={() => { filterComposingRef.current = false }}
                      aria-label={isCurrent ? t('composer.model.filter') : t('composer.model.filterChild')}
                      placeholder={t('composer.model.filter')}
                      className="foxwarm-model-filter-input h-7 w-full min-w-0 rounded-fw-control border border-fw-border bg-fw-surface px-2 text-fw-text-strong outline-none placeholder:text-fw-text-muted focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring"
                    />
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto" data-model-selector-scroll="true">
                    {column.fallback && renderOptionRow({
                      optionKey: null,
                      icon: column.fallback.follow ? <Link2 aria-hidden="true" className="h-4 w-4 shrink-0" /> : <Globe aria-hidden="true" className="h-4 w-4 shrink-0" />,
                      label: column.fallback.label,
                      selected: !column.selected,
                      title: column.fallback.target
                        ? t(column.fallback.follow ? 'composer.model.followSession' : 'composer.model.globalDefault', { model: column.fallback.target })
                        : column.fallback.label,
                      resolvedTarget: column.fallback.target,
                      childMode: isCurrent ? undefined : 'follow',
                      onSelect: () => select(column, null),
                    })}
                    {renderModelGroups(column.selected, key => select(column, key), isCurrent ? filteredOptions : childFilteredOptions)}
                  </div>
                  {renderEffort(column, scope)}
                </section>
              )
            })}
          </div>
          {error && <div className="border-t border-fw-danger-border px-3 py-2 text-fw-control text-fw-danger dark:border-fw-danger-border/50 dark:text-fw-danger">{error}</div>}
          {actions?.(() => setOpen(false), buttonRef.current)}
  </>)

  if (sheet) return (
    <div ref={rootRef} className="flex min-w-0 max-w-full">
      <button {...triggerAttributes} value={current.selected || ''} disabled={disabled} ref={buttonRef} type="button" onClick={toggleOpen}
        aria-haspopup="dialog" aria-expanded={open} title={error || undefined}
        className="foxwarm-model-selector-trigger foxwarm-header-model-trigger">
        <span className="foxwarm-header-model-subject">{subject}</span><span aria-hidden="true" className="shrink-0 px-1">·</span>
        <span className="foxwarm-truncate-start min-w-0 truncate" title={current.resolved || triggerName} data-model-trigger-name="true"><bdi>{triggerName}</bdi></span>
        {triggerEffort && <span className="sr-only"> {triggerEffort}</span>}
        {error && <span className="shrink-0 pl-0.5 text-fw-danger" aria-hidden="true">!</span>}
        <ChevronDown aria-hidden="true" className="ml-0.5 h-3.5 w-3.5 shrink-0" />
      </button>
      {open && <BottomSheet panelRef={popupRef} backdropRef={backdropRef} focusPanel onClose={() => setOpen(false)} aria-label={t('composer.model.selection')}
        className="foxwarm-model-selector-popup" data-model-selector-popup="true" data-model-layout="compact" data-model-saving={busy ? 'true' : undefined}>
        <div className="foxwarm-model-sheet flex flex-col">{choices}</div>
      </BottomSheet>}
    </div>
  )

  return (
    <div ref={rootRef} data-chat-layout={compact === undefined ? undefined : "true"} className="foxwarm-model-selector-root relative flex min-w-0 max-w-[30rem] shrink" title={error || undefined}>
      <button
        {...triggerAttributes}
        value={current.selected || ''}
        disabled={disabled}
        ref={buttonRef}
        type="button"
        onClick={toggleOpen}
        className="foxwarm-model-selector-trigger foxwarm-touch-target inline-flex h-8 min-w-0 max-w-full shrink items-center gap-1.5 rounded-fw-control px-2.5 text-fw-control text-fw-text-muted transition hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring dark:hover:bg-fw-hover"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="min-w-0 truncate font-medium text-fw-text-strong" title={current.resolved || triggerName} data-model-trigger-name="true"><bdi>{triggerName}</bdi></span>
        {error && <span className="shrink-0 text-fw-danger" aria-hidden="true">!</span>}
        {triggerEffort && <>
          <span className="h-3.5 w-px shrink-0 bg-fw-border" aria-hidden="true" />
          <span className="shrink-0 text-fw-text-muted" data-model-trigger-effort="true">{triggerEffort}</span>
        </>}
        {triggerChild}
        <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && createPortal(
        <div
          ref={popupRef}
          className="foxwarm-model-selector-popup fw-popover z-[1000] flex flex-col overflow-hidden"
          style={{ ...popupStyle, height: fitHeight !== null && typeof popupStyle.maxHeight === 'number' ? Math.min(fitHeight, popupStyle.maxHeight) : popupStyle.maxHeight }}
          role="dialog"
          aria-modal="false"
          aria-label={t('composer.model.selection')}
          data-model-selector-popup="true"
          data-model-layout={compact === undefined ? undefined : compact ? "compact" : "wide"}
          data-model-saving={busy ? "true" : undefined}
        >
          {choices}
        </div>,
        document.body,
      )}
    </div>
  )
}

export function allowedOr(value: string | null | undefined, allowed: string[], fallback?: string | null) {
  return value && allowed.includes(value) ? value : fallback
}

export interface ModelSelectorProps {
  defaults?: ModelDefaults
  compact?: boolean
  subject?: string
  options: ModelOption[]
  currentModelKey?: string
  sessionModel?: string | null
  defaultModelKey?: string
  childModelDefault?: string | null
  childModelPolicySource?: 'explicit' | 'global' | 'follow-parent'
  childPolicyChain?: ChildPolicyChainEntry[]
  effectiveChildModelKey?: string
  effort?: string | null
  effectiveEffort?: string
  effortAllowed?: string[]
  effortDefault?: string | null
  childEffortDefault?: string | null
  effectiveChildEffort?: string
  childEffortAllowed?: string[]
  childModelEffortDefault?: string | null
  busy: boolean
  refreshing: boolean
  error?: string | null
  onChangeModel: (model: string | null) => Promise<void>
  onChangeChildModel: (model: string | null) => Promise<void>
  onChangeEffort: (effort: string | null) => Promise<void>
  onChangeChildEffort: (effort: string | null) => Promise<void>
  onRefreshModels: () => void
  onOpenModelSettings: () => void
}

export function ModelSelector({
  defaults,
  compact,
  subject,
  options,
  currentModelKey,
  sessionModel,
  defaultModelKey,
  childModelDefault,
  childModelPolicySource,
  childPolicyChain,
  effectiveChildModelKey,
  effort,
  effectiveEffort,
  effortAllowed = [],
  effortDefault,
  childEffortDefault,
  effectiveChildEffort,
  childEffortAllowed = [],
  childModelEffortDefault,
  busy,
  refreshing,
  error,
  onChangeModel,
  onChangeChildModel,
  onChangeEffort,
  onChangeChildEffort,
  onRefreshModels,
  onOpenModelSettings,
}: ModelSelectorProps) {
  const { t } = useI18n()
  const globalKey = defaults?.defaultKey ?? defaultModelKey
  const currentKey = defaults
    ? (sessionModel && options.some(option => option.key === sessionModel) ? sessionModel : globalKey)
    : currentModelKey
  const childKey = !defaults ? effectiveChildModelKey
    : !childModelDefault ? defaults.defaultChildModel || currentKey
    : options.some(option => option.key === childModelDefault) ? childModelDefault : globalKey
  const currentCapability = options.find(option => option.key === currentKey)
  const childCapability = options.find(option => option.key === childKey)
  const currentAllowedEfforts = currentCapability?.allowedEfforts || effortAllowed
  const childAllowedEfforts = childCapability?.allowedEfforts || childEffortAllowed
  const currentConfiguredDefault = currentCapability ? currentCapability.defaultEffort : effortDefault
  const childConfiguredDefault = childCapability ? childCapability.defaultEffort : childModelEffortDefault
  const currentAuto = allowedOr(defaults?.defaultEffort, currentAllowedEfforts, currentConfiguredDefault)
  const currentEffective = currentCapability ? allowedOr(effort ?? defaults?.defaultEffort, currentAllowedEfforts, currentConfiguredDefault) : effectiveEffort
  const childBase = allowedOr(defaults?.defaultEffort, childAllowedEfforts, childConfiguredDefault)
  const childAuto = allowedOr(defaults?.defaultChildEffort ?? effort, childAllowedEfforts, childBase)
  const childEffective = childCapability ? allowedOr(childEffortDefault, childAllowedEfforts, childAuto) : effectiveChildEffort
  const currentStaleEffort = effort && !currentAllowedEfforts.includes(effort) ? effort : null
  const childStaleEffort = childEffortDefault && !childAllowedEfforts.includes(childEffortDefault) ? childEffortDefault : null
  const currentFallbackLabel = currentEffective || t('composer.effort.perLeafDefault')
  const childFallbackLabel = childEffective || t('composer.effort.perLeafDefault')
  const currentStaleFullLabel = currentStaleEffort
    ? t('composer.effort.staleCurrent', { effort: formatEffortValue(currentStaleEffort), fallback: formatEffortValue(currentFallbackLabel) })
    : null
  const childModelState = buildChildModelComposerState({
    childModelDefault,
    effectiveChildModelKey: childKey,
    childModelPolicySource,
    childPolicyChain,
    childEffortDefault,
    effectiveChildEffort,
    childAllowedEfforts,
    childStaleEffort,
    childFallbackLabel,
  })
  const childStaleFullLabel = childModelState.staleEffortLabel

  const name = (key?: string | null) => resolveModelTriggerDisplayName(key, options) || t('composer.model.fallback')
  const global = t('composer.model.useGlobalDefault')
  const follow = t('composer.effort.followSession')
  const childPolicy = defaults?.defaultChildModel ? global : follow
  const childConfigured = !!childModelDefault || !!childEffortDefault
  return (
    <ModelPicker
      options={options}
      compact={compact}
      subject={subject}
      busy={busy}
      error={error}
      triggerName={name(currentKey)}
      triggerEffort={formatEffortLabel(currentEffective || 'default')}
      childConfigured={childConfigured}
      current={{
        title: t('composer.model.currentSession'), selected: sessionModel || null, resolved: currentKey || null,
        fallback: { label: global, target: name(globalKey) }, onSelect: onChangeModel,
        effort: {
          allowed: currentAllowedEfforts, value: effort, effective: currentEffective, automatic: currentAuto,
          policy: defaults?.defaultEffort ? 'global' : 'model',
          stale: currentStaleFullLabel, onCommit: onChangeEffort,
        },
      }}
      child={{
        title: t('composer.model.childDefaults'), selected: childModelDefault || null, resolved: childKey || null,
        fallback: { label: childPolicy, target: name(defaults?.defaultChildModel || currentKey), follow: !defaults?.defaultChildModel },
        onSelect: onChangeChildModel,
        effort: {
          allowed: childAllowedEfforts, value: childEffortDefault, effective: childEffective, automatic: childAuto,
          policy: defaults?.defaultChildEffort ? 'global' : 'session',
          stale: childStaleFullLabel, onCommit: onChangeChildEffort,
        },
      }}
      triggerChild={childConfigured && (
          <span title={childEffortDefault
            ? t('composer.model.childrenTitleEffort', { model: childModelDefault || childPolicy, effort: formatEffortLabel(childEffortDefault) })
            : t('composer.model.childrenTitle', { model: childModelDefault || childPolicy })} data-model-trigger-child="true" className="foxwarm-model-child-trigger inline-flex min-w-0 items-center gap-1 text-fw-control text-fw-text-muted">
            <GitBranch aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{name(childKey)}{childEffortDefault ? ` · ${formatEffortLabel(childEffortDefault)}` : ''}</span>
          </span>
      )}
      actions={(close, trigger) => (<>
          {currentCapability?.service === CHATGPT_SERVICE && !isMember() && (
            <div data-model-chatgpt-plan className="flex shrink-0 items-center gap-2 border-t border-fw-border px-3 py-2 text-fw-control text-fw-text-strong">
              <ServiceMark size="inline" serviceId={CHATGPT_SERVICE} />
              <span className="min-w-0 flex-1 truncate">{t('setup.chatgpt.using')}</span>
              <ManageUsageLink className="inline-flex shrink-0 items-center gap-1 font-medium text-fw-accent hover:underline" />
            </div>
          )}
          <div
            className="flex shrink-0 items-center gap-1.5 border-t border-fw-border px-2 py-1.5 dark:border-fw-border"
            data-model-actions="true"
          >
            <button
              type="button"
              onClick={() => void onRefreshModels()}
              disabled={refreshing}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-fw-control text-fw-text hover:bg-fw-hover hover:text-fw-text-strong disabled:opacity-60 dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
              aria-label={t('composer.model.refresh')}
              data-tooltip
            >
              <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
            {!isMember() && (
              <button
                type="button"
                onClick={() => {
                  close()
                  onOpenModelSettings()
                }}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-fw-control text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
                aria-label={t('composer.model.configure')}
                data-tooltip
              >
                <Settings aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
            <RuntimeSwitchEntry trigger={trigger} onOpen={close} />
          </div>
      </>)}
    />
  )
}
