import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { API_BASE_PATH } from '../config'
import { setSpaceTimeZone } from '../webUiMode'
import { normalizeWebUiBranding, type WebUiBranding } from '../webUiBranding'
import { useMobileChatViewport } from '../chatPreferences'
import ManagementCenter from '../components/ManagementCenter'
import type { SetupViewProps } from '../components/SetupView'
import { ManagementRuntimeProvider } from './ManagementRuntime'
import { managementAvailability, type ManagementAvailability } from './offered'
import { SIMPLE_SECTION_IDS, type ManagementSection } from './sections'
import type { ManagementFocusTarget } from '../pageCatalog'

/**
 * Popups and the embedded System can open Sessions. Embedded Setup stays in settings; simple mode's
 * Settings (`simple`) offer only its whitelist, even to a link inside a section.
 */
export default function StandaloneManagement({ initialSection, initialFocus, onSelectSession, simple = false, footer, ...setup }: {
  initialSection: ManagementSection
  /** A setting in the initial section to scroll to (a search result). */
  initialFocus?: ManagementFocusTarget
  onSelectSession?: (id: string) => void
  simple?: boolean
  footer?: ReactNode
} & Pick<SetupViewProps, 'focusModelsRequest' | 'onFocusModelsRequestHandled' | 'webUiSettings' | 'onBrandingSaved'>) {
  const [section, setShownSection] = useState<ManagementSection | null>(initialSection)
  const setSection = useCallback((next: ManagementSection | null) => {
    if (!simple || next === null || (SIMPLE_SECTION_IDS as readonly ManagementSection[]).includes(next)) setShownSection(next)
  }, [simple])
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
    if (setup.onBrandingSaved || loaded) return
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/webui/settings`, { signal: controller.signal }).then(response => response.ok ? response.json() : null)
      .then(data => {
        if (!data) return
        if (typeof data.settings?.timeZone === 'string') setSpaceTimeZone(data.settings.timeZone)
        setSettings(normalizeWebUiBranding(data.settings))
        setLoaded(true)
      }).catch(() => {})
    return () => controller.abort()
  }, [loaded, setup.onBrandingSaved])
  return <ManagementRuntimeProvider navigate={setSection} system={onSelectSession ? { onSelectSession } : undefined} initialFocus={initialFocus}
    setup={{
      webUiSettings: loaded ? settings : undefined,
      onBrandingSaved: setSettings,
      ...setup, simple, onAvailability: setAvailability,
    }}>
    <ManagementCenter hostId="standalone" variant={phone ? 'phone' : 'standalone'} section={section}
      onSelect={setSection} onBack={section ? () => setSection(null) : undefined} settingsOnly={!onSelectSession} availability={availability} simple={simple} footer={footer} />
  </ManagementRuntimeProvider>
}
