import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Code2,
  KeyRound,
  Loader2,
  Plug,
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
  hasConnectionOverride,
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
import { ModelFamilyMark, ServiceMark } from './BrandMarks'
import { ApiKeyChip, ModelDialog, useModelFormatters, WebSearchBadge } from './modelUiHelpers'

type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'ok'; detail?: string }
  /** Connected, but the service's model list leaves out some of this provider's models. */
  | { kind: 'notListed'; detail: string }
  | { kind: 'error'; message: string }

/**
 * A provider's last check, bound to the connection it checked (`connection`, see `connectionOf`)
 * and to its request, so a changed connection shows Not checked and a superseded response is
 * dropped. A listing keeps the listed IDs, compared with the provider's current models when shown.
 */
type ConnectionCheck = {
  connection: string
  request: number
  result: { kind: 'checking' } | { kind: 'listed'; ids: string[] } | { kind: 'tested' } | { kind: 'error'; message: string }
}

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
  /** The shared default model and aliases card, placed after the providers. */
  keysCard: ReactNode
  onApplyCleanup: (items: readonly RedundantSetting[]) => Promise<boolean>
  onRemovePricingNote: (note: PricingNote) => void
  /** Platform models have allowance left this week, so the tenant's own providers are optional. */
  platformModels?: boolean
}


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
  keysCard,
  onApplyCleanup,
  onRemovePricingNote,
  platformModels = false,
}: ModelsOverviewProps) {
  const { t } = useI18n()
  const { protocolLabel, formatEffortRange, formatInputModalities, sourceLabel } = useModelFormatters()

  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({})
  const [connChecks, setConnChecks] = useState<Record<string, ConnectionCheck>>({})
  const checkRequest = useRef(0)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [selectedRedundant, setSelectedRedundant] = useState<Record<string, boolean>>({})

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

  // The connection a check reaches, as one comparable string: the resolved endpoint, the key and
  // headers as written, and for a service that can't list models, the model the test request uses.
  const connectionOf = (pKey: string) => {
    const raw = outline.providers[pKey]
    const eff = effective?.providers[pKey]
    if (!raw || !eff || eff.kind !== 'concrete') return null
    const svcId = eff.serviceDeclared
    const svc = svcId ? servicesById.get(svcId) : eff.service ? servicesById.get(eff.service) : null
    const canList = svc ? svc.listModels : true
    const key = JSON.stringify([svcId ?? null, eff.service ?? null, eff.providerType ?? null, eff.baseUrl ?? null,
      raw.apiKey ?? null, raw.extraHeaders ?? null, canList ? null : raw.modelIds[0] ?? null])
    return { raw, eff, svcId, canList, key }
  }

  // Listing checks the endpoint and key, not each model. Name the provider's current models the
  // list leaves out (a typo, or a model this key can't use); models with their own connection are
  // reached elsewhere and have their own Test.
  const connectionState = (pKey: string): ConnectionState => {
    const check = connChecks[pKey]
    if (!check || check.connection !== connectionOf(pKey)?.key) return { kind: 'idle' }
    const result = check.result
    if (result.kind === 'checking' || result.kind === 'error') return result
    if (result.kind === 'tested') return { kind: 'ok', detail: t('setup.models.testSucceeded') }
    const listed = new Set(result.ids)
    const missing = [...new Set((leavesByProvider.get(pKey) ?? [])
      .filter((leaf) => !hasConnectionOverride(outline.modelConnections[leaf.key]))
      .map((leaf) => leaf.upstreamModelId || leaf.modelId))]
      .filter((id) => !listed.has(id))
    return missing.length > 0
      ? { kind: 'notListed', detail: t('setup.models.notListedDetail', { count: missing.length, listed: t('setup.models.modelsCount', { count: result.ids.length }), models: missing.join(', ') }) }
      : { kind: 'ok', detail: t('setup.models.add.connectedListed', { count: result.ids.length }) }
  }

  const runTestConnection = async (pKey: string) => {
    const target = connectionOf(pKey)
    // Require a fresh /effective preview so Test never mixes an older resolved endpoint with newer raw YAML.
    if (!target || !effectiveCurrent) return
    const { raw, eff, svcId, canList } = target
    const request = ++checkRequest.current
    const settle = (result: ConnectionCheck['result']) =>
      setConnChecks((prev) => (prev[pKey]?.request === request ? { ...prev, [pKey]: { ...prev[pKey], result } } : prev))
    setConnChecks((prev) => ({ ...prev, [pKey]: { connection: target.key, request, result: { kind: 'checking' } } }))
    try {
      const resolvedType = eff.providerType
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
        if (!res.ok) throw new Error(data.error || t('setup.error.connection', { status: res.status }))
        const listed: unknown[] = Array.isArray(data.models) ? data.models : []
        const ids = listed
          .map((m) => (m && typeof m === 'object' ? (m as { id?: unknown }).id : null))
          .filter((id): id is string => typeof id === 'string')
        settle({ kind: 'listed', ids })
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
          throw new Error(data.error || t('setup.error.connection', { status: res.status }))
        }
        settle({ kind: 'tested' })
      }
    } catch (err) {
      settle({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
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
    if (!outline.modelEditability[leafKey]?.editable) return false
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
          <div data-providers-empty className="px-4 py-8 text-center text-sm text-fw-text-muted">
            <p>{t(platformModels ? 'platformModels.ownEmpty' : 'setup.models.noProviders')}</p>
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
              const status = connectionState(pKey)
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
                    <ServiceMark serviceId={svcId} />
                    {/* The title keeps a minimum width so the key and status wrap before it is truncated. */}
                    <div className="min-w-0 grow basis-40">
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

                    <ApiKeyChip apiKey={raw.apiKey} missingSecrets={missingSecrets} />

                    {/* Connection status */}
                    <span className="ml-auto inline-flex min-w-24 items-center justify-end gap-1.5 text-xs text-fw-text-muted">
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
                      {status.kind === 'notListed' && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-warning" />
                          <span className="text-fw-warning">{t('setup.models.statusNotListed')}</span>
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
                      {status.kind === 'notListed' && (
                        <div data-provider-not-listed={pKey} className="mb-2 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-1.5 text-xs text-fw-warning">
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
                            <thead className="whitespace-nowrap">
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
                                const conn = outline.modelConnections[leaf.key]
                                const ownConnection = hasConnectionOverride(conn)
                                const connectionProblem =
                                  ownConnection && ((leaf.missingSecrets?.length ?? 0) > 0 || leaf.keyPlaceholder === true)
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
                                    <td className="min-w-[13rem] py-2.5 pl-9 pr-3">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="relative font-medium text-fw-text-strong">
                                          {/* Beside the first line of the name, however the name and badges wrap. */}
                                          <ModelFamilyMark
                                            modelId={leaf.upstreamModelId || leaf.modelId}
                                            className="absolute -left-6 top-0"
                                          />
                                          {primaryLabel}
                                        </span>
                                        {isDefault && (
                                          <span className="whitespace-nowrap rounded-full border border-fw-accent-border bg-fw-accent-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-accent">
                                            {t('setup.models.badge.default')}
                                          </span>
                                        )}
                                        {leaf.match.step === 'none' && (
                                          <span className="whitespace-nowrap rounded-full border border-fw-warning-border bg-fw-warning-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-warning">
                                            {t('setup.models.badge.noInfo')}
                                          </span>
                                        )}
                                        {leaf.webSearch && <WebSearchBadge />}
                                        {leaf.match.step === 'family' && leaf.match.name && (
                                          <span className="whitespace-nowrap rounded-full border border-fw-special-border bg-fw-special-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-special">
                                            {t('setup.models.badge.family', { family: leaf.match.name })}
                                          </span>
                                        )}
                                      </div>
                                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-fw-text-muted">
                                        <span>
                                          <span className="font-mono">{leaf.upstreamModelId}</span>
                                          {showAsMatch && (
                                            <span> · {t('setup.models.asModel', { name: leaf.match.name! })}</span>
                                          )}
                                        </span>
                                        {ownConnection && (
                                          <span
                                            data-model-connection={leaf.key}
                                            title={t('setup.models.ownConnection')}
                                            className={`inline-flex max-w-[16rem] items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${
                                              connectionProblem
                                                ? 'border-fw-warning-border bg-fw-warning-surface text-fw-warning'
                                                : 'border-fw-border bg-fw-surface-sunken text-fw-text'
                                            }`}
                                          >
                                            {connectionProblem ? (
                                              <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                                            ) : conn?.baseUrl ? (
                                              <Plug className="h-2.5 w-2.5 shrink-0 text-fw-text-muted" />
                                            ) : (
                                              <KeyRound className="h-2.5 w-2.5 shrink-0 text-fw-text-muted" />
                                            )}
                                            <span className="truncate">
                                              {conn?.baseUrl
                                                ? extractHostDisplay((effectiveCurrent && leaf.baseUrl) || conn.baseUrl)
                                                : t('setup.models.ownKey')}
                                            </span>
                                          </span>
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
                                      {leaves.length > 1 && effectiveCurrent && outline.modelRemovable[leaf.key] && (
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

      {keysCard}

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
        <ModelDialog aria-labelledby="cleanup-dialog-title" data-cleanup-dialog onClose={() => setCleanupOpen(false)}>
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
                  className="h-[30px] rounded-lg bg-fw-accent px-4 text-xs font-medium text-fw-accent-text disabled:opacity-50"
                >
                  {cleanupBusy
                    ? t('setup.models.cleanupVerifying')
                    : t('setup.models.cleanupApply', { count: selectedCleanupItems.length })}
                </button>
              )}
            </div>
          </div>
        </ModelDialog>
      )}
    </div>
  )
}
