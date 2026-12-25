import { useState } from 'react'
import { AlertTriangle, Code2, Eye, EyeOff, KeyRound, Trash2, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  createUniqueSecret,
  isSecretReference,
  MODEL_PROVIDER_TYPES,
  secretNameForProvider,
  serviceAllProtocols,
  supportsWebSearch,
  type KnownServiceRow,
  type ProviderSettingsPatch,
  type RawProviderInfo,
} from '../setupModels'
import { CHATGPT_SERVICE } from '../chatGptAccount'
import { ServiceMark } from './BrandMarks'
import { modelFieldClass, ModelDialog, useModelFormatters } from './modelUiHelpers'
import Select from './Select'
import Switch from './Switch'

interface ProviderSettingsDialogProps {
  providerKey: string
  rawProvider: RawProviderInfo
  effectiveProviderType?: string
  /** Built-in service the saved endpoint resolves to, as shown in Overview. */
  effectiveServiceId?: string | null
  services: readonly KnownServiceRow[]
  catalogLoaded: boolean
  onApply: (patch: ProviderSettingsPatch, secretFallbackNotice?: string) => void
  onRemove: () => void
  onOpenYaml: () => void
  onClose: () => void
}

export default function ProviderSettingsDialog({
  providerKey,
  rawProvider,
  effectiveProviderType,
  effectiveServiceId,
  services,
  catalogLoaded,
  onApply,
  onRemove,
  onOpenYaml,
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
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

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

  const handleServiceChange = (nextServiceId: string) => {
    setServiceId(nextServiceId)
    setServiceTouched(true)
    // Switching endpoint clears an old plaintext key unless the user re-enters one.
    if (nextServiceId !== initialServiceId && apiKey.trim() && !isSecretReference(apiKey)) {
      setApiKey('')
      setApiKeyTouched(true)
    }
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
    setBusy(true)

    let finalApiKey = apiKey.trim()
    let secretFallback: string | undefined
    if (apiKeyTouched && saveAsSecret && finalApiKey && !isSecretReference(finalApiKey)) {
      const secretRes = await createUniqueSecret(
        API_BASE_PATH,
        secretNameForProvider(providerKey),
        finalApiKey
      )
      if (secretRes.ok) {
        finalApiKey = secretRes.reference
      } else if (secretRes.locked) {
        secretFallback = t('setup.models.add.secretFallbackNotice')
      } else {
        setBusy(false)
        setSubmitError(secretRes.error)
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

    if (apiKeyTouched && finalApiKey !== initialApiKey.trim()) {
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
    onApply(patch, secretFallback)
  }

  const inputClass = `${modelFieldClass} mt-1 w-full`

  return (
    <ModelDialog aria-labelledby="provider-dialog-title" data-provider-settings-dialog={providerKey} onClose={onClose}>
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl"
      >
        <div className="flex items-center gap-3 border-b border-fw-border px-5 py-4">
          <ServiceMark serviceId={markServiceId} />
          <h3 id="provider-dialog-title" className="flex-1 truncate text-base font-semibold text-fw-text-strong">
            {t('setup.models.providerDialog.title', { name: providerKey })}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('setup.models.sheet.cancel')}
            className="rounded-lg p-1.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {!isEditable && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-xs text-fw-warning">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{t('setup.models.providerDialog.sharedReadonly')}</span>
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenYaml()
                }}
                className="inline-flex items-center gap-1 rounded border border-fw-warning-border bg-fw-surface px-2 py-0.5 text-xs font-medium text-fw-text-strong"
              >
                <Code2 className="h-3 w-3" />
                {t('setup.models.openYaml')}
              </button>
            </div>
          )}

          {hasLockedFields && (
            <div data-provider-shared-fields className="flex flex-wrap items-center gap-2 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-xs text-fw-warning">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{t('setup.models.providerDialog.sharedFieldsNotice')}</span>
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenYaml()
                }}
                className="inline-flex items-center gap-1 rounded border border-fw-warning-border bg-fw-surface px-2 py-0.5 text-xs font-medium text-fw-text-strong"
              >
                <Code2 className="h-3 w-3" />
                {t('setup.models.openYaml')}
              </button>
            </div>
          )}

          {!catalogLoaded && (
            <div className="rounded-lg border border-fw-border bg-fw-surface-sunken px-3 py-2 text-xs text-fw-text-muted">
              {t('setup.models.providerDialog.catalogUnavailable')}
            </div>
          )}

          <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.service')}</span>
              <Select
                value={serviceId}
                disabled={plan || !serviceSwitchable || !catalogLoaded}
                onChange={handleServiceChange}
                className={inputClass}
                options={[
                  { value: '', label: t('setup.models.otherService') },
                  ...(serviceId && !selectedService ? [{ value: serviceId, label: serviceId }] : []),
                  ...services.filter((svc) => plan || svc.id !== CHATGPT_SERVICE).map((svc) => ({ value: svc.id, label: svc.name })),
                ]}
              />
            </label>

            <label className="block text-sm font-medium text-fw-text-strong">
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
          </div>

          {!serviceId && (
            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.baseUrl')}</span>
              <input
                type="url"
                disabled={!isFieldEditable('baseUrl')}
                value={baseUrl}
                onChange={(e) => {
                  const nextUrl = e.target.value
                  setBaseUrl(nextUrl)
                  setBaseUrlTouched(true)
                  if (nextUrl.trim() !== initialBaseUrl && apiKey.trim() && !isSecretReference(apiKey)) {
                    setApiKey('')
                    setApiKeyTouched(true)
                  }
                }}
                placeholder="https://api.example.com/v1"
                className={inputClass}
              />
            </label>
          )}

          {!plan && <div>
            <label className="block text-sm font-medium text-fw-text-strong" htmlFor="provider-dialog-apikey">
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
                className={`${modelFieldClass} flex-1 font-mono`}
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-fw-border px-3 py-2 text-xs font-medium text-fw-text hover:bg-fw-hover"
              >
                {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {showKey ? t('setup.models.add.hide') : t('setup.models.add.show')}
              </button>
            </div>
            {apiKeyTouched && apiKey.trim() && !isSecretReference(apiKey) && (
              <label className="mt-2 inline-flex items-center gap-2 text-xs text-fw-text">
                <input
                  type="checkbox"
                  checked={saveAsSecret}
                  onChange={(e) => setSaveAsSecret(e.target.checked)}
                />
                <KeyRound className="h-3.5 w-3.5 text-fw-text-muted" />
                <span>{t('setup.models.add.saveAsSecret')}</span>
              </label>
            )}
          </div>}

          {webSearchSupported && (
            <label data-provider-web-search className="flex min-h-11 items-center gap-3 rounded-fw-md border border-fw-border px-3 py-2">
              <span className="min-w-0 flex-1">
                <span id="provider-web-search-title" className="block text-sm font-medium text-fw-text-strong">{t('setup.models.badge.webSearch')}</span>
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

          <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium text-fw-text-strong">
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
            <label className="block text-sm font-medium text-fw-text-strong">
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
          </div>

          <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
            {!perMessageUnsupported && !plan && (
              <label className="block text-sm font-medium text-fw-text-strong">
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

            {!plan && <label className="block text-sm font-medium text-fw-text-strong">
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
            </label>}

            {!plan && listPrices !== 'off' && (
              <label className="block text-sm font-medium text-fw-text-strong">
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

            <label className="block text-sm font-medium text-fw-text-strong">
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
          </div>

          {submitError && (
            <div role="alert" className="rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">
              {submitError}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-fw-border bg-fw-surface-sunken/50 px-3 py-3 sm:px-5">
          <button
            type="button"
            disabled={!isEditable}
            onClick={onRemove}
            className="mr-auto inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-2.5 py-1.5 text-xs font-medium text-fw-danger hover:border-fw-danger-border hover:bg-fw-danger-surface disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('setup.models.providerDialog.removeProvider')}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-fw-border px-3 py-1.5 text-xs font-medium text-fw-text hover:bg-fw-hover"
          >
            {t('setup.models.sheet.cancel')}
          </button>
          <button
            type="submit"
            disabled={busy || !isEditable}
            className="h-[30px] rounded-lg bg-fw-accent px-2.5 text-xs font-medium text-fw-accent-text disabled:opacity-60"
          >
            {t('setup.models.providerDialog.saveChanges')}
          </button>
        </div>
      </form>
    </ModelDialog>
  )
}
