import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import { useI18n } from '../i18n/react'
import { useLiveEntry } from './LiveCalls'
import {
  canReplaceProviderKey,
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
  supportsWebSearch,
} from '../setupModels'
import { CHATGPT_SERVICE, useChatGptAccount } from '../chatGptAccount'
import { ModelFamilyMark, ServiceMark } from './BrandMarks'
import { ChatGptButton, ChatGptSignInPanel, ManageUsageLink } from './ChatGptConnect'
import { useConfirm } from './ConfirmDialog'
import { FoxPaneLoader } from './FoxLoaders'
import { checkProvider, type ProviderCheck, type ProviderFailure } from '../providerFailure'
import MovedKeyNotice from './MovedKeyNotice'
import ProviderFailureText from './ProviderFailureText'
import { ApiKeyChip, ModelDialog, useModelFormatters, WebSearchBadge } from './modelUiHelpers'

type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'ok'; detail?: string }
  /** Connected, but the service's model list leaves out some of this provider's models. */
  | { kind: 'notListed'; detail: string }
  | { kind: 'error'; failure: Pick<ProviderFailure, 'message' | 'detail'> }

/**
 * A provider's last check, bound to the connection it checked (`connection`, see `connectionOf`)
 * and to its request, so a changed connection shows Not checked and a superseded response is
 * dropped. A listing keeps the listed IDs, compared with the provider's current models when shown.
 */
type ConnectionCheck = {
  connection: string
  request: number
  result: { kind: 'checking' } | { kind: 'listed'; ids: string[] } | { kind: 'tested' } | { kind: 'error'; failure: Pick<ProviderFailure, 'message' | 'detail'> }
}

interface ModelsOverviewProps {
  outline: ModelsYamlOutline
  effective: EffectivePreview | null
  effectiveMatchesYaml: boolean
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
  onReplaceKey: (providerKey: string) => void
  /** A provider's draft has a new address and still an old key: nothing is sent until the user decides. */
  keyMoved: (providerKey: string) => boolean
  onKeepKey: (providerKey: string) => void
  /** A provider to expand and scroll to; `check` is what replacing its key already found out. */
  attention?: { providerKey: string; check?: ProviderCheck | null } | null
  onAttentionHandled?: () => void
  onSelectModel: (leafKey: string) => void
  onRemoveModel: (providerKey: string, modelId: string) => void
  /** The shared default model and aliases card, placed after the providers. */
  keysCard: ReactNode
  onApplyCleanup: (items: readonly RedundantSetting[]) => Promise<boolean>
  onRemovePricingNote: (note: PricingNote) => void
  /** Platform models have allowance left this week, so the tenant's own providers are optional. */
  platformModels?: boolean
}


const listedIds = (data: Record<string, unknown>): string[] => (Array.isArray(data.models) ? data.models : [])
  .map((model: unknown) => (model && typeof model === 'object' ? (model as { id?: unknown }).id : null))
  .filter((id: unknown): id is string => typeof id === 'string')

/** Pane width below which a provider's models show as cards. */
const MODEL_TABLE_MIN_WIDTH = 620

