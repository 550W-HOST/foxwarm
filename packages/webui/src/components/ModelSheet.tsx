import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Code2, Sparkles, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import {
  EFFORT_LEVELS,
  findLikelyKnownModels,
  formatMoney,
  formatTokenCount,
  type EditabilityInfo,
  type EffectiveEffort,
  type EffectiveModelLeaf,
  type EffectivePricing,
  type EffectiveProvider,
  type CreateSecretResult,
  type KnownModelRow,
  type KnownServiceRow,
  type ModelConnectionFields,
  type ModelConnectionPatch,
  type RawProviderInfo,
} from '../setupModels'
import type { KeyConnection } from '../providerKeys'
import { ModelMarkTile } from './BrandMarks'
import ModelConnectionRow from './ModelConnectionRow'
import { CHATGPT_SERVICE } from '../chatGptAccount'
import { modelInlineFieldClass, sameJsonValue, ModelDialog, SourcePill, useModelFormatters } from './modelUiHelpers'
import Select from './Select'

interface ModelSheetProps {
  leaf: EffectiveModelLeaf
  provider: Extract<EffectiveProvider, { kind: 'concrete' }> | null
  rawProvider?: RawProviderInfo
  /** Connection fields the model object declares in YAML. */
  connection?: ModelConnectionFields
  asOf: string
  services: readonly KnownServiceRow[]
  knownModels: readonly KnownModelRow[]
  editability?: EditabilityInfo
  fieldEditability?: Record<string, EditabilityInfo>
  effectiveCurrent?: boolean
  onSetField: (field: string, value: unknown) => void
  onRemoveField: (field: string) => void
  keysStay: (connection: KeyConnection) => boolean
  createSecret: (baseName: string, value: string) => Promise<CreateSecretResult>
  onApplyConnection: (patch: ModelConnectionPatch, secretFallbackNotice: string | undefined, keyConfirmed: boolean) => void
  onReplaceKey: () => void
  replaceBlocked: boolean
  keyMoved: boolean
  onKeepKey: () => void
  /** The key dialog is open on top and takes Escape. */
  covered?: boolean
  onOpenYaml: () => void
  onClose: () => void
}

type EditableField =
  | 'contextLimit'
  | 'maxOutput'
  | 'effort'
  | 'imageInput'
  | 'audioInput'
  | 'perMessageEffort'
  | 'pricing'
  | 'upstreamModelId'
  | 'historyReasoningField'
  | 'asyncCompact'
  | 'compactPrewarm'
  | 'disallowEmptyResponse'
  | 'idleCompactMinutes'

