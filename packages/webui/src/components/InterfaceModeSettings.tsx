import { useState } from 'react'
import { useI18n } from '../i18n/react'
import { saveWebUiMode, useWebUiMode, type WebUiModeName } from '../webUiMode'
import { confirmDiscardModels } from '../management/modelsDraft'
import SegmentedControl from './SegmentedControl'
import { SavedStatus, useSavedStatus } from './SaveBar'

/**
 * Management › Appearance: the installation's interface mode, Simple or Full, where search finds
 * it. Only the standalone administrator page can switch; elsewhere the row is absent. Switching
 * first checks the Models draft, as the menus' switches do.
 */
export default function InterfaceModeSettings() {
  const { t } = useI18n()
  const { mode, switchable } = useWebUiMode()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const status = useSavedStatus()
  if (!switchable) return null
  const choose = async (next: WebUiModeName) => {
    if (next === mode || saving || !confirmDiscardModels()) return
    setSaving(true)
    setFailed(false)
    status.clear()
    try { await saveWebUiMode(next); status.markSaved() } catch { setFailed(true) } finally { setSaving(false) }
  }
  return <section data-interface-mode-settings>
    <h2 className="mb-3 text-fw-ui font-semibold text-fw-text-strong">{t('appearance.interfaceMode')}</h2>
    <div className="rounded-xl border border-fw-border bg-fw-surface p-4">
      <SegmentedControl label={t('appearance.interfaceMode')} value={mode} attribute="data-interface-mode" onChange={value => { void choose(value) }}
        options={[{ value: 'simple', label: t('appearance.interfaceMode.simple') }, { value: 'full', label: t('appearance.interfaceMode.full') }]} />
      <SavedStatus show={status.saved} className="ml-3 align-middle" />
      {failed && <p role="alert" className="mt-2 text-xs text-fw-danger">{t('simple.menu.switchFailed')}</p>}
    </div>
  </section>
}
