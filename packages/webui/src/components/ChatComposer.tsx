import { isExternalRuntime, type ExternalRuntime, type SessionRuntimeKind } from '../agentCreation'
import AcpModelPicker, { type ChangeAcpSelection } from './AcpModelPicker'
import { BEFORE_UPDATE_RELOAD } from '../updateReload'
import { useMobileChatViewport } from '../chatPreferences'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUp, BellOff, Check, ChevronDown, ChevronUp, GitBranch, Globe, Hourglass, Link2, SlidersHorizontal, Mic, Paperclip, Plus, RefreshCw, Settings, Square } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { loadPageOnce } from '../modelOptionsLoader'
import {
  createMessageAttachmentDrafts,
  getMessageAttachmentFile,
  noteMessageAttachmentRefs,
  removeMessageAttachmentDraft,
  setMessageAttachmentFile,
} from '../messageAttachmentDrafts'
import { sendFailureText, type SendResult } from '../sendFailure'
import { isKnownCommand } from '../commandIngress'
import { beginSubmission, finishSubmission, getSessionSendState, newClientMessageId, noteDraftChange, registerLiveComposer, releaseConfirmedFiles, restoreSubmittedFiles, restoreToStoredDraft, useSessionSendState } from '../composerSubmissions'
import {
  applySlashCommandSuggestion,
  getSlashCommandCompletion,
  type SlashCommandOption,
  type SlashCommandSuggestion,
} from './chatShared'
import { filterModelOptions, formatVirtualModelDetail, groupModelOptionsByProvider, resolveModelDisplayName, resolveModelTriggerDisplayName } from './modelFilter'
import { buildChildModelComposerState, type ChildPolicyChainEntry } from './childModelState'
import { ModelFamilyMark, ServiceMark } from './BrandMarks'
import InlineComposerEditor, { type DraftEdit, type InlineComposerEditorHandle } from './InlineComposerEditor'
import NodePicker from './NodePicker'
import ComposerAttachmentGrid from './ComposerAttachmentGrid'
import { shouldShowImageInputHint } from '../imageInputSupport'
import { shouldShowAudioInputHint } from '../audioInputSupport'
import { isImeComposing, isSendKey, sendShortcutLabel } from '../sendKey'
import { deliveryForSendKey, deliveryShortcutLabel, type SendDelivery } from '../sendDelivery'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import FrozenAgentLine from './FrozenAgentLine'
import { useAgentFrozen, useFrozenRecheck } from '../agentTransfers'
import {
  getPlainComposerDraftText,
  loadComposerDraft,
  makePlainComposerDraft,
  persistComposerDraft,
  prependSubmittedDraft,
  removeSubmittedDraft,
  serializeComposerDraft,
  type ComposerDraft,
  type ComposerAttachmentSegment,
} from '../composerDraft'
import { listenForFocusIntoFrame } from './menuPositioning'
import { useI18n } from '../i18n/react'
import { loadCommandCopy, localizeCommands, type CommandCopy } from '../i18n/commandCopy'
import { t } from '../i18n/core'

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