export default function ModelSheet({
  leaf,
  provider,
  rawProvider,
  connection,
  asOf,
  services,
  knownModels,
  editability,
  fieldEditability,
  effectiveCurrent = true,
  onSetField,
  onRemoveField,
  keysStay,
  createSecret,
  onApplyConnection,
  onReplaceKey,
  replaceBlocked,
  keyMoved,
  onKeepKey,
  covered = false,
  onOpenYaml,
  onClose,
}: ModelSheetProps) {
  const { t } = useI18n()
  const { effortLabel, formatList } = useModelFormatters()
  const editable = editability?.editable === true
  const canMutate = editable && effectiveCurrent
  const [editing, setEditing] = useState<EditableField | null>(null)
  const [numberDraft, setNumberDraft] = useState('')
  const [textDraft, setTextDraft] = useState('')
  const [boolDraft, setBoolDraft] = useState(false)
  const [effortAllowedDraft, setEffortAllowedDraft] = useState<string[]>([])
  const [effortDefaultDraft, setEffortDefaultDraft] = useState('high')
  const [priceInputDraft, setPriceInputDraft] = useState('')
  const [priceCachedDraft, setPriceCachedDraft] = useState('')
  const [priceOutputDraft, setPriceOutputDraft] = useState('')
  const [knownAsDraft, setKnownAsDraft] = useState('')
  const sheetRootRef = useRef<HTMLDivElement>(null)
  const pendingFocusFieldRef = useRef<EditableField | null>(null)
  const endEdit = () => {
    if (editing) pendingFocusFieldRef.current = editing
    setEditing(null)
  }
  const settingTitles: Record<EditableField, string> = {
    contextLimit: t('setup.models.sheet.context'),
    maxOutput: t('setup.models.sheet.output'),
    effort: t('setup.models.sheet.effort'),
    imageInput: t('setup.models.sheet.image'),
    audioInput: t('setup.models.sheet.audio'),
    perMessageEffort: t('setup.models.sheet.perMessageEffort'),
    pricing: t('setup.models.sheet.price'),
    upstreamModelId: t('setup.models.sheet.upstream'),
    historyReasoningField: t('setup.models.sheet.historyReasoningField'),
    asyncCompact: t('setup.models.sheet.asyncCompact'),
    compactPrewarm: t('setup.models.sheet.compactPrewarm'),
    disallowEmptyResponse: t('setup.models.sheet.emptyResponse'),
    idleCompactMinutes: t('setup.models.sheet.idleCompact'),
  }

  // Leaving an inline edit with Apply or Cancel returns focus to that row's edit button.
  useLayoutEffect(() => {
    const name = pendingFocusFieldRef.current
    if (!name || editing) return
    const active = document.activeElement
    if (active && active !== document.body && active !== sheetRootRef.current?.closest('[role="dialog"]')
      && active.closest<HTMLElement>('[data-sheet-row]')?.dataset.sheetRow !== name) {
      pendingFocusFieldRef.current = null
      return
    }
    const button = sheetRootRef.current?.querySelector<HTMLButtonElement>(`[data-sheet-edit="${name}"]`)
    if (!button || button.disabled) return
    pendingFocusFieldRef.current = null
    button.focus({ preventScroll: true })
  })

  const likelyKnown = useMemo(
    () => findLikelyKnownModels(leaf.upstreamModelId || leaf.modelId, knownModels, 6),
    [knownModels, leaf.modelId, leaf.upstreamModelId]
  )

  const knownOptions = useMemo(() => {
    const likelyIds = new Set(likelyKnown.map((m) => m.id))
    const rest = knownModels.filter((m) => !likelyIds.has(m.id)).sort((a, b) => a.name.localeCompare(b.name))
    const option = (item: KnownModelRow) => ({ value: item.id, label: `${item.name} (${item.id})` })
    return [
      { value: '', label: t('setup.models.sheet.selectKnown') },
      ...likelyKnown.map(option),
      ...(likelyKnown.length && rest.length ? [{ value: '──────────', label: '──────────', disabled: true }] : []),
      ...rest.map(option),
    ]
  }, [knownModels, likelyKnown, t])

  const field = (name: string) => leaf.fields[name]
  const effortAllowedField = field('effort.allowed')
  const effortDefaultField = field('effort.default')
  const effectiveEffortVal: EffectiveEffort | undefined =
    Array.isArray(effortAllowedField?.value) || typeof effortDefaultField?.value === 'string'
      ? {
          allowed: Array.isArray(effortAllowedField?.value) ? (effortAllowedField.value as string[]) : [],
          default: typeof effortDefaultField?.value === 'string' ? effortDefaultField.value : 'high',
        }
      : (field('effort')?.value as EffectiveEffort | undefined)
  const effectiveEffortSource =
    effortAllowedField?.source === 'model' || effortDefaultField?.source === 'model'
      ? 'model'
      : effortAllowedField?.source ?? effortDefaultField?.source ?? field('effort')?.source ?? 'standard'
  const suggestionFor = (name: string) => leaf.suggestions.find((s) => s.field === name)

  const startEdit = (name: EditableField) => {
    setEditing(name)
    const f = field(name)
    if (name === 'contextLimit' || name === 'maxOutput' || name === 'idleCompactMinutes') {
      const current = typeof f?.value === 'number' ? f.value : ''
      setNumberDraft(current === '' ? '' : String(current))
    } else if (name === 'imageInput' || name === 'audioInput' || name === 'perMessageEffort' || name === 'asyncCompact' || name === 'disallowEmptyResponse') {
      setBoolDraft(Boolean(f?.value))
    } else if (name === 'compactPrewarm') {
      const current = typeof f?.value === 'string' ? f.value : 'off'
      setTextDraft(current === 'busy' || current === 'always' ? current : 'off')
    } else if (name === 'upstreamModelId') {
      setTextDraft(leaf.upstreamModelId || leaf.modelId)
    } else if (name === 'historyReasoningField') {
      setTextDraft(typeof f?.value === 'string' ? f.value : '')
    } else if (name === 'effort') {
      const eff = effectiveEffortVal
      setEffortAllowedDraft(Array.isArray(eff?.allowed) && eff.allowed.length > 0 ? [...eff.allowed] : ['low', 'medium', 'high'])
      setEffortDefaultDraft(typeof eff?.default === 'string' ? eff.default : 'high')
    } else if (name === 'pricing') {
      const p = f?.value as EffectivePricing | null | undefined
      setPriceInputDraft(typeof p?.input === 'number' ? String(p.input) : '')
      setPriceCachedDraft(typeof p?.cached === 'number' ? String(p.cached) : '')
      setPriceOutputDraft(typeof p?.output === 'number' ? String(p.output) : '')
    }
  }

  const commitField = (name: EditableField, nextValue: unknown) => {
    if (name === 'effort') {
      if (effectiveEffortSource !== 'model' && sameJsonValue(effectiveEffortVal, nextValue)) {
        endEdit()
        return
      }
      onSetField('effort', nextValue)
      endEdit()
      return
    }
    const current = field(name)
    // Typing/selecting the effective inherited value is a no-op so we don't write redundant fields.
    if (current && current.source !== 'model' && sameJsonValue(current.value, nextValue)) {
      endEdit()
      return
    }
    if (name === 'upstreamModelId' && typeof nextValue === 'string') {
      const trimmed = nextValue.trim()
      if (!trimmed || trimmed === leaf.modelId) {
        onRemoveField('upstreamModelId')
      } else {
        onSetField('upstreamModelId', trimmed)
      }
      endEdit()
      return
    }
    onSetField(name, nextValue)
    endEdit()
  }

  const applyEdit = () => {
    if (!editing) return
    if (editing === 'contextLimit' || editing === 'maxOutput') {
      const num = Number(numberDraft.trim())
      if (!Number.isSafeInteger(num) || num <= 0) return
      commitField(editing, num)
      return
    }
    if (editing === 'idleCompactMinutes') {
      const num = Number(numberDraft.trim())
      if (!Number.isSafeInteger(num) || num < 0) return
      commitField(editing, num)
      return
    }
    if (
      editing === 'imageInput' ||
      editing === 'audioInput' ||
      editing === 'perMessageEffort' ||
      editing === 'asyncCompact' ||
      editing === 'disallowEmptyResponse'
    ) {
      commitField(editing, boolDraft)
      return
    }
    if (editing === 'compactPrewarm') {
      commitField(editing, textDraft === 'busy' || textDraft === 'always' ? textDraft : 'off')
      return
    }
    if (editing === 'upstreamModelId') {
      commitField(editing, textDraft.trim())
      return
    }
    if (editing === 'historyReasoningField') {
      const val = textDraft.trim()
      if (!val) {
        onRemoveField('historyReasoningField')
        endEdit()
      } else {
        commitField(editing, val)
      }
      return
    }
    if (editing === 'effort') {
      const ordered = EFFORT_LEVELS.filter((lvl) => effortAllowedDraft.includes(lvl))
      if (ordered.length === 0) return
      const def = ordered.includes(effortDefaultDraft as (typeof EFFORT_LEVELS)[number]) ? effortDefaultDraft : ordered[0]
      commitField('effort', { allowed: ordered, default: def })
      return
    }
    if (editing === 'pricing') {
      const inputNum = Number(priceInputDraft.trim())
      const cachedNum = priceCachedDraft.trim() === '' ? inputNum : Number(priceCachedDraft.trim())
      const outputNum = Number(priceOutputDraft.trim())
      if (
        !Number.isFinite(inputNum) ||
        inputNum < 0 ||
        !Number.isFinite(cachedNum) ||
        cachedNum < 0 ||
        !Number.isFinite(outputNum) ||
        outputNum < 0
      ) {
        return
      }
      const existingPrice = field('pricing')?.value as EffectivePricing | null | undefined
      const sameBase =
        existingPrice != null &&
        existingPrice.input === inputNum &&
        existingPrice.cached === cachedNum &&
        existingPrice.output === outputNum
      if (sameBase) {
        // Applying unchanged base rates (including on built-in or model pricing with longContext) is a no-op.
        endEdit()
        return
      }
      const nextPricing: EffectivePricing = {
        // Editing the three base rates preserves explicit cache-write, tool and long-context tariffs.
        ...(field('pricing')?.source === 'model' ? existingPrice : {}),
        input: inputNum,
        cached: cachedNum,
        output: outputNum,
      }
      onSetField('pricing', nextPricing)
      endEdit()
    }
  }

  const matchBanner = () => {
    const m = leaf.match
    const matchedName = m.name || m.id || ''
    if (m.step === 'none') {
      return (
        <div className="space-y-3 border-b border-fw-border px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center rounded-full border border-fw-warning-border bg-fw-warning-surface px-2 py-0.5 font-medium text-fw-warning">
              {t('setup.models.badge.noInfo')}
            </span>
          </div>
          <div className="rounded-lg border border-fw-border bg-fw-surface-sunken/70 p-3 text-xs text-fw-text">
            <p>{t('setup.models.sheet.unknownCallout')}</p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <label htmlFor="model-sheet-known-as" className="font-medium text-fw-text-strong max-sm:w-full">
                {t('setup.models.sheet.useKnown')}
              </label>
              <Select
                id="model-sheet-known-as"
                value={knownAsDraft}
                onChange={setKnownAsDraft}
                className={`${modelInlineFieldClass} flex-1`}
                options={knownOptions}
              />
              <button
                type="button"
                disabled={!knownAsDraft || !canMutate}
                onClick={() => {
                  if (!knownAsDraft || !canMutate) return
                  onSetField('knownAs', knownAsDraft)
                  setKnownAsDraft('')
                }}
                className="h-[30px] rounded-md bg-fw-accent px-3 text-xs font-medium text-fw-accent-text disabled:opacity-50"
              >
                {t('setup.models.sheet.use')}
              </button>
            </div>
          </div>
        </div>
      )
    }

    const matchText =
      m.step === 'exact'
        ? t('setup.models.sheet.matchExact', { name: matchedName })
        : m.step === 'normalized'
          ? t('setup.models.sheet.matchNormalized', { name: matchedName })
          : m.step === 'knownAs'
            ? t('setup.models.sheet.matchKnownAs', { name: matchedName })
            : m.step === 'sameModelAs'
              ? t('setup.models.sheet.matchSameModelAs', { name: matchedName })
              : t('setup.models.sheet.matchFamily', { family: m.name || m.family || '' })

    return (
      <div className="flex flex-wrap items-center gap-2 border-b border-fw-border px-5 py-3 text-xs">
        <span className="inline-flex items-center gap-1 rounded-full border border-fw-special-border bg-fw-special-surface px-2 py-0.5 font-medium text-fw-special">
          <Sparkles className="h-3 w-3" />
          {m.step === 'family' ? t('setup.models.sheet.src.family') : t('setup.models.sheet.src.builtin')}
        </span>
        <span className="text-fw-text-muted">{matchText}</span>
        {m.step === 'knownAs' && canMutate && (
          <button
            type="button"
            onClick={() => onRemoveField('knownAs')}
            className="ml-auto text-xs font-medium text-fw-accent hover:underline"
          >
            {t('setup.models.sheet.clearKnownAs')}
          </button>
        )}
      </div>
    )
  }

  const isFieldSharedLocked = (name: string): boolean =>
    fieldEditability?.[name]?.editable === false

  const canMutateField = (name: string): boolean =>
    canMutate && !isFieldSharedLocked(name)

  const connectionLocked = isFieldSharedLocked('baseUrl') || isFieldSharedLocked('apiKey') || connection?.merged === true

  const renderAction = (name: EditableField, customActionLabel?: string) => {
    const f = field(name)
    const src = name === 'effort' ? effectiveEffortSource : f?.source ?? 'standard'
    const isModelOverride = src === 'model' || (name === 'upstreamModelId' && leaf.upstreamModelId !== leaf.modelId)
    const isInheritedFromFile = src === 'provider' || src === 'defaults' || src === 'app'
    const suggestion = suggestionFor(name)
    const unsupportedOnProtocol = name === 'perMessageEffort' && provider?.providerType === 'openai-completions'

    if (editable && isFieldSharedLocked(name)) {
      return (
        <button
          type="button"
          data-sheet-field-yaml={name}
          onClick={() => {
            onClose()
            onOpenYaml()
          }}
          className="inline-flex items-center gap-1 rounded-md border border-fw-warning-border bg-fw-warning-surface px-2 py-1 text-xs font-medium text-fw-warning hover:opacity-90"
        >
          <Code2 className="h-3 w-3" />
          {t('setup.models.openYaml')}
        </button>
      )
    }

    if (editing === name) {
      return (
        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            disabled={!canMutateField(name)}
            onClick={applyEdit}
            className="rounded-md bg-fw-accent px-2.5 py-1 text-xs font-medium text-fw-accent-text disabled:opacity-50"
          >
            {t('setup.models.sheet.apply')}
          </button>
          <button
            type="button"
            onClick={() => endEdit()}
            className="rounded-md border border-fw-border px-2 py-1 text-xs text-fw-text hover:bg-fw-hover"
          >
            {t('setup.models.sheet.cancel')}
          </button>
        </div>
      )
    }

    if (unsupportedOnProtocol) {
      return isModelOverride ? (
        <button
          type="button"
          data-sheet-reset={name}
          disabled={!canMutateField(name)}
          onClick={() => onRemoveField(name)}
          className="rounded-md border border-fw-border px-2 py-1 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong disabled:opacity-50"
        >
          {t('setup.models.sheet.reset')}
        </button>
      ) : null
    }

    if (suggestion && !isModelOverride) {
      return (
        <button
          type="button"
          data-sheet-turn-on={name}
          disabled={!canMutateField(name)}
          onClick={() => onSetField(name, suggestion.value)}
          className="inline-flex items-center gap-1 rounded-md border border-fw-special-border bg-fw-special-surface px-2.5 py-1 text-xs font-medium text-fw-special hover:opacity-90 disabled:opacity-50"
        >
          <Sparkles className="h-3 w-3" />
          {t('setup.models.sheet.turnOn')}
        </button>
      )
    }

    const setting = settingTitles[name]
    const actionLabel = customActionLabel ?? (isInheritedFromFile ? t('setup.models.sheet.setForModel') : t('setup.models.sheet.change'))
    const accessibleLabel = t('setup.models.sheet.actionSetting', { action: actionLabel, setting })
    return (
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          data-sheet-edit={name}
          aria-label={accessibleLabel}
          disabled={!canMutateField(name)}
          onClick={() => startEdit(name)}
          className="rounded-md border border-fw-border px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50"
        >
          {actionLabel}
        </button>
        {isModelOverride && (
          <button
            type="button"
            data-sheet-reset={name}
            disabled={!canMutateField(name)}
            onClick={() => onRemoveField(name)}
            className="rounded-md border border-fw-border px-2 py-1 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong disabled:opacity-50"
          >
            {t('setup.models.sheet.reset')}
          </button>
        )}
      </div>
    )
  }

  const ctxField = field('contextLimit')
  const outField = field('maxOutput')
  const imageField = field('imageInput')
  const audioField = field('audioInput')
  const perMsgField = field('perMessageEffort')
  const priceField = field('pricing')
  const asyncField = field('asyncCompact')
  const prewarmField = field('compactPrewarm')
  const emptyField = field('disallowEmptyResponse')
  const idleField = field('idleCompactMinutes')
  const historyReasoningField = field('historyReasoningField')

  const effortVal = effectiveEffortVal
  const priceVal = priceField?.value as EffectivePricing | null | undefined
  const showHistoryReasoning =
    provider?.providerType === 'openai-completions' ||
    Boolean(historyReasoningField?.value) ||
    historyReasoningField?.source === 'model'

  const ctxHint = () => {
    const builtin = typeof ctxField?.builtin === 'number' ? ctxField.builtin : null
    if (!builtin || ctxField?.source === 'builtin' || ctxField?.source === 'family') return null
    const hasLongTier = Boolean(priceVal?.longContext)
    return hasLongTier
      ? t('setup.models.sheet.ctxLongHint', { value: formatTokenCount(builtin) })
      : t('setup.models.sheet.ctxBuiltinHint', { value: formatTokenCount(builtin) })
  }

  const sheetGridCols = 'md:grid-cols-[146px_minmax(0,1fr)_116px_150px]'
  const rowClass = `grid grid-cols-[minmax(0,1fr)_auto] ${sheetGridCols} items-center gap-2 border-b border-fw-border px-5 py-3 text-sm last:border-b-0 md:gap-3`
  const fromCellClass = 'flex justify-end max-md:col-start-2 max-md:row-start-1 md:justify-start'
  const actionCellClass = 'flex justify-end max-md:col-start-2 [&_button]:min-h-[30px]'

  return (
    <ModelDialog aria-labelledby="model-sheet-title" data-model-sheet={leaf.key} onClose={covered ? undefined : onClose}>
      <div ref={sheetRootRef} className="flex max-h-[88vh] w-full max-w-[820px] flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl">
        {/* Header */}
        <div className="flex items-center gap-3 border-b border-fw-border px-5 py-4">
          <ModelMarkTile modelId={leaf.upstreamModelId || leaf.modelId} />
          <div className="min-w-0 flex-1">
            <h3 id="model-sheet-title" className="truncate text-base font-semibold text-fw-text-strong">
              {leaf.displayName || leaf.modelId}
            </h3>
            <div className="truncate font-mono text-xs text-fw-text-muted">{leaf.key}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('setup.models.sheet.done')} data-tooltip
            className="rounded-lg p-1.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {!editable && (
            <div data-sheet-shared-readonly className="flex flex-wrap items-center gap-2 border-b border-fw-warning-border bg-fw-warning-surface/60 px-5 py-2.5 text-xs text-fw-warning">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{!editability || editability.reason === 'non-seq' ? t('setup.models.modelsNonSeqHint') : t('setup.models.sheet.sharedReadonly')}</span>
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenYaml()
                }}
                className="rounded-md border border-fw-warning-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text-strong hover:bg-fw-hover"
              >
                {t('setup.models.openYaml')}
              </button>
            </div>
          )}
          {matchBanner()}

          {leaf.warnings.length > 0 && (
            <div className="border-b border-fw-warning-border bg-fw-warning-surface/60 px-5 py-2.5 text-xs text-fw-warning">
              {leaf.warnings.map((w, idx) => (
                <div key={idx} className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Column header */}
          <div className={`hidden md:grid ${sheetGridCols} gap-3 border-b border-fw-border bg-fw-surface-sunken px-5 py-2 text-xs font-medium text-fw-text-muted`}>
            <div>{t('setup.models.sheet.colSetting')}</div>
            <div>{t('setup.models.sheet.colValue')}</div>
            <div>{t('setup.models.sheet.colFrom')}</div>
            <div />
          </div>

          {/* Context window */}
          <div className={rowClass} data-sheet-row="contextLimit">
            <div className="font-medium text-fw-text-strong">{settingTitles.contextLimit}</div>
            <div className="min-w-0">
              {editing === 'contextLimit' ? (
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={numberDraft}
                  onChange={(e) => setNumberDraft(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && applyEdit()}
                  autoFocus
                  className={`${modelInlineFieldClass} w-36 max-w-full font-mono`}
                />
              ) : (
                <>
                  <div className="font-medium text-fw-text-strong">{formatTokenCount(ctxField?.value as number)}</div>
                  {ctxHint() && <div className="mt-0.5 text-xs text-fw-text-muted">{ctxHint()}</div>}
                </>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={ctxField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('contextLimit')}</div>
          </div>

          {/* Max output */}
          <div className={rowClass} data-sheet-row="maxOutput">
            <div className="font-medium text-fw-text-strong">{settingTitles.maxOutput}</div>
            <div className="min-w-0">
              {editing === 'maxOutput' ? (
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={numberDraft}
                  onChange={(e) => setNumberDraft(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && applyEdit()}
                  autoFocus
                  className={`${modelInlineFieldClass} w-36 max-w-full font-mono`}
                />
              ) : (
                <div className="font-medium text-fw-text-strong">{formatTokenCount(outField?.value as number)}</div>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={outField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('maxOutput')}</div>
          </div>

          {/* Reasoning effort */}
          <div className={rowClass} data-sheet-row="effort">
            <div className="font-medium text-fw-text-strong">{settingTitles.effort}</div>
            <div className={editing === 'effort' ? 'min-w-0 max-md:col-span-full' : 'min-w-0'}>
              {editing === 'effort' ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {EFFORT_LEVELS.map((lvl) => {
                      const active = effortAllowedDraft.includes(lvl)
                      return (
                        <button
                          key={lvl}
                          type="button"
                          onClick={() => {
                            const next = active
                              ? effortAllowedDraft.filter((x) => x !== lvl)
                              : [...effortAllowedDraft, lvl]
                            if (next.length > 0) setEffortAllowedDraft(next)
                          }}
                          className={`rounded-md border px-2 py-0.5 text-xs ${
                            active
                              ? 'border-fw-accent-border bg-fw-accent-surface font-medium text-fw-accent'
                              : 'border-fw-border text-fw-text-muted hover:bg-fw-hover'
                          }`}
                        >
                          {effortLabel(lvl)}
                        </button>
                      )
                    })}
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="text-fw-text-muted">{t('setup.models.badge.default')}:</span>
                    <Select
                      aria-label={t('setup.models.badge.default')}
                      value={effortDefaultDraft}
                      onChange={setEffortDefaultDraft}
                      className={modelInlineFieldClass}
                      options={EFFORT_LEVELS.filter((lvl) => effortAllowedDraft.includes(lvl)).map((value) => ({
                        value, label: effortLabel(value),
                      }))}
                    />
                  </div>
                </div>
              ) : (
                <>
                  <div className="text-fw-text-strong">
                    {effortVal?.allowed?.length ? formatList(effortVal.allowed.map((lvl) => effortLabel(lvl))) : '—'}
                  </div>
                  {effortVal?.default && (
                    <div className="mt-0.5 text-xs text-fw-text-muted">
                      {t('setup.models.sheet.effortDefault', { level: effortLabel(effortVal.default) })}
                    </div>
                  )}
                </>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={effectiveEffortSource} /></div>
            <div className={actionCellClass}>{renderAction('effort')}</div>
          </div>

          {/* Image input */}
          <div className={rowClass} data-sheet-row="imageInput">
            <div className="font-medium text-fw-text-strong">{settingTitles.imageInput}</div>
            <div className="min-w-0">
              {editing === 'imageInput' ? (
                <label className="inline-flex items-center gap-2 text-xs text-fw-text-strong">
                  <input type="checkbox" checked={boolDraft} onChange={(e) => setBoolDraft(e.target.checked)} />
                  <span>{boolDraft ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}</span>
                </label>
              ) : (
                <div className="text-fw-text-strong">
                  {imageField?.value ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}
                </div>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={imageField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('imageInput')}</div>
          </div>

          {/* Audio input */}
          <div className={rowClass} data-sheet-row="audioInput">
            <div className="font-medium text-fw-text-strong">{settingTitles.audioInput}</div>
            <div className="min-w-0">
              {editing === 'audioInput' ? (
                <label className="inline-flex items-center gap-2 text-xs text-fw-text-strong">
                  <input type="checkbox" checked={boolDraft} onChange={(e) => setBoolDraft(e.target.checked)} />
                  <span>{boolDraft ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}</span>
                </label>
              ) : (
                <>
                  <div className="text-fw-text-strong">
                    {audioField?.value ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}
                  </div>
                  {suggestionFor('audioInput') && (
                    <div className="mt-0.5 text-xs text-fw-special">
                      {t('setup.models.sheet.audioSuggestion', { provider: leaf.providerKey })}
                    </div>
                  )}
                </>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={audioField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('audioInput')}</div>
          </div>

          {/* Per-message effort */}
          <div className={rowClass} data-sheet-row="perMessageEffort">
            <div className="font-medium text-fw-text-strong">{settingTitles.perMessageEffort}</div>
            <div className="min-w-0">
              {editing === 'perMessageEffort' ? (
                <label className="inline-flex items-center gap-2 text-xs text-fw-text-strong">
                  <input type="checkbox" checked={boolDraft} onChange={(e) => setBoolDraft(e.target.checked)} />
                  <span>{boolDraft ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}</span>
                </label>
              ) : (
                <>
                  <div className="text-fw-text-strong">
                    {perMsgField?.value ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}
                  </div>
                  {suggestionFor('perMessageEffort') ? (
                    <div className="mt-0.5 text-xs text-fw-special">
                      {t('setup.models.sheet.perMessageSuggestion', { provider: leaf.providerKey })}
                    </div>
                  ) : (
                    perMsgField?.value && (
                      <div className="mt-0.5 text-xs text-fw-text-muted">{t('setup.models.sheet.perMessageEffortHint')}</div>
                    )
                  )}
                </>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={perMsgField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('perMessageEffort')}</div>
          </div>

          {/* Pricing */}
          <div className={rowClass} data-sheet-row="pricing">
            <div className="font-medium text-fw-text-strong">{settingTitles.pricing}</div>
            <div className={editing === 'pricing' ? 'min-w-0 max-md:col-span-full' : 'min-w-0'}>
              {editing === 'pricing' ? (
                <div className="grid grid-cols-3 gap-2">
                  <label className="block text-xs text-fw-text-muted">
                    <span>{t('setup.models.sheet.inputRate')}</span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={priceInputDraft}
                      onChange={(e) => setPriceInputDraft(e.target.value)}
                      className={`${modelInlineFieldClass} mt-0.5 w-full font-mono`}
                    />
                  </label>
                  <label className="block text-xs text-fw-text-muted">
                    <span>{t('setup.models.sheet.cachedRate')}</span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={priceCachedDraft}
                      onChange={(e) => setPriceCachedDraft(e.target.value)}
                      className={`${modelInlineFieldClass} mt-0.5 w-full font-mono`}
                    />
                  </label>
                  <label className="block text-xs text-fw-text-muted">
                    <span>{t('setup.models.sheet.outputRate')}</span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={priceOutputDraft}
                      onChange={(e) => setPriceOutputDraft(e.target.value)}
                      className={`${modelInlineFieldClass} mt-0.5 w-full font-mono`}
                    />
                  </label>
                </div>
              ) : priceVal ? (
                <>
                  <div className="text-xs text-fw-text-strong">
                    {t('setup.models.sheet.priceValue', {
                      input: formatMoney(priceVal.input),
                      cached: typeof priceVal.cached === 'number' ? formatMoney(priceVal.cached) : '—',
                      output: formatMoney(priceVal.output),
                    })}
                  </div>
                  {priceVal.longContext && (
                    <div className="mt-0.5 text-xs text-fw-text-muted">
                      {t('setup.models.sheet.priceLong', {
                        above: formatTokenCount('above' in priceVal.longContext ? priceVal.longContext.above : priceVal.longContext.aboveInputTokens),
                        input: formatMoney(priceVal.longContext.input),
                        cached:
                          typeof priceVal.longContext.cached === 'number'
                            ? formatMoney(priceVal.longContext.cached)
                            : '—',
                        output: formatMoney(priceVal.longContext.output),
                      })}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="text-fw-text-muted">{t('setup.models.sheet.notSet')}</div>
                  <div className="mt-0.5 text-xs text-fw-text-muted">{t('setup.models.sheet.noPriceHint')}</div>
                </>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={priceField?.source ?? 'standard'} field="pricing" /></div>
            <div className={actionCellClass}>{renderAction('pricing', priceVal ? undefined : t('setup.models.sheet.setPrice'))}</div>
          </div>

          {/* Upstream model ID */}
          <div className={rowClass} data-sheet-row="upstreamModelId">
            <div className="font-medium text-fw-text-strong">{settingTitles.upstreamModelId}</div>
            <div className={editing === 'upstreamModelId' ? 'min-w-0 max-md:col-span-full' : 'min-w-0'}>
              {editing === 'upstreamModelId' ? (
                <input
                  type="text"
                  value={textDraft}
                  onChange={(e) => setTextDraft(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && applyEdit()}
                  autoFocus
                  className={`${modelInlineFieldClass} w-full font-mono`}
                />
              ) : (
                <div className="break-all font-mono text-xs text-fw-text-strong">{leaf.upstreamModelId}</div>
              )}
            </div>
            <div className={fromCellClass}>
              <SourcePill
                source={leaf.upstreamModelId !== leaf.modelId ? 'model' : 'standard'}
                customLabel={
                  leaf.upstreamModelId !== leaf.modelId
                    ? t('setup.models.sheet.src.model')
                    : t('setup.models.sheet.src.modelId')
                }
              />
            </div>
            <div className={actionCellClass}>{renderAction('upstreamModelId')}</div>
          </div>

          {/* Connection */}
          {leaf.service !== CHATGPT_SERVICE && <ModelConnectionRow
            leaf={leaf}
            provider={provider}
            rawProvider={rawProvider}
            services={services}
            connection={connection}
            canMutate={canMutate && !connectionLocked}
            locked={editable && connectionLocked}
            effectiveCurrent={effectiveCurrent}
            rowClass={rowClass}
            fromCellClass={fromCellClass}
            actionCellClass={actionCellClass}
            keysStay={keysStay}
            createSecret={createSecret}
            onApply={onApplyConnection}
            onReplaceKey={onReplaceKey}
            replaceBlocked={replaceBlocked}
            keyMoved={keyMoved}
            onKeepKey={onKeepKey}
            onOpenYaml={() => {
              onClose()
              onOpenYaml()
            }}
          />}

          {/* History reasoning field (Chat Completions) */}
          {showHistoryReasoning && (
            <div className={rowClass} data-sheet-row="historyReasoningField">
              <div className="font-medium text-fw-text-strong">{settingTitles.historyReasoningField}</div>
              <div className={editing === 'historyReasoningField' ? 'min-w-0 max-md:col-span-full' : 'min-w-0'}>
                {editing === 'historyReasoningField' ? (
                  <Select
                    aria-label={settingTitles.historyReasoningField}
                    value={textDraft}
                    onChange={setTextDraft}
                    className={`${modelInlineFieldClass} w-full`}
                    options={[
                      { value: '', label: t('setup.models.sheet.off') },
                      { value: 'reasoning_content', label: 'reasoning_content' },
                      { value: 'reasoning', label: 'reasoning' },
                    ]}
                  />
                ) : (
                  <div className="break-all font-mono text-xs text-fw-text-strong">
                    {typeof historyReasoningField?.value === 'string' && historyReasoningField.value
                      ? historyReasoningField.value
                      : t('setup.models.sheet.off')}
                  </div>
                )}
              </div>
              <div className={fromCellClass}><SourcePill source={historyReasoningField?.source ?? 'standard'} /></div>
              <div className={actionCellClass}>{renderAction('historyReasoningField')}</div>
            </div>
          )}

          {/* Background compaction */}
          <div className={rowClass} data-sheet-row="asyncCompact">
            <div className="font-medium text-fw-text-strong">{settingTitles.asyncCompact}</div>
            <div className="min-w-0">
              {editing === 'asyncCompact' ? (
                <label className="inline-flex items-center gap-2 text-xs text-fw-text-strong">
                  <input type="checkbox" checked={boolDraft} onChange={(e) => setBoolDraft(e.target.checked)} />
                  <span>{boolDraft ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}</span>
                </label>
              ) : (
                <div className="text-fw-text-strong">
                  {asyncField?.value ? t('setup.models.sheet.on') : t('setup.models.sheet.off')}
                </div>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={asyncField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('asyncCompact')}</div>
          </div>

          {/* Compaction prewarm */}
          <div className={rowClass} data-sheet-row="compactPrewarm">
            <div className="font-medium text-fw-text-strong">{settingTitles.compactPrewarm}</div>
            <div className="min-w-0">
              {editing === 'compactPrewarm' ? (
                <Select
                  aria-label={settingTitles.compactPrewarm}
                  value={textDraft === 'busy' || textDraft === 'always' ? textDraft : 'off'}
                  onChange={setTextDraft}
                  className={`${modelInlineFieldClass} max-w-full`}
                  options={[
                    { value: 'off', label: t('setup.models.sheet.off') },
                    { value: 'busy', label: t('setup.models.sheet.prewarmBusy') },
                    { value: 'always', label: t('setup.models.sheet.prewarmAlways') },
                  ]}
                />
              ) : (
                <div className="text-fw-text-strong">
                  {prewarmField?.value === 'busy'
                    ? t('setup.models.sheet.prewarmBusy')
                    : prewarmField?.value === 'always'
                      ? t('setup.models.sheet.prewarmAlways')
                      : t('setup.models.sheet.off')}
                </div>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={prewarmField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('compactPrewarm')}</div>
          </div>

          {/* Empty responses */}
          <div className={rowClass} data-sheet-row="disallowEmptyResponse">
            <div className="font-medium text-fw-text-strong">{settingTitles.disallowEmptyResponse}</div>
            <div className="min-w-0">
              {editing === 'disallowEmptyResponse' ? (
                <Select
                  aria-label={settingTitles.disallowEmptyResponse}
                  value={boolDraft ? 'retry' : 'accept'}
                  onChange={(value) => setBoolDraft(value === 'retry')}
                  className={`${modelInlineFieldClass} max-w-full`}
                  options={[
                    { value: 'accept', label: t('setup.models.sheet.emptyAccept') },
                    { value: 'retry', label: t('setup.models.sheet.emptyRetry') },
                  ]}
                />
              ) : (
                <div className="text-fw-text-strong">
                  {emptyField?.value ? t('setup.models.sheet.emptyRetry') : t('setup.models.sheet.emptyAccept')}
                </div>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={emptyField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('disallowEmptyResponse')}</div>
          </div>

          {/* Idle compaction */}
          <div className={rowClass} data-sheet-row="idleCompactMinutes">
            <div className="font-medium text-fw-text-strong">{settingTitles.idleCompactMinutes}</div>
            <div className={editing === 'idleCompactMinutes' ? 'min-w-0 max-md:col-span-full' : 'min-w-0'}>
              {editing === 'idleCompactMinutes' ? (
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={0}
                    step={5}
                    value={numberDraft}
                    onChange={(e) => setNumberDraft(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && applyEdit()}
                    autoFocus
                    className={`${modelInlineFieldClass} w-24 font-mono`}
                  />
                  <span className="text-xs text-fw-text-muted">{t('setup.models.sheet.minutes')}</span>
                </div>
              ) : (
                <div className="text-fw-text-strong">
                  {typeof idleField?.value === 'number' && idleField.value > 0
                    ? t('setup.models.sheet.idleAfter', { count: idleField.value })
                    : t('setup.models.sheet.idleOff')}
                </div>
              )}
            </div>
            <div className={fromCellClass}><SourcePill source={idleField?.source ?? 'standard'} /></div>
            <div className={actionCellClass}>{renderAction('idleCompactMinutes')}</div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-fw-border bg-fw-surface-sunken/50 px-5 py-3">
          {asOf && (
            <span className="mr-auto text-xs text-fw-text-muted">
              {t('setup.models.sheet.asOf', { date: asOf })}
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              onClose()
              onOpenYaml()
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-3 py-1.5 text-xs font-medium text-fw-text hover:bg-fw-hover"
          >
            <Code2 className="h-3.5 w-3.5" />
            {t('setup.models.openYaml')}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="h-[30px] rounded-lg bg-fw-accent px-3.5 text-xs font-medium text-fw-accent-text"
          >
            {t('setup.models.sheet.done')}
          </button>
        </div>
      </div>
    </ModelDialog>
  )
}
