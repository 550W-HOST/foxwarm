import { Suspense, createContext, lazy, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MANAGEMENT_TAB_ID, RETAINED_SECTIONS, SYSTEM_SECTION_IDS, SETUP_SECTION_IDS, type ManagementSection } from './sections'
import type { WorkbenchTab } from '../workbench/types'
import { OverlayOwnerVisible } from '../components/menuPositioning'
import { HeaderActions } from './sectionActions'
import { ApprovalRuleLinkContext } from '../components/ToolApprovalNotice'
import { isMember } from '../memberAccess'
import type { SystemViewProps } from '../components/SystemView'
import type { SetupViewProps } from '../components/SetupView'
import type { TaskFocusRequest } from '../components/TasksView'
import type { TaskActions } from '../components/TaskWork'
import type { ProposalFocusRequest } from '../components/ProposalsView'
import WorkbenchTabErrorBoundary from '../components/WorkbenchTabErrorBoundary'
import { ManagementOffers, ManagementWebhooks, useManagementOffers, useManagementWebhooks } from './offered'
import { useI18n } from '../i18n/react'
import { writeModelsSource, type ModelsSource } from '../platformUsage'
import type { ManagementFocusTarget } from '../pageCatalog'

const SystemView = lazy(() => import('../components/SystemView'))
const SetupView = lazy(() => import('../components/SetupView'))
const TasksView = lazy(() => import('../components/TasksView'))
const ProposalsView = lazy(() => import('../components/ProposalsView'))
const LogsView = lazy(() => import('../components/LogsView'))

interface ManagementHost {
  section: ManagementSection | null
  slot: HTMLElement | null
  actions: HTMLElement | null
  visible: boolean
  phone: boolean
  navigation: boolean
}

type Register = (id: string, host: ManagementHost | null) => void
const Registration = createContext<Register | null>(null)

/** The setting the next shown section scrolls to and focuses (a search result's anchor). */
export const ManagementFocus = createContext<[ManagementFocusTarget | null, (target: ManagementFocusTarget | null) => void]>([null, () => {}])

/**
 * A place that lists the sections without showing one (global search) asks for the navigation's
 * data while `active`, as an open Management center would. Harmless outside the runtime.
 */
export function useManagementNavigationDemand(id: string, active: boolean) {
  const register = useContext(Registration)
  useLayoutEffect(() => {
    if (!register || !active) return
    register(id, { section: null, slot: null, actions: null, visible: true, phone: false, navigation: true })
    return () => register(id, null)
  }, [register, id, active])
}

/**
 * Opens a section the way the navigation does: the setting to focus there, the Models half where
 * platform models exist, then `navigate`.
 */
export function useManagementNavigator(navigate: (section: ManagementSection) => void) {
  const [, setFocus] = useContext(ManagementFocus)
  const { platform } = useContext(ManagementOffers)
  return useCallback((target: { section: ManagementSection; focus?: ManagementFocusTarget; models?: ModelsSource }) => {
    setFocus(target.focus ?? null)
    // Also while the catalog answer is pending: Models applies it if a catalog arrives.
    if (target.models && platform !== null) writeModelsSource(target.models)
    navigate(target.section)
  }, [navigate, platform, setFocus])
}

/** A tab or phone page lends the section its body and header slots for as long as it shows it. */
export function useManagementHost(id: string, host: ManagementHost) {
  const register = useContext(Registration)!
  const { section, slot, actions, visible, phone, navigation } = host
  useLayoutEffect(() => {
    register(id, { section, slot, actions, visible, phone, navigation })
    return () => register(id, null)
  }, [register, id, section, slot, actions, visible, phone, navigation])
}

export interface ManagementTarget<S extends ManagementSection> {
  section: S
  owner: string
  active: boolean
  phone: boolean
  render: (content: ReactNode) => ReactNode
}

export { ManagementSectionActions } from './sectionActions'

interface ManagementRuntimeProps {
  /** Workbench tabs outlive their visible hosts, e.g. when their pane is collapsed. */
  tabsById?: Readonly<Record<string, WorkbenchTab>>
  retainedOwners?: { current: Set<string> }
  navigate: SystemViewProps['navigate']
  system?: Omit<SystemViewProps, 'targets' | 'navigate' | 'onOpenSetupAuthorization'>
  setup: Omit<SetupViewProps, 'targets' | 'navigate'>
  taskFocus?: TaskFocusRequest | null
  taskActions?: TaskActions
  proposalFocus?: ProposalFocusRequest | null
  /** A setting to focus once its section first shows (Simple mode's Settings opened from search). */
  initialFocus?: ManagementFocusTarget | null
  children: ReactNode
}

/**
 * System's catalog and Setup's documents each have one owner per page. Each section gets a
 * stable portal container; moving it to another Workbench tab changes only where the container
 * sits. The last place that displayed an editor owns its lifetime until closed. This also
 * covers an inactive child tab after merging panes, and the phone's visited home pages.
 */
