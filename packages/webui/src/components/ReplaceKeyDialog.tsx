import { useEffect, useState } from 'react'
import { ExternalLink, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  otherSecretUsages,
  secretNameFromReference,
  serviceSites,
  type EffectiveProvider,
  type KnownServiceRow,
  type RawProviderInfo,
  type SecretUsage,
} from '../setupModels'
import { checkProvider, keyRefused, type ProviderFailure } from '../providerFailure'
import { ServiceMark } from './BrandMarks'
import { ModelDialog } from './modelUiHelpers'
import ProviderFailureText from './ProviderFailureText'
import SecretInput from './SecretInput'
import { secretUsageText } from './secretUsageText'
import SegmentedControl from './SegmentedControl'

export interface KeyReplacement {
  /** Empty when only the site changes. */
  value: string
  /** The secret is shared: store the new key separately and leave the old one to the others. */
  onlyHere: boolean
  /** The service's other site, when the user switched to it. */
  service?: KnownServiceRow
}

export type KeyReplacementResult = { ok: true } | { ok: false; error: string; detail?: string }

/**
 * Replaces one provider's key in a single step: checks the new key, then saves it. A refused key
 * stops here with the choice to save it anyway; a check that couldn't finish doesn't stop the save.
 */
export default function ReplaceKeyDialog({ providerKey, raw, effective, services, onSave, onClose }: {
  providerKey: string
  raw: RawProviderInfo
  effective: Extract<EffectiveProvider, { kind: 'concrete' }> | null
  services: readonly KnownServiceRow[]
  onSave: (replacement: KeyReplacement) => Promise<KeyReplacementResult>
  onClose: () => void
}) {
  const { t } = useI18n()
  const secretName = secretNameFromReference(raw.apiKey)
  const declared = services.find((service) => service.id === raw.service) ?? null
  const service = declared ?? services.find((row) => row.id === effective?.service) ?? null
  // Only a declared service can switch sites here; a written address belongs to Provider settings.
  const sites = declared && raw.providerEditability.editable && raw.fieldEditability.service?.editable !== false
    ? serviceSites(declared, services) : []
  const [siteId, setSiteId] = useState(declared?.id ?? '')
  const site = sites.find((row) => row.id === siteId) ?? service
  const siteChanged = !!declared && !!site && site.id !== declared.id
  const [value, setValue] = useState('')
  const [shared, setShared] = useState<SecretUsage[]>([])
  const [onlyHere, setOnlyHere] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'checking' | 'saving'>('idle')
  const [refused, setRefused] = useState<ProviderFailure | null>(null)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)
  const busy = phase !== 'idle'

  useEffect(() => {
    if (!secretName) return
    let active = true
    void otherSecretUsages(API_BASE_PATH, secretName, providerKey).then((usages) => { if (active && usages) setShared(usages) })
    return () => { active = false }
  }, [secretName, providerKey])

  const key = value.trim()
  const canSave = !busy && (key !== '' || (siteChanged && !!raw.apiKey))

  const save = async (saveRefusedKey = false) => {
    if (!canSave) return
    setRefused(null)
    setError(null)
    if (!saveRefusedKey && (!site || site.listModels)) {
      setPhase('checking')
      const providerType = siteChanged ? raw.providerType ?? site?.providerType : effective?.providerType ?? raw.providerType ?? site?.providerType
      const result = await checkProvider('list', {
        providerKey,
        ...(declared
          ? { service: site!.id, ...(providerType ? { providerType } : {}) }
          : { providerType: providerType || 'openai-responses', baseUrl: effective?.baseUrl ?? raw.baseUrl ?? '' }),
        apiKey: key || raw.apiKey,
        ...(raw.extraHeaders && Object.keys(raw.extraHeaders).length > 0 ? { extraHeaders: raw.extraHeaders } : {}),
      }, services)
      if (!result.ok && keyRefused(result.failure)) {
        setPhase('idle')
        setRefused(result.failure)
        return
      }
    }
    setPhase('saving')
    const saved = await onSave({ value: key, onlyHere: onlyHere && shared.length > 0, ...(siteChanged && site ? { service: site } : {}) })
    if (!saved.ok) {
      setPhase('idle')
      setError({ message: saved.error, detail: saved.detail })
    }
  }

  return (
    <ModelDialog aria-labelledby="replace-key-title" data-replace-key-dialog={providerKey} onClose={busy ? undefined : onClose}>
      <form
        onSubmit={(event) => { event.preventDefault(); void save() }}
        className="flex max-h-[88vh] w-full max-w-md flex-col overflow-hidden rounded-fw-lg border border-fw-border bg-fw-surface shadow-fw-float"
      >
        <div className="flex items-center gap-3 border-b border-fw-border px-5 py-4">
          <ServiceMark serviceId={service?.id} />
          <h3 id="replace-key-title" className="min-w-0 flex-1 truncate text-fw-title font-semibold text-fw-text-strong">
            {t('setup.models.key.replaceTitle', { provider: service && service.id === providerKey ? service.name : providerKey })}
          </h3>
          <button type="button" onClick={onClose} disabled={busy} aria-label={t('common.close')} data-tooltip className="fw-button fw-button-ghost fw-button-icon">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {sites.length > 1 && (
            <div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="text-fw-control font-medium text-fw-text-strong">{t('setup.models.region.label')}</span>
                <SegmentedControl
                  label={t('setup.models.region.label')}
                  attribute="data-service-site"
                  value={siteId}
                  onChange={(next) => { if (!busy) { setSiteId(next); setRefused(null) } }}
                  options={sites.map((row) => ({
                    value: row.id,
                    label: t(row.region === 'china' ? 'setup.models.region.china' : 'setup.models.region.global'),
                  }))}
                />
              </div>
              <p className="mt-1 text-fw-small text-fw-text-muted">{t('setup.models.region.help')}</p>
            </div>
          )}
          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="replace-key-value" className="text-fw-control font-medium text-fw-text-strong">{t('setup.models.key.new')}</label>
              {site?.keyUrl && (
                <a href={site.keyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-fw-small font-medium text-fw-accent hover:underline">
                  {t('setup.models.add.getKey')}
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
            <SecretInput
              id="replace-key-value"
              className="mt-1"
              value={value}
              onChange={(next) => { setValue(next); setRefused(null); setError(null) }}
              submitOnEnter
              autoFocus
              disabled={busy}
              placeholder={t('setup.models.add.apiKeyPlaceholder')}
            />
          </div>
          {shared.length > 0 && (
            <fieldset data-replace-key-shared aria-label={t('setup.models.key.replace')} disabled={busy} className="space-y-2 rounded-fw-md border border-fw-border bg-fw-surface-sunken px-3 py-2.5 text-fw-control text-fw-text">
              <p className="break-words text-fw-small text-fw-text-muted">{t('setup.models.key.shared', { usages: secretUsageText(shared) })}</p>
              {[false, true].map((only) => (
                <label key={String(only)} className="flex cursor-pointer items-start gap-2 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:items-center">
                  <input type="radio" name="replace-key-scope" data-replace-key-scope={only ? 'here' : 'all'} checked={onlyHere === only} onChange={() => setOnlyHere(only)} className="mt-1 [@media(pointer:coarse)]:mt-0" />
                  <span>{t(only ? 'setup.models.key.sharedOnlyThis' : 'setup.models.key.sharedAll')}</span>
                </label>
              ))}
            </fieldset>
          )}
          {refused && (
            <div role="alert" data-replace-key-refused className="flex flex-col gap-2 rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-small text-fw-danger">
              <ProviderFailureText message={refused.message} detail={refused.detail} />
              <button type="button" data-replace-key-anyway onClick={() => void save(true)} className="fw-button fw-button-compact self-start">
                {t('setup.models.add.saveAnyway')}
              </button>
            </div>
          )}
          {error && (
            <div role="alert" className="rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-small text-fw-danger">
              <ProviderFailureText {...error} />
            </div>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-fw-border px-5 py-3">
          <button type="button" onClick={onClose} disabled={busy} className="fw-button">{t('common.cancel')}</button>
          <button type="submit" data-replace-key-save disabled={!canSave} className="fw-button fw-button-primary">
            {t(phase === 'checking' ? 'setup.models.add.checkingKey' : phase === 'saving' ? 'setup.models.saving' : 'setup.models.key.saveAndCheck')}
          </button>
        </div>
      </form>
    </ModelDialog>
  )
}