interface ChatComposerProps {
  compactModelSelector?: boolean
  /** The chat is narrow enough that the Node button shows master by its icon only. */
  compactNodePicker?: boolean
  sessionId: string
  sessionRuntime?: SessionRuntimeKind
  /** Product label of an external runtime, for example Claude Code. */
  externalRuntimeLabel?: string | null
  externalRuntime?: ExternalRuntime
  onChangeAcpSelection?: ChangeAcpSelection
  webUiIdentityMode?: boolean
  /** Simple mode: no model, Node or delivery choices, and plain copy. */
  simple?: boolean
  currentNode?: string | null
  onChangeNode?: (nodeId: string, signal: AbortSignal) => Promise<void>
  sessionMissing: boolean
  /** The Agent that owns the Session now (it can differ from an old link's ID after a move); null until known. */
  ownerAgent?: string | null
  loading: boolean
  stopPending?: boolean
  sessionRunning?: boolean
  onStop?: () => void
  asrAvailable: boolean
  modelOptions: ModelOption[]
  currentModelKey?: string
  sessionModel?: string | null
  defaultModelKey?: string
  childModelDefault?: string | null
  childModelPolicySource?: 'explicit' | 'follow-parent'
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
  modelBusy?: boolean
  modelsRefreshing?: boolean
  modelError?: string | null
  onChangeModel: (model: string | null) => Promise<void>
  onChangeChildModel: (model: string | null) => Promise<void>
  onChangeEffort: (effort: string | null) => Promise<void>
  onChangeChildEffort: (effort: string | null) => Promise<void>
  onRefreshModels: () => void
  onOpenModelSettings: () => void
  sendKeyMode?: 'modEnter' | 'enter'
  onHeightChange?: (height: number) => void
  /** Pinned content above the input, such as the open-question dock. */
  aboveInput?: ReactNode
  /** The Session is waiting on a question, so a sent message answers it. */
  answersQuestion?: boolean
  onSend: (payload: { text: string; attachments: Array<{ ref: string; file: File }>; delivery?: SendDelivery; clientMessageId?: string }) => Promise<SendResult>
  /** Offers the delivery choices (without waking, when idle) beside Send. */
  sendDeliveryChoices?: boolean
  onCreateStreamingTranscriber: (options: {
    signal: AbortSignal
    draftText: string
    onPartial: (text: string) => void
    onFinal: (text: string) => void
    onError: (message: string) => void
    onDebug: (message: string) => void
  }) => Promise<{
    sendAudioChunk: (chunk: ArrayBuffer) => void
    stop: () => void
    cancel: () => void
  }>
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
function formatEffortLabel(value: string): string {
  if (known(EFFORT_NAMES, value)) return t(EFFORT_NAMES[value])
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value
}

/** An effort level inside a sentence (`high`); unknown levels show as stored. */
function formatEffortValue(value: string): string {
  return known(EFFORT_VALUES, value) ? t(EFFORT_VALUES[value]) : value
}

function EffortRangeControl({
  scopeLabel, values, value, effectiveValue, automaticValue, staleLabel, busy, descriptionId, onCommit,
}: {
  scopeLabel: string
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
  const child = scopeLabel === 'Child'
  const shortValue = resolvedValue && known(EFFORT_SHORT, resolvedValue) ? t(EFFORT_SHORT[resolvedValue]) : t('composer.effort.short.auto')
  const policyLabel = child ? t('composer.effort.followSession') : t('composer.effort.useModelDefault')
  const levelText = resolvedValue ? formatEffortValue(resolvedValue) : t('composer.effort.perLeafDefault')
  const valueText = isStale ? staleLabel || '' : isFollowing ? t('composer.effort.following', { policy: policyLabel, value: levelText }) : levelText
  const description = child ? t('composer.effort.descriptionChild', { value: valueText }) : t('composer.effort.descriptionCurrent', { value: valueText })
  const PolicyIcon = scopeLabel === 'Child' ? Link2 : SlidersHorizontal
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
        title={policyLabel}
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
        className={`w-[5ch] shrink-0 text-right text-[11px] font-medium ${isStale ? 'text-fw-danger' : 'text-fw-text-strong'}`}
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

function ModelSelector({
  compact,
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
}: {
  compact?: boolean
  options: ModelOption[]
  currentModelKey?: string
  sessionModel?: string | null
  defaultModelKey?: string
  childModelDefault?: string | null
  childModelPolicySource?: 'explicit' | 'follow-parent'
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
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const childFilterInputRef = useRef<HTMLInputElement | null>(null)
  const centeredListsRef = useRef<Partial<Record<ModelSelectorScope, HTMLElement>>>({})
  const effortDescriptionId = useId()
  const filterComposingRef = useRef(false)
  const wasOpenRef = useRef(false)
  const currentIsDefault = !sessionModel
  const childFollows = !childModelDefault
  // A child effort override is a configured child policy even while the model follows this session.
  const childConfigured = !childFollows || !!childEffortDefault
  const childColumnVisible = childConfigured || childColumnRequested
  const filteredOptions = useMemo(
    () => filterModelOptions(options, filterQuery, defaultModelKey),
    [defaultModelKey, filterQuery, options],
  )
  const childFilteredOptions = useMemo(() => filterModelOptions(options, childFilterQuery, defaultModelKey), [options, childFilterQuery, defaultModelKey])
  const currentCapability = options.find(option => option.key === (currentModelKey || defaultModelKey))
  const childCapability = options.find(option => option.key === effectiveChildModelKey)
  const currentAllowedEfforts = currentCapability?.allowedEfforts || effortAllowed
  const currentConfiguredDefault = currentCapability ? currentCapability.defaultEffort : effortDefault
  const childAllowedEfforts = childCapability?.allowedEfforts || childEffortAllowed
  const childConfiguredDefault = childCapability ? childCapability.defaultEffort : childModelEffortDefault
  const currentStaleEffort = effort && !currentAllowedEfforts.includes(effort) ? effort : null
  const childStaleEffort = childEffortDefault && !childAllowedEfforts.includes(childEffortDefault) ? childEffortDefault : null
  const currentFallbackLabel = effectiveEffort === 'default'
    ? t('composer.effort.perLeafDefault')
    : (effectiveEffort || currentConfiguredDefault || t('composer.effort.perLeafDefault'))
  const childFallbackLabel = effectiveChildEffort === 'default'
    ? t('composer.effort.perLeafDefault')
    : (effectiveChildEffort || childConfiguredDefault || t('composer.effort.perLeafDefault'))
  const currentStaleFullLabel = currentStaleEffort
    ? t('composer.effort.staleCurrent', { effort: formatEffortValue(currentStaleEffort), fallback: formatEffortValue(currentFallbackLabel) })
    : null
  const childModelState = buildChildModelComposerState({
    childModelDefault,
    effectiveChildModelKey,
    childModelPolicySource,
    childPolicyChain,
    childEffortDefault,
    effectiveChildEffort,
    childAllowedEfforts,
    childStaleEffort,
    childFallbackLabel,
  })
  const childStaleFullLabel = childModelState.staleEffortLabel

  const currentDisplayName = resolveModelTriggerDisplayName(currentModelKey || defaultModelKey, options) || t('composer.model.fallback')
  const currentKeyFull = currentModelKey || defaultModelKey || t('composer.model.fallback')
  const triggerEffort = formatEffortLabel(effectiveEffort || effort || 'default')
  const currentDefaultTargetName = resolveModelTriggerDisplayName(defaultModelKey || currentModelKey, options) || t('composer.model.fallback')
  const childResolvedTargetName = resolveModelTriggerDisplayName(
    childModelDefault || effectiveChildModelKey || currentModelKey || defaultModelKey,
    options,
  ) || t('composer.model.fallback')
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

  useLayoutEffect(() => {
    if (open) updatePopupPosition()
  }, [open, updatePopupPosition])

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
    if (filterQuery || childFilterQuery) return
    const popup = popupRef.current
    const lists = popup ? [...popup.querySelectorAll<HTMLElement>('[data-model-selector-scroll]')] : []
    if (!popup || !lists.length) return
    // The column with the least spare room decides; a list that overflows asks for all the room.
    // A list stretches to its column, so its content ends where its last row does.
    const spare = Math.min(...lists.map(list => {
      if (list.scrollHeight > list.clientHeight) return list.clientHeight - list.scrollHeight
      const last = list.lastElementChild?.getBoundingClientRect().bottom ?? list.getBoundingClientRect().top
      return Math.floor(list.getBoundingClientRect().bottom - last)
    }))
    if (spare > 0) setFitHeight(popup.offsetHeight - spare)
    else if (spare < 0 && fitHeight !== null) setFitHeight(null)
  })

  useEffect(() => {
    if (!open) return

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (
        rootRef.current?.contains(target)
        || buttonRef.current?.contains(target)
        || (target instanceof Element && target.closest('[data-model-selector-popup="true"]'))
      ) {
        return
      }
      setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
      }
    }
    const handleReposition = () => updatePopupPosition()

    document.addEventListener('mousedown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown)
    const stopFrameFocus = listenForFocusIntoFrame(() => setOpen(false))
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    const anchorContainer = rootRef.current?.closest('.foxwarm-chat-root') || rootRef.current
    const observer = new ResizeObserver(handleReposition)
    if (anchorContainer) observer.observe(anchorContainer)
    return () => {
      observer.disconnect()
      stopFrameFocus()
      document.removeEventListener('mousedown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [open, updatePopupPosition])

  useEffect(() => {
    let focusFrame = 0
    if (open) {
      focusFrame = requestAnimationFrame(() => {
        ;(activeScope === 'child' && childColumnVisible ? childFilterInputRef : filterInputRef).current?.focus({ preventScroll: true })
      })
    } else if (!open && wasOpenRef.current) {
      buttonRef.current?.focus({ preventScroll: true })
    }
    wasOpenRef.current = open
    return () => {
      if (focusFrame) cancelAnimationFrame(focusFrame)
    }
  }, [open, activeScope, childColumnVisible])

  const applyCurrentModel = useCallback((model: string | null) => {
    if (busy) return
    void onChangeModel(model).catch(() => {})
  }, [busy, onChangeModel])

  const applyChildModel = useCallback((model: string | null) => {
    if (busy) return
    void onChangeChildModel(model).catch(() => {})
  }, [busy, onChangeChildModel])

  const handleFilterKeyDown = (event: React.KeyboardEvent<HTMLInputElement>, scope: ModelSelectorScope) => {
    const matchingOptions = scope === 'current' ? filteredOptions : childFilteredOptions
    if (event.key !== 'Enter') return
    if (filterComposingRef.current || event.nativeEvent.isComposing) return
    if (busy || matchingOptions.length !== 1) return
    event.preventDefault()
    const key = matchingOptions[0].key
    if (scope === 'child') applyChildModel(key)
    else applyCurrentModel(key)
    setOpen(false)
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
      className={`flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-xs transition-colors focus-visible:bg-fw-hover disabled:cursor-not-allowed disabled:opacity-60 ${params.selected ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/30 dark:text-fw-accent' : 'text-fw-text-strong hover:bg-fw-hover dark:hover:bg-fw-hover'}`}
    >
      {params.icon}
      <span className="min-w-0 flex-1 truncate">{params.label}</span>
      {params.resolvedTarget && (
        <span className="max-w-[45%] shrink-0 truncate text-[11px] text-fw-text-muted" data-model-option-target="true" title={params.resolvedTarget}>{params.resolvedTarget}</span>
      )}
      <Check aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 ${params.selected ? 'text-fw-accent' : 'text-transparent'}`} />
    </button>
  )

  const renderModelGroups = (selectedKey: string | null, onSelect: (key: string) => void, matchingOptions: ModelOption[]) => {
    const optionGroups = groupModelOptionsByProvider(matchingOptions)
    if (!optionGroups.length) return <div className="px-3 py-3 text-xs text-fw-text-muted">{t('composer.model.noMatches')}</div>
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

  const renderEffortControl = (scope: ModelSelectorScope) => {
    const isCurrent = scope === 'current'
    const scopeLabel = isCurrent ? 'Current' : 'Child'
    const staleFullLabel = isCurrent ? currentStaleFullLabel : childStaleFullLabel
    const allowedEfforts = isCurrent ? currentAllowedEfforts : childAllowedEfforts
    const value = isCurrent ? (effort || '') : (childEffortDefault || '')
    const onChange = isCurrent ? onChangeEffort : onChangeChildEffort
    const descriptionId = `${effortDescriptionId}-${isCurrent ? 'current' : 'child'}`
    const effective = isCurrent ? currentFallbackLabel : childFallbackLabel
    const autoValue = isCurrent ? currentConfiguredDefault
      : (effort && allowedEfforts.includes(effort) ? effort : childConfiguredDefault)
    return (
      <EffortRangeControl
        key={`${scopeLabel}:${isCurrent ? currentModelKey : effectiveChildModelKey}`}
        scopeLabel={scopeLabel}
        values={allowedEfforts}
        value={value || null}
        effectiveValue={allowedEfforts.includes(effective) ? effective : null}
        automaticValue={autoValue && allowedEfforts.includes(autoValue) ? autoValue : null}
        staleLabel={staleFullLabel}
        busy={busy}
        descriptionId={descriptionId}
        onCommit={onChange}
      />
    )
  }

  return (
    <div ref={rootRef} data-chat-layout={compact === undefined ? undefined : "true"} className="foxwarm-model-selector-root relative flex min-w-0 max-w-[30rem] shrink" title={error || undefined}>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggleOpen}
        className="foxwarm-model-selector-trigger foxwarm-touch-target inline-flex h-8 min-w-0 max-w-full shrink items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-fw-text-muted transition hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring dark:hover:bg-fw-hover"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="min-w-0 truncate font-medium text-fw-text-strong" title={currentKeyFull} data-model-trigger-name="true">{currentDisplayName}</span>
        <span className="h-3.5 w-px shrink-0 bg-fw-border" aria-hidden="true" />
        <span className="shrink-0 text-fw-text-muted" data-model-trigger-effort="true">{triggerEffort}</span>
        {error && <span className="shrink-0 text-fw-danger" aria-hidden="true">!</span>}
        {childConfigured && (
          <span title={childEffortDefault
            ? t('composer.model.childrenTitleEffort', { model: childModelDefault || t('composer.effort.followSession'), effort: formatEffortLabel(childEffortDefault) })
            : t('composer.model.childrenTitle', { model: childModelDefault || t('composer.effort.followSession') })} data-model-trigger-child="true" className="foxwarm-model-child-trigger inline-flex min-w-0 items-center gap-1 text-xs text-fw-text-muted">
            <GitBranch aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{childResolvedTargetName}{childEffortDefault ? ` · ${formatEffortLabel(childEffortDefault)}` : ''}</span>
          </span>
        )}
        <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && createPortal(
        <div
          ref={popupRef}
          className="foxwarm-model-selector-popup z-[1000] flex flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl dark:border-fw-border dark:bg-fw-canvas"
          style={{ ...popupStyle, height: fitHeight !== null && typeof popupStyle.maxHeight === 'number' ? Math.min(fitHeight, popupStyle.maxHeight) : popupStyle.maxHeight }}
          role="dialog"
          aria-modal="false"
          aria-label={t('composer.model.selection')}
          data-model-selector-popup="true"
          data-model-layout={compact === undefined ? undefined : compact ? "compact" : "wide"}
          data-model-saving={busy ? "true" : undefined}
        >
          <div className="foxwarm-model-columns min-h-0 flex-1" data-model-columns={childColumnVisible ? '2' : '1'}>
            {(['current', ...(childColumnVisible ? ['child'] : [])] as ModelSelectorScope[]).map(scope => {
              const isCurrent = scope === 'current'
              const staleLabel = isCurrent ? currentStaleFullLabel : childStaleFullLabel
              return (
                <section key={scope} className="foxwarm-model-column flex min-h-0 min-w-0 flex-col" data-model-column={scope} aria-label={isCurrent ? t('composer.model.currentSession') : t('composer.model.childDefaults')}>
                  <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-fw-border bg-fw-surface-sunken px-3">
                    <span className="text-xs font-semibold text-fw-text-strong">{isCurrent ? t('composer.model.currentSession') : t('composer.model.childDefaults')}</span>
                    {isCurrent && !childColumnVisible && (
                      <button type="button" data-model-child-mode="specific" onClick={() => {
                        setActiveScope('child')
                        setChildColumnRequested(true)
                      }} className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-fw-text-muted hover:bg-fw-hover">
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
                      className="foxwarm-model-filter-input h-7 w-full min-w-0 rounded-md border border-fw-border bg-fw-surface px-2 text-fw-text-strong outline-none placeholder:text-fw-text-muted focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring"
                    />
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto" data-model-selector-scroll="true">
                    {isCurrent && renderOptionRow({
                      optionKey: null,
                      icon: <Globe aria-hidden="true" className="h-4 w-4 shrink-0" />,
                      label: t('composer.model.useGlobalDefault'),
                      selected: currentIsDefault,
                      title: t('composer.model.globalDefault', { model: currentDefaultTargetName }),
                      resolvedTarget: currentDefaultTargetName,
                      onSelect: () => applyCurrentModel(null),
                    })}
                    {!isCurrent && renderOptionRow({
                      optionKey: null,
                      icon: <Link2 aria-hidden="true" className="h-4 w-4 shrink-0" />,
                      label: t('composer.effort.followSession'),
                      selected: childFollows,
                      title: t('composer.model.followSession', { model: currentDisplayName }),
                      resolvedTarget: currentDisplayName,
                      childMode: 'follow',
                      onSelect: () => { if (!childFollows) applyChildModel(null) },
                    })}
                    {renderModelGroups(isCurrent ? (sessionModel || null) : (childModelDefault || null), isCurrent ? applyCurrentModel : applyChildModel, isCurrent ? filteredOptions : childFilteredOptions)}
                  </div>
                  <div className="shrink-0 border-t border-fw-border px-3 pb-2 pt-1.5" data-model-effort-footer="true">
                    {/* The slider names itself to assistive technology; this names it on screen. */}
                    <div className="pb-0.5 text-fw-caption text-fw-text-muted" aria-hidden="true" data-model-effort-title>{t('composer.effort.title')}</div>
                    {renderEffortControl(scope)}
                    {staleLabel && <span className="sr-only">{staleLabel}</span>}
                  </div>
                </section>
              )
            })}
          </div>
          {error && <div className="border-t border-fw-danger-border px-3 py-2 text-xs text-fw-danger dark:border-fw-danger-border/50 dark:text-fw-danger">{error}</div>}
          <div
            className="flex shrink-0 items-center gap-1.5 border-t border-fw-border px-2 py-1.5 dark:border-fw-border"
            data-model-actions="true"
          >
            <button
              type="button"
              onClick={() => void onRefreshModels()}
              disabled={refreshing}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fw-text hover:bg-fw-hover hover:text-fw-text-strong disabled:opacity-60 dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
              aria-label={t('composer.model.refresh')}
              title={t('composer.model.refresh')}
            >
              <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onOpenModelSettings()
              }}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
              aria-label={t('composer.model.configure')}
              title={t('composer.model.configure')}
            >
              <Settings aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

const ChatComposer = memo(function ChatComposer({
  sessionRuntime,
  externalRuntimeLabel,
  externalRuntime,
  onChangeAcpSelection,
  compactModelSelector,
  compactNodePicker,
  sessionId,
  webUiIdentityMode = false,
  simple = false,
  currentNode,
  onChangeNode,
  sessionMissing,
  ownerAgent,
  loading,
  stopPending = false,
  sessionRunning = false,
  onStop,
  asrAvailable,
  modelOptions,
  currentModelKey,
  sessionModel,
  defaultModelKey,
  childModelDefault,
  childModelPolicySource,
  childPolicyChain,
  effectiveChildModelKey,
  effort,
  effectiveEffort,
  effortAllowed,
  effortDefault,
  childEffortDefault,
  effectiveChildEffort,
  childEffortAllowed,
  childModelEffortDefault,
  modelBusy = false,
  modelsRefreshing = false,
  modelError,
  onChangeModel,
  onChangeChildModel,
  onChangeEffort,
  onChangeChildEffort,
  onRefreshModels,
  onOpenModelSettings,
  sendKeyMode = 'modEnter',
  onHeightChange,
  aboveInput,
  answersQuestion = false,
  onSend,
  sendDeliveryChoices = false,
  onCreateStreamingTranscriber,
}: ChatComposerProps) {
  const { t } = useI18n()
  // The server refuses messages to a Session whose Agent is frozen for a transfer.
  const agent = ownerAgent ?? null
  const agentFrozen = useAgentFrozen(sessionMissing ? null : agent)
  // Simple mode's paused notice reads again on its own.
  useFrozenRecheck(agentFrozen && !simple)
  const unavailable = sessionMissing || agentFrozen
  const loadedDraft = useMemo(() => {
    const draft = loadComposerDraft(sessionId)
    // Chips of the saved draft can come back by undo after they are removed: their refs stay taken.
    noteMessageAttachmentRefs(sessionId, draft.segments.flatMap(segment => segment.type === 'attachment' ? [segment.ref] : []))
    return draft
  }, [sessionId])
  const [draftState, setDraftState] = useState<{ sessionId: string; draft: ComposerDraft }>(() => ({ sessionId, draft: loadedDraft }))
  const draft = draftState.sessionId === sessionId ? draftState.draft : loadedDraft
  const [draftPersistenceError, setDraftPersistenceError] = useState<string | null>(null)
  const input = useMemo(() => serializeComposerDraft(draft), [draft])
  const plainInput = useMemo(() => getPlainComposerDraftText(draft), [draft])
  const [isDragging, setIsDragging] = useState(false)
  const [isRecordingAudio, setIsRecordingAudio] = useState(false)
  const [transcribingAudio, setTranscribingAudio] = useState(false)
  const [recordingLocked, setRecordingLocked] = useState(false)
  const [transcribeError, setTranscribeError] = useState<string | null>(null)
  const [serverCommands, setAvailableCommands] = useState<SlashCommandOption[]>([])
  const { locale } = useI18n()
  const [commandCopy, setCommandCopy] = useState<{ locale: string, copy: CommandCopy } | null>(null)
  useEffect(() => {
    let current = true
    void loadCommandCopy(locale)?.then(copy => { if (current) setCommandCopy({ locale, copy }) })
    return () => { current = false }
  }, [locale])
  const availableCommands = useMemo(
    () => localizeCommands(serverCommands, commandCopy?.locale === locale ? commandCopy.copy : null),
    [serverCommands, commandCopy, locale],
  )
  const [commandsLoading, setCommandsLoading] = useState(false)
  const [commandsError, setCommandsError] = useState<string | null>(null)
  const [highlightedCommandIndex, setHighlightedCommandIndex] = useState(0)
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(null)

  const editorRef = useRef<InlineComposerEditorHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const commandKeyDownRef = useRef<(event: KeyboardEvent) => boolean>(() => false)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const slashMenuRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const audioSourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const audioProcessorRef = useRef<ScriptProcessorNode | null>(null)
  const audioGainRef = useRef<GainNode | null>(null)
  const audioStreamRef = useRef<MediaStream | null>(null)
  const audioSampleRateRef = useRef<number>(16000)
  const recordingActiveRef = useRef(false)
  const audioChunkCountRef = useRef(0)
  const audioMaxPeakRef = useRef(0)
  const audioMaxRmsRef = useRef(0)
  const audioRmsSumRef = useRef(0)
  const pendingStreamingChunksRef = useRef<Int16Array[]>([])
  const streamingFlushTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const streamingSessionRef = useRef<{
    sendAudioChunk: (chunk: ArrayBuffer) => void
    stop: () => void
    cancel: () => void
  } | null>(null)
  const lastReportedHeightRef = useRef<number | null>(null)
  const submitInFlightRef = useRef(false)
  const sendFocusRef = useRef<{ origin: Element; accepted: boolean } | null>(null)
  const activeSessionIdRef = useRef(sessionId)
  activeSessionIdRef.current = sessionId
  const recordingAbortRef = useRef<AbortController | null>(null)
  const recordingGenerationRef = useRef(0)
  const recordingLockRef = useRef(false)
  const unlockRecording = useCallback((focus = false) => {
    recordingLockRef.current = false
    setRecordingLocked(false)
    editorRef.current?.endTranscription(focus)
  }, [])

  const persistDraftSafely = useCallback((targetSessionId: string, nextDraft: ComposerDraft) => {
    try {
      persistComposerDraft(targetSessionId, nextDraft)
      if (activeSessionIdRef.current === targetSessionId) setDraftPersistenceError(null)
      return true
    } catch (error) {
      console.error('Failed to persist composer draft:', error)
      if (activeSessionIdRef.current === targetSessionId) {
        setDraftPersistenceError(t('composer.draft.saveFailed'))
      }
      return false
    }
  }, [])

  useEffect(() => {
    const beforeReload = (event: Event) => {
      // Flush DOM/IME edits before persisting; the React draft can lag composition.
      const current = editorRef.current?.flushForSubmit() || draftRef.current
      const saved = persistDraftSafely(sessionId, current)
      // Text persistence cannot recover file bytes or an active capture/send.
      if (!saved || recordingLockRef.current
        || current.segments.some(segment => segment.type === 'attachment')) event.preventDefault()
    }
    window.addEventListener(BEFORE_UPDATE_RELOAD, beforeReload)
    return () => window.removeEventListener(BEFORE_UPDATE_RELOAD, beforeReload)
  }, [persistDraftSafely, sessionId])

  const commitDraft = useCallback((nextDraft: ComposerDraft, targetSessionId = sessionId) => {
    persistDraftSafely(targetSessionId, nextDraft)
    noteDraftChange(targetSessionId, nextDraft)
    if (activeSessionIdRef.current !== targetSessionId) return
    draftRef.current = nextDraft
    setDraftState({ sessionId: targetSessionId, draft: nextDraft })
  }, [persistDraftSafely, sessionId])

  useEffect(() => {
    let cancelled = false

    const fetchCommands = async () => {
      setCommandsLoading(true)
      setCommandsError(null)

      try {
        const commands = await loadPageOnce<SlashCommandOption[]>('webui:commands', async () => {
          const res = await fetch(`${API_BASE_PATH}/commands`)
          if (!res.ok) throw new Error(t('composer.commands.loadFailedStatus', { status: res.status }))
          const data = await res.json()
          return Array.isArray(data.commands) ? data.commands : []
        })
        if (!cancelled) {
          setAvailableCommands(commands)
        }
      } catch (e) {
        if (!cancelled) {
          console.error('Failed to fetch commands:', e)
          setCommandsError(e instanceof Error ? e.message : t('composer.commands.loadFailed'))
          setAvailableCommands([])
        }
      } finally {
        if (!cancelled) {
          setCommandsLoading(false)
        }
      }
    }

    if (!webUiIdentityMode) void fetchCommands()
    else { setAvailableCommands([]); setCommandsLoading(false); setCommandsError(null) }

    return () => {
      cancelled = true
    }
  }, [webUiIdentityMode])

  useEffect(() => {
    const savedDraft = loadedDraft
    draftRef.current = savedDraft
    setDraftState({ sessionId, draft: savedDraft })
    setDraftPersistenceError(null)
    setIsRecordingAudio(false)
    setTranscribingAudio(false)
    recordingGenerationRef.current += 1
    recordingLockRef.current = false
    setRecordingLocked(false)
    setTranscribeError(null)
    setDismissedSlashQuery(null)
    submitInFlightRef.current = false
    sendFocusRef.current = null
    const frame = requestAnimationFrame(() => {
      if (activeSessionIdRef.current === sessionId && draftRef.current === savedDraft) editorRef.current?.replaceDraft(savedDraft)
    })
    return () => cancelAnimationFrame(frame)
  }, [loadedDraft, sessionId])

  useEffect(() => {
    // Disabling the editor/Send can blur it to body. Only an actual departure
    // cancels the send's focus intent, including a click on a nonfocusable pane.
    const abandonSendFocus = (event: Event) => {
      const request = sendFocusRef.current
      if (request && (!(event.target instanceof Node) || !request.origin.contains(event.target))) {
        sendFocusRef.current = null
      }
    }
    const abandonOnWindowBlur = () => { sendFocusRef.current = null }
    document.addEventListener('pointerdown', abandonSendFocus, true)
    document.addEventListener('focusin', abandonSendFocus, true)
    window.addEventListener('blur', abandonOnWindowBlur)
    return () => {
      sendFocusRef.current = null
      document.removeEventListener('pointerdown', abandonSendFocus, true)
      document.removeEventListener('focusin', abandonSendFocus, true)
      window.removeEventListener('blur', abandonOnWindowBlur)
    }
  }, [])

  useEffect(() => {
    if (!sendFocusRef.current?.accepted || loading || sessionMissing || recordingLocked) return
    // Follow the committed editable state, not a frame that can precede React's
    // loading=false commit and try to focus a still-noneditable element.
    sendFocusRef.current = null
    editorRef.current?.focus()
  }, [draft, loading, recordingLocked, sessionId, sessionMissing])

  const cleanupRecording = useCallback(async () => {
    recordingActiveRef.current = false
    if (streamingFlushTimerRef.current) {
      clearInterval(streamingFlushTimerRef.current)
      streamingFlushTimerRef.current = null
    }
    audioProcessorRef.current?.disconnect()
    audioSourceRef.current?.disconnect()
    audioGainRef.current?.disconnect()
    audioStreamRef.current?.getTracks().forEach(track => track.stop())

    audioProcessorRef.current = null
    audioSourceRef.current = null
    audioGainRef.current = null
    audioStreamRef.current = null
    audioChunkCountRef.current = 0
    audioMaxPeakRef.current = 0
    audioMaxRmsRef.current = 0
    audioRmsSumRef.current = 0
    pendingStreamingChunksRef.current = []

    if (audioContextRef.current) {
      await audioContextRef.current.close().catch(() => {})
      audioContextRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      recordingGenerationRef.current += 1
      recordingAbortRef.current?.abort()
      recordingAbortRef.current = null
      streamingSessionRef.current?.cancel()
      streamingSessionRef.current = null
      void cleanupRecording()
    }
  }, [cleanupRecording, sessionId])

  useEffect(() => {
    const root = rootRef.current
    if (!root || !onHeightChange) return

    const reportHeight = () => {
      const nextHeight = Math.max(0, Math.round(root.getBoundingClientRect().height))
      if (lastReportedHeightRef.current === nextHeight) {
        return
      }
      lastReportedHeightRef.current = nextHeight
      onHeightChange(nextHeight)
    }

    reportHeight()

    const observer = new ResizeObserver(() => {
      reportHeight()
    })
    observer.observe(root)

    return () => {
      observer.disconnect()
    }
  }, [onHeightChange])

  const slashCompletion = useMemo(
    () => webUiIdentityMode || plainInput === null ? null : getSlashCommandCompletion(plainInput, availableCommands),
    [availableCommands, webUiIdentityMode, plainInput],
  )
  const slashCommandSuggestions = slashCompletion?.suggestions || []
  const slashCommandHints = slashCompletion?.hints || []

  const showSlashCommandMenu = slashCompletion !== null && dismissedSlashQuery !== plainInput && (
    commandsLoading ||
    slashCommandSuggestions.length > 0 ||
    slashCommandHints.length > 0 ||
    !!commandsError
  )

  useEffect(() => {
    if (!showSlashCommandMenu) {
      setHighlightedCommandIndex(0)
      return
    }

    setHighlightedCommandIndex((current) => {
      if (slashCommandSuggestions.length === 0) return 0
      return Math.min(current, slashCommandSuggestions.length - 1)
    })
  }, [showSlashCommandMenu, slashCommandSuggestions.length])

  useEffect(() => {
    if (!showSlashCommandMenu) return
    const activeItem = slashMenuRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    activeItem?.scrollIntoView({ block: 'nearest' })
  }, [showSlashCommandMenu, highlightedCommandIndex])

  const applySlashCommand = useCallback((suggestion: SlashCommandSuggestion) => {
    if (!slashCompletion || recordingLockRef.current) return

    const nextValue = applySlashCommandSuggestion(slashCompletion, suggestion)
    const nextDraft = makePlainComposerDraft(nextValue)
    commitDraft(nextDraft)
    editorRef.current?.replaceDraft(nextDraft)
    setHighlightedCommandIndex(0)
    setDismissedSlashQuery(null)

    requestAnimationFrame(() => {
      editorRef.current?.focusEnd()
    })
  }, [commitDraft, slashCompletion])

  const attachmentSegments = useMemo(
    () => draft.segments.filter((segment): segment is ComposerAttachmentSegment => segment.type === 'attachment'),
    [draft],
  )
  const mobileUi = useMobileChatViewport()
  const [pendingCompositionText, setPendingCompositionText] = useState(false)
  const showStop = !pendingCompositionText && !!onStop && (sessionRunning || stopPending) && !input.trim() && attachmentSegments.length === 0

  // Reattaching the same name, type and size leaves the draft unchanged, so the file store's
  // own change count keeps availability current.
  const [attachmentFileRevision, setAttachmentFileRevision] = useState(0)
  const reattachFile = useCallback((ref: string, file: File) => {
    setMessageAttachmentFile(sessionId, ref, file)
    setAttachmentFileRevision(revision => revision + 1)
  }, [sessionId])
  const availableAttachments = useMemo(() => attachmentSegments.flatMap(segment => {
    const file = getMessageAttachmentFile(sessionId, segment.ref)
    return file ? [{ ref: segment.ref, file }] : []
  }), [attachmentSegments, sessionId, attachmentFileRevision])
  const hasMissingAttachments = availableAttachments.length !== attachmentSegments.length
  const showImageInputHint = !isExternalRuntime(sessionRuntime)
    && shouldShowImageInputHint(modelOptions, currentModelKey || defaultModelKey, attachmentSegments)
  const showAudioInputHint = !isExternalRuntime(sessionRuntime)
    && shouldShowAudioInputHint(modelOptions, currentModelKey || defaultModelKey, attachmentSegments)

  // A Session's sends live outside this instance (composerSubmissions): a send in flight keeps Send
  // disabled across remounts, and its answer edits whichever composer shows the Session then.
  const sendState = useSessionSendState(sessionId)
  const visibleSendFailure = sendState.failure

  // The mounted composer of a Session takes failed sends back and drops ones that arrived after
  // all ([D-webui-send-failure]); without one, the store edits the saved draft.
  const editWhenIdle = useCallback((targetSessionId: string, edit: DraftEdit, onDone: (draft: ComposerDraft) => void, fallback: () => void) => {
    const editor = editorRef.current
    if (!editor || activeSessionIdRef.current !== targetSessionId) { fallback(); return }
    editor.editWhenIdle(edit, draft => {
      if (draft === 'detached') { fallback(); return }
      if (!draft) return
      onDone(draft)
      commitDraft(draft, targetSessionId)
      if (activeSessionIdRef.current === targetSessionId) setDismissedSlashQuery(null)
    })
  }, [commitDraft])
  useEffect(() => registerLiveComposer(sessionId, {
    restore: (content, done) => editWhenIdle(sessionId, current => {
      const { draft, offset } = prependSubmittedDraft(content.draft, current)
      return { draft, caretShift: offset }
    }, () => { restoreSubmittedFiles(sessionId, content); done() }, () => { restoreToStoredDraft(sessionId, content); done() }),
    removeConfirmed: content => {
      let remainder: ComposerDraft | null = null
      editWhenIdle(sessionId, current => {
        remainder = removeSubmittedDraft(current, content.draft)
        return remainder && { draft: remainder, caretShift: serializeComposerDraft(remainder).length - serializeComposerDraft(current).length }
      }, draft => releaseConfirmedFiles(sessionId, content, draft), () => {
        const stored = removeSubmittedDraft(loadComposerDraft(sessionId), content.draft)
        if (!stored) return
        releaseConfirmedFiles(sessionId, content, stored)
        persistDraftSafely(sessionId, stored)
      })
    },
  }), [editWhenIdle, persistDraftSafely, sessionId])

  const handleSubmit = useCallback(async (e?: React.FormEvent, delivery: SendDelivery = 'now') => {
    if (e) e.preventDefault()
    if (unavailable || loading || recordingLockRef.current || submitInFlightRef.current || getSessionSendState(sessionId).sending) return
    const submittedDraft = editorRef.current?.flushForSubmit() || draftRef.current
    const submittedInput = serializeComposerDraft(submittedDraft)
    if (!submittedInput.trim() && attachmentSegments.length === 0) return
    if (hasMissingAttachments) {
      setDraftPersistenceError(t('composer.draft.reattach'))
      return
    }

    const targetSessionId = sessionId
    const attachments = availableAttachments
    // Known commands carry no client ID; other sends are saved with theirs while in flight.
    const clientMessageId = isKnownCommand(submittedInput.trim()) ? undefined : newClientMessageId()
    const submission = beginSubmission(targetSessionId, { draft: submittedDraft, files: attachments }, clientMessageId)
    if (!submission) return
    // The submitted content leaves the draft now; a failure puts it back.
    const focused = !!rootRef.current?.contains(document.activeElement)
    for (const { ref } of attachments) removeMessageAttachmentDraft(targetSessionId, ref)
    const empty = makePlainComposerDraft()
    editorRef.current?.replaceDraft(empty, focused)
    commitDraft(empty, targetSessionId)
    setDismissedSlashQuery(null)
    const origin = (e?.nativeEvent as SubmitEvent | undefined)?.submitter || document.activeElement
    const focusRequest = origin && rootRef.current?.contains(origin) ? { origin, accepted: false } : null
    sendFocusRef.current = focusRequest
    submitInFlightRef.current = true
    let result: SendResult = { accepted: false }
    try {
      result = await onSend({ text: submittedInput.trim(), attachments, ...(clientMessageId ? { clientMessageId } : {}), ...(delivery === 'now' ? {} : { delivery }) })
    } finally {
      submitInFlightRef.current = false
      if (!result.accepted && sendFocusRef.current === focusRequest) sendFocusRef.current = null
      finishSubmission(targetSessionId, submission, result)
    }
    if (result.accepted && focusRequest) focusRequest.accepted = true
  }, [attachmentSegments.length, availableAttachments, commitDraft, hasMissingAttachments, loading, onSend, sessionId, unavailable])

  const [sendMenuAnchor, setSendMenuAnchor] = useState<HTMLElement | null>(null)
  const sendMenuEntries = useMemo((): ContextMenuEntry[] => {
    const choice = (delivery: SendDelivery, icon: ReactNode, label: string, description: string) => ({
      key: delivery,
      icon,
      label: <span className="flex min-w-0 flex-1 items-start justify-between gap-4">
        <span className="flex min-w-0 flex-col">
          <span>{label}</span>
          <span className="text-[11px] leading-4 text-fw-text-muted">{description}</span>
        </span>
        {!mobileUi && <kbd className="shrink-0 pt-px font-sans text-[11px] text-fw-text-muted">{deliveryShortcutLabel(delivery, sendKeyMode)}</kbd>}
      </span>,
      onSelect: () => { void handleSubmit(undefined, delivery) },
    })
    return [
      choice('now', <ArrowUp size={14} />, t('composer.delivery.now'), t('composer.delivery.nowDescription')),
      choice('when-idle', <Hourglass size={14} />, t('composer.delivery.whenIdle'), t('composer.delivery.whenIdleDescription')),
      choice('no-wake', <BellOff size={14} />, t('composer.delivery.noWake'), t('composer.delivery.noWakeDescription')),
    ]
  }, [handleSubmit, mobileUi, sendKeyMode])

  const handleCommandKeyDown = useCallback((e: KeyboardEvent): boolean => {
    if (isImeComposing(e)) {
      return false
    }

    if (showSlashCommandMenu) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (slashCommandSuggestions.length > 0) {
          setHighlightedCommandIndex((current) => (current + 1) % slashCommandSuggestions.length)
        }
        return true
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (slashCommandSuggestions.length > 0) {
          setHighlightedCommandIndex((current) => (current - 1 + slashCommandSuggestions.length) % slashCommandSuggestions.length)
        }
        return true
      }

      if ((e.key === 'Enter' || e.key === 'Tab') && !e.ctrlKey && !e.metaKey) {
        if (slashCommandSuggestions.length > 0) {
          e.preventDefault()
          applySlashCommand(slashCommandSuggestions[highlightedCommandIndex])
          return true
        }
      }

      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedSlashQuery(input)
        return true
      }
    }

    if (e.key !== 'Enter') {
      return false
    }

    const delivery = sendDeliveryChoices ? deliveryForSendKey(e, sendKeyMode) : null
    if (delivery) {
      e.preventDefault()
      void handleSubmit(undefined, delivery)
      return true
    }

    if (isSendKey(e, sendKeyMode)) {
      e.preventDefault()
      void handleSubmit()
      return true
    }
    return false
  }, [applySlashCommand, handleSubmit, highlightedCommandIndex, input, sendDeliveryChoices, sendKeyMode, showSlashCommandMenu, slashCommandSuggestions])
  commandKeyDownRef.current = handleCommandKeyDown
  const handleCommandKeyDownBridge = useCallback((event: KeyboardEvent) => commandKeyDownRef.current(event), [])

  // Files dropped anywhere on this Chat attach to its draft: on the composer at the drop point,
  // elsewhere at the caret. This one listener handles every drop on the Chat, so a drop adds
  // each file once.
  useEffect(() => {
    const chat = rootRef.current?.closest<HTMLElement>('.foxwarm-chat-root')
    if (!chat || unavailable) return
    let timer = 0
    const files = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')
    const over = (event: DragEvent) => {
      if (!files(event) || recordingLockRef.current) return
      event.preventDefault()
      event.dataTransfer!.dropEffect = 'copy'
      setIsDragging(true)
      // Dragover repeats while the pointer stays over the Chat; its end clears the hint.
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setIsDragging(false), 200)
    }
    const drop = (event: DragEvent) => {
      if (!files(event)) return
      event.preventDefault()
      window.clearTimeout(timer)
      setIsDragging(false)
      const dropped = Array.from(event.dataTransfer?.files || [])
      if (recordingLockRef.current || dropped.length === 0) return
      const onComposer = event.target instanceof Node && !!rootRef.current?.querySelector('.foxwarm-chat-composer-inner')?.contains(event.target)
      editorRef.current?.insertAttachments(dropped, onComposer ? { x: event.clientX, y: event.clientY } : undefined)
    }
    chat.addEventListener('dragover', over)
    chat.addEventListener('drop', drop)
    return () => {
      window.clearTimeout(timer)
      chat.removeEventListener('dragover', over)
      chat.removeEventListener('drop', drop)
    }
  }, [unavailable])

  const pushAsrDebug = useCallback((message: string) => {
    const timestamp = new Date().toLocaleTimeString([], { hour12: false })
    const line = `${timestamp} ${message}`
    console.info('[ASR debug]', line)
  }, [])

  const downsampleTo16k = useCallback((inputData: Float32Array, inputSampleRate: number) => {
    if (inputSampleRate === 16000) {
      return inputData
    }

    const ratio = inputSampleRate / 16000
    const outputLength = Math.max(1, Math.round(inputData.length / ratio))
    const output = new Float32Array(outputLength)
    let offsetResult = 0
    let offsetBuffer = 0

    while (offsetResult < output.length) {
      const nextOffsetBuffer = Math.min(inputData.length, Math.round((offsetResult + 1) * ratio))
      let accum = 0
      let count = 0
      for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
        accum += inputData[i]
        count++
      }
      output[offsetResult] = count > 0 ? accum / count : 0
      offsetResult++
      offsetBuffer = nextOffsetBuffer
    }

    return output
  }, [])

  const floatChunkToPcm16Buffer = useCallback((inputData: Float32Array, inputSampleRate: number) => {
    const downsampled = downsampleTo16k(inputData, inputSampleRate)
    const pcm16 = new Int16Array(downsampled.length)
    for (let i = 0; i < downsampled.length; i++) {
      const sample = Math.max(-1, Math.min(1, downsampled[i]))
      pcm16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
    }
    return pcm16.buffer
  }, [downsampleTo16k])

  const mergePcmChunksToBuffer = useCallback((chunks: Int16Array[]) => {
    const totalSamples = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const merged = new Int16Array(totalSamples)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    return merged.buffer
  }, [])

  const analyzeAudioChunk = useCallback((inputData: Float32Array) => {
    let peak = 0
    let sumSquares = 0

    for (let i = 0; i < inputData.length; i++) {
      const sample = inputData[i]
      const abs = Math.abs(sample)
      if (abs > peak) {
        peak = abs
      }
      sumSquares += sample * sample
    }

    const rms = inputData.length > 0 ? Math.sqrt(sumSquares / inputData.length) : 0
    return { rms, peak }
  }, [])

  const flushPendingStreamingChunks = useCallback((reason: string) => {
    const streamingSession = streamingSessionRef.current
    const chunks = pendingStreamingChunksRef.current
    if (!streamingSession || chunks.length === 0) {
      return
    }

    const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    const chunkCount = chunks.length
    const payload = mergePcmChunksToBuffer(chunks)
    pendingStreamingChunksRef.current = []
    pushAsrDebug(`ws batch sent; reason=${reason} chunkCount=${chunkCount} bytes=${totalBytes}`)
    streamingSession.sendAudioChunk(payload)
  }, [mergePcmChunksToBuffer, pushAsrDebug])

  const handleRecordToggle = useCallback(async () => {
    if (recordingLockRef.current && recordingAbortRef.current && !streamingSessionRef.current) {
      recordingGenerationRef.current += 1
      recordingAbortRef.current.abort()
      recordingAbortRef.current = null
      await cleanupRecording()
      setIsRecordingAudio(false)
      setTranscribingAudio(false)
      unlockRecording()
      return
    }
    if (transcribingAudio || (recordingLockRef.current && !isRecordingAudio)) return

    if (isRecordingAudio) {
      setIsRecordingAudio(false)
      setTranscribingAudio(true)
      setTranscribeError(null)

      if (audioChunkCountRef.current > 0) {
        const avgRms = audioRmsSumRef.current / audioChunkCountRef.current
        pushAsrDebug(
          `rec stop requested; chunkCount=${audioChunkCountRef.current} avgRms=${avgRms.toFixed(4)} maxRms=${audioMaxRmsRef.current.toFixed(4)} maxPeak=${audioMaxPeakRef.current.toFixed(4)}`
        )
      } else {
        pushAsrDebug('rec stop requested; no audio chunks captured')
      }

      try {
        flushPendingStreamingChunks('stop')
        await cleanupRecording()
        if (activeSessionIdRef.current === sessionId) streamingSessionRef.current?.stop()
      } catch (e) {
        if (activeSessionIdRef.current !== sessionId) return
        console.error('Failed to stop streaming audio recording:', e)
        setTranscribeError(e instanceof Error ? e.message : t('composer.recording.stopFailed'))
        pushAsrDebug(`rec stop error; ${e instanceof Error ? e.message : 'Failed to stop streaming audio recording'}`)
        setTranscribingAudio(false)
        recordingGenerationRef.current += 1
        recordingAbortRef.current?.abort()
        recordingAbortRef.current = null
        streamingSessionRef.current?.cancel()
        streamingSessionRef.current = null
        unlockRecording()
      }
      return
    }

    if (loading || unavailable || !editorRef.current?.beginTranscription()) return
    const generation = ++recordingGenerationRef.current
    const controller = new AbortController()
    recordingAbortRef.current = controller
    const isCurrent = () => !controller.signal.aborted && recordingGenerationRef.current === generation && activeSessionIdRef.current === sessionId
    recordingLockRef.current = true
    setRecordingLocked(true)

    if (!navigator.mediaDevices?.getUserMedia) {
      setTranscribeError(t('composer.recording.unsupported'))
      controller.abort()
      recordingAbortRef.current = null
      unlockRecording()
      return
    }

    let pendingStream: MediaStream | null = null
    try {
      setTranscribeError(null)
      pushAsrDebug('rec start requested')
      setIsRecordingAudio(true)
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      pendingStream = stream
      if (!isCurrent()) { stream.getTracks().forEach(track => track.stop()); return }
      audioStreamRef.current = stream
      pushAsrDebug('mic stream granted')
      const streamingSession = await onCreateStreamingTranscriber({
        signal: controller.signal,
        draftText: serializeComposerDraft(draftRef.current),
        onPartial: (text) => {
          if (isCurrent()) editorRef.current?.updateTranscription(text)
        },
        onFinal: (text) => {
          if (!isCurrent()) return
          if (text.trim()) editorRef.current?.updateTranscription(text)
          else {
            pushAsrDebug('rec final text empty after trim')
          }
          recordingGenerationRef.current += 1
          controller.abort()
          recordingAbortRef.current = null
          unlockRecording(true)
          setTranscribingAudio(false)
          setIsRecordingAudio(false)
          streamingSessionRef.current = null
          void cleanupRecording()
        },
        onError: (message) => {
          if (!isCurrent()) return
          recordingGenerationRef.current += 1
          controller.abort()
          recordingAbortRef.current = null
          setTranscribeError(message)
          setTranscribingAudio(false)
          setIsRecordingAudio(false)
          unlockRecording()
          streamingSessionRef.current = null
          void cleanupRecording()
        },
        onDebug: pushAsrDebug,
      })
      if (!isCurrent()) { streamingSession.cancel(); stream.getTracks().forEach(track => track.stop()); return }

      const audioContext = new AudioContext()
      audioContextRef.current = audioContext
      await audioContext.resume().catch(() => {})
      if (!isCurrent()) {
        streamingSession.cancel()
        stream.getTracks().forEach(track => track.stop())
        void audioContext.close().catch(() => {})
        return
      }
      const source = audioContext.createMediaStreamSource(stream)
      const processor = audioContext.createScriptProcessor(4096, 1, 1)
      const gain = audioContext.createGain()
      gain.gain.value = 0

      audioSampleRateRef.current = audioContext.sampleRate
      recordingActiveRef.current = true
      audioChunkCountRef.current = 0
      audioMaxPeakRef.current = 0
      audioMaxRmsRef.current = 0
      audioRmsSumRef.current = 0
      pendingStreamingChunksRef.current = []
      streamingSessionRef.current = streamingSession
      streamingFlushTimerRef.current = setInterval(() => {
        flushPendingStreamingChunks('timer')
      }, 600)

      processor.onaudioprocess = (event) => {
        if (!recordingActiveRef.current) {
          return
        }
        const channelData = event.inputBuffer.getChannelData(0)
        const chunk = new Float32Array(channelData)
        const { rms, peak } = analyzeAudioChunk(chunk)
        const pcm16 = new Int16Array(floatChunkToPcm16Buffer(chunk, audioSampleRateRef.current))
        audioChunkCountRef.current += 1
        audioMaxPeakRef.current = Math.max(audioMaxPeakRef.current, peak)
        audioMaxRmsRef.current = Math.max(audioMaxRmsRef.current, rms)
        audioRmsSumRef.current += rms
        pendingStreamingChunksRef.current.push(pcm16)
        if (audioChunkCountRef.current <= 3 || audioChunkCountRef.current % 20 === 0) {
          pushAsrDebug(`mic chunk stats; count=${audioChunkCountRef.current} rms=${rms.toFixed(4)} peak=${peak.toFixed(4)}`)
        }
      }

      source.connect(processor)
      processor.connect(gain)
      gain.connect(audioContext.destination)

      audioSourceRef.current = source
      audioProcessorRef.current = processor
      audioGainRef.current = gain
      audioStreamRef.current = stream
      setIsRecordingAudio(true)
      pushAsrDebug(`rec started; audioContextSampleRate=${audioContext.sampleRate}; streaming batched by 600ms window`)
    } catch (e) {
      pendingStream?.getTracks().forEach(track => track.stop())
      if (!isCurrent()) return
      console.error('Failed to start microphone recording:', e)
      setTranscribeError(e instanceof Error ? e.message : t('composer.recording.startFailed'))
      pushAsrDebug(`rec start error; ${e instanceof Error ? e.message : 'Failed to start microphone recording'}`)
      recordingGenerationRef.current += 1
      recordingAbortRef.current?.abort()
      recordingAbortRef.current = null
      streamingSessionRef.current?.cancel()
      streamingSessionRef.current = null
      await cleanupRecording()
      setIsRecordingAudio(false)
      setTranscribingAudio(false)
      if (activeSessionIdRef.current === sessionId) unlockRecording()
    }
  }, [analyzeAudioChunk, cleanupRecording, floatChunkToPcm16Buffer, flushPendingStreamingChunks, isRecordingAudio, loading, onCreateStreamingTranscriber, pushAsrDebug, sessionId, transcribingAudio, unavailable, unlockRecording])

  return (
    <div
      ref={rootRef}
      className="foxwarm-chat-composer foxwarm-content-gutter pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-10"
    >
      {isDragging && (
        <div className="absolute inset-0 flex items-center justify-center bg-fw-accent-surface/80 dark:bg-fw-accent-surface-strong/40 pointer-events-none">
          <div className="inline-flex items-center gap-2 rounded-lg border border-fw-accent-border dark:border-fw-accent-border bg-fw-surface/90 dark:bg-fw-canvas/80 px-4 py-3 text-fw-accent dark:text-fw-accent text-base font-semibold shadow-sm">
            <Paperclip size={18} />
            <span>{t('composer.dropFiles')}</span>
          </div>
        </div>
      )}

      <div
        className="foxwarm-chat-composer-inner foxwarm-chat-column pointer-events-auto"
      >
        {transcribeError && (
          <div role="alert" className="mb-3 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-sm text-fw-warning dark:border-fw-warning-border/80 dark:bg-fw-warning-surface-strong/20 dark:text-fw-warning">
            {t('composer.recording.transcriptionFailed', { error: transcribeError })}
          </div>
        )}
        {sessionMissing && (
          <div className="mb-3 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-sm text-fw-warning dark:border-fw-warning-border/80 dark:bg-fw-warning-surface-strong/20 dark:text-fw-warning">
            {t('composer.sessionMissing')}
          </div>
        )}
        {agentFrozen && !simple && (
          <FrozenAgentLine data-composer-frozen agent={agent!} label={agent!} canUnfreeze={!webUiIdentityMode}
            className="mb-3 rounded-lg border border-fw-info-border bg-fw-info-surface px-3 py-2" />
        )}

        {aboveInput}
        {visibleSendFailure && (
          <div role="alert" data-composer-send-failure={visibleSendFailure.kind} className="mb-3 rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-sm text-fw-danger dark:bg-fw-danger-surface-strong/20">
            {sendFailureText(visibleSendFailure)}
            {visibleSendFailure.kind !== 'network' && visibleSendFailure.detail && (
              <details className="mt-1 text-xs text-fw-text-muted">
                <summary className="w-fit cursor-pointer hover:text-fw-text-strong">{t('timeline.notice.details')}</summary>
                <p className="mt-1 whitespace-pre-wrap break-words">{visibleSendFailure.detail}</p>
              </details>
            )}
          </div>
        )}
        <div className="foxwarm-chat-composer-form-anchor relative">
          {showSlashCommandMenu && (
            <div className="absolute inset-x-0 bottom-[calc(100%+0.5rem)] z-10 flex max-h-[min(20rem,calc(100vh-1rem))] flex-col overflow-hidden rounded-lg border border-fw-border bg-fw-surface shadow-lg dark:border-fw-border dark:bg-fw-canvas" data-slash-command-overlay="true">
            <div className="flex items-center justify-between gap-2 border-b border-fw-border px-3 py-2 text-xs font-medium text-fw-text-muted dark:border-fw-border dark:text-fw-text-muted">
              <span>{t('composer.commands.title')}</span>
              <span className="text-[11px]">{t('composer.commands.keys')}</span>
            </div>
            <div ref={slashMenuRef} className="min-h-0 flex-1 overflow-y-auto">
              {commandsLoading && (
                <div className="px-3 py-2 text-sm text-fw-text-muted">{t('composer.commands.loading')}</div>
              )}
              {!commandsLoading && commandsError && slashCommandSuggestions.length === 0 && slashCommandHints.length === 0 && (
                <div className="px-3 py-2 text-sm text-fw-danger dark:text-fw-danger">{commandsError}</div>
              )}
              {!commandsLoading && !commandsError && slashCommandSuggestions.length === 0 && slashCommandHints.length === 0 && (
                <div className="px-3 py-2 text-sm text-fw-text-muted">{t('composer.commands.noMatches')}</div>
              )}
              {slashCommandSuggestions.map((command, index) => {
                const isActive = index === highlightedCommandIndex
                return (
                  <button
                    key={command.key}
                    type="button"
                    data-active={isActive ? 'true' : 'false'}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      applySlashCommand(command)
                    }}
                    onMouseEnter={() => setHighlightedCommandIndex(index)}
                    className={`w-full border-b border-fw-border-muted px-3 py-2 text-left transition last:border-b-0 dark:border-fw-border-muted ${isActive ? 'bg-fw-accent-surface dark:bg-fw-accent-surface-strong/30' : 'hover:bg-fw-hover dark:hover:bg-fw-hover/80'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm text-fw-text-strong">{command.label}</span>
                      {command.requiresSession === false && (
                        <span className="rounded bg-fw-neutral-surface px-1.5 py-0.5 text-[10px] text-fw-text-muted dark:bg-fw-surface dark:text-fw-text-muted">{t('composer.commands.global')}</span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-fw-text">{command.description}</div>
                    {command.usage && (
                      <div className="mt-1 font-mono text-[11px] text-fw-text-muted">{command.usage}</div>
                    )}
                  </button>
                )
              })}
              {slashCommandHints.map((hint, index) => (
                <div
                  key={hint.key}
                  className={`px-3 py-2 text-left ${slashCommandSuggestions.length > 0 || index > 0 ? 'border-t border-fw-border-muted dark:border-fw-border-muted' : ''}`}
                >
                  <div className="font-mono text-sm text-fw-text-strong">{hint.label}</div>
                  {hint.description && (
                    <div className="mt-0.5 text-xs text-fw-text">{hint.description}</div>
                  )}
                  {hint.usage && (
                    <div className="mt-1 font-mono text-[11px] text-fw-text-muted">{hint.usage}</div>
                  )}
                </div>
              ))}
            </div>
            </div>
          )}

          <form
            onSubmit={handleSubmit}
            aria-busy={sendState.sending || undefined}
            className={`foxwarm-chat-composer-form rounded-[30px] border border-fw-border/90 bg-fw-surface-sunken/75 shadow-[var(--foxwarm-panel-shadow)] backdrop-blur-[5px] transition focus-within:border-fw-border-strong focus-within:bg-fw-surface/92 dark:border-fw-border/90 dark:bg-fw-surface/70 dark:focus-within:border-fw-border-strong dark:focus-within:bg-fw-surface/92 ${
              isDragging ? 'border-fw-accent-border dark:border-fw-accent-border' : ''
            }`}
          >
        <input
          ref={fileInputRef}
          data-composer-file-input
          type="file"
          tabIndex={-1}
          aria-hidden="true"
          multiple
          onChange={(e) => {
            if (!recordingLockRef.current && e.target.files) {
              editorRef.current?.insertAttachments(Array.from(e.target.files))
            }
            e.currentTarget.value = ''
          }}
          className="hidden"
        />
        <ComposerAttachmentGrid key={sessionId}
          attachments={attachmentSegments}
          resolveFile={ref => getMessageAttachmentFile(sessionId, ref)}
          disabled={unavailable || recordingLocked}
          onOpen={ref => editorRef.current?.openAttachment(ref)}
          onRemove={ref => editorRef.current?.removeAttachment(ref)}
        />
        <InlineComposerEditor
          ref={editorRef}
          draftId={sessionId}
          value={draft}
          // Editing continues while a send is in flight; only Send waits for it, and the
          // accepted send takes just its own content out of the draft.
          disabled={unavailable || recordingLocked}
          placeholder={sessionMissing
            ? t('composer.placeholder.missing')
            // Simple mode's paused notice already says why, without naming Agents.
            : agentFrozen ? simple ? '' : t('composer.placeholder.frozen')
            : answersQuestion ? t('composer.placeholder.answer')
            : mobileUi ? '' : t(webUiIdentityMode || simple ? 'composer.placeholder.identity' : 'composer.placeholder.sessionMessage', { key: sendShortcutLabel(sendKeyMode) })}
          onChange={(nextDraft) => {
            commitDraft(nextDraft)
            setDismissedSlashQuery(null)
          }}
          onBlur={() => persistDraftSafely(sessionId, draftRef.current)}
          onAttachFiles={(files) => createMessageAttachmentDrafts(sessionId, files, draftRef.current.segments.flatMap(segment => segment.type === 'attachment' ? [segment.ref] : [])).map(({ ref, file }) => ({
            type: 'attachment',
            ref,
            name: file.name || 'attachment',
            mimeType: file.type || 'application/octet-stream',
            size: file.size,
          }))}
          resolveAttachmentFile={(ref) => getMessageAttachmentFile(sessionId, ref)}
          onReattachFile={reattachFile}
          onCompositionPresenceChange={setPendingCompositionText}
          onCommandKeyDown={handleCommandKeyDownBridge}
        />
        {draftPersistenceError && <div className="px-3 pb-1 text-xs text-fw-danger" role="alert">{draftPersistenceError}</div>}
        {showImageInputHint && <div className="px-3 pb-1 text-xs text-fw-warning" role="status" data-image-input-hint="true">{t('composer.imageUnsupported')}</div>}
        {showAudioInputHint && <div className="px-3 pb-1 text-xs text-fw-warning" role="status" data-audio-input-hint="true">{t('composer.audioUnsupported')}</div>}
        <div className="flex items-center justify-between gap-2 px-2 pb-1">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <div className="flex min-w-0 shrink-0 items-center gap-1 pb-0.5">
              <button
                type="button"
                onClick={() => { if (!recordingLockRef.current) fileInputRef.current?.click() }}
                disabled={recordingLocked}
                className="foxwarm-touch-target foxwarm-touch-target-32 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-fw-text-muted transition hover:bg-fw-hover hover:text-fw-text disabled:pointer-events-none disabled:opacity-50 dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
                title={t('composer.attachFiles')}
                aria-label={t('composer.attachFiles')}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
              {asrAvailable && (
                <button
                  type="button"
                  onClick={() => void handleRecordToggle()}
                  disabled={transcribingAudio}
                  className={`foxwarm-touch-target foxwarm-touch-target-32 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition disabled:cursor-not-allowed ${isRecordingAudio ? 'bg-fw-danger-surface text-fw-danger hover:bg-fw-danger-surface-strong dark:bg-fw-danger-surface-strong/40 dark:text-fw-danger dark:hover:bg-fw-danger-surface-strong/60' : 'text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse'} ${transcribingAudio ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40 dark:text-fw-accent' : ''}`}
                  title={transcribingAudio ? t('composer.recording.finalizing') : isRecordingAudio ? t('composer.recording.stop') : t('composer.recording.start')}
                  aria-label={transcribingAudio ? t('composer.recording.finalizing') : isRecordingAudio ? t('composer.recording.stop') : t('composer.recording.start')}
                >
                  {isRecordingAudio ? <Square size={13} className="shrink-0" /> : <Mic size={13} className="shrink-0" />}
                </button>
              )}
            </div>
            {!webUiIdentityMode && !simple && isExternalRuntime(sessionRuntime) && <AcpModelPicker
              key={sessionId}
              name={externalRuntimeLabel || 'ACP'}
              runtime={externalRuntime}
              disabled={unavailable}
              onChange={onChangeAcpSelection}
            />}
            {!webUiIdentityMode && !simple && !isExternalRuntime(sessionRuntime) && <ModelSelector
              compact={compactModelSelector}
              options={modelOptions}
              currentModelKey={currentModelKey}
              sessionModel={sessionModel}
              defaultModelKey={defaultModelKey}
              childModelDefault={childModelDefault}
              childModelPolicySource={childModelPolicySource}
              childPolicyChain={childPolicyChain}
              effectiveChildModelKey={effectiveChildModelKey}
              effort={effort}
              effectiveEffort={effectiveEffort}
              effortAllowed={effortAllowed}
              effortDefault={effortDefault}
              childEffortDefault={childEffortDefault}
              effectiveChildEffort={effectiveChildEffort}
              childEffortAllowed={childEffortAllowed}
              childModelEffortDefault={childModelEffortDefault}
              busy={modelBusy}
              refreshing={modelsRefreshing}
              error={modelError}
              onChangeModel={onChangeModel}
              onChangeChildModel={onChangeChildModel}
              onChangeEffort={onChangeEffort}
              onChangeChildEffort={onChangeChildEffort}
              onRefreshModels={onRefreshModels}
              onOpenModelSettings={onOpenModelSettings}
            />}
            {!webUiIdentityMode && !simple && onChangeNode && <NodePicker
              key={sessionId}
              sessionId={sessionId}
              currentNode={currentNode}
              disabled={sessionMissing}
              compact={compactNodePicker}
              onChangeNode={onChangeNode}
            />}
          </div>
          {sendDeliveryChoices && !showStop && <button
            type="button"
            disabled={unavailable || recordingLocked || loading || sendState.sending || (!input.trim() && attachmentSegments.length === 0 && !pendingCompositionText)}
            onClick={(event) => setSendMenuAnchor(sendMenuAnchor ? null : event.currentTarget)}
            className="foxwarm-composer-send-options foxwarm-touch-target foxwarm-touch-target-28 -mr-1 inline-flex h-8 w-7 shrink-0 items-center justify-center rounded-full text-fw-text-muted transition hover:bg-fw-hover hover:text-fw-text-strong disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            aria-haspopup="menu"
            aria-expanded={!!sendMenuAnchor}
            aria-label={t('composer.delivery.options')}
            title={t('composer.delivery.options')}
          >
            <ChevronUp size={16} />
          </button>}
          <ContextMenu
            open={!!sendMenuAnchor}
            anchor={sendMenuAnchor}
            preferredPlacement="bottom-end"
            onClose={() => setSendMenuAnchor(null)}
            entries={sendMenuEntries}
          />
          <button
            type={showStop ? 'button' : 'submit'}
            onClick={showStop ? () => {
              // A just-committed IME/paste transaction must never turn a send into cancellation.
              const current = editorRef.current?.flushForSubmit() || draftRef.current
              if (serializeComposerDraft(current).trim() || current.segments.some(segment => segment.type === 'attachment')) { void handleSubmit(); return }
              if (!recordingLockRef.current && !sessionMissing) onStop?.()
            } : undefined}
            disabled={sessionMissing || recordingLocked || (showStop && stopPending) || (!showStop && (agentFrozen || loading || sendState.sending || (!input.trim() && attachmentSegments.length === 0 && !pendingCompositionText)))}
            className="foxwarm-composer-send-button foxwarm-touch-target foxwarm-touch-target-40 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-fw-text-strong text-fw-surface transition hover:bg-fw-text disabled:bg-fw-border-strong disabled:text-fw-text-muted disabled:cursor-not-allowed"
            onContextMenu={sendDeliveryChoices && !showStop ? (event) => {
              event.preventDefault()
              setSendMenuAnchor(event.currentTarget)
            } : undefined}
            data-composer-action={showStop ? 'stop' : 'send'}
            aria-label={showStop ? t('composer.stop') : t('composer.send')}
            title={showStop ? t('composer.stop') : t('composer.sendWithKey', { key: sendShortcutLabel(sendKeyMode) })}
          >
            {showStop ? <Square size={14} fill="currentColor" /> : <ArrowUp size={18} />}
          </button>
        </div>
          </form>
        </div>
      </div>
    </div>
  )
})

export default ChatComposer
