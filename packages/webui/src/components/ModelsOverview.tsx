import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Code2,
  KeyRound,
  Loader2,
  Plus,
  Settings2,
  Trash2,
  Wand2,
  X,
} from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  extractHostDisplay,
  formatPricingCompact,
  formatTokenCount,
  maskApiKey,
  type EffectiveEffort,
  type EffectiveModelLeaf,
  type EffectivePreview,
  type EffectivePricing,
  type EffectiveProvider,
  type KnownServiceRow,
  type ModelsYamlOutline,
  type PricingNote,
  type RedundantSetting,
} from '../setupModels'
import { ServiceAvatar, useModelFormatters } from './modelUiHelpers'

type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'ok'; detail?: string }
  | { kind: 'error'; message: string }

interface ModelsOverviewProps {
  outline: ModelsYamlOutline
  effective: EffectivePreview | null
  effectiveCurrent: boolean
  effectiveLoading: boolean
  effectiveError: string | null
  cleanupBusy?: boolean
  cleanupError?: string | null
  services: readonly KnownServiceRow[]
  onOpenYaml: () => void
  onOpenAddProvider: () => void
  onOpenAddModels: (providerKey: string) => void
  onOpenProviderSettings: (providerKey: string) => void
  onSelectModel: (leafKey: string) => void
  onRemoveModel: (providerKey: string, modelId: string) => void
  onChangeDefaultModel: (modelKey: string) => void
  onChangeAdvisorModel: (modelKey: string | null) => void
  onSetAlias: (aliasKey: string, targetKey: string) => void
  onRemoveAlias: (aliasKey: string) => void
  onApplyCleanup: (items: readonly RedundantSetting[]) => Promise<boolean>
  onRemovePricingNote: (note: PricingNote) => void
}

const VALID_ALIAS_NAME = /^[A-Za-z0-9._-]+$/

