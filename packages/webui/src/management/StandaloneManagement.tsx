import { useEffect, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { normalizeWebUiBranding, saveWebUiBrandingField, type WebUiBranding } from '../webUiBranding'
import { useMobileChatViewport } from '../chatPreferences'
import ManagementCenter from '../components/ManagementCenter'
import type { SetupViewProps } from '../components/SetupView'
import { ManagementRuntimeProvider } from './ManagementRuntime'
import { managementAvailability, type ManagementAvailability } from './offered'
import type { ManagementSection } from './sections'

/** Popups and the embedded System can open Sessions. Embedded Setup and Simple stay in settings. */
export default function StandaloneManagement({ initialSection, onSelectSession, ...setup }: {
  initialSection: ManagementSection
  onSelectSession?: (id: string) => void
} & Pick<SetupViewProps, 'focusModelsRequest' | 'onFocusModelsRequestHandled' | 'webUiSettings' | 'onInstanceNameChange' | 'onTabIconChange'>) {
  const [section, setSection] = useState<ManagementSection | null>(initialSection)
  const [availability, setAvailability] = useState<ManagementAvailability>()
  const [settings, setSettings] = useState<WebUiBranding>({ instanceName: '', tabIcon: '' })
  const [loaded, setLoaded] = useState(false)
  const phone = useMobileChatViewport()
  useEffect(() => {
    if (setup.focusModelsRequest) setSection('models')
  }, [setup.focusModelsRequest])
  useEffect(() => {
    if (!phone && !section) setSection(initialSection)
  }, [phone, section, initialSection])
  useEffect(() => {
    if (!onSelectSession) return
    // Settings-only leaves open a settings panel immediately, which reads this status itself.
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/setup/status`, { signal: controller.signal }).then(response => response.ok ? response.json() : null)
      .then(status => { if (status) setAvailability(managementAvailability(status)) }).catch(() => {})
    return () => controller.abort()
  }, [])
  useEffect(() => {
    if (setup.onInstanceNameChange || section !== 'general' || loaded) return
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/webui/settings`, { signal: controller.signal }).then(response => response.ok ? response.json() : null)
      .then(data => { if (data) { setSettings(normalizeWebUiBranding(data.settings)); setLoaded(true) } }).catch(() => {})
    return () => controller.abort()
  }, [section, loaded, setup.onInstanceNameChange])
  return <ManagementRuntimeProvider navigate={setSection} system={onSelectSession ? { onSelectSession } : undefined}
    setup={{
      webUiSettings: loaded ? settings : undefined,
      onInstanceNameChange: value => saveWebUiBrandingField('instanceName', value, setSettings),
      onTabIconChange: value => saveWebUiBrandingField('tabIcon', value, setSettings),
      ...setup, onAvailability: setAvailability,
    }}>
    <ManagementCenter hostId="standalone" variant={phone ? 'phone' : 'standalone'} section={section}
      onSelect={setSection} onBack={section ? () => setSection(null) : undefined} settingsOnly={!onSelectSession} availability={availability} />
  </ManagementRuntimeProvider>
}
