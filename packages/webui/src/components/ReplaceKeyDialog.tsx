import { useEffect, useRef, useState } from 'react'
import { ExternalLink, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { extractHostDisplay, secretNameFromReference, serviceSites, type KnownServiceRow } from '../setupModels'
import { connectionRequest, headersWithKey, targetId, useSecretScope, type KeyConnection, type KeyTarget, type SecretPlace } from '../providerKeys'
import { checkProvider, keyRefused, type ProviderCheck, type ProviderFailure } from '../providerFailure'
import { ServiceMark } from './BrandMarks'
import { ModelDialog } from './modelUiHelpers'
import ProviderFailureText from './ProviderFailureText'
import SecretInput from './SecretInput'
import { secretUsageText } from './secretUsageText'
import SegmentedControl from './SegmentedControl'

export interface KeyReplacement {
  value: string
  /** The secret is shared: store the new key separately and leave the old one to the others. */
  onlyHere: boolean
  /** The service's other site, when the user switched to it. */
  service?: KnownServiceRow
  /** What the check before the save found; null when there was none. */
  check: ProviderCheck | null
  /** The other uses of the secret the dialog showed. */
  others: readonly SecretPlace[]
  /** The secret this dialog already stored, so a save that is tried again uses it instead of another. */
  stored: { current: string | null }
}

/** `changed`: the configuration or the key's uses are no longer what the dialog showed, so nothing was saved. */
export type KeyReplacementResult = { ok: true } | { ok: false; error: string; detail?: string; changed?: boolean }

/**
 * Replaces the saved key of a provider, or of a model that has its own, in a single step: checks the
 * new key, then saves it. A refused key stops here with the choice to save it anyway; a check that
 * couldn't finish doesn't stop the save.
 */
export default function ReplaceKeyDialog({ target, connection, resolved, notice, services, siteEditable, hasOtherKeys, canSeparate, onSave, onOpenSettings, onOpenYaml, onClose }: {
  target: KeyTarget
  connection: KeyConnection
  /** The endpoint Main resolved for this connection; null while it is unknown. */
  resolved: { service?: string | null; baseUrl?: string | null; providerType?: string } | null
  /** Why the user has to fill this in again. */
  notice?: string
  services: readonly KnownServiceRow[]
  siteEditable: boolean
  /** Other keys go to the provider's address too, so Provider settings asks about them when it changes. */
  hasOtherKeys: boolean
  /** The key field can be written here, so the new key can be stored apart from a shared secret. */
  canSeparate: boolean
  onSave: (replacement: KeyReplacement) => Promise<KeyReplacementResult>
  onOpenSettings: () => void
  onOpenYaml: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const declared = services.find((service) => service.id === connection.service) ?? null
  const service = declared ?? services.find((row) => row.id === resolved?.service) ?? null
  // Only a declared service can switch sites here; a written address belongs to Provider settings.
  const allSites = declared && siteEditable ? serviceSites(declared, services) : []
  const sites = hasOtherKeys ? [] : allSites
  const [siteId, setSiteId] = useState(declared?.id ?? '')
  const site = sites.find((row) => row.id === siteId) ?? service
  const siteChanged = !!declared && !!site && site.id !== declared.id
  const [value, setValue] = useState('')
  // Another site's key gets its own secret, saved together with the site: neither is ever used alone.
  const secret = secretNameFromReference(connection.apiKey)
  const overwrites = secret !== null && !siteChanged
  const scope = useSecretScope(secret, target)
  const stored = useRef<string | null>(null)
  const shared = overwrites ? scope.others : []
  const [onlyHere, setOnlyHere] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'checking' | 'saving'>('idle')
  const [refused, setRefused] = useState<ProviderFailure | null>(null)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(notice ? { message: notice } : null)
  const busy = phase !== 'idle'
  const locked = !overwrites && !canSeparate
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => { open.current = false }
  }, [])

  const key = value.trim()
  const canSave = !busy && key !== '' && !locked && scope.status === 'ready'

  const save = async (saveRefusedKey = false) => {
    if (!canSave) return
    setRefused(null)
    setError(null)
    const separate = onlyHere && shared.length > 0 && canSeparate
    // The connection as it will be: a header that refers to the replaced secret has the new key too.
    const next: KeyConnection = {
      ...connection,
      ...(siteChanged ? { service: site!.id } : {}),
      apiKey: key,
      extraHeaders: headersWithKey(connection.extraHeaders, overwrites && !separate ? secret : null, key),
    }
    const request = !site || site.listModels ? connectionRequest(target, next, resolved) : null
    let check: ProviderCheck | null = refused ? { ok: false, failure: refused } : null
    if (!saveRefusedKey && request) {
      setPhase('checking')
      check = await checkProvider('list', request, services)
      // The page was left meanwhile: nothing is saved behind the user's back.
      if (!open.current) return
      if (!check.ok && keyRefused(check.failure)) {
        setPhase('idle')
        setRefused(check.failure)
        return
      }
    }
    setPhase('saving')
    const saved = await onSave({ value: key, onlyHere: separate, check, others: scope.others, stored, ...(siteChanged && site ? { service: site } : {}) })
    if (!saved.ok) {
      setPhase('idle')
      setError({ message: saved.error, detail: saved.detail })
      if (saved.changed) scope.retry()
    }
  }

  return (
    <ModelDialog aria-labelledby="replace-key-title" data-replace-key-dialog={targetId(target)} onClose={busy ? undefined : onClose}>
      <form
        onSubmit={(event) => { event.preventDefault(); void save() }}
        className="flex max-h-[88vh] w-full max-w-md flex-col overflow-hidden rounded-fw-lg border border-fw-border bg-fw-surface shadow-fw-float"
      >
        <div className="flex items-center gap-3 border-b border-fw-border px-5 py-4">
          <ServiceMark serviceId={service?.id} />
          <div className="min-w-0 flex-1">
            <h3 id="replace-key-title" className="truncate text-fw-title font-semibold text-fw-text-strong">
              {t('setup.models.key.replaceTitle', { provider: target.modelId === undefined && service?.id === target.providerKey ? service.name : targetId(target) })}
            </h3>
            <p data-replace-key-address className="truncate text-fw-small text-fw-text-muted">{extractHostDisplay(connection.baseUrl || site?.baseUrl || resolved?.baseUrl)}</p>
          </div>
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
          {hasOtherKeys && allSites.length > 1 && (
            <div data-replace-key-site-elsewhere className="flex flex-wrap items-center gap-2 text-fw-small text-fw-text-muted">
              <span className="min-w-0 flex-1 basis-48">{t('setup.models.key.siteElsewhere')}</span>
              <button type="button" disabled={busy} onClick={onOpenSettings} className="fw-button fw-button-compact">{t('setup.models.providerSettings')}</button>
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
          {locked && (
            <div data-replace-key-locked className="flex flex-wrap items-center gap-2 rounded-fw-md border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-fw-small text-fw-warning">
              <span className="min-w-0 flex-1 basis-48">{t('setup.models.providerDialog.sharedFieldsNotice')}</span>
              <button type="button" onClick={onOpenYaml} className="fw-button fw-button-compact">{t('setup.models.openYaml')}</button>
            </div>
          )}
          {scope.status === 'loading' && (
            <p role="status" data-replace-key-scope-loading className="text-fw-small text-fw-text-muted">{t('setup.models.key.scopeLoading')}</p>
          )}
          {scope.status === 'failed' && (
            <div role="alert" data-replace-key-scope-failed className="flex flex-wrap items-center gap-2 rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-small text-fw-danger">
              <span className="min-w-0 flex-1 basis-48">{t('setup.models.key.scopeFailed')}</span>
              <button type="button" data-replace-key-scope-retry onClick={scope.retry} className="fw-button fw-button-compact">{t('common.retry')}</button>
            </div>
          )}
          {shared.length > 0 && !canSeparate && (
            <p data-replace-key-shared-all className="break-words text-fw-small text-fw-text-muted">{t('setup.models.key.sharedAlways', { usages: secretUsageText(shared) })}</p>
          )}
          {shared.length > 0 && canSeparate && (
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
