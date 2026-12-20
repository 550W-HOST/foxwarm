import { useState } from 'react'
import { Globe2, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { SavedStatus, useSavedStatus } from './SaveBar'
import { buildSvgFaviconDataUrl, saveWebUiBranding, webUiTitle, type WebUiBranding } from '../webUiBranding'

interface WebUiBrandingSettingsProps {
  value: WebUiBranding
  onSaved: (value: WebUiBranding) => void
}

export default function WebUiBrandingSettings({ value, onSaved }: WebUiBrandingSettingsProps) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<WebUiBranding | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const status = useSavedStatus()
  const current = draft ?? value
  const changed = current.instanceName !== value.instanceName || current.tabIcon !== value.tabIcon
  const title = webUiTitle(current.instanceName.replace(/\s+/g, ' '))
  const icon = buildSvgFaviconDataUrl(current.tabIcon.replace(/\s+/g, ' ')) || './favicon.svg'
  const update = (next: WebUiBranding | null) => {
    setDraft(next)
    setError('')
    status.clear()
  }
  const save = async () => {
    if (!changed || saving) return
    setSaving(true)
    setError('')
    try {
      onSaved(await saveWebUiBranding(current))
      setDraft(null)
      status.markSaved()
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : t('appearance.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const inputClass = 'mt-1.5 block h-9 w-full rounded-lg border border-fw-border-strong bg-fw-surface px-2.5 text-sm text-fw-text-strong outline-none placeholder:text-fw-text-muted focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring disabled:opacity-70'
  return <section data-webui-branding-settings>
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('appearance.identity')}</h2>
      <span className="inline-flex items-center gap-1.5 text-xs text-fw-text-muted"><Globe2 className="h-3.5 w-3.5" aria-hidden="true" />{t('appearance.visibleToAll')}</span>
    </div>
    <form onSubmit={event => { event.preventDefault(); void save() }} className="rounded-xl border border-fw-border bg-fw-surface p-4">
      <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
        <div className="flex min-w-0 flex-[2_1_17rem] items-end gap-3">
          <label className="w-20 shrink-0 text-[13px] font-medium text-fw-text" htmlFor="webui-tab-icon">{t('management.anchor.tabIcon')}
            <input id="webui-tab-icon" type="text" maxLength={32} value={current.tabIcon} disabled={saving} placeholder={t('appearance.defaultIcon')}
              onChange={event => update({ ...current, tabIcon: event.target.value })} className={`${inputClass} text-center`} />
          </label>
          <label className="min-w-0 flex-1 text-[13px] font-medium text-fw-text" htmlFor="webui-instance-name">{t('management.anchor.instanceName')}
            <input id="webui-instance-name" type="text" maxLength={80} value={current.instanceName} disabled={saving} placeholder="Foxwarm"
              onChange={event => update({ ...current, instanceName: event.target.value })} className={inputClass} />
          </label>
        </div>
        <div className="min-w-0 flex-[1_1_13rem]">
          <div className="mb-1.5 text-[13px] font-medium text-fw-text">{t('appearance.tabPreview')}</div>
          <div className="flex h-9 items-end rounded-lg bg-fw-canvas px-2.5" data-tab-preview>
            <div className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-t-md bg-fw-surface px-2.5 text-xs text-fw-text-strong">
              <img src={icon} className="h-4 w-4 shrink-0" alt="" />
              <span className="min-w-0 flex-1 truncate" title={title}>{title}</span>
              <X className="h-3 w-3 shrink-0 text-fw-text-muted" aria-hidden="true" />
            </div>
          </div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <p className="text-xs text-fw-text-muted">{t('appearance.defaults')}</p>
        <div className="ml-auto flex items-center gap-2">
          <SavedStatus show={status.saved} />
          <button type="button" disabled={!changed || saving} onClick={() => update(null)} className="fw-button">{t('common.cancel')}</button>
          <button type="submit" disabled={!changed || saving} className="fw-button fw-button-primary">{saving ? t('appearance.saving') : t('common.save')}</button>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-fw-danger [overflow-wrap:anywhere]">{error}</p>}
    </form>
  </section>
}