export default function ModelsOverview({
  outline,
  effective,
  effectiveCurrent,
  effectiveLoading,
  effectiveError,
  cleanupBusy = false,
  cleanupError = null,
  services,
  onOpenYaml,
  onOpenAddProvider,
  onOpenAddModels,
  onOpenProviderSettings,
  onSelectModel,
  onRemoveModel,
  onChangeDefaultModel,
  onChangeAdvisorModel,
  onSetAlias,
  onRemoveAlias,
  onApplyCleanup,
  onRemovePricingNote,
}: ModelsOverviewProps) {
  const { t } = useI18n()
  const { protocolLabel, formatEffortRange, formatInputModalities, sourceLabel } = useModelFormatters()

  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({})
  const [connStatus, setConnStatus] = useState<Record<string, ConnectionState>>({})
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [selectedRedundant, setSelectedRedundant] = useState<Record<string, boolean>>({})
  const [addingAlias, setAddingAlias] = useState(false)
  const [newAliasName, setNewAliasName] = useState('')
  const [newAliasTarget, setNewAliasTarget] = useState('')
  const [aliasError, setAliasError] = useState<string | null>(null)

  const servicesById = useMemo(() => new Map(services.map((s) => [s.id, s])), [services])

  const leavesByProvider = useMemo(() => {
    const map = new Map<string, EffectiveModelLeaf[]>()
    for (const leaf of effective?.models ?? []) {
      const list = map.get(leaf.providerKey) ?? []
      list.push(leaf)
      map.set(leaf.providerKey, list)
    }
    return map
  }, [effective])

  // Concrete model groups (allowed as targets for aliases, advisor and default).
  const concretePickerGroups = useMemo(() => {
    const groups: Array<{ label: string; options: Array<{ value: string; label: string }> }> = []
    if (!outline.ok) return groups

    for (const pKey of outline.providerOrder) {
      const leaves = leavesByProvider.get(pKey) ?? []
      if (leaves.length > 0) {
        groups.push({
          label: pKey,
          options: leaves.map((leaf) => ({
            value: leaf.key,
            label: leaf.displayName && leaf.displayName !== leaf.modelId
              ? `${leaf.displayName} (${leaf.modelId})`
              : leaf.modelId,
          })),
        })
      } else {
        const raw = outline.providers[pKey]
        if (raw && raw.modelIds.length > 0) {
          groups.push({
            label: pKey,
            options: raw.modelIds.map((id) => ({ value: `${pKey}/${id}`, label: id })),
          })
        }
      }
    }
    return groups
  }, [leavesByProvider, outline])

  // Default model picker includes concrete models, existing aliases and virtual routes.
  const defaultPickerGroups = useMemo(() => {
    const groups = [...concretePickerGroups]
    if (!outline.ok) return groups

    const aliasOptions: Array<{ value: string; label: string }> = []
    if (outline.advisorTarget) {
      aliasOptions.push({ value: 'advisor', label: `advisor → ${outline.advisorTarget}` })
    }
    for (const alias of outline.aliases) {
      aliasOptions.push({ value: alias.key, label: `${alias.key} → ${alias.target}` })
    }
    if (aliasOptions.length > 0) {
      groups.push({ label: t('setup.models.aliases'), options: aliasOptions })
    }

    const virtualRoutes = outline.otherEntries.filter((e) => e.kind === 'virtual')
    if (virtualRoutes.length > 0) {
      groups.push({
        label: t('setup.models.failoverRoute'),
        options: virtualRoutes.map((v) => ({
          value: v.key,
          label: `${v.key} (${v.virtualType === 'session-hash' ? t('setup.models.sessionHashRoute') : t('setup.models.failoverRoute')})`,
        })),
      })
    }
    return groups
  }, [concretePickerGroups, outline, t])

  const firstOptionValue = concretePickerGroups[0]?.options[0]?.value ?? ''

  if (!outline.ok) {
    return (
      <div
        data-models-overview-error
        className="mt-4 max-w-2xl rounded-xl border border-fw-danger-border bg-fw-danger-surface p-4 text-sm text-fw-danger"
      >
        <div className="font-semibold">{t('setup.models.parseErrorTitle')}</div>
        <p className="mt-1 text-xs opacity-90">{outline.error}</p>
        <p className="mt-2 text-xs text-fw-text">{t('setup.models.parseErrorHint')}</p>
        <button
          type="button"
          onClick={onOpenYaml}
          className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-fw-accent px-3 py-1.5 text-xs font-medium text-fw-accent-text"
        >
          <Code2 className="h-3.5 w-3.5" />
          {t('setup.models.openYaml')}
        </button>
      </div>
    )
  }

  const providerKeys = outline.providerOrder
  const isExpanded = (pKey: string, index: number) => {
    if (pKey in expandedProviders) return expandedProviders[pKey]
    // Expand the first provider by default when there are 1–2 providers so models are immediately visible.
    return providerKeys.length <= 2 && index === 0
  }

  const toggleExpanded = (pKey: string, current: boolean) => {
    setExpandedProviders((prev) => ({ ...prev, [pKey]: !current }))
  }

  const runTestConnection = async (pKey: string) => {
    const raw = outline.providers[pKey]
    const eff = effective?.providers[pKey]
    // Require a fresh /effective preview so Test never mixes an older resolved endpoint with newer raw YAML.
    if (!raw || !effectiveCurrent || !eff || eff.kind !== 'concrete') return
    setConnStatus((prev) => ({ ...prev, [pKey]: { kind: 'checking' } }))
    try {
      const svcId = eff.serviceDeclared
      const svc = svcId ? servicesById.get(svcId) : eff.service ? servicesById.get(eff.service) : null
      const resolvedType = eff.providerType
      const canList = svc ? svc.listModels : true

      if (canList) {
        const body: Record<string, unknown> = { providerKey: pKey }
        if (svcId) {
          body.service = svcId
          if (resolvedType) body.providerType = resolvedType
        } else {
          body.providerType = resolvedType || 'openai-responses'
          if (eff.baseUrl) body.baseUrl = eff.baseUrl
        }
        if (raw.apiKey) body.apiKey = raw.apiKey
        if (raw.extraHeaders && Object.keys(raw.extraHeaders).length > 0) {
          body.extraHeaders = raw.extraHeaders
        }
        const res = await fetch(`${API_BASE_PATH}/setup/models/list`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data.error || `Connection failed (${res.status})`)
        const count = Array.isArray(data.models) ? data.models.length : 0
        setConnStatus((prev) => ({
          ...prev,
          [pKey]: { kind: 'ok', detail: t('setup.models.add.connectedListed', { count }) },
        }))
      } else {
        const firstModel = raw.modelIds[0]
        if (!firstModel) throw new Error(t('setup.models.noModelsInProvider'))
        const body: Record<string, unknown> = {
          providerKey: pKey,
          model: firstModel,
        }
        if (svcId) {
          body.service = svcId
          if (resolvedType) body.providerType = resolvedType
        } else {
          body.providerType = resolvedType || 'openai-responses'
          if (eff.baseUrl) body.baseUrl = eff.baseUrl
        }
        if (raw.apiKey) body.apiKey = raw.apiKey
        if (raw.extraHeaders && Object.keys(raw.extraHeaders).length > 0) {
          body.extraHeaders = raw.extraHeaders
        }
        const res = await fetch(`${API_BASE_PATH}/setup/models/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || data.success === false) {
          throw new Error(data.error || `Connection failed (${res.status})`)
        }
        setConnStatus((prev) => ({
          ...prev,
          [pKey]: { kind: 'ok', detail: t('setup.models.testSucceeded') },
        }))
      }
    } catch (err) {
      setConnStatus((prev) => ({
        ...prev,
        [pKey]: { kind: 'error', message: err instanceof Error ? err.message : String(err) },
      }))
    }
  }

  const redundantId = (item: RedundantSetting) =>
    `${item.scope}:${item.providerKey}:${item.modelId ?? ''}:${item.field}`

  const isFieldEditableFor = (scope: 'provider' | 'model', providerKey: string, field: string, modelId?: string): boolean => {
    const baseField = field.includes('.') ? field.slice(0, field.indexOf('.')) : field
    if (scope === 'provider') {
      const p = outline.providers[providerKey]
      if (!p || !p.providerEditability.editable) return false
      return p.fieldEditability[baseField]?.editable !== false
    }
    if (!modelId) return false
    const leafKey = `${providerKey}/${modelId}`
    if (outline.modelEditability[leafKey]?.editable === false) return false
    return outline.modelFieldEditability[leafKey]?.[baseField]?.editable !== false
  }

  const isRedundantEditable = (item: RedundantSetting): boolean =>
    isFieldEditableFor(item.scope, item.providerKey, item.field, item.modelId)

  const openCleanupDialog = () => {
    if (!effectiveCurrent) return
    const initial: Record<string, boolean> = {}
    for (const item of effective?.redundant ?? []) {
      initial[redundantId(item)] = isRedundantEditable(item)
    }
    setSelectedRedundant(initial)
    setCleanupOpen(true)
  }

  const selectedCleanupItems = (effective?.redundant ?? []).filter(
    (item) => isRedundantEditable(item) && selectedRedundant[redundantId(item)] !== false
  )

  const handleAddAliasSubmit = () => {
    const name = newAliasName.trim()
    if (!name || !VALID_ALIAS_NAME.test(name)) {
      setAliasError(t('setup.models.aliasInvalid'))
      return
    }
    const usedNames = new Set([...outline.allEntryKeys, 'advisor'])
    if (usedNames.has(name)) {
      setAliasError(t('setup.models.aliasDuplicate'))
      return
    }
    const target = newAliasTarget || firstOptionValue
    if (!target) return
    onSetAlias(name, target)
    setNewAliasName('')
    setNewAliasTarget('')
    setAliasError(null)
    setAddingAlias(false)
  }

  const cellClass = (source: string | undefined) => {
    if (source === 'model' || source === 'provider' || source === 'defaults' || source === 'app') {
      return 'font-medium text-fw-text-strong'
    }
    if (source === 'standard') {
      return 'italic text-fw-text-muted'
    }
    return 'text-fw-text'
  }

  const isFileSet = (source: string | undefined) =>
    source === 'model' || source === 'provider' || source === 'defaults' || source === 'app'

  const renderCellValue = (text: string, source: string | undefined) => (
    <span className={`inline-flex items-center gap-1.5 ${cellClass(source)}`}>
      {isFileSet(source) && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-fw-accent" />}
      <span>{text}</span>
    </span>
  )

  const redundantCount = effective?.redundant.length ?? 0
  const pricingNotesCount = effective?.pricingNotes?.length ?? 0
  const defaultsShadowingCount = effective?.defaultsShadowing.length ?? 0
  const showReviewBanner = effectiveCurrent && (redundantCount > 0 || pricingNotesCount > 0 || defaultsShadowingCount > 0)

  return (
    <div data-models-overview className="mt-4 space-y-4">
      {/* Effective preview error banner (e.g. validation error while editing) */}
      {effectiveError && (
        <div
          role="alert"
          data-effective-error
          className="flex flex-wrap items-center gap-2 rounded-xl border border-fw-warning-border bg-fw-warning-surface px-4 py-3 text-xs text-fw-warning"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{effectiveError}</span>
          <button
            type="button"
            onClick={onOpenYaml}
            className="rounded-md border border-fw-warning-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text-strong hover:bg-fw-hover"
          >
            {t('setup.models.openYaml')}
          </button>
        </div>
      )}

      {/* Cleanup / built-in notes banner (shown only when preview matches current YAML) */}
      {showReviewBanner && (
        <div
          data-cleanup-banner
          className="flex flex-wrap items-center gap-3 rounded-xl border border-fw-accent-border bg-fw-accent-surface/60 px-4 py-3 text-sm text-fw-text-strong"
        >
          <Wand2 className="h-4 w-4 shrink-0 text-fw-accent" />
          <span className="min-w-0 flex-1">
            {redundantCount > 0
              ? t('setup.models.cleanupBanner', { count: redundantCount })
              : t('setup.models.cleanupNotesBanner')}
          </span>
          <button
            type="button"
            data-cleanup-review
            disabled={!effectiveCurrent}
            onClick={openCleanupDialog}
            className="rounded-lg border border-fw-border bg-fw-surface px-3 py-1.5 text-xs font-medium text-fw-text-strong hover:bg-fw-hover disabled:opacity-50"
          >
            {t('setup.models.cleanupReview')}
          </button>
        </div>
      )}

      {/* Providers card */}
      <div className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface">
        <div className="flex items-center justify-between gap-3 border-b border-fw-border px-4 py-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-fw-text-strong">{t('setup.models.providers')}</h3>
            {effectiveLoading && (
              <span className="inline-flex items-center gap-1 text-xs text-fw-text-muted">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t('setup.models.loadingEffective')}
              </span>
            )}
          </div>
          {outline.providersEditability.editable ? (
            <button
              type="button"
              data-add-provider-btn
              onClick={onOpenAddProvider}
              className="inline-flex items-center gap-1.5 rounded-lg border border-fw-border bg-fw-surface px-3 py-1.5 text-xs font-medium text-fw-text-strong hover:bg-fw-hover"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('setup.models.addProvider')}
            </button>
          ) : (
            <button
              type="button"
              data-providers-shared-yaml
              onClick={onOpenYaml}
              className="inline-flex items-center gap-1.5 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-1.5 text-xs font-medium text-fw-warning hover:bg-fw-hover"
            >
              <Code2 className="h-3.5 w-3.5" />
              {t('setup.models.openYaml')}
            </button>
          )}
        </div>

        {providerKeys.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-fw-text-muted">
            <p>{t('setup.models.noProviders')}</p>
            {outline.providersEditability.editable ? (
              <button
                type="button"
                onClick={onOpenAddProvider}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-fw-accent px-3.5 py-2 text-xs font-medium text-fw-accent-text"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('setup.models.addProvider')}
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenYaml}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-3.5 py-2 text-xs font-medium text-fw-text-strong hover:bg-fw-hover"
              >
                <Code2 className="h-3.5 w-3.5" />
                {t('setup.models.openYaml')}
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-fw-border">
            {providerKeys.map((pKey, idx) => {
              const raw = outline.providers[pKey]
              const effProvider: EffectiveProvider | undefined = effective?.providers[pKey]
              const concrete = effProvider?.kind === 'concrete' ? effProvider : null
              const svcId = concrete?.service || raw.service || null
              const svc = svcId ? servicesById.get(svcId) : null
              const displayTitle =
                svc && pKey.toLowerCase() === svc.id.toLowerCase() ? svc.name : pKey
              const hostDisplay = extractHostDisplay(concrete?.baseUrl || raw.baseUrl || svc?.baseUrl)
              const proto = protocolLabel(concrete?.providerType || raw.providerType || svc?.providerType)
              const leaves = leavesByProvider.get(pKey) ?? []
              const modelCount = leaves.length || raw.modelIds.length
              const expanded = isExpanded(pKey, idx)
              const maskedKey = maskApiKey(raw.apiKey)
              const status = connStatus[pKey] ?? { kind: 'idle' }
              const missingSecrets = concrete?.missingSecrets ?? []

              const metaParts: string[] = []
              if (svc && svc.group === 'local') metaParts.push(t('setup.models.thisComputer'))
              else if (!svc) metaParts.push(t('setup.models.otherService'))
              if (hostDisplay) metaParts.push(hostDisplay)
              if (proto) metaParts.push(proto)
              metaParts.push(t('setup.models.modelsCount', { count: modelCount }))

              return (
                <div key={pKey} data-provider-row={pKey}>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => toggleExpanded(pKey, expanded)}
                    className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left transition hover:bg-fw-hover/60"
                  >
                    <ServiceAvatar serviceId={svcId} label={displayTitle} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-fw-text-strong">{displayTitle}</span>
                        {svc && displayTitle !== svc.name && (
                          <span className="rounded-full border border-fw-border bg-fw-surface-sunken px-2 py-0.5 text-[11px] text-fw-text-muted">
                            {svc.name}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-xs text-fw-text-muted">{metaParts.join(' · ')}</div>
                    </div>

                    {/* Key chip */}
                    {missingSecrets.length > 0 ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-fw-danger-border bg-fw-danger-surface px-2.5 py-0.5 text-xs text-fw-danger">
                        <AlertTriangle className="h-3 w-3" />
                        {t('setup.models.missingSecret', { names: missingSecrets.join(', ') })}
                      </span>
                    ) : maskedKey.kind === 'secret' ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-fw-border bg-fw-surface-sunken px-2.5 py-0.5 text-xs text-fw-text">
                        <KeyRound className="h-3 w-3 text-fw-text-muted" />
                        {t('setup.models.secretKey', { name: maskedKey.text })}
                      </span>
                    ) : maskedKey.kind === 'placeholder' ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-fw-warning-border bg-fw-warning-surface px-2.5 py-0.5 text-xs text-fw-warning">
                        <KeyRound className="h-3 w-3" />
                        {t('setup.models.placeholderKey')}
                      </span>
                    ) : maskedKey.kind === 'key' ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-fw-border bg-fw-surface-sunken px-2.5 py-0.5 font-mono text-xs text-fw-text">
                        <KeyRound className="h-3 w-3 text-fw-text-muted" />
                        {maskedKey.text}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full border border-fw-border bg-fw-surface-sunken px-2.5 py-0.5 text-xs text-fw-text-muted">
                        <KeyRound className="h-3 w-3" />
                        {t('setup.models.noKey')}
                      </span>
                    )}

                    {/* Connection status */}
                    <span className="inline-flex min-w-24 items-center justify-end gap-1.5 text-xs text-fw-text-muted">
                      {status.kind === 'checking' && (
                        <>
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>{t('setup.models.statusChecking')}</span>
                        </>
                      )}
                      {status.kind === 'ok' && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-success" />
                          <span className="text-fw-success">{t('setup.models.statusConnected')}</span>
                        </>
                      )}
                      {status.kind === 'error' && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-danger" />
                          <span className="text-fw-danger">{t('setup.models.statusError')}</span>
                        </>
                      )}
                      {status.kind === 'idle' && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-border-strong" />
                          <span>{t('setup.models.statusNotChecked')}</span>
                        </>
                      )}
                    </span>

                    <span className="text-fw-text-muted">
                      {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                    </span>
                  </button>

                  {expanded && (
                    <div className="border-t border-fw-border bg-fw-surface-sunken/35 px-4 pb-3 pt-2">
                      {status.kind === 'error' && (
                        <div className="mb-2 rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">
                          {status.message}
                        </div>
                      )}
                      {status.kind === 'ok' && status.detail && (
                        <div className="mb-2 rounded-lg border border-fw-success-border bg-fw-success-surface px-3 py-1.5 text-xs text-fw-success">
                          {status.detail}
                        </div>
                      )}

                      {leaves.length === 0 ? (
                        <div className="rounded-lg border border-fw-border bg-fw-surface px-4 py-4 text-xs text-fw-text-muted">
                          {t('setup.models.noModelsInProvider')}
                        </div>
                      ) : (
                        <div className="overflow-x-auto rounded-lg border border-fw-border bg-fw-surface">
                          <table className="w-full border-collapse text-left text-xs">
                            <thead>
                              <tr className="border-b border-fw-border bg-fw-surface-sunken/70 text-fw-text-muted">
                                <th className="px-3 py-2 font-medium">{t('setup.models.col.model')}</th>
                                <th className="px-3 py-2 font-medium">{t('setup.models.col.context')}</th>
                                <th className="px-3 py-2 font-medium">{t('setup.models.col.output')}</th>
                                <th className="px-3 py-2 font-medium">{t('setup.models.col.effort')}</th>
                                <th className="px-3 py-2 font-medium">{t('setup.models.col.input')}</th>
                                <th className="px-3 py-2 font-medium">{t('setup.models.col.price')}</th>
                                <th className="w-8 px-2 py-2" />
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-fw-border">
                              {leaves.map((leaf) => {
                                const ctx = leaf.fields.contextLimit
                                const out = leaf.fields.maxOutput
                                const effAllowed = leaf.fields['effort.allowed']
                                const effDefault = leaf.fields['effort.default']
                                const effLegacy = leaf.fields.effort
                                const effortAllowedList = Array.isArray(effAllowed?.value)
                                  ? (effAllowed.value as string[])
                                  : (effLegacy?.value as EffectiveEffort | undefined)?.allowed
                                const effortSource = isFileSet(effAllowed?.source)
                                  ? effAllowed?.source
                                  : isFileSet(effDefault?.source)
                                    ? effDefault?.source
                                    : effAllowed?.source ?? effLegacy?.source
                                const img = leaf.fields.imageInput
                                const aud = leaf.fields.audioInput
                                const price = leaf.fields.pricing
                                const priceVal = price?.value as EffectivePricing | null | undefined
                                const isDefault = leaf.key === effective?.defaultKey
                                const inputSource = isFileSet(img?.source)
                                  ? img?.source
                                  : isFileSet(aud?.source)
                                    ? aud?.source
                                    : img?.source ?? 'standard'
                                const hasCustomAliasId = leaf.upstreamModelId && leaf.upstreamModelId !== leaf.modelId
                                const primaryLabel = hasCustomAliasId ? leaf.modelId : leaf.displayName || leaf.modelId
                                const showAsMatch =
                                  leaf.match.step !== 'none' &&
                                  (hasCustomAliasId || (leaf.match.step !== 'exact' && leaf.match.name && leaf.match.name !== primaryLabel)) &&
                                  Boolean(leaf.match.name)

                                return (
                                  <tr
                                    key={leaf.key}
                                    data-model-row={leaf.key}
                                    onClick={() => onSelectModel(leaf.key)}
                                    className="cursor-pointer transition hover:bg-fw-hover/70"
                                  >
                                    <td className="px-3 py-2.5">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-medium text-fw-text-strong">
                                          {primaryLabel}
                                        </span>
                                        {isDefault && (
                                          <span className="rounded-full border border-fw-accent-border bg-fw-accent-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-accent">
                                            {t('setup.models.badge.default')}
                                          </span>
                                        )}
                                        {leaf.match.step === 'none' && (
                                          <span className="rounded-full border border-fw-warning-border bg-fw-warning-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-warning">
                                            {t('setup.models.badge.noInfo')}
                                          </span>
                                        )}
                                        {leaf.match.step === 'family' && leaf.match.name && (
                                          <span className="rounded-full border border-fw-special-border bg-fw-special-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-special">
                                            {t('setup.models.badge.family', { family: leaf.match.name })}
                                          </span>
                                        )}
                                      </div>
                                      <div className="mt-0.5 text-[11px] text-fw-text-muted">
                                        <span className="font-mono">{leaf.upstreamModelId}</span>
                                        {showAsMatch && (
                                          <span> · {t('setup.models.asModel', { name: leaf.match.name! })}</span>
                                        )}
                                      </div>
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2.5">
                                      {renderCellValue(formatTokenCount(ctx?.value as number), ctx?.source)}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2.5">
                                      {renderCellValue(formatTokenCount(out?.value as number), out?.source)}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2.5">
                                      {renderCellValue(formatEffortRange(effortAllowedList), effortSource)}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2.5">
                                      {renderCellValue(
                                        formatInputModalities(Boolean(img?.value), Boolean(aud?.value)),
                                        inputSource
                                      )}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2.5">
                                      {renderCellValue(formatPricingCompact(priceVal), price?.source)}
                                    </td>
                                    <td className="px-2 py-2.5 text-right">
                                      {leaves.length > 1 && effectiveCurrent && outline.modelRemovable[leaf.key] !== false && (
                                        <button
                                          type="button"
                                          aria-label={t('setup.models.removeModel')}
                                          title={t('setup.models.removeModel')}
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            onRemoveModel(pKey, leaf.modelId)
                                          }}
                                          className="rounded p-1 text-fw-text-muted hover:bg-fw-danger-surface hover:text-fw-danger"
                                        >
                                          <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                )
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {/* Legend */}
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-fw-text-muted">
                        <span className="inline-flex items-center gap-1.5 font-medium text-fw-text-strong">
                          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-fw-accent" />
                          {t('setup.models.legendSet')}
                        </span>
                        <span>{t('setup.models.legendRest')}</span>
                      </div>

                      {/* Provider action bar */}
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        {raw.modelsEditability.editable ? (
                          <button
                            type="button"
                            data-provider-add-models={pKey}
                            disabled={!effectiveCurrent || !concrete}
                            onClick={() => onOpenAddModels(pKey)}
                            className="inline-flex items-center gap-1 rounded-lg border border-fw-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            {t('setup.models.addModels')}
                          </button>
                        ) : (
                          <span data-provider-models-readonly={pKey} className="text-xs text-fw-text-muted">
                            {t('setup.models.modelsNonSeqHint')}
                          </span>
                        )}
                        <button
                          type="button"
                          data-provider-test={pKey}
                          disabled={status.kind === 'checking' || !effectiveCurrent || !concrete}
                          onClick={() => void runTestConnection(pKey)}
                          className="rounded-lg border border-fw-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50"
                        >
                          {status.kind === 'checking'
                            ? t('setup.models.testingConnection')
                            : t('setup.models.testConnection')}
                        </button>
                        <button
                          type="button"
                          data-provider-settings={pKey}
                          onClick={() => onOpenProviderSettings(pKey)}
                          className="inline-flex items-center gap-1 rounded-lg border border-fw-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover"
                        >
                          <Settings2 className="h-3.5 w-3.5" />
                          {t('setup.models.providerSettings')}
                        </button>
                        <div className="flex-1" />
                        <button
                          type="button"
                          onClick={onOpenYaml}
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
                        >
                          <Code2 className="h-3.5 w-3.5" />
                          {t('setup.models.openYaml')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Default model, Advisor & Aliases */}
      {providerKeys.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface">
          <div className="border-b border-fw-border px-4 py-3">
            <h3 className="text-sm font-semibold text-fw-text-strong">{t('setup.models.keysTitle')}</h3>
          </div>
          <div className="space-y-4 p-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="text-xs font-medium text-fw-text-strong">{t('setup.models.defaultModel')}</span>
                <select
                  data-overview-default-model
                  disabled={!outline.defaultEditability.editable}
                  value={outline.defaultModel}
                  onChange={(e) => onChangeDefaultModel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-input px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border disabled:opacity-60"
                >
                  {outline.defaultModel &&
                    !defaultPickerGroups.some((g) => g.options.some((o) => o.value === outline.defaultModel)) && (
                      <option value={outline.defaultModel}>{outline.defaultModel}</option>
                    )}
                  {defaultPickerGroups.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.options.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <span className="mt-1 block text-xs text-fw-text-muted">{t('setup.models.defaultHint')}</span>
              </label>

              <label className="block">
                <span className="text-xs font-medium text-fw-text-strong">{t('setup.models.advisor')}</span>
                <select
                  data-overview-advisor-model
                  disabled={outline.advisorConflict || !outline.advisorEditability.editable}
                  value={outline.advisorTarget}
                  onChange={(e) => onChangeAdvisorModel(e.target.value || null)}
                  className="mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-input px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border disabled:opacity-60"
                >
                  <option value="">{t('setup.models.advisorUnset')}</option>
                  {outline.advisorTarget &&
                    !concretePickerGroups.some((g) => g.options.some((o) => o.value === outline.advisorTarget)) && (
                      <option value={outline.advisorTarget}>{outline.advisorTarget}</option>
                    )}
                  {concretePickerGroups.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.options.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <span className={`mt-1 block text-xs ${outline.advisorConflict ? 'text-fw-warning' : 'text-fw-text-muted'}`}>
                  {outline.advisorConflict ? t('setup.models.advisorConflict') : t('setup.models.advisorHint')}
                </span>
              </label>
            </div>

            {/* Aliases */}
            <div className="border-t border-fw-border pt-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium text-fw-text-strong">{t('setup.models.aliases')}</div>
                  <div className="text-xs text-fw-text-muted">{t('setup.models.aliasesHint')}</div>
                </div>
                {!addingAlias && outline.providersEditability.editable && (
                  <button
                    type="button"
                    data-add-alias-btn
                    onClick={() => {
                      setAddingAlias(true)
                      setNewAliasTarget(firstOptionValue)
                      setAliasError(null)
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-fw-border px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t('setup.models.addAlias')}
                  </button>
                )}
              </div>

              {outline.aliases.length > 0 && (
                <div className="mt-2.5 space-y-2">
                  {outline.aliases.map((alias) => {
                    const aliasCanEdit = outline.aliasEditability[alias.key]?.editable !== false
                    return (
                    <div
                      key={alias.key}
                      data-alias-row={alias.key}
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-fw-border bg-fw-surface-sunken/40 px-3 py-2"
                    >
                      <span className="min-w-24 font-mono text-xs font-medium text-fw-text-strong">
                        {alias.key}
                      </span>
                      <span className="text-xs text-fw-text-muted">→</span>
                      <select
                        disabled={!aliasCanEdit}
                        value={alias.target}
                        onChange={(e) => onSetAlias(alias.key, e.target.value)}
                        className="min-w-44 flex-1 rounded-md border border-fw-border-strong bg-fw-input px-2.5 py-1 text-xs text-fw-text-strong disabled:opacity-60"
                      >
                        {!concretePickerGroups.some((g) => g.options.some((o) => o.value === alias.target)) && (
                          <option value={alias.target}>{alias.target}</option>
                        )}
                        {concretePickerGroups.map((group) => (
                          <optgroup key={group.label} label={group.label}>
                            {group.options.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                      {aliasCanEdit && (
                        <button
                          type="button"
                          aria-label={t('setup.models.removeAlias')}
                          onClick={() => onRemoveAlias(alias.key)}
                          className="rounded p-1 text-fw-text-muted hover:bg-fw-danger-surface hover:text-fw-danger"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  )})}
                </div>
              )}

              {addingAlias && (
                <div className="mt-2.5 space-y-2 rounded-lg border border-fw-accent-border bg-fw-surface-sunken/50 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      data-new-alias-name
                      value={newAliasName}
                      onChange={(e) => {
                        setNewAliasName(e.target.value)
                        setAliasError(null)
                      }}
                      placeholder={t('setup.models.aliasNamePlaceholder')}
                      className="min-w-36 flex-1 rounded-md border border-fw-border-strong bg-fw-input px-2.5 py-1.5 font-mono text-xs text-fw-text-strong"
                    />
                    <span className="text-xs text-fw-text-muted">→</span>
                    <select
                      data-new-alias-target
                      value={newAliasTarget || firstOptionValue}
                      onChange={(e) => setNewAliasTarget(e.target.value)}
                      className="min-w-44 flex-1 rounded-md border border-fw-border-strong bg-fw-input px-2.5 py-1.5 text-xs text-fw-text-strong"
                    >
                      {concretePickerGroups.map((group) => (
                        <optgroup key={group.label} label={group.label}>
                          {group.options.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                    <button
                      type="button"
                      data-save-alias-btn
                      onClick={handleAddAliasSubmit}
                      className="rounded-md bg-fw-accent px-3 py-1.5 text-xs font-medium text-fw-accent-text"
                    >
                      {t('setup.models.add.addButton')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAddingAlias(false)
                        setAliasError(null)
                      }}
                      className="rounded-md border border-fw-border px-2.5 py-1.5 text-xs text-fw-text hover:bg-fw-hover"
                    >
                      {t('setup.models.sheet.cancel')}
                    </button>
                  </div>
                  {aliasError && <div className="text-xs text-fw-danger">{aliasError}</div>}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Also in this file */}
      {outline.otherEntries.length > 0 && (
        <div data-also-in-file className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface">
          <div className="flex items-center justify-between gap-3 border-b border-fw-border px-4 py-3">
            <div>
              <h3 className="text-sm font-semibold text-fw-text-strong">{t('setup.models.alsoTitle')}</h3>
              <p className="text-xs text-fw-text-muted">{t('setup.models.alsoSub')}</p>
            </div>
            <button
              type="button"
              onClick={onOpenYaml}
              className="inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-3 py-1.5 text-xs font-medium text-fw-text hover:bg-fw-hover"
            >
              <Code2 className="h-3.5 w-3.5" />
              {t('setup.models.openYaml')}
            </button>
          </div>
          <ul className="divide-y divide-fw-border px-4 text-xs text-fw-text">
            {outline.otherEntries.map((entry, idx) => (
              <li key={`${entry.kind}:${entry.key}:${idx}`} className="flex items-center justify-between gap-2 py-2.5">
                <span className="font-medium text-fw-text-strong">
                  {entry.kind === 'defaults'
                    ? t('setup.models.alsoDefaults', { fields: entry.detail || '' })
                    : entry.kind === 'virtual'
                      ? entry.virtualType === 'session-hash'
                        ? t('setup.models.alsoSessionHash', { name: entry.key, count: entry.targetCount ?? 0 })
                        : t('setup.models.alsoFailover', { name: entry.key, count: entry.targetCount ?? 0 })
                      : entry.kind === 'providerExtra'
                        ? t('setup.models.alsoExtraFields', { providers: `${entry.key} (${entry.detail || ''})` })
                        : t('setup.models.alsoOther', { key: entry.key })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Cleanup Review modal */}
      {cleanupOpen && effective && effectiveCurrent && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cleanup-dialog-title"
          data-cleanup-dialog
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setCleanupOpen(false)
          }}
        >
          <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl">
            <div className="flex items-center justify-between border-b border-fw-border px-5 py-4">
              <h3 id="cleanup-dialog-title" className="text-base font-semibold text-fw-text-strong">
                {t('setup.models.cleanupTitle')}
              </h3>
              <button
                type="button"
                onClick={() => setCleanupOpen(false)}
                aria-label={t('setup.models.sheet.cancel')}
                className="rounded-lg p-1.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-sm">
              {effective.redundant.length > 0 && (
                <>
                  <p className="text-xs text-fw-text-muted">{t('setup.models.cleanupDescription')}</p>

                  <div className="divide-y divide-fw-border rounded-lg border border-fw-border">
                    {effective.redundant.map((item) => {
                      const id = redundantId(item)
                      const editable = isRedundantEditable(item)
                      const checked = editable && selectedRedundant[id] !== false
                      const scopeText =
                        item.scope === 'provider'
                          ? t('setup.models.cleanupScopeProvider', { provider: item.providerKey })
                          : t('setup.models.cleanupScopeModel', {
                              provider: item.providerKey,
                              model: item.modelId || '',
                            })
                      return (
                        <label
                          key={id}
                          className={`flex items-start gap-3 px-3.5 py-2.5 text-xs ${editable ? 'cursor-pointer hover:bg-fw-hover/50' : 'opacity-60'}`}
                        >
                          <input
                            type="checkbox"
                            disabled={!editable}
                            checked={checked}
                            onChange={(e) =>
                              setSelectedRedundant((prev) => ({ ...prev, [id]: e.target.checked }))
                            }
                            className="mt-0.5"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-medium text-fw-text-strong">{scopeText}</span>
                              <span className="rounded bg-fw-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-fw-accent">
                                {item.field}
                              </span>
                            </div>
                            <div className="mt-0.5 text-fw-text-muted">
                              {editable
                                ? t('setup.models.cleanupRemovesTo', {
                                    source: sourceLabel(item.fallbackSource || 'builtin', item.field),
                                  })
                                : t('setup.models.sheet.sharedReadonly')}
                            </div>
                          </div>
                        </label>
                      )
                    })}
                  </div>
                </>
              )}

              {pricingNotesCount > 0 && (
                <div className="rounded-lg border border-fw-border bg-fw-surface-sunken/50 p-3 text-xs">
                  <div className="font-medium text-fw-text-strong">{t('setup.models.cleanupPricingNoteHeading')}</div>
                  <p className="mt-1 text-fw-text-muted">{t('setup.models.cleanupPricingNoteHint')}</p>
                  <div className="mt-2 space-y-1.5">
                    {(effective.pricingNotes ?? []).map((note, idx) => {
                      const noteEditable = isFieldEditableFor(note.scope, note.providerKey, note.field, note.modelId)
                      return (
                        <div key={idx} className="flex items-center justify-between gap-2 rounded border border-fw-border bg-fw-surface px-2.5 py-1.5">
                          <span className="font-mono text-fw-text-strong">
                            {note.scope === 'provider' ? note.providerKey : `${note.providerKey}/${note.modelId}`} · {note.field}
                          </span>
                          <button
                            type="button"
                            disabled={!noteEditable || !effectiveCurrent}
                            onClick={() => onRemovePricingNote(note)}
                            className="rounded border border-fw-border px-2 py-0.5 text-[11px] font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50"
                          >
                            {t('setup.models.sheet.reset')}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {defaultsShadowingCount > 0 && (
                <div className="rounded-lg border border-fw-warning-border bg-fw-warning-surface/50 p-3 text-xs text-fw-warning">
                  <div className="font-medium">{t('setup.models.cleanupShadowingHeading')}</div>
                  <p className="mt-1">
                    {t('setup.models.cleanupShadowingHint', {
                      fields: effective.defaultsShadowing.join(', '),
                    })}
                  </p>
                </div>
              )}

              {cleanupError && (
                <div role="alert" data-cleanup-error className="rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">
                  {cleanupError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-fw-border bg-fw-surface-sunken/50 px-5 py-3">
              <button
                type="button"
                onClick={() => setCleanupOpen(false)}
                className="rounded-lg border border-fw-border px-3 py-1.5 text-xs font-medium text-fw-text hover:bg-fw-hover"
              >
                {t('setup.models.sheet.cancel')}
              </button>
              {effective.redundant.length > 0 && (
                <button
                  type="button"
                  data-cleanup-apply
                  disabled={cleanupBusy || !effectiveCurrent || selectedCleanupItems.length === 0}
                  onClick={async () => {
                    const applied = await onApplyCleanup(selectedCleanupItems)
                    if (applied) setCleanupOpen(false)
                  }}
                  className="rounded-lg bg-fw-accent px-4 py-1.5 text-xs font-medium text-fw-accent-text disabled:opacity-50"
                >
                  {cleanupBusy
                    ? t('setup.models.cleanupVerifying')
                    : t('setup.models.cleanupApply', { count: selectedCleanupItems.length })}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
