import { useEffect, useState } from 'react'
import { Eye, EyeOff, KeyRound, Trash2, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  isSecretReference,
  MODEL_PROVIDER_TYPES,
  secretNameForProvider,
  secretReference,
  serviceAllProtocols,
  type KnownServiceRow,
  type ProviderSettingsPatch,
  type RawProviderInfo,
} from '../setupModels'
import { ServiceAvatar, useModelFormatters } from './modelUiHelpers'

interface ProviderSettingsDialogProps {
  providerKey: string
  rawProvider: RawProviderInfo
  services: readonly KnownServiceRow[]
  onApply: (patch: ProviderSettingsPatch, secretFallbackNotice?: string) => void
  onRemove: () => void
  onClose: () => void
}

export default function ProviderSettingsDialog({
  providerKey,
  rawProvider,
  services,
  onApply,
  onRemove,
  onClose,
}: ProviderSettingsDialogProps) {
  const { t } = useI18n()
  const { protocolLabel } = useModelFormatters()
  const [serviceId, setServiceId] = useState(rawProvider.service ?? '')
  const selectedService = services.find((s) => s.id === serviceId) ?? null
  const [providerType, setProviderType] = useState(
    rawProvider.providerType || selectedService?.providerType || 'openai-completions'
  )
  const [baseUrl, setBaseUrl] = useState(rawProvider.baseUrl ?? '')
  const [apiKey, setApiKey] = useState(rawProvider.apiKey ?? '')
  const [showKey, setShowKey] = useState(false)
  const [saveAsSecret, setSaveAsSecret] = useState(false)
  const [contextLimit, setContextLimit] = useState(rawProvider.contextLimit ? String(rawProvider.contextLimit) : '')
  const [maxOutput, setMaxOutput] = useState(rawProvider.maxOutput ? String(rawProvider.maxOutput) : '')
  const [perMessageEffort, setPerMessageEffort] = useState<'unset' | 'on' | 'off'>(
    rawProvider.perMessageEffort === true ? 'on' : rawProvider.perMessageEffort === false ? 'off' : 'unset'
  )
  const [listPrices, setListPrices] = useState<'default' | 'noLong' | 'off'>(() => {
    if (rawProvider.listPrices === false) return 'off'
    if (typeof rawProvider.listPrices === 'object' && rawProvider.listPrices?.longContext === false) return 'noLong'
    return 'default'
  })
  const [listPricesScale, setListPricesScale] = useState(() =>
    typeof rawProvider.listPrices === 'object' && typeof rawProvider.listPrices?.scale === 'number'
      ? String(rawProvider.listPrices.scale)
      : ''
  )
  const [disallowEmptyResponse, setDisallowEmptyResponse] = useState<'unset' | 'retry' | 'accept'>(
    rawProvider.disallowEmptyResponse === true ? 'retry' : rawProvider.disallowEmptyResponse === false ? 'accept' : 'unset'
  )
  const [busy, setBusy] = useState(false)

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

  const handleServiceChange = (nextServiceId: string) => {
    setServiceId(nextServiceId)
    const nextSvc = services.find((s) => s.id === nextServiceId)
    if (nextSvc) {
      setProviderType(nextSvc.providerType)
      setBaseUrl('')
    } else if (!baseUrl && selectedService) {
      setBaseUrl(selectedService.baseUrl)
    }
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    let finalApiKey = apiKey.trim()
    let secretFallback: string | undefined
    if (saveAsSecret && finalApiKey && !isSecretReference(finalApiKey)) {
      const secretName = secretNameForProvider(providerKey)
      try {
        const res = await fetch(`${API_BASE_PATH}/setup/secrets/${encodeURIComponent(secretName)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: finalApiKey }),
        })
        if (res.ok) {
          finalApiKey = secretReference(secretName)
        } else {
          secretFallback = t('setup.models.add.secretFallbackNotice')
        }
      } catch {
        secretFallback = t('setup.models.add.secretFallbackNotice')
      }
    }

    const ctxNum = contextLimit.trim() ? Number(contextLimit.trim()) : null
    const outNum = maxOutput.trim() ? Number(maxOutput.trim()) : null
    const scaleNum = listPricesScale.trim() ? Number(listPricesScale.trim()) : null
    const validScale = scaleNum !== null && Number.isFinite(scaleNum) && scaleNum >= 0 ? scaleNum : null
    let nextListPrices: ProviderSettingsPatch['listPrices'] = null
    if (listPrices === 'off') {
      nextListPrices = false
    } else if (listPrices === 'noLong' || validScale !== null) {
      nextListPrices = {
        ...(listPrices === 'noLong' ? { longContext: false } : {}),
        ...(validScale !== null ? { scale: validScale } : {}),
      }
    }
    const patch: ProviderSettingsPatch = {
      service: selectedService ? selectedService.id : null,
      serviceDefaultProtocol: selectedService?.providerType ?? null,
      providerType: providerType || null,
      baseUrl: selectedService ? null : baseUrl.trim() || null,
      apiKey: finalApiKey || null,
      contextLimit: ctxNum && Number.isSafeInteger(ctxNum) && ctxNum > 0 ? ctxNum : null,
      maxOutput: outNum && Number.isSafeInteger(outNum) && outNum > 0 ? outNum : null,
      perMessageEffort: perMessageEffort === 'on' ? true : perMessageEffort === 'off' ? false : null,
      listPrices: nextListPrices,
      disallowEmptyResponse:
        disallowEmptyResponse === 'retry' ? true : disallowEmptyResponse === 'accept' ? false : null,
    }
    setBusy(false)
    onApply(patch, secretFallback)
  }

  const inputClass =
    'mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-input px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20'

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
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.service')}</span>
              <select value={serviceId} onChange={(e) => handleServiceChange(e.target.value)} className={inputClass}>
                <option value="">{t('setup.models.otherService')}</option>
                {services.map((svc) => (
                  <option key={svc.id} value={svc.id}>
                    {svc.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.protocol')}</span>
              <select value={providerType} onChange={(e) => setProviderType(e.target.value)} className={inputClass}>
                {protocolOptions.map((proto) => (
                  <option key={proto} value={proto}>
                    {protocolLabel(proto)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {!selectedService && (
            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.baseUrl')}</span>
              <input
                type="url"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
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
                type={showKey || isSecretReference(apiKey) ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value)
                  if (e.target.value.trim() && !isSecretReference(e.target.value)) {
                    setSaveAsSecret(true)
                  }
                }}
                placeholder={t('setup.models.add.apiKeyPlaceholder')}
                className="min-w-0 flex-1 rounded-lg border border-fw-border-strong bg-fw-input px-3 py-2 font-mono text-sm text-fw-text-strong outline-none focus:border-fw-accent-border"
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
            {apiKey.trim() && !isSecretReference(apiKey) && (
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
                step={1000}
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
                step={1000}
                value={maxOutput}
                onChange={(e) => setMaxOutput(e.target.value)}
                placeholder={t('setup.models.sheet.src.builtin')}
                className={inputClass}
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.perMessageEffort')}</span>
              <select
                value={perMessageEffort}
                onChange={(e) => setPerMessageEffort(e.target.value as 'unset' | 'on' | 'off')}
                className={inputClass}
              >
                <option value="unset">{t('setup.models.sheet.src.builtin')}</option>
                <option value="on">{t('setup.models.sheet.on')}</option>
                <option value="off">{t('setup.models.sheet.off')}</option>
              </select>
            </label>

            <label className="block text-sm font-medium text-fw-text-strong">
              <span>{t('setup.models.providerDialog.listPrices')}</span>
              <select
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
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-fw-border bg-fw-surface-sunken/50 px-5 py-3">
          <button
            type="button"
            onClick={onRemove}
            className="inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-3 py-1.5 text-xs font-medium text-fw-danger hover:border-fw-danger-border hover:bg-fw-danger-surface"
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
            disabled={busy}
            className="rounded-lg bg-fw-accent px-4 py-1.5 text-xs font-medium text-fw-accent-text disabled:opacity-60"
          >
            {t('setup.models.providerDialog.saveChanges')}
          </button>
        </div>
      </form>
    </div>
  )
}
