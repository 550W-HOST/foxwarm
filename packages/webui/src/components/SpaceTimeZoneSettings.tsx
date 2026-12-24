import { useMemo, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { timeZoneChoices, timeZoneSearchText, useTimeZoneLocale } from '../timeZoneNames'
import { deviceTimeZone, setSpaceTimeZone, useWebUiMode } from '../webUiMode'
import Select, { type SelectOption } from './Select'
import { SavedStatus, useSavedStatus } from './SaveBar'

export default function SpaceTimeZoneSettings() {
  const { timeZone } = useWebUiMode()
  return timeZone ? <Editor value={timeZone} /> : null
}

function Editor({ value }: { value: string }) {
  const { t } = useI18n()
  const { locale, cities } = useTimeZoneLocale()
  const [draft, setDraft] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const status = useSavedStatus()
  const device = deviceTimeZone()
  // Every zone the browser knows, this device's first; the saved value is listed as saved, and a
  // saved value the browser can't name follows the device's zone.
  const options = useMemo<SelectOption[]>(() => {
    const { zones, device: deviceZone, unknown } = timeZoneChoices({ value, device, locale, cities })
    // Names people search for that the zone data doesn't use.
    const aliases: Readonly<Record<string, string>> = { 'Asia/Shanghai': t('appearance.timeZoneKeywordsShanghai') }
    const rows: SelectOption[] = zones.map(zone => ({
      value: zone.id,
      label: zone.label,
      detail: zone.id,
      ...(zone.id === deviceZone ? { tag: t('appearance.timeZoneDevice') } : {}),
      keywords: [timeZoneSearchText(zone, cities), aliases[zone.id], zone.replaces && aliases[zone.replaces]].filter(Boolean).join(' '),
    }))
    if (unknown) rows.splice(deviceZone ? 1 : 0, 0, { value: unknown, label: unknown })
    return rows
  }, [value, device, locale, cities, t])
  const current = draft ?? value
  const update = (next?: string) => { setDraft(next); setError(''); status.clear() }
  const save = async () => {
    if (saving || current === value) return
    setSaving(true)
    setError('')
    try {
      const response = await fetch(`${API_BASE_PATH}/webui/settings`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ timeZone: current }),
      })
      if (!response.ok) {
        setError(response.status === 400 ? t('appearance.invalidTimeZone') : t('common.requestFailed', { status: response.status }))
        return
      }
      const { settings } = await response.json()
      setSpaceTimeZone(settings.timeZone)
      update()
      status.markSaved()
    } catch {
      setError(t('common.unreachable'))
    } finally {
      setSaving(false)
    }
  }
  return <section>
    <h2 className="mb-3 text-fw-ui font-semibold text-fw-text-strong"><label htmlFor="webui-time-zone">{t('appearance.timeZone')}</label></h2>
    <form onSubmit={event => { event.preventDefault(); void save() }} className="rounded-xl border border-fw-border bg-fw-surface p-4" data-space-time-zone>
      <div className="flex flex-wrap items-center gap-3">
        <Select id="webui-time-zone" searchable value={current} options={options} disabled={saving} onChange={update}
          aria-label={t('appearance.timeZone')} searchPlaceholder={t('appearance.timeZoneSearch')}
          className="h-9 min-w-0 flex-[1_1_14rem] rounded-lg border border-fw-border-strong bg-fw-surface px-2.5 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring disabled:opacity-60" />
        <div className="ml-auto flex items-center gap-2">
          <SavedStatus show={status.saved} />
          <button type="button" data-space-time-zone-cancel disabled={saving || current === value} onClick={() => update()} className="fw-button">{t('common.cancel')}</button>
          <button type="submit" disabled={saving || current === value} className="fw-button fw-button-primary">{saving ? t('appearance.saving') : t('common.save')}</button>
        </div>
      </div>
      <p className="mt-3 text-xs leading-relaxed text-fw-text-muted">{t('appearance.timeZoneHint')}</p>
      {error && <p role="alert" className="mt-2 text-xs text-fw-danger">{error}</p>}
    </form>
  </section>
}
