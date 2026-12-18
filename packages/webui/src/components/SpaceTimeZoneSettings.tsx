import { useMemo, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { deviceTimeZone, setSpaceTimeZone, useWebUiMode } from '../webUiMode'

export default function SpaceTimeZoneSettings() {
  const { timeZone } = useWebUiMode()
  return timeZone ? <Editor value={timeZone} /> : null
}

function Editor({ value }: { value: string }) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const device = deviceTimeZone()
  const choices = useMemo(() => {
    const zones = new Set(['UTC', value, ...Intl.supportedValuesOf?.('timeZone') ?? []])
    if (device) zones.add(device)
    return [...zones].sort()
  }, [value, device])
  const current = draft ?? value
  const update = (next?: string) => { setDraft(next); setError('') }
  const save = async () => {
    if (saving || current === value) return
    setSaving(true)
    setError('')
    try {
      const response = await fetch(`${API_BASE_PATH}/webui/settings`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ timeZone: current.trim() }),
      })
      if (!response.ok) {
        setError(response.status === 400 ? t('appearance.invalidTimeZone') : t('common.requestFailed', { status: response.status }))
        return
      }
      const { settings } = await response.json()
      setSpaceTimeZone(settings.timeZone)
      update()
    } catch {
      setError(t('common.unreachable'))
    } finally {
      setSaving(false)
    }
  }
  return <section>
    <h2 className="mb-3 text-base font-semibold text-fw-text-strong"><label htmlFor="webui-time-zone">{t('appearance.timeZone')}</label></h2>
    <form onSubmit={event => { event.preventDefault(); void save() }} className="rounded-xl border border-fw-border bg-fw-surface p-4">
      <div className="flex flex-wrap items-center gap-3">
        <input id="webui-time-zone" list="webui-time-zones" autoComplete="off" value={current} disabled={saving}
          onChange={event => update(event.target.value)} onFocus={event => event.target.select()}
          className="h-9 min-w-0 flex-[1_1_14rem] rounded-lg border border-fw-border-strong bg-fw-surface px-2.5 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-1 focus:ring-fw-focus-ring" />
        <datalist id="webui-time-zones">{choices.map(zone => <option key={zone} value={zone} />)}</datalist>
        {device && <button type="button" disabled={saving || current === device} onClick={() => update(device)}
          className="text-[13px] font-medium text-fw-accent hover:underline disabled:text-fw-text-muted disabled:no-underline">{t('appearance.useDeviceZone')}</button>}
        <div className="ml-auto flex gap-2 text-[13px] font-medium">
          <button type="button" disabled={saving || current === value} onClick={() => update()} className="rounded-lg border border-fw-border px-3 py-1.5 text-fw-text hover:bg-fw-hover disabled:opacity-50">{t('common.cancel')}</button>
          <button type="submit" disabled={saving || current === value} className="rounded-lg bg-fw-accent px-4 py-1.5 text-fw-accent-text hover:bg-fw-accent-muted disabled:opacity-50">{saving ? t('appearance.saving') : t('common.save')}</button>
        </div>
      </div>
      <p className="mt-3 text-xs leading-relaxed text-fw-text-muted">{t('appearance.timeZoneHint')}</p>
      {error && <p role="alert" className="mt-2 text-xs text-fw-danger">{error}</p>}
    </form>
  </section>
}
