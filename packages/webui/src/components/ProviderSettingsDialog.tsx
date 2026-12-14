import { useEffect, useState } from 'react'
import { AlertTriangle, Code2, Eye, EyeOff, KeyRound, Trash2, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  createUniqueSecret,
  isSecretReference,
  MODEL_PROVIDER_TYPES,
  secretNameForProvider,
  serviceAllProtocols,
  type KnownServiceRow,
  type ProviderSettingsPatch,
  type RawProviderInfo,
} from '../setupModels'
import { ServiceAvatar, useModelFormatters } from './modelUiHelpers'

interface ProviderSettingsDialogProps {
  providerKey: string
  rawProvider: RawProviderInfo
  effectiveProviderType?: string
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
  const serviceSwitchable =
    isFieldEditable('service') && isFieldEditable('baseUrl') && isFieldEditable('providerType')
  const initialServiceId = rawProvider.service ?? ''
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
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const protocolOptions = selectedService
    ? serviceAllProtocols(selectedService)
    : MODEL_PROVIDER_TYPES.map((p) => p.value)
  const effectiveProtocol = providerType || initialDisplayProtocol
  const perMessageUnsupported = effectiveProtocol === 'openai-completions'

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

    setBusy(false)
    onApply(patch, secretFallback)
  }

  const inputClass =
    'mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-input px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:opacity-60'

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="provider-dialog-title"
      data-provider-settings-dialog={providerKey}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl"
      >
        <div className="flex items-center gap-3 border-b border-fw-border px-5 py-4">
          <ServiceAvatar serviceId={serviceId || undefined} label={selectedService?.name || providerKey} size="md" />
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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.service')}</span>
              <select
                value={serviceId}
                disabled={!serviceSwitchable || !catalogLoaded}
                onChange={(e) => handleServiceChange(e.target.value)}
                className={inputClass}
              >
                <option value="">{t('setup.models.otherService')}</option>
                {serviceId && !services.some((s) => s.id === serviceId) && (
                  <option value={serviceId}>{serviceId}</option>
                )}
                {services.map((svc) => (
                  <option key={svc.id} value={svc.id}>
                    {svc.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.protocol')}</span>
              <select
                value={providerType}
                disabled={!isFieldEditable('providerType') || (!catalogLoaded && Boolean(serviceId))}
                onChange={(e) => {
                  setProviderType(e.target.value)
                  setProtocolTouched(true)
                }}
                className={inputClass}
              >
                {providerType && !protocolOptions.includes(providerType) && (
                  <option value={providerType}>{protocolLabel(providerType)}</option>
                )}
                {protocolOptions.map((proto) => (
                  <option key={proto} value={proto}>
                    {protocolLabel(proto)}
                  </option>
                ))}
              </select>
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

          <div>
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
                className="min-w-0 flex-1 rounded-lg border border-fw-border-strong bg-fw-input px-3 py-2 font-mono text-sm text-fw-text-strong outline-none focus:border-fw-accent-border disabled:opacity-60"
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
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {!perMessageUnsupported && (
              <label className="block text-sm font-medium text-fw-text-strong">
                <span>{t('setup.models.providerDialog.perMessageEffort')}</span>
                <select
                  disabled={!isFieldEditable('perMessageEffort')}
                  value={perMessageEffort}
                  onChange={(e) => setPerMessageEffort(e.target.value as 'unset' | 'on' | 'off')}
                  className={inputClass}
                >
                  <option value="unset">{t('setup.models.sheet.src.builtin')}</option>
                  <option value="on">{t('setup.models.sheet.on')}</option>
                  <option value="off">{t('setup.models.sheet.off')}</option>
                </select>
              </label>
            )}

            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.listPrices')}</span>
              <select
                disabled={!isFieldEditable('listPrices')}
                value={listPrices}
                onChange={(e) => setListPrices(e.target.value as 'default' | 'noLong' | 'off')}
                className={inputClass}
              >
                <option value="default">{t('setup.models.providerDialog.listPricesDefault')}</option>
                <option value="noLong">{t('setup.models.providerDialog.listPricesNoLong')}</option>
                <option value="off">{t('setup.models.providerDialog.listPricesOff')}</option>
              </select>
            </label>

            {listPrices !== 'off' && (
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
              <select
                disabled={!isFieldEditable('disallowEmptyResponse')}
                value={disallowEmptyResponse}
                onChange={(e) => setDisallowEmptyResponse(e.target.value as 'unset' | 'retry' | 'accept')}
                className={inputClass}
              >
                <option value="unset">{t('setup.models.sheet.src.standard')}</option>
                <option value="accept">{t('setup.models.sheet.emptyAccept')}</option>
                <option value="retry">{t('setup.models.sheet.emptyRetry')}</option>
              </select>
            </label>
          </div>

          {submitError && (
            <div role="alert" className="rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">
              {submitError}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-fw-border bg-fw-surface-sunken/50 px-5 py-3">
          <button
            type="button"
            disabled={!isEditable}
            onClick={onRemove}
            className="inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-3 py-1.5 text-xs font-medium text-fw-danger hover:border-fw-danger-border hover:bg-fw-danger-surface disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('setup.models.providerDialog.removeProvider')}
          </button>
          <div className="flex-1" />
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
            className="rounded-lg bg-fw-accent px-4 py-1.5 text-xs font-medium text-fw-accent-text disabled:opacity-60"
          >
            {t('setup.models.providerDialog.saveChanges')}
          </button>
        </div>
      </form>
    </div>
  )
}
