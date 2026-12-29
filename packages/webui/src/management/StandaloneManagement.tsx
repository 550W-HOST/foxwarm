import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { API_BASE_PATH } from '../config'
import { setSpaceTimeZone } from '../webUiMode'
import { normalizeWebUiBranding, type WebUiBranding } from '../webUiBranding'
import { useMobileChatViewport } from '../chatPreferences'
import ManagementCenter from '../components/ManagementCenter'
import type { SetupViewProps } from '../components/SetupView'
import type { TimelineScope } from '../components/SessionTimeline'
import type { SystemViewProps } from '../components/SystemView'
import { ManagementRuntimeProvider, useManagementNavigator } from './ManagementRuntime'
import { managementAvailability, type ManagementAvailability } from './offered'
import { SIMPLE_SECTION_IDS, type ManagementSection } from './sections'
import type { ManagementFocusTarget } from '../pageCatalog'

/** A request to show a section (and focus a setting there) in an already open place. */
export interface ManagementNavigationRequest { section: ManagementSection; focus?: ManagementFocusTarget; nonce: number }

// Navigates like a navigation row, so the place keeps its drafts: no remount.
function NavigationRequests({ request, navigate }: { request?: ManagementNavigationRequest | null; navigate: (section: ManagementSection) => void }) {
  const open = useManagementNavigator(navigate)
  // A request made before this place opened was its initial section.
  const handled = useRef(request?.nonce)
  useEffect(() => {
    if (!request || request.nonce === handled.current) return
    handled.current = request.nonce
    open(request)
  }, [request, open])
  return null
}

/**
 * Popups and the embedded System can open Sessions. Embedded Setup stays in settings; simple mode's
 * Settings (`simple`) offer only its whitelist, even to a link inside a section.
 */
export default function StandaloneManagement({ initialSection, initialFocus, navigationRequest, agentRequest, onSelectSession, simple = false, footer, ...setup }: {
  initialSection: ManagementSection
  /** A setting in the initial section to scroll to (a search result). */
  initialFocus?: ManagementFocusTarget
  /** Later sections to show while open (search results), without remounting. */
  navigationRequest?: ManagementNavigationRequest | null
  /** Shows an Agent's page in the Agents section; a new nonce repeats the request. */
  agentRequest?: SystemViewProps['agentRequest']
  onSelectSession?: (id: string) => void
  simple?: boolean
  footer?: ReactNode
} & Pick<SetupViewProps, 'focusModelsRequest' | 'onFocusModelsRequestHandled' | 'webUiSettings' | 'onBrandingSaved'>) {
  const [section, setShownSection] = useState<ManagementSection | null>(initialSection)
  const [timelineScope, setTimelineScope] = useState<TimelineScope>({ connectedOnly: false })
  const [usageRequest, setUsageRequest] = useState<SystemViewProps['usageRequest']>(null)
  const [activityRequest, setActivityRequest] = useState<SystemViewProps['activityRequest']>(null)
  const setSection = useCallback((next: ManagementSection | null, scope?: TimelineScope) => {
    if (next === 'timeline') setTimelineScope(scope ?? { connectedOnly: false })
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
    if (agentRequest) setSection('agents')
  }, [agentRequest])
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
  return <ManagementRuntimeProvider navigate={setSection} system={onSelectSession ? { onSelectSession, agentRequest, timelineScope, setTimelineScope, activityRequest, setActivityRequest,
    usageRequest, onOpenUsage: period => {
      setUsageRequest(current => ({ period, nonce: (current?.nonce ?? 0) + 1 }))
      setSection('usage')
    }, } : undefined} initialFocus={initialFocus}
    setup={{
      webUiSettings: loaded ? settings : undefined,
      onBrandingSaved: setSettings,
      ...setup, simple, onAvailability: setAvailability,
    }}>
    <NavigationRequests request={navigationRequest} navigate={setSection} />
    <ManagementCenter hostId="standalone" variant={phone ? 'phone' : 'standalone'} section={section}
      onSelect={setSection} onBack={section ? () => setSection(null) : undefined} settingsOnly={!onSelectSession} availability={availability} simple={simple} footer={footer} />
  </ManagementRuntimeProvider>
}