export function ManagementRuntimeProvider({ children, tabsById, retainedOwners, navigate, system, setup, taskFocus, taskActions, proposalFocus, initialFocus = null }: ManagementRuntimeProps) {
  const { t } = useI18n()
  const focus = useState<ManagementFocusTarget | null>(initialFocus)
  const [hosts, setHosts] = useState<Map<string, ManagementHost>>(() => new Map())
  const register = useCallback<Register>((id, host) => {
    setHosts(previous => {
      const next = new Map(previous)
      if (host) next.set(id, host)
      else next.delete(id)
      return next
    })
  }, [])
  type Container = { element: HTMLDivElement; owner: string; phone: boolean }
  const previous = useRef(new Map<ManagementSection, Container>())
  const containers = new Map<ManagementSection, Container>()
  const shown = new Map<ManagementSection, ManagementHost>()
  for (const [id, host] of hosts) {
    const { section, slot, phone } = host
    if (!host.visible || !section || !slot) continue
    const element = previous.current.get(section)?.element || document.createElement('div')
    containers.set(section, { element, owner: id, phone })
    shown.set(section, host)
  }
  const center = tabsById?.[MANAGEMENT_TAB_ID]
  for (const [section, item] of previous.current) {
    if (shown.has(section) || !RETAINED_SECTIONS.has(section)) continue
    if (hosts.has(item.owner) || tabsById?.[item.owner]) {
      containers.set(section, item)
    } else if (center?.type === 'agents' && center.section === section) {
      // Move back removed the detached tab. A newly mounted center owns the section
      // immediately, even before its slot ref has registered.
      containers.set(section, { ...item, owner: center.id })
    } else if ((section === 'models' || section === 'appearance') && item.owner === 'mobile:manage') {
      // Widening the viewport removes the phone home, not its drafts.
      containers.set(section, item)
    }
  }
  useLayoutEffect(() => {
    for (const [section, { element }] of previous.current) {
      // Off-document drafts cannot take input or focus.
      if (!shown.has(section) && element.parentElement) element.remove()
    }
    for (const [section, host] of shown) {
      const { element } = containers.get(section)!
      if (element.parentElement !== host.slot) {
        element.className = 'flex h-full min-h-0 min-w-0 flex-col'
        element.dataset.managementSectionContent = section
        host.slot!.appendChild(element)
      }
    }
    previous.current = containers
    if (retainedOwners) retainedOwners.current = new Set([...containers]
      .filter(([section]) => RETAINED_SECTIONS.has(section)).map(([, item]) => item.owner))
  })
  const navigation = [...hosts.values()].some(host => host.visible && host.navigation)
  const webhooks = useManagementWebhooks(!!system && (shown.has('webhooks') || shown.has('agents') || navigation))
  const offers = useManagementOffers(navigation || shown.has('models') || shown.has('members') || shown.has('connections'))

  function target<S extends ManagementSection>(section: S): ManagementTarget<S> {
    const host = shown.get(section)
    const { element, owner, phone } = containers.get(section)!
    return {
      section, owner, active: !!host, phone,
      render: content => createPortal(
        <HeaderActions.Provider value={host?.actions || null}>
          <WorkbenchTabErrorBoundary tabId={section} tabTitle={section}>
            <OverlayOwnerVisible.Provider value={!!host}>{content}</OverlayOwnerVisible.Provider>
          </WorkbenchTabErrorBoundary>
        </HeaderActions.Provider>, element, section),
    }
  }
  const systems = SYSTEM_SECTION_IDS.filter(section => containers.has(section)).map(target)
  const settings = SETUP_SECTION_IDS.filter(section => containers.has(section)).map(target)
  const loading = <div className="flex h-full items-center justify-center text-sm text-fw-text-muted">{t('common.loading')}</div>
  function group(name: string, items: ManagementTarget<ManagementSection>[], content: ReactNode) {
    if (!items.length) return null
    const fallback = (body: ReactNode) => items.map(item => item.render(body))
    return <WorkbenchTabErrorBoundary tabId={name} tabTitle={name} renderError={fallback}>
      <Suspense fallback={fallback(loading)}>{content}</Suspense>
    </WorkbenchTabErrorBoundary>
  }
  const tasks = containers.has('tasks') ? target('tasks') : null
  const setFocus = focus[1]
  // Stable while `navigate` is remade: the timeline's cards read it.
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate
  const openApprovalRule = useCallback((approvalRule: string) => {
    setFocus({ approvalRule })
    navigateRef.current('authorization')
  }, [setFocus])
  return <Registration.Provider value={register}><ManagementWebhooks.Provider value={webhooks}><ManagementOffers.Provider value={offers}>
    <ManagementFocus.Provider value={focus}>
      <ApprovalRuleLinkContext.Provider value={isMember() ? null : openApprovalRule}>{children}</ApprovalRuleLinkContext.Provider>
      {system && group('system', systems, <SystemView {...system} targets={systems} navigate={navigate} onOpenSetupAuthorization={() => {
        // The editor may already be visible beside the Agent inspector.
        focus[1]({ authorizationNode: undefined })
        navigate('authorization')
      }} />)}
      {group('settings', settings, <SetupView {...setup} targets={settings} navigate={navigate} />)}
    </ManagementFocus.Provider>
    {tasks?.render(<Suspense fallback={loading}><TasksView phone={tasks.phone} active={tasks.active} onOpenSession={system?.onSelectSession} focus={taskFocus} actions={taskActions} /></Suspense>)}
    {containers.has('proposals') && target('proposals').render(<Suspense fallback={loading}><ProposalsView phone={shown.get('proposals')?.phone} onOpenSession={system?.onSelectSession} focus={proposalFocus} /></Suspense>)}
    {containers.has('logs') && target('logs').render(<Suspense fallback={loading}><LogsView /></Suspense>)}
  </ManagementOffers.Provider></ManagementWebhooks.Provider></Registration.Provider>
}