export default function ModelsOverview({
  outline,
  effective,
  effectiveMatchesYaml,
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
  onReplaceKey,
  keyMoved,
  onKeepKey,
  attention = null,
  onAttentionHandled,
  onSelectModel,
  onRemoveModel,
  keysCard,
  onApplyCleanup,
  onRemovePricingNote,
  platformModels = false,
}: ModelsOverviewProps) {
  const { t } = useI18n()
  const live = useLiveEntry()?.status
  const { protocolLabel, formatEffortRange, formatInputModalities, sourceLabel } = useModelFormatters()

  const chatGpt = useChatGptAccount(outline.ok && Object.values(outline.providers).some((provider) => provider.service === CHATGPT_SERVICE))
  const { confirm, dialog: confirmDialog } = useConfirm()
  const signOutOfChatGpt = () =>
    void confirm({
      title: t('setup.chatgpt.signOutTitle'),
      body: t('setup.chatgpt.signOutBody', { email: chatGpt.status?.email ?? 'ChatGPT' }),
      confirmLabel: t('setup.chatgpt.signOutConfirm'),
      onConfirm: chatGpt.signOut,
    })

  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({})
  const [connChecks, setConnChecks] = useState<Record<string, ConnectionCheck>>({})
  const checkRequest = useRef(0)
  // Removing a model row unmounts the focused remove button; focus moves to the nearest model row.
  const pendingModelFocusRef = useRef<string | null>(null)
  // Below this width the model table becomes a card list, so nothing scrolls sideways.
  const root = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    setWidth(element.getBoundingClientRect().width)
    const observer = new ResizeObserver((entries) => { const next = entries[0].contentRect.width; if (next > 0) setWidth(next) })
    observer.observe(element)
    return () => observer.disconnect()
  }, [outline.ok])
  useLayoutEffect(() => {
    const pending = pendingModelFocusRef.current
    if (!pending) return
    pendingModelFocusRef.current = null
    if (document.activeElement && document.activeElement !== document.body) return
    const row = Array.from(root.current?.querySelectorAll<HTMLElement>('[data-model-row]') ?? [])
      .find((element) => element.getAttribute('data-model-row') === pending)
    row?.querySelector<HTMLElement>('[data-model-open]')?.focus({ preventScroll: true })
  })
  const narrow = width > 0 && width < MODEL_TABLE_MIN_WIDTH
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [selectedRedundant, setSelectedRedundant] = useState<Record<string, boolean>>({})

  const showCheckRef = useRef<(providerKey: string, check: ProviderCheck | null) => void>(() => {})
  useEffect(() => {
    if (!attention || !outline.ok || !effective || (attention.check !== undefined && !effectiveCurrent)) return
    const { providerKey, check } = attention
    setExpandedProviders((prev) => ({ ...prev, [providerKey]: true }))
    if (check !== undefined) showCheckRef.current(providerKey, check)
    else {
      requestAnimationFrame(() => Array.from(root.current?.querySelectorAll<HTMLElement>('[data-provider-row]') ?? [])
        .find((row) => row.dataset.providerRow === providerKey)?.scrollIntoView({ block: 'nearest' }))
    }
    onAttentionHandled?.()
  }, [attention, outline.ok, effective, effectiveCurrent, onAttentionHandled])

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
  // The first preview fills tables above provider actions. Keep the other draft controls usable.
  const awaitingRows = providerKeys.length > 0 && !effective && effectiveError === null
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
    if (!target || !effectiveCurrent || keyMoved(pKey)) return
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
        const checked = await checkProvider('list', body, services)
        if (!checked.ok) {
          const failure = checked.failure
          settle({ kind: 'error', failure: svcId === CHATGPT_SERVICE && failure.code === 'models' ? { message: t('setup.chatgpt.modelsFailed'), detail: failure.detail } : failure })
          return
        }
        settle({ kind: 'listed', ids: listedIds(checked.data) })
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
        const checked = await checkProvider('test', body, services)
        settle(checked.ok ? { kind: 'tested' } : { kind: 'error', failure: checked.failure })
      }
    } catch (err) {
      settle({ kind: 'error', failure: { message: err instanceof Error ? err.message : String(err), detail: '' } })
    }
  }
  showCheckRef.current = (pKey, check) => {
    const target = connectionOf(pKey)
    if (!target) return
    const request = ++checkRequest.current
    setConnChecks((prev) => {
      const next = { ...prev }
      if (check === null) delete next[pKey]
      else next[pKey] = { connection: target.key, request, result: check.ok ? { kind: 'listed', ids: listedIds(check.data) } : { kind: 'error', failure: check.failure } }
      return next
    })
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

  // One model's name, details and values, shared by the table and the narrow card list.
  const modelView = (pKey: string, leaf: EffectiveModelLeaf, count: number) => {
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
    // The file can leave search on for a protocol whose requests carry no search tool.
    const provider = effective?.providers[pKey]
    const searches = leaf.webSearch && provider?.kind === 'concrete' && supportsWebSearch(provider.providerType)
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

    const name = (
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="relative font-medium text-fw-text-strong">
          {/* Beside the first line of the name, however the name and badges wrap. */}
          <ModelFamilyMark
            modelId={leaf.upstreamModelId || leaf.modelId}
            className="absolute -left-6 top-0"
          />
          {/* Its click reaches the row, which opens the model: Tab, Enter and Space work like a pointer. */}
          <button type="button" data-model-open aria-haspopup="dialog" aria-label={t('setup.models.openModel', { name: primaryLabel })}
            className="-mx-1 rounded-fw-sm px-1 text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring">
            {primaryLabel}
          </button>
        </span>
        {isDefault && (
          <span className="whitespace-nowrap rounded-full border border-fw-accent-border bg-fw-accent-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-accent">
            {t('setup.models.badge.default')}
          </span>
        )}
        {leaf.match.step === 'none' && ctx?.source !== 'account' && (
          <span className="whitespace-nowrap rounded-full border border-fw-warning-border bg-fw-warning-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-warning">
            {t('setup.models.badge.noInfo')}
          </span>
        )}
        {searches && <WebSearchBadge />}
        {leaf.match.step === 'family' && leaf.match.name && (
          <span className="whitespace-nowrap rounded-full border border-fw-special-border bg-fw-special-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-special">
            {t('setup.models.badge.family', { family: leaf.match.name })}
          </span>
        )}
      </div>
    )
    const detail = (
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
    )
    const values = [
      { key: 'context', label: t('setup.models.col.context'), value: renderCellValue(formatTokenCount(ctx?.value as number), ctx?.source) },
      { key: 'output', label: t('setup.models.col.output'), value: renderCellValue(formatTokenCount(out?.value as number), out?.source) },
      { key: 'effort', label: t('setup.models.col.effort'), value: renderCellValue(formatEffortRange(effortAllowedList), effortSource) },
      { key: 'input', label: t('setup.models.col.input'), value: renderCellValue(formatInputModalities(Boolean(img?.value), Boolean(aud?.value)), inputSource) },
      { key: 'price', label: t('setup.models.col.price'), value: renderCellValue(formatPricingCompact(priceVal), price?.source) },
    ]
    const remove = count > 1 && effectiveCurrent && outline.modelRemovable[leaf.key] && (
      <button
        type="button"
        aria-label={t('setup.models.removeModel')}
        data-tooltip
        onClick={(e) => {
          e.stopPropagation()
          const row = e.currentTarget.closest<HTMLElement>('[data-model-row]')
          const rows = Array.from(row?.parentElement?.querySelectorAll<HTMLElement>(':scope > [data-model-row]') ?? [])
          const index = row ? rows.indexOf(row) : -1
          const neighbor = index >= 0 ? rows[index + 1] ?? rows[index - 1] ?? null : null
          pendingModelFocusRef.current = neighbor?.getAttribute('data-model-row') ?? null
          onRemoveModel(pKey, leaf.modelId)
        }}
        className="rounded p-1 text-fw-text-muted hover:bg-fw-danger-surface hover:text-fw-danger"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    )
    return { name, detail, values, remove }
  }

  const redundantCount = effective?.redundant.length ?? 0
  const pricingNotesCount = effective?.pricingNotes?.length ?? 0
  const defaultsShadowingCount = effective?.defaultsShadowing.length ?? 0
  const showReviewBanner = effectiveCurrent && (redundantCount > 0 || pricingNotesCount > 0 || defaultsShadowingCount > 0)

  return (
    <div ref={root} data-models-overview className="mt-4 space-y-4">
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

      {live && <section className="flex flex-wrap items-center gap-3 rounded-fw-lg border border-fw-border bg-fw-surface px-4 py-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-fw-ui font-semibold text-fw-text-strong">{t('composer.live.dial')}</h3>
          <p className="break-words text-fw-small text-fw-text-muted">{live.enabled ? `${live.model} · ${live.service}` : t('composer.live.configure')}</p>
        </div>
        <button type="button" className="fw-button" onClick={onOpenYaml}>{t('setup.models.openYaml')}</button>
      </section>}

      {/* Providers card */}
      <div className="overflow-hidden rounded-xl border border-fw-border bg-fw-surface">
        <div className="flex items-center justify-between gap-3 border-b border-fw-border px-4 py-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-fw-text-strong">{t('setup.models.providers')}</h3>
            {effectiveLoading && !awaitingRows && (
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
        ) : awaitingRows ? (
          <div className="flex min-h-48 items-center justify-center text-sm text-fw-text-muted">
            <FoxPaneLoader label={t('setup.models.loadingEffective')} />
          </div>
        ) : (
          <div className="divide-y divide-fw-border">
            {providerKeys.map((pKey, idx) => {
              const raw = outline.providers[pKey]
              const effProvider: EffectiveProvider | undefined = effective?.providers[pKey]
              // A newly added provider also needs its first table before its actions can be used.
              if (!effProvider && !effectiveMatchesYaml && effectiveError === null) return null
              const concrete = effProvider?.kind === 'concrete' ? effProvider : null
              const identity = effectiveMatchesYaml ? concrete : null
              const svcId = identity?.service || raw.service || null
              const svc = svcId ? servicesById.get(svcId) : null
              const displayTitle =
                svc && pKey.toLowerCase() === svc.id.toLowerCase() ? svc.name : pKey
              const hostDisplay = extractHostDisplay(identity?.baseUrl || raw.baseUrl || svc?.baseUrl)
              const proto = protocolLabel(identity?.providerType || raw.providerType || svc?.providerType)
              const leaves = leavesByProvider.get(pKey) ?? []
              const modelCount = leaves.length || raw.modelIds.length
              const expanded = isExpanded(pKey, idx)
              const status = connectionState(pKey)
              const missingSecrets = concrete?.missingSecrets ?? []
              const plan = raw.service === CHATGPT_SERVICE
              const planState = plan ? chatGpt.status?.state : undefined
              const planEnded = planState !== undefined && planState !== 'connected'
              const newModels = plan && !planEnded
                ? (chatGpt.status?.models ?? []).filter((model) => chatGpt.status?.newModels.includes(model.id) && !raw.modelIds.includes(model.id))
                : []

              const metaParts: string[] = []
              if (svc?.region) metaParts.push(t(svc.region === 'china' ? 'setup.models.region.china' : 'setup.models.region.global'))
              if (svc && svc.group === 'local') metaParts.push(t('setup.models.thisComputer'))
              else if (!svc) metaParts.push(t('setup.models.otherService'))
              if (plan) metaParts.push(...(chatGpt.status?.email ? [chatGpt.status.email] : []))
              else if (hostDisplay) metaParts.push(hostDisplay)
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

                    {!plan && <ApiKeyChip apiKey={raw.apiKey} missingSecrets={missingSecrets} />}

                    {/* Connection status */}
                    <span className="ml-auto inline-flex min-w-24 items-center justify-end gap-1.5 text-xs text-fw-text-muted">
                      {planEnded && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-warning" />
                          <span data-chatgpt-ended className="text-fw-warning">{t('setup.chatgpt.disconnected')}</span>
                        </>
                      )}
                      {!planEnded && status.kind === 'checking' && (
                        <>
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>{t('setup.models.statusChecking')}</span>
                        </>
                      )}
                      {!planEnded && (status.kind === 'ok' || (status.kind === 'idle' && planState === 'connected')) && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-success" />
                          <span className="text-fw-success">{t('setup.models.statusConnected')}</span>
                        </>
                      )}
                      {!planEnded && status.kind === 'notListed' && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-warning" />
                          <span className="text-fw-warning">{t('setup.models.statusNotListed')}</span>
                        </>
                      )}
                      {!planEnded && status.kind === 'error' && (
                        <>
                          <span className="h-2 w-2 rounded-full bg-fw-danger" />
                          <span className="text-fw-danger">{t('setup.models.statusError')}</span>
                        </>
                      )}
                      {status.kind === 'idle' && !planState && (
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
                      {planEnded && (
                        <div role="alert" data-chatgpt-reconnect className="mb-3 mt-1 flex flex-col gap-3 rounded-fw-md border border-fw-warning-border bg-fw-warning-surface px-3 py-3 text-fw-control text-fw-text sm:flex-row sm:items-center">
                          <span className="min-w-0 flex-1">{t(planState === 'disconnected' ? 'setup.chatgpt.disconnectedBody' : 'setup.chatgpt.signedOutBody')}</span>
                          <div className="flex shrink-0 flex-col items-stretch gap-1">
                            <ChatGptButton onClick={() => void chatGpt.begin()} />
                            <button type="button" className="fw-button fw-button-ghost" onClick={() => void chatGpt.begin(true)}>
                              {t('setup.chatgpt.otherAccount')}
                            </button>
                          </div>
                        </div>
                      )}
                      {newModels.length > 0 && (
                        <div data-chatgpt-new-models className="mb-3 mt-1 flex flex-wrap items-center gap-2 rounded-fw-md border border-fw-accent-border bg-fw-accent-surface/60 px-3 py-2 text-fw-control text-fw-text-strong">
                          <span className="min-w-0 flex-1">
                            {t('setup.chatgpt.newModels', { count: newModels.length, models: newModels.map((model) => model.name).join(', ') })}
                          </span>
                          <button type="button" className="fw-button fw-button-compact" disabled={!effectiveCurrent || !concrete} onClick={() => onOpenAddModels(pKey)}>
                            {t('setup.chatgpt.addThem')}
                          </button>
                        </div>
                      )}
                      {keyMoved(pKey) && <MovedKeyNotice className="mb-2" onKeep={() => onKeepKey(pKey)} />}
                      {!planEnded && status.kind === 'error' && (
                        <div className="mb-2 rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">
                          <ProviderFailureText {...status.failure} />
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
                      ) : narrow ? (
                        <ul data-model-cards className="divide-y divide-fw-border overflow-hidden rounded-fw-md border border-fw-border bg-fw-surface text-fw-control">
                          {leaves.map((leaf) => {
                            const view = modelView(pKey, leaf, leaves.length)
                            return (
                              <li key={leaf.key} data-model-row={leaf.key} onClick={() => onSelectModel(leaf.key)}
                                className="flex cursor-pointer items-start gap-1 py-2.5 pl-9 pr-2 transition hover:bg-fw-hover/70">
                                <div className="min-w-0 flex-1">
                                  {view.name}{view.detail}
                                  <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-fw-small">
                                    {view.values.map((cell) => (
                                      <span key={cell.key} className="inline-flex items-center gap-1 whitespace-nowrap">
                                        {cell.key !== 'input' && <span className="text-fw-text-muted">{cell.label}</span>}{cell.value}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                                {view.remove}
                              </li>
                            )
                          })}
                        </ul>
                      ) : (
                        <div className="overflow-x-auto rounded-fw-md border border-fw-border bg-fw-surface">
                          <table className="w-full border-collapse text-left text-fw-control">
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
                                const view = modelView(pKey, leaf, leaves.length)
                                return (
                                  <tr
                                    key={leaf.key}
                                    data-model-row={leaf.key}
                                    onClick={() => onSelectModel(leaf.key)}
                                    className="cursor-pointer transition hover:bg-fw-hover/70"
                                  >
                                    <td className="min-w-[13rem] py-2.5 pl-9 pr-3">{view.name}{view.detail}</td>
                                    {view.values.map((cell) => (
                                      <td key={cell.key} className="whitespace-nowrap px-3 py-2.5">{cell.value}</td>
                                    ))}
                                    <td className="px-2 py-2.5 text-right">{view.remove}</td>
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
                            disabled={!effectiveCurrent || !concrete || planEnded}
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
                          disabled={status.kind === 'checking' || !effectiveCurrent || !concrete || planEnded || keyMoved(pKey)}
                          onClick={() => void runTestConnection(pKey)}
                          className="rounded-lg border border-fw-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50"
                        >
                          {status.kind === 'checking'
                            ? t('setup.models.testingConnection')
                            : t('setup.models.testConnection')}
                        </button>
                        {!plan && canReplaceProviderKey(raw) && (
                          <button
                            type="button"
                            data-provider-key={pKey}
                            onClick={() => onReplaceKey(pKey)}
                            className="inline-flex items-center gap-1 rounded-lg border border-fw-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover"
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                            {t('setup.models.key.replace')}
                          </button>
                        )}
                        <button
                          type="button"
                          data-provider-settings={pKey}
                          onClick={() => onOpenProviderSettings(pKey)}
                          className="inline-flex items-center gap-1 rounded-lg border border-fw-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover"
                        >
                          <Settings2 className="h-3.5 w-3.5" />
                          {t('setup.models.providerSettings')}
                        </button>
                        {plan && <ManageUsageLink className="inline-flex items-center gap-1 rounded-lg border border-fw-border bg-fw-surface px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover" />}
                        {plan && !planEnded && planState && (
                          <button type="button" data-chatgpt-sign-out className="rounded-lg px-2.5 py-1 text-xs font-medium text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong" onClick={signOutOfChatGpt}>
                            {t('setup.chatgpt.signOut')}
                          </button>
                        )}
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

      {confirmDialog}
      {chatGpt.signingIn && (
        <ModelDialog aria-labelledby="chatgpt-sign-in-title" data-chatgpt-dialog onClose={chatGpt.cancel}>
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-fw-lg border border-fw-border bg-fw-surface shadow-fw-float">
            <div className="flex items-center justify-between border-b border-fw-border px-5 py-3">
              <h3 id="chatgpt-sign-in-title" className="text-fw-title font-semibold text-fw-text-strong">{t('setup.chatgpt.signInTitle')}</h3>
              <button type="button" aria-label={t('setup.models.sheet.cancel')} data-tooltip className="fw-button fw-button-ghost fw-button-icon" onClick={chatGpt.cancel}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 overflow-y-auto px-5 py-4">
              <ChatGptSignInPanel account={chatGpt} onCancel={chatGpt.cancel} />
            </div>
          </div>
        </ModelDialog>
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
                aria-label={t('setup.models.sheet.cancel')} data-tooltip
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
