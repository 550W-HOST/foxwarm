import { useState } from 'react'
import { flushSync } from 'react-dom'
import { AlertTriangle, ChevronDown, Code2, Eye, EyeOff, KeyRound, Trash2, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import {
  formatTokenCount,
  isSecretReference,
  MODEL_PROVIDER_TYPES,
  secretNameForProvider,
  serviceAllProtocols,
  supportsWebSearch,
  type CreateSecretResult,
  type KnownServiceRow,
  type ProviderSettingsPatch,
  type RawProviderInfo,
} from '../setupModels'
import { requiresApiKey } from '../setupModels'
import type { KeyConnection } from '../providerKeys'
import { CHATGPT_SERVICE } from '../chatGptAccount'
import { ServiceMark } from './BrandMarks'
import { ModelDialog, useModelFormatters } from './modelUiHelpers'
import MovedKeyChoice, { type MovedKey } from './MovedKeyChoice'
import Select from './Select'
import ProviderFailureText from './ProviderFailureText'
import Switch from './Switch'

interface ProviderSettingsDialogProps {
  providerKey: string
  rawProvider: RawProviderInfo
  effectiveProviderType?: string
  /** Built-in service the saved endpoint resolves to, as shown in Overview. */
  effectiveServiceId?: string | null
  services: readonly KnownServiceRow[]
  catalogLoaded: boolean
  /** The keys this provider's address receives besides its own: in its headers, or of single models. */
  otherKeys: readonly KeyConnection[]
  /** Whether every key of a connection already belongs to its address. */
  keysStay: (connection: KeyConnection) => boolean
  createSecret: (baseName: string, value: string) => Promise<CreateSecretResult>
  /** `confirmed`: the keys the user entered for this address or agreed to send there. */
  onApply: (patch: ProviderSettingsPatch, secretFallbackNotice: string | undefined, confirmed: { key: boolean; others: boolean }) => void
  onRemove: () => void
  onOpenYaml: () => void
  onReplaceKey: () => void
  /** The draft has unsaved changes, and only a saved key can be replaced. */
  replaceBlocked: boolean
  /** The key dialog is open on top and takes Escape. */
  covered?: boolean
  onClose: () => void
}

export default function ProviderSettingsDialog({
  providerKey,
  rawProvider,
  effectiveProviderType,
  effectiveServiceId,
  services,
  catalogLoaded,
  otherKeys,
  keysStay,
  createSecret,
  onApply,
  onRemove,
  onOpenYaml,
  onReplaceKey,
  replaceBlocked,
  covered = false,
  onClose,
}: ProviderSettingsDialogProps) {
  const { t } = useI18n()
  const { protocolLabel } = useModelFormatters()

  const isEditable = rawProvider.providerEditability.editable
  const isFieldEditable = (name: string) =>
    isEditable && rawProvider.fieldEditability[name]?.editable !== false
  const hasLockedFields =
    isEditable && Object.values(rawProvider.fieldEditability).some((info) => !info.editable)
  const protocolEditable = isFieldEditable('providerType') && isFieldEditable('provider')
  const serviceSwitchable = isFieldEditable('service') && isFieldEditable('baseUrl') && protocolEditable
  const initialServiceId = rawProvider.service ?? ''
  // ChatGPT is added by signing in; its provider has no key, address or list prices of its own.
  const plan = initialServiceId === CHATGPT_SERVICE
  const initialSelectedService = services.find((s) => s.id === initialServiceId) ?? null
  // Keep undeclared providerType distinct from an explicit one so untouched Apply writes nothing.
  const initialDeclaredProtocol = rawProvider.providerType ?? ''
  const initialDisplayProtocol =
    initialDeclaredProtocol ||
    initialSelectedService?.providerType ||
    effectiveProviderType ||
    'openai-responses'
  const initialBaseUrl = rawProvider.baseUrl ?? ''
  const initialApiKey = rawProvider.apiKey ?? ''
  const initialContextLimit = rawProvider.contextLimit ? String(rawProvider.contextLimit) : ''
  const initialMaxOutput = rawProvider.maxOutput ? String(rawProvider.maxOutput) : ''
  const initialPerMessageEffort: 'unset' | 'on' | 'off' =
    rawProvider.perMessageEffort === true ? 'on' : rawProvider.perMessageEffort === false ? 'off' : 'unset'
  const initialListPrices: 'default' | 'noLong' | 'off' =
    rawProvider.listPrices === false
      ? 'off'
      : typeof rawProvider.listPrices === 'object' && rawProvider.listPrices?.longContext === false
        ? 'noLong'
        : 'default'
  const initialListPricesScale =
    typeof rawProvider.listPrices === 'object' && typeof rawProvider.listPrices?.scale === 'number'
      ? String(rawProvider.listPrices.scale)
      : ''
  const initialDisallowEmpty: 'unset' | 'retry' | 'accept' =
    rawProvider.disallowEmptyResponse === true
      ? 'retry'
      : rawProvider.disallowEmptyResponse === false
        ? 'accept'
        : 'unset'

  const [serviceId, setServiceId] = useState(initialServiceId)
  const [serviceTouched, setServiceTouched] = useState(false)
  const selectedService = services.find((s) => s.id === serviceId) ?? null
  const [providerType, setProviderType] = useState(initialDisplayProtocol)
  const [protocolTouched, setProtocolTouched] = useState(false)
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl)
  const [baseUrlTouched, setBaseUrlTouched] = useState(false)
  const [apiKey, setApiKey] = useState(initialApiKey)
  const [apiKeyTouched, setApiKeyTouched] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [saveAsSecret, setSaveAsSecret] = useState(false)
  const [contextLimit, setContextLimit] = useState(initialContextLimit)
  const [maxOutput, setMaxOutput] = useState(initialMaxOutput)
  const [perMessageEffort, setPerMessageEffort] = useState<'unset' | 'on' | 'off'>(initialPerMessageEffort)
  const [listPrices, setListPrices] = useState<'default' | 'noLong' | 'off'>(initialListPrices)
  const [listPricesScale, setListPricesScale] = useState(initialListPricesScale)
  const [disallowEmptyResponse, setDisallowEmptyResponse] = useState<'unset' | 'retry' | 'accept'>(initialDisallowEmpty)
  const initialWebSearch = rawProvider.webSearch ?? false
  const [webSearch, setWebSearch] = useState(initialWebSearch)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<{ message: string; detail?: string } | null>(null)
  // A saved key is replaced in one step of its own. When it isn't used at this address yet, the form
  // asks for the address's key instead, or for the user's word that the old one goes there too.
  const keySaved = isSecretReference(initialApiKey)
  const address: KeyConnection = { service: serviceId || undefined, baseUrl, providerType }
  const keyMoved = !!initialApiKey.trim() && !keysStay({ ...address, apiKey: initialApiKey })
  const othersMoved = otherKeys.some((keys) => !keysStay({ ...keys, ...address }))
  const [movedKey, setMovedKey] = useState<MovedKey>('new')
  const [newKey, setNewKey] = useState('')
  const [keepOthers, setKeepOthers] = useState(false)

  // Display only: while the form still names no service and the original endpoint, show the service that
  // endpoint resolves to, as Overview does. A chosen service or another URL replaces it.
  const markServiceId =
    serviceId ||
    (serviceId === initialServiceId && baseUrl.trim() === initialBaseUrl.trim() ? effectiveServiceId : null)

  const protocolOptions = selectedService
    ? serviceAllProtocols(selectedService)
    : MODEL_PROVIDER_TYPES.map((p) => p.value)
  const effectiveProtocol = providerType || initialDisplayProtocol
  const perMessageUnsupported = effectiveProtocol === 'openai-completions'
  const webSearchSupported = supportsWebSearch(effectiveProtocol)

  // A value with nothing to choose between is shown as text. A Select that is only locked (shared YAML,
  // service list unavailable) stays a disabled Select, under the notice that says why.
  const serviceName = selectedService?.name ?? serviceId
  const protocolFixed = protocolOptions.length === 1 && protocolOptions[0] === providerType

  // What the draft sets under Advanced, so the closed section still shows it.
  const tokens = (value: string) => {
    const number = Number(value)
    return Number.isSafeInteger(number) && number > 0 ? formatTokenCount(number) : value.trim()
  }
  const advancedValues = [
    contextLimit.trim() && ([t('setup.models.sheet.context'), tokens(contextLimit)] as const),
    maxOutput.trim() && ([t('setup.models.sheet.output'), tokens(maxOutput)] as const),
    disallowEmptyResponse !== 'unset' &&
      ([t('setup.models.sheet.emptyResponse'), t(disallowEmptyResponse === 'retry' ? 'setup.models.sheet.emptyRetry' : 'setup.models.sheet.emptyAccept')] as const),
    !plan && !perMessageUnsupported && perMessageEffort !== 'unset' &&
      ([t('setup.models.sheet.perMessageEffort'), t(perMessageEffort === 'on' ? 'setup.models.sheet.on' : 'setup.models.sheet.off')] as const),
    !plan && listPrices !== 'default' &&
      ([t('setup.models.providerDialog.listPrices'), t(listPrices === 'off' ? 'setup.models.sheet.off' : 'setup.models.providerDialog.basePricesOnly')] as const),
    !plan && listPrices !== 'off' && listPricesScale.trim() &&
      ([t('setup.models.providerDialog.priceMultiplier'), listPricesScale.trim()] as const),
  ].flatMap((item) => (item ? [t('setup.models.providerDialog.advancedValue', { name: item[0], value: item[1] })] : []))

  const keyRequired = selectedService ? selectedService.requiresKey : requiresApiKey(baseUrl, services)
  const keyOptions: MovedKey[] = isFieldEditable('apiKey') ? ['new', 'keep', ...(keyRequired ? [] : ['none' as const])] : ['keep']
  const keyChoice = keyOptions.includes(movedKey) ? movedKey : keyOptions[0]

  // A key typed for one address isn't carried to the next one.
  const clearEnteredKey = () => {
    setNewKey('')
    if (!initialApiKey.trim() && apiKey.trim()) {
      setApiKey('')
      setApiKeyTouched(true)
    }
  }

  const handleServiceChange = (nextServiceId: string) => {
    setServiceId(nextServiceId)
    setServiceTouched(true)
    clearEnteredKey()
    const nextSvc = services.find((s) => s.id === nextServiceId)
    if (nextSvc) {
      setProviderType(nextSvc.providerType)
      setProtocolTouched(true)
      setBaseUrl('')
      setBaseUrlTouched(false)
    } else if (!baseUrl && selectedService) {
      setBaseUrl(selectedService.baseUrl)
      setBaseUrlTouched(true)
    }
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!isEditable) return
    setSubmitError(null)
    if (keyMoved && keyChoice === 'new' && !newKey.trim()) {
      setSubmitError({ message: t('setup.models.key.moveNeedKey') })
      return
    }
    if (othersMoved && !keepOthers) {
      setSubmitError({ message: t('setup.models.key.moveNeedOthers') })
      return
    }
    setBusy(true)

    const keyEntered = keyMoved ? keyChoice !== 'keep' : apiKeyTouched
    let finalApiKey = keyMoved ? (keyChoice === 'new' ? newKey.trim() : '') : apiKey.trim()
    let secretFallback: string | undefined
    if (keyEntered && (keyMoved || saveAsSecret) && finalApiKey && !isSecretReference(finalApiKey)) {
      const secretRes = await createSecret(secretNameForProvider(providerKey), finalApiKey)
      if (secretRes.ok) {
        finalApiKey = secretRes.reference
      } else if (secretRes.locked) {
        secretFallback = t('setup.models.add.secretFallbackNotice')
      } else {
        setBusy(false)
        setSubmitError({ message: secretRes.error, detail: secretRes.detail })
        return
      }
    }

    // Build a minimal delta-only patch so untouched fields (including undeclared providerType
    // and endpoints when the service catalog is unavailable) are never rewritten.
    const patch: ProviderSettingsPatch = {}

    if (serviceTouched && catalogLoaded && serviceId !== initialServiceId) {
      patch.service = selectedService ? selectedService.id : null
      patch.serviceDefaultProtocol = selectedService?.providerType ?? null
      if (selectedService) {
        patch.providerType =
          providerType && providerType !== selectedService.providerType ? providerType : null
      } else {
        patch.providerType = providerType || null
        patch.baseUrl = baseUrl.trim() || null
      }
    } else {
      if (protocolTouched && providerType !== initialDisplayProtocol) {
        if (selectedService && providerType === selectedService.providerType) {
          patch.providerType = null
        } else {
          patch.providerType = providerType || null
        }
      }
      if (baseUrlTouched && !serviceId && baseUrl.trim() !== initialBaseUrl) {
        patch.baseUrl = baseUrl.trim() || null
      }
    }

    if (keyEntered && finalApiKey !== initialApiKey.trim()) {
      patch.apiKey = finalApiKey || null
    }
    if (contextLimit.trim() !== initialContextLimit) {
      const ctxNum = contextLimit.trim() ? Number(contextLimit.trim()) : null
      patch.contextLimit = ctxNum && Number.isSafeInteger(ctxNum) && ctxNum > 0 ? ctxNum : null
    }
    if (maxOutput.trim() !== initialMaxOutput) {
      const outNum = maxOutput.trim() ? Number(maxOutput.trim()) : null
      patch.maxOutput = outNum && Number.isSafeInteger(outNum) && outNum > 0 ? outNum : null
    }
    if (!perMessageUnsupported && perMessageEffort !== initialPerMessageEffort) {
      patch.perMessageEffort = perMessageEffort === 'on' ? true : perMessageEffort === 'off' ? false : null
    }
    if (listPrices !== initialListPrices || listPricesScale.trim() !== initialListPricesScale) {
      const scaleNum = listPricesScale.trim() ? Number(listPricesScale.trim()) : null
      const validScale = scaleNum !== null && Number.isFinite(scaleNum) && scaleNum >= 0 ? scaleNum : null
      if (listPrices === 'off') {
        patch.listPrices = false
      } else if (listPrices === 'noLong' || validScale !== null) {
        patch.listPrices = {
          ...(listPrices === 'noLong' ? { longContext: false } : {}),
          ...(validScale !== null ? { scale: validScale } : {}),
        }
      } else {
        patch.listPrices = null
      }
    }
    if (disallowEmptyResponse !== initialDisallowEmpty) {
      patch.disallowEmptyResponse =
        disallowEmptyResponse === 'retry' ? true : disallowEmptyResponse === 'accept' ? false : null
    }

    if (webSearchSupported && webSearch !== initialWebSearch) patch.webSearch = webSearch

    setBusy(false)
    onApply(patch, secretFallback, { key: keyMoved || keyEntered, others: othersMoved })
  }

  const labelClass = 'block min-w-0 text-fw-control font-medium text-fw-text-strong'
  const inputClass = 'fw-field mt-1 w-full'
  const rowTitleClass = 'block text-fw-control font-medium text-fw-text-strong'
  const notice = !isEditable
    ? t('setup.models.providerDialog.sharedReadonly')
    : hasLockedFields
      ? t('setup.models.providerDialog.sharedFieldsNotice')
      : null
  const fixedValue = (name: string, label: string, value: string) => (
    <div data-provider-fixed={name} className={`${labelClass} max-sm:flex max-sm:items-center max-sm:justify-between max-sm:gap-4`}>
      <div>{label}</div>
      <div className="font-normal text-fw-text sm:mt-1 sm:flex sm:min-h-fw-control sm:items-center">{value}</div>
    </div>
  )

  return (
    <ModelDialog aria-labelledby="provider-dialog-title" data-provider-settings-dialog={providerKey} onClose={covered ? undefined : onClose}>
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-fw-lg border border-fw-border bg-fw-surface shadow-fw-float"
      >
        <div className="flex items-center gap-3 border-b border-fw-border px-5 py-4">
          <ServiceMark serviceId={markServiceId} />
          <h3 id="provider-dialog-title" className="min-w-0 flex-1 truncate text-fw-title font-semibold text-fw-text-strong">
            {t('setup.models.providerDialog.title', { name: providerKey })}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('setup.models.sheet.cancel')}
            data-tooltip
            className="fw-button fw-button-ghost fw-button-icon"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4">
          <div className="space-y-4 pb-4">
            {notice && (
              <div
                data-provider-shared-fields={hasLockedFields || undefined}
                className="flex flex-wrap items-center gap-2 rounded-fw-md border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-fw-small text-fw-warning"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 flex-1">{notice}</span>
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    onOpenYaml()
                  }}
                  className="fw-button fw-button-compact"
                >
                  <Code2 className="h-3.5 w-3.5" />
                  {t('setup.models.openYaml')}
                </button>
              </div>
            )}

            {!catalogLoaded && (
              <div className="rounded-fw-md border border-fw-border bg-fw-surface-sunken px-3 py-2 text-fw-small text-fw-text-muted">
                {t('setup.models.providerDialog.catalogUnavailable')}
              </div>
            )}

            <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
              {plan ? fixedValue('service', t('setup.models.providerDialog.service'), serviceName) : (
                <label className={labelClass}>
                  <span>{t('setup.models.providerDialog.service')}</span>
                  <Select
                    value={serviceId}
                    disabled={!serviceSwitchable || !catalogLoaded}
                    onChange={handleServiceChange}
                    className={inputClass}
                    options={[
                      { value: '', label: t('setup.models.otherService') },
                      ...(serviceId && !selectedService ? [{ value: serviceId, label: serviceId }] : []),
                      ...services.filter((svc) => svc.id !== CHATGPT_SERVICE).map((svc) => ({
                        value: svc.id,
                        label: svc.region ? `${svc.name} · ${t(svc.region === 'china' ? 'setup.models.region.china' : 'setup.models.region.global')}` : svc.name,
                      })),
                    ]}
                  />
                </label>
              )}

              {protocolFixed ? fixedValue('protocol', t('setup.models.providerDialog.protocol'), protocolLabel(providerType)) : (
                <label className={labelClass}>
                  <span>{t('setup.models.providerDialog.protocol')}</span>
                  <Select
                    value={providerType}
                    disabled={!protocolEditable || (!catalogLoaded && Boolean(serviceId))}
                    onChange={(value) => {
                      setProviderType(value)
                      setProtocolTouched(true)
                    }}
                    className={inputClass}
                    options={(providerType && !protocolOptions.includes(providerType)
                      ? [providerType, ...protocolOptions]
                      : protocolOptions
                    ).map((value) => ({ value, label: protocolLabel(value) }))}
                  />
                </label>
              )}
            </div>

            {!serviceId && (
              <label className={labelClass}>
                <span>{t('setup.models.providerDialog.baseUrl')}</span>
                <input
                  type="url"
                  disabled={!isFieldEditable('baseUrl')}
                  value={baseUrl}
                  onChange={(e) => {
                    const nextUrl = e.target.value
                    setBaseUrl(nextUrl)
                    setBaseUrlTouched(true)
                    if (nextUrl.trim() !== baseUrl.trim()) clearEnteredKey()
                  }}
                  placeholder="https://api.example.com/v1"
                  className={inputClass}
                />
              </label>
            )}

            {!plan && keyMoved && (
              <div>
                <div className={`${labelClass} mb-1`}>{t('setup.models.providerDialog.apiKey')}</div>
                <MovedKeyChoice
                  id="provider-dialog-new-key"
                  options={keyOptions}
                  choice={keyChoice}
                  onChoice={(next) => { setMovedKey(next); setSubmitError(null) }}
                  value={newKey}
                  onChange={(next) => { setNewKey(next); setSubmitError(null) }}
                  disabled={busy}
                />
              </div>
            )}
            {!plan && othersMoved && (
              <label className="flex cursor-pointer items-start gap-2 text-fw-control text-fw-text">
                <input type="checkbox" data-provider-keep-other-keys checked={keepOthers} onChange={(event) => { setKeepOthers(event.target.checked); setSubmitError(null) }} className="mt-1" />
                <span>{t('setup.models.key.moveOthers')}</span>
              </label>
            )}
            {!plan && !keyMoved && keySaved && (
              <div>
                <div className={labelClass}>{t('setup.models.providerDialog.apiKey')}</div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span data-provider-key-saved className="inline-flex min-w-0 items-center gap-2 text-fw-control text-fw-text">
                    <KeyRound className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" />
                    {t('setup.models.key.saved')}
                  </span>
                  <button type="button" data-provider-replace-key disabled={replaceBlocked} onClick={onReplaceKey} className="fw-button">
                    {t('setup.models.key.replace')}
                  </button>
                  {replaceBlocked && <span data-replace-key-unsaved className="basis-full text-fw-small text-fw-text-muted">{t('setup.models.key.unsaved')}</span>}
                </div>
              </div>
            )}
            {!plan && !keyMoved && !keySaved && (
              <div>
                <label className={labelClass} htmlFor="provider-dialog-apikey">
                  {t('setup.models.providerDialog.apiKey')}
                </label>
                <div className="mt-1 flex gap-2">
                  <input
                    id="provider-dialog-apikey"
                    disabled={!isFieldEditable('apiKey')}
                    type={showKey || isSecretReference(apiKey) ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value)
                      setApiKeyTouched(true)
                      if (e.target.value.trim() && !isSecretReference(e.target.value)) {
                        setSaveAsSecret(true)
                      }
                    }}
                    placeholder={t('setup.models.add.apiKeyPlaceholder')}
                    className="fw-field min-w-0 flex-1 font-mono"
                  />
                  <button type="button" onClick={() => setShowKey((v) => !v)} className="fw-button">
                    {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    {showKey ? t('setup.models.add.hide') : t('setup.models.add.show')}
                  </button>
                </div>
                {apiKeyTouched && apiKey.trim() && !isSecretReference(apiKey) && (
                  <label className="mt-2 inline-flex items-center gap-2 text-fw-small text-fw-text">
                    <input
                      type="checkbox"
                      checked={saveAsSecret}
                      onChange={(e) => setSaveAsSecret(e.target.checked)}
                    />
                    <KeyRound className="h-3.5 w-3.5 text-fw-text-muted" />
                    <span>{t('setup.models.add.saveAsSecret')}</span>
                  </label>
                )}
              </div>
            )}
          </div>

          {webSearchSupported && (
            <label data-provider-web-search className="flex min-h-11 items-center gap-4 border-t border-fw-border py-3">
              <span className="min-w-0 flex-1">
                <span id="provider-web-search-title" className={rowTitleClass}>{t('setup.models.badge.webSearch')}</span>
                <span id="provider-web-search-help" className="mt-0.5 block text-fw-small text-fw-text-muted">
                  {t(plan ? 'setup.models.providerDialog.webSearchPlanHelp' : 'setup.models.providerDialog.webSearchHelp')}
                </span>
              </span>
              <Switch
                checked={webSearch}
                onChange={setWebSearch}
                disabled={!isFieldEditable('webSearch')}
                aria-labelledby="provider-web-search-title"
                aria-describedby="provider-web-search-help"
              />
            </label>
          )}

          <div className="border-t border-fw-border">
            <button
              type="button"
              data-provider-advanced
              aria-expanded={advancedOpen}
              aria-controls="provider-advanced-fields"
              onClick={() => setAdvancedOpen((open) => !open)}
              className="group flex min-h-11 w-full items-center gap-4 rounded-fw-sm py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring"
            >
              <span className="min-w-0 flex-1">
                <span className={rowTitleClass}>{t('setup.models.add.advanced')}</span>
                {!advancedOpen && (
                  <span
                    data-provider-advanced-values={advancedValues.length}
                    className={`mt-0.5 block break-words text-fw-small ${advancedValues.length ? 'text-fw-text-strong' : 'text-fw-text-muted'}`}
                  >
                    {advancedValues.length
                      ? advancedValues.join(' · ')
                      : t(plan ? 'setup.models.providerDialog.advancedSubPlan' : 'setup.models.providerDialog.advancedSub')}
                  </span>
                )}
              </span>
              <ChevronDown className={`h-4 w-4 shrink-0 text-fw-text-muted group-hover:text-fw-text-strong ${advancedOpen ? 'rotate-180' : ''}`} />
            </button>
            {/* Closed fields stay mounted for the browser's number checks; a refused one opens the section. */}
            <div
              id="provider-advanced-fields"
              hidden={!advancedOpen}
              onInvalidCapture={() => flushSync(() => setAdvancedOpen(true))}
              className="pb-5 pt-1"
            >
              <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
                <label className={labelClass}>
                  <span>{t('setup.models.providerDialog.contextLimit')}</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    disabled={!isFieldEditable('contextLimit')}
                    value={contextLimit}
                    onChange={(e) => setContextLimit(e.target.value)}
                    placeholder={t('setup.models.sheet.src.builtin')}
                    className={inputClass}
                  />
                </label>
                <label className={labelClass}>
                  <span>{t('setup.models.providerDialog.maxOutput')}</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    disabled={!isFieldEditable('maxOutput')}
                    value={maxOutput}
                    onChange={(e) => setMaxOutput(e.target.value)}
                    placeholder={t('setup.models.sheet.src.builtin')}
                    className={inputClass}
                  />
                </label>

                <label className={labelClass}>
                  <span>{t('setup.models.sheet.emptyResponse')}</span>
                  <Select
                    disabled={!isFieldEditable('disallowEmptyResponse')}
                    value={disallowEmptyResponse}
                    onChange={(value) => setDisallowEmptyResponse(value as 'unset' | 'retry' | 'accept')}
                    className={inputClass}
                    options={[
                      { value: 'unset', label: t('setup.models.sheet.src.standard') },
                      { value: 'accept', label: t('setup.models.sheet.emptyAccept') },
                      { value: 'retry', label: t('setup.models.sheet.emptyRetry') },
                    ]}
                  />
                </label>
                {!perMessageUnsupported && !plan && (
                  <label className={labelClass}>
                    <span>{t('setup.models.providerDialog.perMessageEffort')}</span>
                    <Select
                      disabled={!isFieldEditable('perMessageEffort')}
                      value={perMessageEffort}
                      onChange={(value) => setPerMessageEffort(value as 'unset' | 'on' | 'off')}
                      className={inputClass}
                      options={[
                        { value: 'unset', label: t('setup.models.sheet.src.builtin') },
                        { value: 'on', label: t('setup.models.sheet.on') },
                        { value: 'off', label: t('setup.models.sheet.off') },
                      ]}
                    />
                  </label>
                )}

                {!plan && (
                  <label className={`${labelClass} sm:col-start-1`}>
                    <span>{t('setup.models.providerDialog.listPrices')}</span>
                    <Select
                      disabled={!isFieldEditable('listPrices')}
                      value={listPrices}
                      onChange={(value) => setListPrices(value as 'default' | 'noLong' | 'off')}
                      className={inputClass}
                      options={[
                        { value: 'default', label: t('setup.models.providerDialog.listPricesDefault') },
                        { value: 'noLong', label: t('setup.models.providerDialog.listPricesNoLong') },
                        { value: 'off', label: t('setup.models.providerDialog.listPricesOff') },
                      ]}
                    />
                  </label>
                )}
                {!plan && listPrices !== 'off' && (
                  <label className={labelClass}>
                    <span>{t('setup.models.providerDialog.listPricesScale')}</span>
                    <input
                      type="number"
                      min={0}
                      step="0.1"
                      disabled={!isFieldEditable('listPrices')}
                      value={listPricesScale}
                      onChange={(e) => setListPricesScale(e.target.value)}
                      placeholder="1.0"
                      className={inputClass}
                    />
                  </label>
                )}
              </div>
            </div>
          </div>

          {submitError && (
            <div role="alert" className="mb-4 rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-small text-fw-danger">
              <ProviderFailureText {...submitError} />
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-fw-border px-5 py-3">
          <button type="button" disabled={!isEditable} onClick={onRemove} className="fw-button fw-button-danger mr-auto max-sm:border-transparent max-sm:px-0">
            <Trash2 className="h-3.5 w-3.5 max-sm:hidden" />
            {t('setup.models.providerDialog.removeProvider')}
          </button>
          <button type="button" onClick={onClose} className="fw-button">
            {t('setup.models.sheet.cancel')}
          </button>
          <button type="submit" disabled={busy || !isEditable} className="fw-button fw-button-primary">
            {t('setup.models.providerDialog.saveChanges')}
          </button>
        </div>
      </form>
    </ModelDialog>
  )
}
