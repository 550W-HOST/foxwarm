import { isIosApp, openPageWindow } from './iosApp'
import { isMember, canWork, workAgents, memberAgents, personalKey } from './memberAccess'
import { t } from './i18n'
import { LiveCallPanel } from './components/LiveCalls'
import { useI18n } from './i18n/react'
import { conversationQuery, prepareChatHistory, discardPreparedChatHistory } from './preparedChatHistory'
import { subscribeWindowFrame, windowFrameActive } from './windowFrame'
import { SessionMessageLinkContext, SessionMessageNamesContext, TaskLinkContext } from './components/SessionMessageCard'
import { AutomationLinkContext, type AutomationTrigger } from './automationLink'
import type { TaskFocusRequest } from './components/TasksView'
import type { ProposalFocusRequest } from './components/ProposalsView'
import { OPEN_PROPOSALS_EVENT, useOpenProposalCount, type OpenProposalsDetail } from './proposals'
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { DndContext, DragOverlay, pointerWithin, useSensor, useSensors, type DropAnimation, type DragCancelEvent, type DragEndEvent, type DragStartEvent, type Modifier } from '@dnd-kit/core'
import { getEventCoordinates } from '@dnd-kit/utilities'
import { Plus } from 'lucide-react'
import WorkbenchChat from './components/WorkbenchChat'
import SessionList, { type HomeTab } from './components/SessionList'
import Sidebar from './components/Sidebar'
import SearchView from './components/SearchView'
import GlobalSearchPalette from './components/GlobalSearchPalette'
import { PressSensor, slippedClick } from './dragPress'
import { isSessionRowInView, sessionRowAt, useSessionListAutoScroll } from './sessionListDrag'
import { beginJump, checkReference, noteRevealPlace, parseSearchReference, readSessionsById, recordRecentSession, requestMessageReveal } from './globalSearch'
import { beginComposerFocus, type FocusComposer } from './composerFocus'
import WorkbenchContentHost, { WorkbenchContentLayer, WorkbenchContentProvider, WorkbenchContentSlot } from './components/WorkbenchContentHost'
import CollapsedSidebarContainer from './components/CollapsedSidebarContainer'
import WorkbenchLayout from './components/WorkbenchLayout'
import WorkbenchStatusBar, { useTaskCounts } from './components/WorkbenchStatusBar'
import WorkbenchPane, { measurePaneRects, type WorkbenchPaneProps } from './components/WorkbenchPane'
import { WorkbenchTabDragPreview } from './components/WorkbenchTabs'
import { NodeFileViewer } from './components/CodeLinkMenu'
import { DocNotesContext, type DocNotesHost } from './docNotesContext'
import type { NodeFileRef } from './nodeFiles'
import VscodeWebFrameHost, { createCodeFrame, useCodeFrames } from './components/VscodeWebFrameHost'
import type { SessionMoveRequest } from './components/SessionListCore'
import { API_BASE_PATH } from './config'
import { AGENTS_CHANGED_EVENT, notifyAgentsChanged, publishFrozenAgents, useAgentsOfSessions } from './agentTransfers'
import { applyCustomTabIcon, normalizeWebUiBranding, webUiTitle, type WebUiBranding } from './webUiBranding'
import { isSessionRuntimeActive, isSessionTurnActive } from './sessionRuntimeState'
import { selectVisibleSessionIds } from './sessionIdleAttention'
import { useNewResults } from './sessionSeen'
import { usePushNavigation } from './pushNavigation'
import { coverPhonePanel, leavingPhoneFile } from './phoneSessionPanel'
import { useSessionIdleNotifications } from './sessionIdleNotifications'
import { useBoundedSessionList } from './boundedSessionList'
import { useWorkbenchStore } from './workbench/store'
import type { WorkbenchLayoutNode, WorkbenchTab } from './workbench/types'
import ManagementCenter, { type ManagementBadges } from './components/ManagementCenter'
import { useConfirm } from './components/ConfirmDialog'
import { ManagementRuntimeProvider } from './management/ManagementRuntime'
import { NavigationRequests, type ManagementNavigationRequest } from './management/NavigationRequests'
import { WorkbenchPageCatalog } from './management/pageSearch'
import { confirmDiscardModels } from './management/modelsDraft'
import { sectionLabel, LEGACY_TAB_SECTIONS, MANAGEMENT_TAB_ID, availableCenterSection, detachedTabId, detachedTabSection, type ManagementSection } from './management/sections'
import { managementAvailability, type ManagementAvailability } from './management/offered'
import type { UsagePeriod } from './usageOverview'
import { createWorkbenchId, findAdjacentPanes, findPaneBelow, findPaneContainingTab, findPaneNode, getFlattenedTabIds, getPaneIds, getPaneNodes } from './workbench/utils'
import { AGENT_FILES_WORKSPACE, codeWorkspaceKey, type CodeFolderTarget } from '../../shared/src/codeFileTarget'
import { codeTitle, makeVscodeWebUrl, normalizeCodePath, readCodeOpenInNewWindowPreference, readCodeWorkspaceNodePreference, readCodeWorkspacePathPreference, resolveSessionCodeTarget, resolveToolCodeFileTarget, codeTabId, writeCodeOpenInNewWindowPreference, writeCodeWorkspaceNodePreference, writeCodeWorkspacePathPreference, type CodeCommitTarget, type CodeFileRequest, type CodeOpenRequest } from './vscodeWeb'
import type { AgentTab } from './components/SystemAgents'
import { createAgentAndRefresh } from './createAgent'
import { buildSessionCreationBody, type AgentCreationRequest, type AgentSummary, type SessionRuntimeSelection } from './agentCreation'
import { defaultNodeTarget, getNodeTargetAvailability, missingNodeTarget, nodeMayOffer, normalizeNodeId } from './nodeTargets'
import { refreshNodeDirectory, useNodeDirectoryState, useNodeDirectoryUpdates } from './useNodeDirectory'
import { findTerminalForTarget, normalizeTerminalTarget } from './terminalTarget'
import { nodeTargetAllowed, setMasterNodeOffered, useMasterNodeOffered } from './masterNode'
import type { TerminalListOptions } from './components/TerminalList'
import type { NodesMenuOptions } from './components/NodesMenu'
import { useNodePendingApprovals } from './components/NodeOnboardingModal'
import type { SystemNodeLaunch } from './components/SystemNodes'
import { parseTerminalRegistry, requestTerminalKill, terminalKillConfirmation, type TerminalRegistryRecord } from './terminalRegistry'
import { reloadInstallationChatDefaults, useChatPreferences } from './chatPreferences'
import { reloadWebUiMode, useWebUiMode } from './webUiMode'
import { makeFoxwarmPopupUrl, type FoxwarmPopupTarget } from './popupWebUi'
import { FoxwarmMark } from './components/FoxwarmMark'
import { FoxPaneLoader } from './components/FoxLoaders'
import { useDragAccessibility } from './components/dragAccessibility'
import { BriefReader } from './components/SessionBrief'
import type { OpenCodeFileHandler } from './components/CodeFileLink'
import { modalUiActive, shortcutPlatform, terminalFocused, workbenchShortcut } from './workbenchShortcuts'
import { publishAgentNames, sessionDisplayTitle } from './sessionTitle'
import { isAppNavigation, setAppHash } from './appNavigation'
import type { TimelineScope } from './components/SessionTimeline'
import type { SystemViewProps } from './components/SystemView'

// A section link selects the existing detached tab, or switches the center in place.
type RouteState = { view: 'tab'; tabId: string | null; section?: ManagementSection }

type ApiErrorPayload = {
  error?: string
  message?: string
  reason?: string
  code?: string
}

type ApiErrorDetails = {
  status: number
  statusText: string
  contentType: string
  payload: ApiErrorPayload | null
  text: string
}

const ARCHITECTURE_HASH = 'agents'
const SETUP_HASH = 'setup'
const TAB_HASH_PREFIX = 'tab/'
const SEARCH_TAB_ID = 'system:search'
// Search tabs: `search:` IDs; `history:` IDs and `system:search` (earlier History tabs) still open.
const SEARCH_TAB_PREFIX = 'search:'
const HISTORY_TAB_PREFIX = 'history:'
const LAST_VISITED_SESSION_STORAGE_KEY = personalKey('foxwarm_last_visited_session_v1')
const LAST_ACTIVE_TAB_STORAGE_KEY = personalKey('foxwarm_last_active_tab_v1')
const SIDEBAR_WIDTH_STORAGE_KEY = 'foxwarm_sidebar_width_v1'
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'foxwarm_sidebar_collapsed_v1'
const FOXWARM_TOKEN_KEY = 'foxwarm_token'
const TERMINAL_REGISTRY_POLL_MS = 30_000
const SetupView = lazy(() => import('./components/SetupView'))
const TerminalView = lazy(() => import('./components/TerminalView'))

function getStoredAuthToken() {
  try {
    return localStorage.getItem(FOXWARM_TOKEN_KEY)
  } catch {
    return null
  }
}

async function readApiErrorDetails(response: Response): Promise<ApiErrorDetails> {
  const contentType = response.headers.get('content-type') || ''
  let payload: ApiErrorPayload | null = null
  let text = ''

  if (contentType.includes('application/json')) {
    try {
      const parsed = await response.json()
      payload = parsed && typeof parsed === 'object' ? parsed as ApiErrorPayload : null
      text = payload?.error || payload?.message || payload?.reason || ''
    } catch {
      text = ''
    }
  } else {
    try {
      text = (await response.text()).trim()
    } catch {
      text = ''
    }
  }

  return {
    status: response.status,
    statusText: response.statusText,
    contentType,
    payload,
    text,
  }
}

function formatSessionMoveError(details: ApiErrorDetails): string {
  const code = details.payload?.code || ''
  const backendMessage = details.payload?.error || details.payload?.message || details.payload?.reason || details.text
  const statusLabel = `${details.status} ${details.statusText}`.trim()

  if (details.status === 401) {
    return `${t('sidebar.moveError.reorganize')}\n\n${t('sidebar.moveError.reason', { reason: t('sidebar.moveError.unauthorized') })}`
  }

  if (details.status === 404 && !code) {
    return `${t('sidebar.moveError.reorganize')}\n\n${t('sidebar.moveError.reason', { reason: t('sidebar.moveError.noApi', { status: statusLabel }) })}\n\n${t('sidebar.moveError.restartHint')}`
  }

  switch (code) {
    case 'PARENT_CYCLE_NOT_ALLOWED':
      return `${t('sidebar.moveError.moveThere')}\n\n${t('sidebar.moveError.reason', { reason: t('sidebar.moveError.cycle') })}`
    case 'SELF_PARENT_NOT_ALLOWED':
      return `${t('sidebar.moveError.moveThere')}\n\n${t('sidebar.moveError.reason', { reason: t('sidebar.moveError.self') })}`
    case 'SESSION_NOT_FOUND':
    case 'TARGET_PARENT_NOT_FOUND':
    case 'PARENTSESSIONID_NOT_FOUND':
      return `${t('sidebar.moveError.move')}\n\n${t('sidebar.moveError.reason', { reason: t('sidebar.moveError.gone') })}`
    default:
      if (backendMessage && !/^<!doctype html/i.test(backendMessage)) {
        return `${t('sidebar.moveError.reorganize')}\n\n${t('sidebar.moveError.reason', { reason: backendMessage })}\n\n${t('sidebar.moveError.status', { status: statusLabel || t('sidebar.moveError.requestFailed') })}${code ? `\n${t('sidebar.moveError.code', { code })}` : ''}`
      }
      return `${t('sidebar.moveError.reorganize')}\n\n${t('sidebar.moveError.status', { status: statusLabel || t('sidebar.moveError.requestFailed') })}\n\n${t('sidebar.moveError.versionHint')}`
  }
}

// A whole-pane drag starts from a wide header, so the compact overlay is centred on the pointer.
const snapCenterToPointer: Modifier = ({ activatorEvent, draggingNodeRect, transform }) => {
  const pointer = activatorEvent ? getEventCoordinates(activatorEvent) : null
  if (!pointer || !draggingNodeRect) return transform
  return {
    ...transform,
    x: transform.x + pointer.x - draggingNodeRect.left - draggingNodeRect.width / 2,
    y: transform.y + pointer.y - draggingNodeRect.top - draggingNodeRect.height / 2,
  }
}

// A drop that performed an action settles where it was released instead of flying back to a
// source that may no longer show it. A canceled or no-op drop keeps dnd-kit's return animation.
const fulfilledDropAnimation: DropAnimation = {
  duration: 140,
  easing: 'ease-out',
  keyframes: () => [{ opacity: 1 }, { opacity: 0 }],
  sideEffects: null,
}

function LazyViewFallback({ label }: { label?: string }) {
  useI18n()
  return (
    <div className="flex h-full min-h-0 items-center justify-center bg-fw-surface-sunken px-6 text-center text-sm text-fw-text-muted dark:bg-fw-canvas-edge dark:text-fw-text-muted">
      <FoxPaneLoader label={label ?? t('common.loading')} />
    </div>
  )
}

function isChatTab(tab: WorkbenchTab): tab is Extract<WorkbenchTab, { type: 'chat' }> {
  return tab.type === 'chat'
}

function isPreviewChatTab(tab: WorkbenchTab): tab is Extract<WorkbenchTab, { type: 'chat' }> {
  return tab.type === 'chat' && !!tab.preview
}

function getPersistentChatTabId(sessionId: string) {
  return `chat:${sessionId}`
}

function loadStoredLastVisitedSession(): string {
  try {
    return localStorage.getItem(LAST_VISITED_SESSION_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

function loadStoredLastActiveTabId(): string | null {
  try {
    return localStorage.getItem(LAST_ACTIVE_TAB_STORAGE_KEY)
  } catch {
    return null
  }
}

function loadStoredCodePath(): string {
  return readCodeWorkspacePathPreference(localStorage)
}

function loadStoredCodeNodeId(): string {
  return readCodeWorkspaceNodePreference(localStorage)
}

function loadStoredCodeOpenInNewWindow(): boolean {
  return readCodeOpenInNewWindowPreference(localStorage)
}

function getHashState(): RouteState {
  const route = readHashRoute()
  if (route.tabId === 'vscode-web') return { view: 'tab', tabId: codeTabId('master') }
  const id = route.tabId
  const section = route.section || (id && Object.hasOwn(LEGACY_TAB_SECTIONS, id) ? LEGACY_TAB_SECTIONS[id] : id ? detachedTabSection(id) : null)
  if (isMember() && (section || id === MANAGEMENT_TAB_ID)) return { view: 'tab', tabId: MANAGEMENT_TAB_ID, section: 'tasks' }
  if (!section) return route
  const detached = detachedTabId(section)
  const tabId = useWorkbenchStore.getState().tabsById[detached] ? detached : MANAGEMENT_TAB_ID
  return { view: 'tab', tabId, section }
}

function readHashRoute(): RouteState {
  const hash = decodeURIComponent(window.location.hash.slice(1))
  const fallbackTabId = loadStoredLastActiveTabId()

  if (!hash || hash.startsWith('token=')) {
    return { view: 'tab', tabId: fallbackTabId }
  }

  if (hash === ARCHITECTURE_HASH || hash === '__architecture__' || hash === 'architecture' || hash === 'system') {
    return { view: 'tab', tabId: MANAGEMENT_TAB_ID }
  }

  if (hash === 'overview' || hash === 'nodes' || hash === 'timers' || hash === 'usage' || hash === 'activity' || hash === 'webhooks' || hash === 'connections') {
    return { view: 'tab', tabId: MANAGEMENT_TAB_ID, section: hash }
  }

  if (hash === SETUP_HASH || hash === 'oobe') {
    return { view: 'tab', tabId: MANAGEMENT_TAB_ID, section: 'appearance' }
  }

  if (hash.startsWith(TAB_HASH_PREFIX)) {
    return { view: 'tab', tabId: hash.slice(TAB_HASH_PREFIX.length) || fallbackTabId }
  }

  if (hash.startsWith('session/')) {
    const remainder = hash.slice('session/'.length)
    const [sessionIdPart, queryPart = ''] = remainder.split('?')
    const params = new URLSearchParams(queryPart)
    const explicitTabId = params.get('tab')
    if (explicitTabId) {
      return { view: 'tab', tabId: explicitTabId }
    }
    const sessionId = sessionIdPart || loadStoredLastVisitedSession()
    return { view: 'tab', tabId: sessionId ? `chat:${sessionId}` : null }
  }

  if (hash.startsWith('__terminal__:')) {
    const remainder = hash.slice('__terminal__:'.length)
    const [sessionIdPart] = remainder.split('?')
    const sessionId = sessionIdPart || loadStoredLastVisitedSession()
    return { view: 'tab', tabId: sessionId ? `chat:${sessionId}` : null }
  }

  return { view: 'tab', tabId: `chat:${hash}` }
}

// In `history.state`: the page before this entry is the one it was opened from.
const RETURN_STATE = 'foxwarmReturn'

function setTabHash(tabId?: string | null) {
  if (!tabId) {
    setAppHash('')
    return
  }
  const hash = `#${TAB_HASH_PREFIX}${encodeURIComponent(tabId)}`
  if (window.location.hash === hash) return
  // Restoring an inbound route must not add a second history entry for the same tab.
  if (window.location.hash && getHashState().tabId === tabId) {
    window.history.replaceState(window.history.state, '', hash)
  } else {
    setAppHash(hash)
  }
}

function makeChatTab(sessionId: string, title: string, options?: { preview?: boolean }): WorkbenchTab {
  return {
    id: getPersistentChatTabId(sessionId),
    type: 'chat',
    sessionId,
    title,
    preview: !!options?.preview,
  }
}

function formatTerminalTabTitle(cwd: string, nodeId?: string): string {
  const trimmed = cwd.trim() || '/'
  const normalized = trimmed === '/' ? '/' : trimmed.replace(/\/+$/, '')
  const lastSegment = normalized === '/' ? '/' : normalized.split('/').filter(Boolean).pop() || normalized
  return nodeId && nodeId !== 'master' ? `${lastSegment} · ${nodeId}` : lastSegment
}

function makeTerminalDraftTab(nodeId: string, cwd: string, workSessionId?: string): WorkbenchTab {
  return {
    id: `terminal-draft:${Date.now()}:${Math.random().toString(16).slice(2)}`,
    type: 'terminal',
    nodeId,
    cwd,
    createMode: 'new',
    workSessionId,
    title: formatTerminalTabTitle(cwd, nodeId),
  }
}

function makeTerminalTabFromRecord(record: TerminalRegistryRecord): WorkbenchTab {
  return {
    id: `terminal:${record.id}`,
    type: 'terminal',
    terminalId: record.id,
    nodeId: record.nodeId,
    cwd: record.cwd,
    title: formatTerminalTabTitle(record.cwd, record.nodeId),
  }
}

function frameKey(tab: Extract<WorkbenchTab, { type: 'vscode' }>) {
  return tab.workSessionId ? tab.id : codeWorkspaceKey(tab)
}

function makeVscodeWebTab(target: CodeFolderTarget, workSessionId?: string): WorkbenchTab {
  return { id: codeTabId(codeWorkspaceKey(target), workSessionId), workSessionId, type: 'vscode', title: codeTitle(target), path: target.path, ...(target.agentFiles ? { agentFiles: true } : { nodeId: target.nodeId }) }
}

function managementTab(section: ManagementSection, detached = false): WorkbenchTab {
  return detached
    ? { id: detachedTabId(section), type: 'manage', title: t(sectionLabel(section)), section }
    : { id: MANAGEMENT_TAB_ID, type: 'agents', title: t('management.title'), section }
}

function makeSearchTab(): Extract<WorkbenchTab, { type: 'search' }> {
  return {
    id: `${SEARCH_TAB_PREFIX}${createWorkbenchId('tab')}`,
    type: 'search',
    title: 'Search',
  }
}

function isRestorableRouteTabId(tabId: string): boolean {
  return tabId.startsWith('chat:') || tabId.startsWith('brief:') || tabId === MANAGEMENT_TAB_ID || !!detachedTabSection(tabId) || tabId === SEARCH_TAB_ID || tabId.startsWith(SEARCH_TAB_PREFIX) || tabId.startsWith(HISTORY_TAB_PREFIX)
}

function App({ initialSetupPending }: { initialSetupPending: boolean }) {
  const { locale } = useI18n()

  const [agents, setAgents] = useState<AgentSummary[]>([])
  const [route, setRoute] = useState<RouteState>(getHashState)
  // A restored or linked section must wait until the first-run flow has finished.
  const [setupOobe, setSetupOobe] = useState(initialSetupPending)
  const [focusModelsRequest, setFocusModelsRequest] = useState(0)
  const [refusedKeyRequest, setRefusedKeyRequest] = useState<ManagementNavigationRequest | null>(null)
  const [mcpFailures, setMcpFailures] = useState(0)
  const [availability, setAvailability] = useState<ManagementAvailability>()
  const [homeTab, setHomeTab] = useState<HomeTab>('sessions')
  const [phoneSection, setPhoneSection] = useState<ManagementSection | null>(null)
  const previousSection = useRef<ManagementSection>('overview')
  const [activeTerminals, setActiveTerminals] = useState<TerminalRegistryRecord[] | null>(null)
  const [isMobile, setIsMobile] = useState<boolean>(window.innerWidth < 768)
  // Under a window frame every pane's tab strip is a title row, so a sole tab keeps it.
  const windowFramed = useSyncExternalStore(subscribeWindowFrame, windowFrameActive, () => false)
  const pendingChatRef = useRef<{ sessionId: string; paneId: string; fromTabId: string | null; controller: AbortController } | null>(null)
  const [pendingChatNavigation, setPendingChatNavigation] = useState<{sessionId:string;paneId:string;title:string;showLoader:boolean} | null>(null)
  const cancelPendingChatNavigation = useCallback(() => {
    const pending = pendingChatRef.current
    if (pending) { pending.controller.abort(); discardPreparedChatHistory(pending.sessionId); pendingChatRef.current = null }
    setPendingChatNavigation(null)
  }, [])
  useEffect(() => () => {
    const pending = pendingChatRef.current
    pendingChatRef.current = null
    if (pending) { pending.controller.abort(); discardPreparedChatHistory(pending.sessionId) }
  }, [])

  const [showSessionList, setShowSessionList] = useState<boolean>(() => !window.location.hash)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY) || 256)
    return Number.isFinite(saved) ? Math.min(420, Math.max(180, saved)) : 256
  })
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true')
  const { sendKeyMode, setSendKeyMode, timelineView, setTimelineView, showUsageBadge, setShowUsageBadge, showUserMessageMetadata, setShowUserMessageMetadata, showInterAgentMessages, setShowInterAgentMessages, showCommentary, setShowCommentary, fullWidth, setFullWidth } = useChatPreferences()
  const [webUiSettings, setWebUiSettings] = useState<WebUiBranding>({ instanceName: '', tabIcon: '' })
  // Setup edits the browser name and icon only once the saved values are known, never the empty defaults.
  const [webUiSettingsLoaded, setWebUiSettingsLoaded] = useState(false)
  const [codeViewerFile, setCodeViewerFile] = useState<NodeFileRef | null>(null)
  const codeFrames = useCodeFrames(request => {
    if (isMember()) return
    if (request.kind === 'openInViewer') {
      const { nodeId, path } = request
      setCodeViewerFile({ nodeId, path })
      return
    }
    void requestEmbeddedCode(request, request).catch(error => {
      if (error instanceof Error && error.name === 'AbortError') return
      window.alert(`${t('workbench.code.couldNotOpen')}\n\n${error instanceof Error ? error.message : String(error)}`)
    })
  })
  const [codePath, setCodePath] = useState(loadStoredCodePath)
  const [codeNodeId, setCodeNodeId] = useState(loadStoredCodeNodeId)
  const [codeOpenInNewWindow, setCodeOpenInNewWindow] = useState(loadStoredCodeOpenInNewWindow)
  const { nodes: directoryNodeTargets, error: nodeTargetsError, loaded: nodeDirectoryLoaded } = useNodeDirectoryState()
  // Master as a Code and terminal target comes from the Node directory's capability: offered,
  // absent, or unknown until the directory answers (and after it fails). Launches need it offered;
  // only confirmed absence closes restored master tabs. The page starts unknown.
  useState(() => { setMasterNodeOffered(null); return null })
  const masterState = useMasterNodeOffered()
  const masterOffered = masterState === true
  const nodeTargets = useMemo(() => masterOffered ? directoryNodeTargets : directoryNodeTargets.filter(node => node.id !== 'master'), [masterOffered, directoryNodeTargets])
  const nodeOnlyTargets = nodeTargets.filter(node => node.id !== 'master')
  const launcherCodeNodeId = masterOffered || codeNodeId !== 'master'
    ? codeNodeId
    : (nodeOnlyTargets.find(node => getNodeTargetAvailability(node, 'vscode-fs').available) ?? nodeOnlyTargets[0])?.id ?? codeNodeId
  // The first directory load has completed or failed: until then a Node missing from it is loading, not unavailable.
  const nodeTargetsLoaded = nodeDirectoryLoaded || !!nodeTargetsError
  // A launch without a chosen Node starts on the Session's Node, else on master once the runtime
  // is known to offer it; a runtime without master has no default.
  const sessionTargetNode = (currentNode?: string | null): string | null => currentNode || (masterOffered ? 'master' : null)
  // Without master a terminal needs a Node; when none listed can host one, terminal entries say how to get one.
  const noTerminalNode = masterState === false && nodeTargetsLoaded && !nodeTargetsError
    && !nodeTargets.some(node => nodeMayOffer(node, 'vscode-pty'))


  const tabsById = useWorkbenchStore((state) => state.tabsById)
  const root = useWorkbenchStore((state) => state.root)
  const focusedPaneId = useWorkbenchStore((state) => state.focusedPaneId)
  const focusPane = useWorkbenchStore((state) => state.focusPane)
  const activateTab = useWorkbenchStore((state) => state.activateTab)
  const upsertTab = useWorkbenchStore((state) => state.upsertTab)
  const updateTab = useWorkbenchStore((state) => state.updateTab)
  const removeTab = useWorkbenchStore((state) => state.removeTab)
  const replaceTabId = useWorkbenchStore((state) => state.replaceTabId)
  const moveTabToPane = useWorkbenchStore((state) => state.moveTabToPane)
  const dockTabToPaneEdge = useWorkbenchStore((state) => state.dockTabToPaneEdge)
  const movePaneToEdge = useWorkbenchStore((state) => state.movePaneToEdge)
  const reorderTabs = useWorkbenchStore((state) => state.reorderTabs)
  const splitPaneWithTab = useWorkbenchStore((state) => state.splitPaneWithTab)
  const splitPaneWithNewTab = useWorkbenchStore((state) => state.splitPaneWithNewTab)
  const mergePaneInto = useWorkbenchStore((state) => state.mergePaneInto)
  const setPaneCollapsed = useWorkbenchStore((state) => state.setPaneCollapsed)
  const updateSplitSizes = useWorkbenchStore((state) => state.updateSplitSizes)
  const recordClosedTabs = useWorkbenchStore((state) => state.recordClosedTabs)
  const reopenLastClosedTabs = useWorkbenchStore((state) => state.reopenLastClosedTabs)
  const canReopenClosedTabs = useWorkbenchStore((state) => state.closedTabBatches.length > 0)

  const [draggingItem, setDraggingItem] = useState<{ type: 'tab' | 'session' | 'pane'; id: string; title: string; tabId?: string; active?: boolean; more?: number; preview?: ReactNode } | null>(null)
  // How the overlay leaves: undefined returns it to its source, null removes it at once.
  const [dropAnimation, setDropAnimation] = useState<DropAnimation | null | undefined>(undefined)
  const [tabRevealRequest, setTabRevealRequest] = useState<{ tabId: string } | null>(null)

  const pendingRouteTabIdRef = useRef<string | null>(null)
  const currentRouteTabIdRef = useRef<string | null>(route.tabId)
  const closingRouteTabIdsRef = useRef<Set<string>>(new Set())
  const didInitializeEmptyWorkbenchRef = useRef(false)
  const dragSensors = useSensors(useSensor(PressSensor, { activationConstraint: { distance: 6 } }))
  const dragAccessibility = useDragAccessibility()

  const allTabs = useMemo(() => Object.values(tabsById), [tabsById])
  const openTerminalIds = useMemo(() => new Set(allTabs.flatMap((tab) => tab.type === 'terminal' && tab.terminalId ? [tab.terminalId] : [])), [allTabs])
  const paneNodes = useMemo(() => getPaneNodes(root), [root])
  const paneIds = useMemo(() => getPaneIds(root), [root])
  const flattenedTabIds = useMemo(() => getFlattenedTabIds(root), [root])
  const focusedPane = useMemo(() => (focusedPaneId ? findPaneNode(root, focusedPaneId) : null), [root, focusedPaneId])
  const focusedActiveTabId = focusedPane?.activeTabId || paneNodes[0]?.activeTabId || null
  const focusedActiveTab = focusedActiveTabId ? (tabsById[focusedActiveTabId] || null) : null
  for (const tab of allTabs) {
    if (tab.type !== 'vscode') continue
    // A restored master tab starts only once master is known to be offered; otherwise it is closed.
    if (!tab.workSessionId && !nodeTargetAllowed(tab.nodeId, masterState)) continue
    let frame = codeFrames.get(frameKey(tab))
    if (!frame) {
      frame = createCodeFrame(makeVscodeWebUrl(API_BASE_PATH, window.location.origin, tab, { embedded: true, workSessionId: tab.workSessionId }).toString())
      codeFrames.set(frameKey(tab), frame)
    }
    const pane = findPaneContainingTab(root, tab.id)
    if (pane && (isMobile || !pane.collapsed) && pane.activeTabId === tab.id
      && (!isMobile || (!showSessionList && pane.id === (focusedPaneId || paneNodes[0]?.id)))) frame.started = true
  }
  const handleFocusModelsRequestHandled = useCallback((handled: number) => {
    setFocusModelsRequest((current) => (current === handled ? 0 : current))
  }, [])

  const sessionTitle = (sessionId: string) => sessionDisplayTitle(sessions.find((session) => session.id === sessionId || session.aliases?.includes(sessionId)) ?? { id: sessionId })

  // The focused Chat, else the last Chat visited while a tab still shows it: once its last tab
  // closes, the sidebar and the Session panel stop pointing at it.
  const lastVisitedSessionId = loadStoredLastVisitedSession()
  const currentContextSessionId = focusedActiveTab?.type === 'chat'
    ? focusedActiveTab.sessionId
    : allTabs.some(tab => tab.type === 'chat' && tab.sessionId === lastVisitedSessionId) ? lastVisitedSessionId : ''
  // Switching Workbench tabs may unmount every system page. Keep Timeline's scope here
  // and reset it only on an explicit request to open the section.
  const [timelineScope, setTimelineScope] = useState<TimelineScope>({ sessionId: currentContextSessionId, connectedOnly: !!currentContextSessionId })
  const visibleSessionIds = useMemo(() => {
    const visiblePanes = isMobile ? (focusedPane ? [focusedPane] : paneNodes.slice(0, 1)) : paneNodes
    const activeSessionIds = visiblePanes.map(pane => {
      const tab = pane.activeTabId ? tabsById[pane.activeTabId] : null
      return tab?.type === 'chat' ? tab.sessionId : null
    })
    return selectVisibleSessionIds(activeSessionIds, !isMobile || !showSessionList)
  }, [isMobile, showSessionList, focusedPane, paneNodes, tabsById])
  // Node approvals for the Sidebar's Nodes dot, shared with Management › Nodes: slow in the background,
  // fast while Management › Nodes, the Nodes menu or New nodes shows them.
  const systemNodesVisible = !isMobile && paneNodes.some(pane => {
    const tab = !pane.collapsed && pane.activeTabId ? tabsById[pane.activeTabId] : null
    return (tab?.type === 'agents' || tab?.type === 'manage') && tab.section === 'nodes'
  })
  const nodePendingApprovals = useNodePendingApprovals(!isMember() && !isMobile, { background: true, watched: systemNodesVisible })
  const exactSessionIds = useMemo(() => allTabs.flatMap(tab => isChatTab(tab) || tab.type === 'brief' ? [tab.sessionId] : []), [allTabs])
  const boundedSessions = useBoundedSessionList({ focusIds: currentContextSessionId ? [currentContextSessionId] : [], exactIds: exactSessionIds, includeGlobalSummary: true, groupable: true, childWindow: 'recent' })
  const sessions = boundedSessions.knownSessions
  const waitingSessions = useMemo(() => sessions.filter(session => session.questions?.open).map(session => session.id).sort().join('\n'), [sessions])
  const sidebarSessions = boundedSessions.sessions
  // Every change of any Session makes a new list; the names change only with a name.
  const sessionNamesKey = JSON.stringify(sessions.map(session => [session.id, session.displayName, session.aliases]).sort())
  const communicationNames = useMemo(() => Object.fromEntries(sessions.flatMap(session => [session.id, ...(session.aliases || [])].map(id => [id, session.displayName || session.id]))), [sessionNamesKey])
  const nodeLookup = useMemo(() => ({ nodeTargets, nodeTargetsLoaded }), [nodeTargets, nodeTargetsLoaded])
  const notificationOpenSessionRef = useRef<((sessionId: string) => void) | null>(null)
  const { idleNotificationModes, toggleIdleNotificationMode, closeNotification } = useSessionIdleNotifications(sessions, {
    visibleSessionIds,
    onOpenSession: (sessionId) => notificationOpenSessionRef.current?.(sessionId),
  })
  const newResultIds = useNewResults(sessions, { visibleSessionIds, onSeen: closeNotification })
  const boundedPresentation = {
    hasMoreRoots: boundedSessions.hasMoreRoots, childPages: boundedSessions.childPages,
    branchLoadStates: boundedSessions.branchLoadStates,
    descendantBusy: boundedSessions.descendantBusy, invalidationVersion: boundedSessions.invalidationVersion,
    onModeChange: boundedSessions.setMode, onFilterChange: boundedSessions.setQuery,
    onLoadMoreRoots: () => { void boundedSessions.loadMoreRoots() },
    onLoadMoreChildren: (sessionId: string) => { void boundedSessions.loadMoreChildren(sessionId) },
    onExpandBranch: (sessionId: string) => { void boundedSessions.expandBranch(sessionId) },
    onExpandBranches: (sessionIds: string[]) => { void boundedSessions.expandBranches(sessionIds) },
    onRetryBranch: (sessionId: string) => { void boundedSessions.retryBranch(sessionId) },
    onCollapseBranch: boundedSessions.collapseBranch,
    groupView: boundedSessions.groupView,
    loadState: boundedSessions.loadState, onRetryLoad: boundedSessions.retryLoad,
  }
  const currentContextSessionRecord = sessions.find((session) => session.id === currentContextSessionId || session.aliases?.includes(currentContextSessionId))
  // Set after closeWorkbenchTab: closes the focused pane's active tab through the ordinary path.
  const closeActiveTabRef = useRef<() => void>(() => {})
  // Global search (D-webui-global-search): the palette while open, and where focus returns.
  const [searchPalette, setSearchPalette] = useState<{ initialQuery: string } | null>(null)
  const searchReturnFocusRef = useRef<HTMLElement | null>(null)
  const openGlobalSearch = useCallback((initialQuery = '') => {
    const focused = document.activeElement
    searchReturnFocusRef.current = focused instanceof HTMLElement && focused !== document.body ? focused : null
    setSearchPalette({ initialQuery })
  }, [])
  const closeGlobalSearch = useCallback((restoreFocus: boolean) => {
    setSearchPalette(null)
    const target = searchReturnFocusRef.current
    searchReturnFocusRef.current = null
    if (restoreFocus && target?.isConnected) target.focus({ preventScroll: true })
  }, [])
  // Recent Sessions for the empty palette: each Chat that gets focus, browser-local.
  const focusedChatSessionId = focusedActiveTab?.type === 'chat'
    ? sessions.find(session => session.id === focusedActiveTab.sessionId || session.aliases?.includes(focusedActiveTab.sessionId))?.id || focusedActiveTab.sessionId
    : null
  useEffect(() => { if (focusedChatSessionId) recordRecentSession(focusedChatSessionId) }, [focusedChatSessionId])
  // Where the user is, read again when a jump's lookup answers (openSessionAtMessage).
  const place = JSON.stringify([focusedActiveTabId, focusedActiveTab?.type === 'agents' ? focusedActiveTab.section : null, isMobile ? [showSessionList, homeTab, phoneSection] : null])
  const placeRef = useRef<() => string>(() => '')
  placeRef.current = () => place + window.location.hash
  const focusedChatRef = useRef(focusedChatSessionId)
  focusedChatRef.current = focusedChatSessionId
  const focusedChatTabSession = focusedActiveTab?.type === 'chat' ? focusedActiveTab.sessionId : null
  useEffect(() => { noteRevealPlace([focusedChatSessionId, focusedChatTabSession]) }, [place, focusedChatSessionId, focusedChatTabSession])
  // Workbench layout shortcuts (D-webui-workbench-shortcuts), only with the desktop layout, whose
  // tabs are visible. Focused content that takes the key, such as xterm sending a control key to
  // the shell, has handled it already; the Code workbench is its own document. While a modal
  // dialog is shown, or focus is in a popover form, they do nothing, also for the macOS app's
  // File › Close Tab (foxwarm-close-tab).
  // The window command is installed for every root (installWindowShortcuts).
  useEffect(() => {
    if (isMobile) return
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = workbenchShortcut(event, shortcutPlatform())
      // The focused Chat handles its Session panel's shortcut; elsewhere the key does nothing.
      if (!shortcut || shortcut === 'toggle-session-panel' || modalUiActive()) return
      // A focused terminal keeps Ctrl/Cmd+K (the open palette closes itself on the key).
      if (shortcut === 'open-search' && terminalFocused()) return
      event.preventDefault()
      if (event.repeat) return
      if (shortcut === 'toggle-sidebar') setSidebarCollapsed(collapsed => !collapsed)
      else if (shortcut === 'open-search') openGlobalSearch()
      else closeActiveTabRef.current()
    }
    const onCloseTab = () => { if (!modalUiActive()) closeActiveTabRef.current() }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('foxwarm-close-tab', onCloseTab)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('foxwarm-close-tab', onCloseTab)
    }
  }, [isMobile])
  const currentSection = focusedActiveTab?.type === 'agents' || focusedActiveTab?.type === 'manage' ? focusedActiveTab.section || 'overview' : null
  const currentView = currentSection === 'appearance' || currentSection === 'logs' || currentSection === 'proposals'
    ? currentSection : currentSection ? 'management' : 'session'
  const detachedSections = useMemo(() => new Set(allTabs.flatMap(tab => tab.type === 'manage' ? [tab.section] : [])), [allTabs])
  // Which loaded Sessions are busy or hold queued input (a Task notification to a busy Session queues).
  const taskActivityKey = useMemo(() => sessions.flatMap(session => [
    ...(isSessionTurnActive(session) ? [session.id] : []),
    ...((session.queueLength ?? 0) > 0 ? [`${session.id}\tqueued`] : []),
  ]).sort().join('\n'), [sessions])
  const counts = useTaskCounts(!setupOobe && (!isMobile || (showSessionList && homeTab === 'manage')), taskActivityKey)
  const busyCount = boundedSessions.globalSummary?.busy ?? sessions.filter((session) => isSessionRuntimeActive(session)).length

  const fetchWebUiSettings = async () => {
    try {
      const res = await fetch(`${API_BASE_PATH}/webui/settings`)
      if (!res.ok) {
        return
      }
      const data = await res.json()
      setWebUiSettings(normalizeWebUiBranding(data?.settings))
      setWebUiSettingsLoaded(true)
    } catch (error) {
      console.warn('Failed to load WebUI settings', error)
    }
  }

  useEffect(() => {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth))
  }, [sidebarWidth])

  useEffect(() => {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, sidebarCollapsed ? 'true' : 'false')
  }, [sidebarCollapsed])

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  useEffect(() => {
    const handleHashChange = () => {
      const nextRoute = getHashState()
      if (nextRoute.section === 'timeline' && !isAppNavigation()) setTimelineScope({ sessionId: currentContextSessionId, connectedOnly: !!currentContextSessionId })
      if (!setupOobe && nextRoute.tabId && tabsById[nextRoute.tabId]) {
        if (nextRoute.tabId !== currentRouteTabIdRef.current) setTabRevealRequest({ tabId: nextRoute.tabId })
        activateTab(nextRoute.tabId)
      }
      setRoute(setupOobe && nextRoute.tabId !== MANAGEMENT_TAB_ID ? { view: 'tab', tabId: MANAGEMENT_TAB_ID } : nextRoute)
      if (isMobile) {
        setShowSessionList(!window.location.hash)
      }
    }

    window.addEventListener('hashchange', handleHashChange)
    return () => window.removeEventListener('hashchange', handleHashChange)
  }, [activateTab, isMobile, setupOobe, tabsById, currentContextSessionId])

  useEffect(() => {
    if (setupOobe && route.tabId !== MANAGEMENT_TAB_ID) {
      setRoute({ view: 'tab', tabId: MANAGEMENT_TAB_ID })
      setAppHash(SETUP_HASH)
    }
  }, [setupOobe, route.tabId])

  const fetchSessions = boundedSessions.refresh

  const fetchAgents = async () => {
    if (isMember()) {
      const agents = memberAgents(t('members.personalAssistant'))
      publishAgentNames(agents)
      setAgents(agents)
      return
    }
    try {
      const res = await fetch(`${API_BASE_PATH}/agents`)
      if (res.ok) {
        const data = await res.json()
        const agents = Array.isArray(data.agents) ? data.agents : []
        publishAgentNames(agents)
        setAgents(agents)
        publishFrozenAgents(agents)
      }
    } catch (error) {
      console.error('Failed to fetch agents:', error)
    }
  }

  const setupOobeRef = useRef(initialSetupPending)
  // A first-run save receipt names the welcome Session; it opens once status confirms that setup is done.
  const firstRunReceiptRef = useRef<{ sessionId: string | null; deferred: boolean } | null>(null)
  const [welcomeSessionId, setWelcomeSessionId] = useState<string | null>(null)
  const [firstRunSecretNotice, setFirstRunSecretNotice] = useState<string | null>(null)
  const handleModelsSaved = useCallback((receipt: { firstSessionId?: unknown; modeChoicePending?: unknown; secretFallbackNotice?: string }) => {
    if (typeof receipt.secretFallbackNotice === 'string' && receipt.secretFallbackNotice) {
      setFirstRunSecretNotice(receipt.secretFallbackNotice)
    }
    if (!setupOobeRef.current || !('firstSessionId' in receipt)) return
    firstRunReceiptRef.current = {
      sessionId: typeof receipt.firstSessionId === 'string' && receipt.firstSessionId ? receipt.firstSessionId : null,
      deferred: receipt.modeChoicePending === true,
    }
  }, [])
  // A pending mode choice creates the welcome topic; full mode opens it like a first-run receipt.
  const choiceSessionId = useWebUiMode().firstSessionId
  useEffect(() => { if (choiceSessionId) setWelcomeSessionId(choiceSessionId) }, [choiceSessionId])
  // A first-run save without a welcome Session in its receipt: if `main` exists anyway, place
  // it next to Setup so closing Setup lands in a conversation instead of an empty pane.
  const openFirstRunSession = async () => {
    try {
      const res = await fetch(`${API_BASE_PATH}/sessions/main/state`)
      if (!res.ok) return
      await fetchSessions()
      if (Object.values(useWorkbenchStore.getState().tabsById).some(tab => isChatTab(tab) && tab.sessionId === 'main')) return
      upsertTab(makeChatTab('main', 'main'), { activate: false })
    } catch (error) {
      console.error('Failed to open the first Session:', error)
    }
  }

  const fetchSetupStatus = async () => {
    try {
      const res = await fetch(`${API_BASE_PATH}/setup/status`)
      if (!res.ok) return
      const data = await res.json()
      setAvailability(managementAvailability(data))
      const isOobe = !!data?.oobe
      const completedFirstRun = setupOobeRef.current && !isOobe
      setupOobeRef.current = isOobe
      setSetupOobe(isOobe)
      if (completedFirstRun) {
        void reloadInstallationChatDefaults()
        // The first save records the pending mode choice, which the page root then shows.
        void reloadWebUiMode()
        const welcome = firstRunReceiptRef.current?.sessionId
        const deferred = firstRunReceiptRef.current?.deferred
        firstRunReceiptRef.current = null
        if (welcome) setWelcomeSessionId(welcome)
        else if (deferred) {
          // The mode choice now covers the page and creates the welcome topic.
        } else {
          // No welcome was created: Management takes over on Models.
          openManagementSection('models')
          setFocusModelsRequest(current => current + 1)
          void openFirstRunSession()
        }
      }
      if (isOobe && route.tabId !== MANAGEMENT_TAB_ID) {
        setRoute({ view: 'tab', tabId: MANAGEMENT_TAB_ID })
        setAppHash(SETUP_HASH)
      }
    } catch (error) {
      console.error('Failed to fetch setup status:', error)
    }
  }

  // After the first save, the welcome Session replaces Setup: the user lands in the conversation.
  useEffect(() => {
    if (setupOobe || !welcomeSessionId) return
    setWelcomeSessionId(null)
    const existing = Object.values(useWorkbenchStore.getState().tabsById).find(tab => isChatTab(tab) && tab.sessionId === welcomeSessionId)
    const tab = existing || makeChatTab(welcomeSessionId, welcomeSessionId)
    upsertTab(isChatTab(tab) ? { ...tab, preview: false } : tab, { activate: true })
    if (useWorkbenchStore.getState().tabsById[MANAGEMENT_TAB_ID]) {
      if (currentRouteTabIdRef.current === MANAGEMENT_TAB_ID) closingRouteTabIdsRef.current.add(MANAGEMENT_TAB_ID)
      removeTab(MANAGEMENT_TAB_ID)
    }
    navigateToTab(tab.id)
    void fetchSessions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setupOobe, welcomeSessionId])

  // Lifecycle refreshes and the background poll can overlap; only the latest request applies.
  const terminalFetchSequence = useRef(0)
  const fetchActiveTerminals = async () => {
    if (isMember()) return
    const sequence = ++terminalFetchSequence.current
    try {
      const res = await fetch(`${API_BASE_PATH}/terminals`)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data.error || 'Failed to fetch terminals')
      }
      if (sequence === terminalFetchSequence.current) setActiveTerminals(parseTerminalRegistry(data))
    } catch (error) {
      console.error('Failed to fetch terminals:', error)
      if (sequence === terminalFetchSequence.current) setActiveTerminals(current => current ?? [])
    }
  }

  // This window's own lifecycle events refresh the registry immediately. Terminals started,
  // killed or exited elsewhere (another window, a detached shell) have no event source, so a
  // modest poll keeps the sidebar count current while the page is visible.
  useEffect(() => {
    const refreshVisible = () => { if (document.visibilityState === 'visible') void fetchActiveTerminals() }
    const timer = window.setInterval(refreshVisible, TERMINAL_REGISTRY_POLL_MS)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [])

  // A transfer or Unfreeze changes an Agent's frozen state, or adds an Agent.
  useEffect(() => {
    const onChanged = () => { void fetchAgents() }
    window.addEventListener(AGENTS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(AGENTS_CHANGED_EVENT, onChanged)
  }, [])
  useAgentsOfSessions(sessions, agents)

  useEffect(() => {
    void fetchAgents()
    if (isMember()) { setWebUiSettingsLoaded(true); return }
    void fetchSetupStatus()
    void fetchWebUiSettings()
    void fetchActiveTerminals()
    void refreshNodeDirectory()
    return undefined
  }, [])
  // Members' list subscriptions don't carry Node notices; they read their Nodes per Session.
  useNodeDirectoryUpdates(!isMember())

  // While the first directory load keeps failing, master stays unknown and restored master tabs
  // wait; retry until it answers.
  useEffect(() => {
    if (!nodeTargetsError || masterState !== null) return
    let timer = 0
    let active = true
    const retry = () => {
      timer = window.setTimeout(() => { void refreshNodeDirectory().then(nodes => { if (active && !nodes) retry() }) }, 5000)
    }
    retry()
    return () => { active = false; window.clearTimeout(timer) }
  }, [nodeTargetsError, masterState])

  // A Code or terminal tab for master can only have been restored from an earlier layout. Terminal
  // tabs of older layouts may name no Node, which meant master.
  useEffect(() => {
    if (masterState !== false) return
    const tab = allTabs.find(item => item.type === 'vscode' ? item.nodeId === 'master' : item.type === 'terminal' && normalizeNodeId(item.nodeId) === 'master')
    if (tab) void closeWorkbenchTab(tab.id, { skipReopen: true })
  }, [masterState, allTabs])

  useEffect(() => {
    allTabs.forEach((tab) => {
      if (tab.type === 'brief') {
        const title = t('sessionPanel.brief.tabTitle', { name: sessionTitle(tab.sessionId) })
        if (tab.title !== title) updateTab(tab.id, current => ({ ...current, title }))
        return
      }
      if (isChatTab(tab)) {
        const nextTitle = sessionTitle(tab.sessionId)
        if (tab.title !== nextTitle) {
          updateTab(tab.id, (current) => isChatTab(current) ? { ...current, title: nextTitle } : current)
        }
        return
      }
      if (tab.type === 'vscode' && tab.agentFiles && tab.title !== codeTitle(tab)) {
        updateTab(tab.id, current => ({ ...current, title: codeTitle(tab) }))
        return
      }
      if (tab.type === 'agents' || tab.type === 'manage') {
        const title = tab.type === 'agents' ? t('management.title') : t(sectionLabel(tab.section))
        if (title !== tab.title) updateTab(tab.id, current => ({ ...current, title }))
        return
      }
      if (tab.type !== 'search') return
      const nextTitle = tab.searchTitle?.trim() || tab.searchSubmittedQuery?.trim() || t('historySearch.title')
      if (tab.title !== nextTitle) {
        updateTab(tab.id, (current) => current.type === 'search' ? { ...current, title: nextTitle } : current)
      }
    })
  }, [allTabs, sessions, agents, locale])

  // Tabs are views of terminals: the registry refreshes their titles, but neither adds a tab
  // for every running terminal nor removes a tab whose terminal ended (the view shows that).
  useEffect(() => {
    if (!activeTerminals) return
    const activeTerminalMap = new Map(activeTerminals.map((terminal) => [terminal.id, terminal]))
    allTabs.forEach((tab) => {
      if (tab.type !== 'terminal' || !tab.terminalId) return
      const terminal = activeTerminalMap.get(tab.terminalId)
      if (!terminal) return
      const nextTitle = formatTerminalTabTitle(terminal.cwd, terminal.nodeId)
      if (tab.title !== nextTitle || tab.cwd !== terminal.cwd || tab.nodeId !== terminal.nodeId) {
        updateTab(tab.id, (current) => current.type === 'terminal'
          ? { ...current, title: nextTitle, cwd: terminal.cwd, nodeId: terminal.nodeId }
          : current)
      }
    })
  }, [activeTerminals, allTabs, updateTab])

  // A search is named as the page, without its text, and a terminal without its directory.
  const shownPage = isMobile && showSessionList || !focusedActiveTab ? undefined
    : focusedActiveTab.type === 'chat' ? sessionTitle(focusedActiveTab.sessionId)
    : focusedActiveTab.type === 'search' ? t('historySearch.title')
    : focusedActiveTab.type === 'terminal' ? t('chat.header.terminal')
    : focusedActiveTab.title
  useEffect(() => {
    const baseTitle = webUiTitle(webUiSettings.instanceName, shownPage)
    document.title = busyCount > 0 ? `[${busyCount} busy] ${baseTitle}` : baseTitle
  }, [busyCount, shownPage, webUiSettings.instanceName])

  useEffect(() => {
    applyCustomTabIcon(webUiSettings.tabIcon)
  }, [webUiSettings.tabIcon])

  useEffect(() => {
    if (route.tabId && tabsById[route.tabId] && route.tabId !== focusedActiveTabId) {
      activateTab(route.tabId, { expandPane: false })
    }
    // Hydrate a route when it changes or its tab arrives. Workbench activation
    // publishes the hash separately, so reacting to focus would replay the old
    // route during that transition.
  }, [route.tabId, !!(route.tabId && tabsById[route.tabId]), activateTab])

  // Resolve section aliases once. The persisted tab now owns subsequent section changes.
  useEffect(() => {
    if (!route.section || !route.tabId || setupOobe) return
    const tab = tabsById[route.tabId]
    if (!tab || closingRouteTabIdsRef.current.has(tab.id)) return
    const section = route.section
    if (tab.type === 'agents' && tab.section !== section) updateTab(tab.id, current => ({ ...current, section }))
    const hash = `#${TAB_HASH_PREFIX}${encodeURIComponent(tab.id)}`
    if (window.location.hash !== hash) window.history.replaceState(window.history.state, '', hash)
    setRoute({ view: 'tab', tabId: tab.id })
  }, [route, tabsById, setupOobe, updateTab])

  useEffect(() => {
    if (route.tabId && tabsById[route.tabId] && pendingRouteTabIdRef.current === route.tabId) {
      pendingRouteTabIdRef.current = null
    }
  }, [route, tabsById])

  currentRouteTabIdRef.current = route.tabId

  useEffect(() => {
    if (!route.tabId || !closingRouteTabIdsRef.current.has(route.tabId)) {
      closingRouteTabIdsRef.current.clear()
    }
  }, [route.tabId])

  useEffect(() => {
    if (focusedActiveTabId) {
      localStorage.setItem(LAST_ACTIVE_TAB_STORAGE_KEY, focusedActiveTabId)
    }
  }, [focusedActiveTabId])

  useEffect(() => {
    const sessionId = focusedActiveTab?.type === 'chat' ? focusedActiveTab.sessionId : undefined
    if (sessionId) {
      localStorage.setItem(LAST_VISITED_SESSION_STORAGE_KEY, sessionId)
    }
  }, [focusedActiveTab])

  useEffect(() => {
    if (route.tabId && tabsById[route.tabId]) {
      return
    }

    if (route.tabId && pendingRouteTabIdRef.current === route.tabId) {
      return
    }

    if (route.tabId && isRestorableRouteTabId(route.tabId)) {
      return
    }

    const currentState = useWorkbenchStore.getState()
    const currentFocusedPane = currentState.focusedPaneId ? findPaneNode(currentState.root, currentState.focusedPaneId) : null
    const currentActiveTabId = currentFocusedPane?.activeTabId
    if (currentActiveTabId && currentState.tabsById[currentActiveTabId] && !closingRouteTabIdsRef.current.has(currentActiveTabId)) {
      setRoute({ view: 'tab', tabId: currentActiveTabId })
      setTabHash(currentActiveTabId)
    }
  }, [route, tabsById, focusedActiveTabId])

  useEffect(() => {
    if (flattenedTabIds.length > 0) {
      didInitializeEmptyWorkbenchRef.current = true
      return
    }
    if (didInitializeEmptyWorkbenchRef.current) return
    if (route.tabId && isRestorableRouteTabId(route.tabId)) return

    didInitializeEmptyWorkbenchRef.current = true
    const fallbackSessionId = loadStoredLastVisitedSession()
    if (!fallbackSessionId) return
    const tab = makeChatTab(fallbackSessionId, sessionTitle(fallbackSessionId), { preview: true })
    upsertTab(tab, { paneId: focusedPaneId || paneIds[0], activate: true })
    setRoute({ view: 'tab', tabId: tab.id })
    setTabHash(tab.id)
  }, [route.tabId, flattenedTabIds.length, focusedPaneId, paneIds.join('|')])

  const navigateToTab = (tabId: string, options?: { reveal?: boolean }) => {
    cancelPendingChatNavigation()
    if (options?.reveal !== false) setTabRevealRequest({ tabId })
    pendingRouteTabIdRef.current = tabId
    currentRouteTabIdRef.current = tabId
    activateTab(tabId)
    setRoute({ view: 'tab', tabId })
    setTabHash(tabId)
    if (isMobile) {
      setShowSessionList(false)
    }
  }

  const updateCodePath = (path: string) => {
    const normalized = writeCodeWorkspacePathPreference(localStorage, path)
    setCodePath(normalized)
  }

  const updateCodeNodeId = (nodeId: string) => {
    const normalized = writeCodeWorkspaceNodePreference(localStorage, nodeId)
    setCodeNodeId(normalized)
  }

  const updateCodeOpenInNewWindow = (enabled: boolean) => {
    setCodeOpenInNewWindow(enabled)
    writeCodeOpenInNewWindowPreference(localStorage, enabled)
  }

  const requestEmbeddedCode = (target: CodeFolderTarget, request: CodeOpenRequest): Promise<unknown> => {
    if (!nodeTargetAllowed(target.nodeId, masterState)) return Promise.reject(new Error(t('chat.codeLaunch.chooseNode')))
    let frame = codeFrames.get(codeWorkspaceKey(target))
    if (!frame) {
      frame = createCodeFrame(makeVscodeWebUrl(API_BASE_PATH, window.location.origin, request.kind === 'openCommit' ? undefined : target, { embedded: true, nodeId: target.nodeId }).toString())
      codeFrames.set(codeWorkspaceKey(target), frame)
    }
    const tab = makeVscodeWebTab(target)
    upsertTab(tab, { activate: true })
    navigateToTab(tab.id)
    return frame.request(request)
  }

  const closeCodeFrame = (nodeId: string) => {
    codeFrames.get(nodeId)?.dispose()
    codeFrames.delete(nodeId)
  }

  const openCode = (target: CodeFolderTarget, forceNewWindow = false, workSessionId?: string) => {
    if (workSessionId) {
      const tab = makeVscodeWebTab(target, workSessionId)
      upsertTab(tab, { activate: true })
      navigateToTab(tab.id)
      return
    }
    if (!nodeTargetAllowed(target.nodeId, masterState)) return
    if (codeOpenInNewWindow || forceNewWindow) {
      openPageWindow(makeVscodeWebUrl(API_BASE_PATH, window.location.origin, target).toString())
      return
    }
    void requestEmbeddedCode(target, { kind: 'addFolder', ...target }).catch((error) => {
      if (error instanceof Error && error.name === 'AbortError') return
      window.alert(`${t('workbench.code.couldNotAddFolder')}\n\n${error instanceof Error ? error.message : String(error)}`)
    })
  }

  const openCodeFile = (request: CodeFileRequest, workspaceTarget: CodeFolderTarget) => {
    if (!nodeTargetAllowed(request.nodeId, masterState)) return
    const cwd = codeWorkspaceKey(workspaceTarget) === codeWorkspaceKey(request) ? workspaceTarget.path : undefined
    const target: CodeFolderTarget = { ...request, path: cwd && (request.path === cwd || request.path.startsWith(cwd.replace(/\/$/, '') + '/')) ? cwd : request.path.slice(0, request.path.lastIndexOf('/')) || '/' }
    const openFile = { ...request, cwd }
    if (codeOpenInNewWindow) {
      openPageWindow(makeVscodeWebUrl(API_BASE_PATH, window.location.origin, target, { openFile }).toString())
      return
    }
    void requestEmbeddedCode(target, openFile).catch((error) => {
      if (error instanceof Error && error.name === 'AbortError') return
      window.alert(`${t('workbench.code.couldNotOpenFile')}\n\n${error instanceof Error ? error.message : String(error)}`)
    })
  }

  const openCodeCommit = async (target: CodeCommitTarget): Promise<void> => {
    if (!nodeTargetAllowed(target.nodeId, masterState)) throw new Error(t('chat.codeLaunch.chooseNode'))
    if (codeOpenInNewWindow) {
      const url = makeVscodeWebUrl(API_BASE_PATH, window.location.origin, target, { openCommit: target }).toString()
      if (isIosApp()) { openPageWindow(url); return }
      // With noopener, window.open returns null even when the window opens.
      const opened = window.open(url, '_blank')
      if (!opened) throw new Error('The browser blocked the Code window.')
      try { opened.opener = null } catch {}
      return
    }
    await requestEmbeddedCode(target, { kind: 'openCommit', ...target })
  }

  const findPreferredChatTab = (sessionId: string): WorkbenchTab | null => {
    return allTabs.find((tab) => isChatTab(tab) && !tab.preview && tab.sessionId === sessionId)
      || null
  }

  const commitChatTab = (sessionId: string) => {
    const title = sessionTitle(sessionId)
    const existingTab = findPreferredChatTab(sessionId)

    if (existingTab) {
      if (existingTab.title !== title) {
        updateTab(existingTab.id, (current) => isChatTab(current) ? { ...current, title } : current)
      }
      navigateToTab(existingTab.id)
      return
    }

    const previewTab = allTabs.find(isPreviewChatTab)
    if (previewTab) {
      const nextTab = makeChatTab(sessionId, title, { preview: true })
      if (currentRouteTabIdRef.current === previewTab.id) {
        closingRouteTabIdsRef.current.add(previewTab.id)
      }
      replaceTabId(previewTab.id, nextTab)
      navigateToTab(nextTab.id)
      return
    }

    const tab = makeChatTab(sessionId, title, { preview: true })
    upsertTab(tab, { activate: true })
    navigateToTab(tab.id)
  }

  // A Session the user opens supersedes a jump still looking its target up.
  const openChatTab = (sessionId: string) => {
    beginJump()
    return showChatTab(sessionId)
  }

  // Marks the history entry a phone opened, so Back gives it up instead of going to the list.
  const openReturning = (open: () => void) => {
    if (!isMobile) { open(); return }
    leavingPhoneFile(() => {
      const before = window.location.hash
      open()
      if (window.location.hash !== before) window.history.replaceState({ ...window.history.state, [RETURN_STATE]: true }, '')
      // The conversation on screen, under its own panel.
      else coverPhonePanel(RETURN_STATE)
    })
  }

  const showChatTab = async (sessionId: string) => {
    if (pendingChatRef.current?.sessionId === sessionId) return
    cancelPendingChatNavigation()
    // A visible preview can already reveal a search hit, just like a kept Chat.
    // Preparing it again could finish after the user has navigated elsewhere.
    const existing = findPreferredChatTab(sessionId) ?? allTabs.find(tab => isPreviewChatTab(tab) && tab.sessionId === sessionId)
    const existingPane = existing ? findPaneContainingTab(useWorkbenchStore.getState().root, existing.id) : null
    if (isMobile || existing && existingPane?.activeTabId === existing.id && !existingPane.collapsed) {
      commitChatTab(sessionId)
      return
    }
    const paneId = focusedPaneId || paneIds[0]
    const controller = new AbortController()
    // The previous navigation can already have written its URL while React is
    // still rendering that route. Its hashchange must not cancel this request.
    const request = { sessionId, paneId, fromTabId: getHashState().tabId, controller }
    pendingChatRef.current = request
    setPendingChatNavigation({sessionId,paneId,title:sessionTitle(sessionId),showLoader:false})
    const loader = window.setTimeout(() => { if (pendingChatRef.current === request) setPendingChatNavigation(value => value ? {...value,showLoader:true} : value) },120)
    const deadline = window.setTimeout(() => controller.abort(new DOMException('History deadline', 'TimeoutError')), 8000)
    await prepareChatHistory(sessionId, controller.signal, timelineView === 'conversation'
      ? conversationQuery(showCommentary, showInterAgentMessages, showUsageBadge) : undefined)
    window.clearTimeout(loader);window.clearTimeout(deadline)
    if (pendingChatRef.current !== request) return
    pendingChatRef.current = null
    setPendingChatNavigation(null)
    commitChatTab(sessionId)
  }
  useEffect(() => {
    const pending = pendingChatRef.current
    if (pending && (route.tabId !== pending.fromTabId || focusedPaneId !== pending.paneId)) cancelPendingChatNavigation()
  }, [route.tabId, focusedPaneId, cancelPendingChatNavigation])

  function openManagementSection(section: ManagementSection, scope?: TimelineScope) {
    if (isMember()) section = 'tasks'
    if (section === 'timeline') setTimelineScope(scope ?? { sessionId: currentContextSessionId, connectedOnly: !!currentContextSessionId })
    if (isMobile) {
      cancelPendingChatNavigation()
      if (!showSessionList || window.location.hash) handleBackToList()
      setHomeTab('manage')
      setPhoneSection(section)
      return
    }
    const tabs = useWorkbenchStore.getState().tabsById
    const detached = tabs[detachedTabId(section)]
    if (detached) { navigateToTab(detached.id); return }
    const center = tabs[MANAGEMENT_TAB_ID]
    if (center?.type === 'agents') {
      if (center.section !== section) {
        previousSection.current = center.section || 'overview'
        updateTab(center.id, () => managementTab(section))
      }
    } else upsertTab(managementTab(section))
    navigateToTab(MANAGEMENT_TAB_ID)
  }
  const openBeside = (section: ManagementSection) => {
    const pane = findPaneContainingTab(root, MANAGEMENT_TAB_ID)
    if (!pane) return
    const fallback = availableCenterSection(detachedSections, previousSection.current, section)
    if (!fallback) return
    const tab = managementTab(section, true)
    updateTab(MANAGEMENT_TAB_ID, () => managementTab(fallback))
    splitPaneWithNewTab(pane.id, tab, 'right')
    navigateToTab(tab.id)
  }
  const moveBack = (section: ManagementSection) => {
    const id = detachedTabId(section)
    if (currentRouteTabIdRef.current === id) closingRouteTabIdsRef.current.add(id)
    upsertTab(managementTab(section))
    removeTab(id)
    navigateToTab(MANAGEMENT_TAB_ID)
  }
  const openNodesTab = () => openManagementSection('nodes')
  const openSystemOverview = () => openManagementSection('overview')
  const [sessionsFilterRequest, setSessionsFilterRequest] = useState<{ status: 'active' | 'waiting'; nonce: number } | null>(null)
  const openSystemSessions = (status: 'active' | 'waiting') => {
    setSessionsFilterRequest(current => ({ status, nonce: (current?.nonce || 0) + 1 }))
    openManagementSection('sessions')
  }

  const [usageRequest, setUsageRequest] = useState<{ period: UsagePeriod; nonce: number } | null>(null)
  const openSystemUsage = (period: UsagePeriod) => {
    setUsageRequest(current => ({ period, nonce: (current?.nonce || 0) + 1 }))
    openManagementSection('usage')
  }

  const [activityRequest, setActivityRequest] = useState<SystemViewProps['activityRequest']>(null)

  const openTasksTab = () => openManagementSection('tasks')
  const [taskFocus, setTaskFocus] = useState<TaskFocusRequest | null>(null)
  // Stable for the communication cards' context; the tab helpers are recreated each render.
  const openTasksTabRef = useRef(openTasksTab)
  openTasksTabRef.current = openTasksTab
  const openTask = useCallback((taskId: string) => {
    beginJump()
    setTaskFocus(current => ({ taskId, nonce: (current?.nonce || 0) + 1 }))
    openTasksTabRef.current()
  }, [])

  const openProposalsTab = () => openManagementSection('proposals')
  const [proposalFocus, setProposalFocus] = useState<ProposalFocusRequest | null>(null)
  const openProposalsTabRef = useRef(openProposalsTab)
  openProposalsTabRef.current = openProposalsTab
  // Review bars and other places ask for the view through an event, so Chat needs no new props.
  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<OpenProposalsDetail>).detail || {}
      const request: ProposalFocusRequest = {
        ...detail,
        onHandled: () => setProposalFocus(current => current === request ? null : current),
      }
      setProposalFocus(request)
      openProposalsTabRef.current()
    }
    window.addEventListener(OPEN_PROPOSALS_EVENT, open)
    return () => window.removeEventListener(OPEN_PROPOSALS_EVENT, open)
  }, [])
  const openProposalCount = useOpenProposalCount(!isMember())

  const openLogsTab = () => openManagementSection('logs')
  const badges: ManagementBadges = {}
  if (busyCount) badges.sessions = { text: t('management.badge.running', { count: busyCount }), tone: 'accent', dot: true }
  if (counts && (counts.active || counts.open)) badges.tasks = {
    text: counts.active ? t('management.badge.tasksActive', { count: counts.active }) : t('management.badge.tasksOpen', { count: counts.open }),
    long: counts.active && counts.open ? t('management.badge.tasksBoth', counts) : undefined,
    tone: counts.active ? 'accent' : 'muted',
  }
  if (mcpFailures) badges.mcp = { text: t('management.badge.mcpFailed', { count: mcpFailures }), tone: 'danger' }
  if (availability?.channelsAttention) badges.channels = { text: t('management.attention'), tone: 'warning', dot: true }
  if (openProposalCount) badges.proposals = { text: t('management.badge.proposals', { count: openProposalCount }), tone: 'warning' }
  if (nodeTargetsLoaded && !nodeTargetsError) {
    const online = { online: nodeTargets.filter(node => node.online).length, total: nodeTargets.length }
    badges.nodes = { text: t('management.badge.nodes', online), long: t('management.badge.nodesLong', online), dot: nodePendingApprovals.total > 0, tone: nodePendingApprovals.total ? 'warning' : 'muted' }
  }

  // Reuses a blank Search tab. Global search hands over a query to submit, optionally scoped to
  // one Session; the tab's view runs it once (historySubmit).
  const [historySubmit, setHistorySubmit] = useState<{ tabId: string; nonce: number } | null>(null)
  // `reuse` returns to a tab that already shows the same query and runs it there again.
  const openSearchTab = (query?: string, options?: { submit?: boolean; sessionId?: string; reuse?: boolean }) => {
    const same = options?.reuse ? allTabs.find((tab): tab is Extract<WorkbenchTab, { type: 'search' }> => tab.type === 'search' && tab.searchQuery === query) : undefined
    const blank = allTabs.find((tab): tab is Extract<WorkbenchTab, { type: 'search' }> => (
      tab.type === 'search' && !tab.searchStarted && !(tab.searchQuery || '').trim()
    ))
    const base = same || blank || makeSearchTab()
    // The handed-over search sets the whole scope: a reused tab's Agent choice doesn't narrow it.
    const tab = query?.trim() ? { ...base, searchQuery: query.trim(), searchAgentName: '', searchSessionId: options?.sessionId || '' } : base
    upsertTab(tab, { activate: true })
    navigateToTab(tab.id)
    if (options?.submit && query?.trim()) setHistorySubmit(current => ({ tabId: tab.id, nonce: (current?.nonce || 0) + 1 }))
  }
  // Opens a Session at a message. Where its timeline can't show it, or the Session is gone (a
  // deleted fork's Archive stays readable), the Search tab shows the reference: `reference`
  // when given (a CTX-BLOCK's `B#N`), else the message. A null `seq` looks the block up first.
  // A lookup that finishes after another jump, or after the user went elsewhere, does nothing.
  // From the Search tab that fallback would be the place the user just left, so a message only
  // Conversation can show (compacted out of the current context) switches to that view first.
  const openSessionAtMessage = (sessionId: string, seq: number | null, reference?: string, fromSearch = false, focusComposer?: FocusComposer) => {
    const latest = beginJump()
    const origin = placeRef.current()
    const stayed = () => latest() && placeRef.current() === origin
    const inHistory = () => openSearchTab(`sessionId=${sessionId} ${reference || `msg#${seq}`}`, { submit: true, reuse: true })
    if (seq === null) {
      const block = parseSearchReference(reference || '')
      if (!block) return
      void checkReference(block, sessionId, new AbortController().signal).then(check => {
        if (!stayed()) return
        if (check.status === 'found' && check.target.kind === 'block') openSessionAtMessage(check.target.session.id, check.target.seq, reference, fromSearch, focusComposer)
        else inHistory()
      })
      return
    }
    const open = (id: string) => {
      // The Chat reports a message it can't show after the Session has opened.
      const here = () => latest() && (placeRef.current() === origin || focusedChatRef.current === id)
      requestMessageReveal(id, seq, { current: here, onUnavailable: inHistory, switchView: fromSearch })
      void showChatTab(id)
      focusComposer?.(id, here)
    }
    void readSessionsById([sessionId], new AbortController().signal).then(
      ([session]) => { if (!stayed()) return; if (session) open(session.id); else inHistory() },
      () => { if (stayed()) open(sessionId) },
    )
  }
  // A Session opened from global search or the Search tab is ready to type in.
  const openSearchedSession = (sessionId: string) => {
    const focusComposer = beginComposerFocus()
    const origin = placeRef.current()
    void openChatTab(sessionId)
    focusComposer(sessionId, () => placeRef.current() === origin || focusedChatRef.current === sessionId)
  }
  const openSessionAtMessageRef = useRef(openSessionAtMessage)
  openSessionAtMessageRef.current = openSessionAtMessage
  const openCopiedMessage = useCallback((sessionId: string, seq: number) => openSessionAtMessageRef.current(sessionId, seq), [])
  notificationOpenSessionRef.current = (sessionId) => openChatTab(sessionId)
  const pushNotice = usePushNavigation(({ session }) => { openReturning(() => openChatTab(session)) }, !setupOobe)
  // Global search's Code page: the focused Session's folder, as its Code action opens it, else
  // the sidebar launcher's folder; only a Node whose folders Code can open now, by the rule the
  // launch buttons use. Not on the phone.
  const searchCodeTarget = (() => {
    if (isMobile) return null
    const opens = (nodeId: string) => {
      const node = nodeTargets.find(item => item.id === nodeId)
      return !!node && nodeTargetAllowed(nodeId, masterState) && getNodeTargetAvailability(node, 'vscode-fs').available
    }
    const record = focusedChatSessionId ? sessions.find(session => session.id === focusedChatSessionId) : undefined
    const sessionTarget = record && (masterOffered || record.currentNode && record.currentNode !== 'master') ? resolveSessionCodeTarget(record.currentNode, record.cwd) : null
    if (sessionTarget && opens(sessionTarget.nodeId)) return sessionTarget
    return opens(launcherCodeNodeId) ? { nodeId: launcherCodeNodeId, path: normalizeCodePath(codePath) || '/' } : null
  })()

  const getPaneHeight = (paneId: string): number => {
    const paneElement = document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`)
    return Math.round(paneElement?.getBoundingClientRect().height || 0)
  }

  const getTerminalTabInPane = (paneId: string, options?: { nodeId?: string; path?: string }): Extract<WorkbenchTab, { type: 'terminal' }> | null => {
    const pane = findPaneNode(root, paneId)
    if (!pane) return null

    const paneTabs = pane.tabIds
      .map((tabId) => tabsById[tabId])
      .filter((tab): tab is Extract<WorkbenchTab, { type: 'terminal' }> => tab?.type === 'terminal')

    if (paneTabs.length === 0) return null

    if (options?.path) {
      return findTerminalForTarget(paneTabs, { nodeId: options.nodeId, cwd: options.path }) || null
    }

    const activeTab = pane.activeTabId ? tabsById[pane.activeTabId] : null
    if (activeTab?.type === 'terminal') {
      return activeTab
    }

    return paneTabs[0]
  }

  /** Places a new terminal tab: in the pane below the source, as a bottom panel of a tall source pane, or in the source pane. */
  const placeTerminalTab = (tab: WorkbenchTab, sourcePaneId: string | null, preferPanel?: boolean) => {
    if (!isMobile && sourcePaneId) {
      const paneBelow = findPaneBelow(root, sourcePaneId)
      if (paneBelow) {
        upsertTab(tab, { paneId: paneBelow.id, activate: true })
        navigateToTab(tab.id)
        return
      }

      if (preferPanel || getPaneHeight(sourcePaneId) > 700) {
        const panelShare = Math.min(50, Math.max(25, 260 / Math.max(1, getPaneHeight(sourcePaneId)) * 100))
        const createdPaneId = splitPaneWithNewTab(sourcePaneId, tab, 'bottom', preferPanel ? [100 - panelShare, panelShare] : undefined)
        if (createdPaneId) {
          navigateToTab(tab.id)
          return
        }
      }
    }

    upsertTab(tab, { paneId: sourcePaneId || undefined, activate: true })
    navigateToTab(tab.id)
  }

  const openTerminalTab = (options?: { nodeId?: string; path?: string; terminalId?: string; sourcePaneId?: string; preferPanel?: boolean }) => {
    const sourcePaneId = options?.sourcePaneId || focusedPaneId || null

    if (options?.terminalId) {
      // One terminal has at most one tab: opening it again focuses that tab.
      const existing = allTabs.find((tab) => tab.type === 'terminal' && tab.terminalId === options.terminalId)
      if (existing) {
        navigateToTab(existing.id)
        return
      }
      const terminal = activeTerminals?.find((item) => item.id === options.terminalId)
      if (terminal) placeTerminalTab(makeTerminalTabFromRecord(terminal), sourcePaneId, options.preferPanel)
      return
    }

    // A runtime without master never starts a terminal there, named or defaulted.
    if (!options?.nodeId && !masterOffered) return
    const target = normalizeTerminalTarget({ nodeId: options?.nodeId, cwd: options?.path })
    if (!nodeTargetAllowed(target.nodeId, masterState)) return
    const nodeId = target.nodeId
    const path = target.cwd

    if (!isMobile && sourcePaneId) {
      const paneBelow = findPaneBelow(root, sourcePaneId)
      const existingBottomTerminal = paneBelow ? getTerminalTabInPane(paneBelow.id, { nodeId, path }) : null
      if (existingBottomTerminal) {
        navigateToTab(existingBottomTerminal.id)
        return
      }
    }

    placeTerminalTab(makeTerminalDraftTab(nodeId, path), sourcePaneId, options?.preferPanel)
  }

  /** Kills a terminal's process after confirmation and closes the tab that showed it. */
  const killTerminal = async (terminal: { id: string; cwd?: string; nodeId?: string }) => {
    if (!window.confirm(terminalKillConfirmation(terminal))) return
    try {
      await requestTerminalKill(terminal.id)
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error))
      return
    }
    closeTerminalTabsFor(terminal.id)
    void fetchActiveTerminals()
  }

  const terminalListOptions: TerminalListOptions = {
    terminals: activeTerminals,
    openTerminalIds,
    onOpen: (terminal) => openTerminalTab({ terminalId: terminal.id }),
    onKill: (terminal) => { void killTerminal(terminal) },
    onRefresh: () => { void fetchActiveTerminals() },
  }

  const nodeLaunch: SystemNodeLaunch = {
    current: { nodeId: currentContextSessionRecord?.currentNode ?? (masterOffered ? 'master' : null), cwd: currentContextSessionRecord?.cwd },
    onOpenCode: (nodeId, path) => openCode({ nodeId, path: normalizeCodePath(path) || '/' }),
    onOpenTerminal: (nodeId, path) => openTerminalTab({ nodeId, path: path || '/' }),
  }
  const nodesMenuOptions: NodesMenuOptions = {
    ...nodeLaunch,
    nodeTargets,
    nodeTargetsError,
    nodeTargetsLoaded,
    onRefreshNodeTargets: () => { void refreshNodeDirectory() },
    openInNewWindow: codeOpenInNewWindow,
    onOpenInNewWindowChange: updateCodeOpenInNewWindow,
    terminalList: terminalListOptions,
    pending: nodePendingApprovals,
    onNodesChanged: async () => { await refreshNodeDirectory() },
    onOpenAllNodes: () => openNodesTab(),
    onOpenConfig: () => openManagementSection('config'),
    active: focusedActiveTab?.type === 'vscode' || focusedActiveTab?.type === 'terminal',
    noTerminalNode,
  }

  const closeTerminalTabsFor = (terminalId: string) => {
    const current = useWorkbenchStore.getState().tabsById
    Object.values(current).forEach((tab) => {
      if (tab.type === 'terminal' && tab.terminalId === terminalId) void closeWorkbenchTab(tab.id, { skipReopen: true })
    })
  }

  // The panel's terminal follows the focused terminal or Code tab, else the Session; without a
  // Session Node or master it uses the first Node that can host one, and there may be none.
  // A Code tab of the Agent files workspace is on no Node, like a chat without one.
  const focusedNodeWorkspace = focusedActiveTab?.type === 'vscode' && !focusedActiveTab.agentFiles
    && focusedActiveTab.nodeId && focusedActiveTab.nodeId !== AGENT_FILES_WORKSPACE ? focusedActiveTab : null
  const sessionTerminalNode = sessionTargetNode(currentContextSessionRecord?.currentNode)
  const statusTerminalNode = focusedActiveTab?.type === 'terminal' ? focusedActiveTab.nodeId
    : focusedNodeWorkspace ? focusedNodeWorkspace.nodeId
    : sessionTerminalNode ?? defaultNodeTarget(nodeTargets, null, 'vscode-pty')
  const statusTerminalTarget = statusTerminalNode || focusedActiveTab?.type === 'terminal'
    ? normalizeTerminalTarget(focusedActiveTab?.type === 'terminal' ? focusedActiveTab : {
      nodeId: statusTerminalNode ?? undefined,
      cwd: focusedNodeWorkspace ? focusedNodeWorkspace.path : statusTerminalNode === sessionTerminalNode ? currentContextSessionRecord?.cwd || '/' : '/',
    })
    : null
  const statusTerminalBelow = focusedPaneId ? findPaneBelow(root, focusedPaneId) : null
  const statusTerminalTab = focusedActiveTab?.type === 'terminal' ? focusedActiveTab
    : !statusTerminalTarget ? null
    : (statusTerminalBelow ? getTerminalTabInPane(statusTerminalBelow.id, { nodeId: statusTerminalTarget.nodeId, path: statusTerminalTarget.cwd }) : null)
      || findTerminalForTarget(allTabs.filter((tab): tab is Extract<WorkbenchTab, { type: 'terminal' }> => tab.type === 'terminal'), statusTerminalTarget)
  const statusTerminalPane = statusTerminalTab ? findPaneContainingTab(root, statusTerminalTab.id) : null
  const statusTerminalVisible = !!statusTerminalPane && !statusTerminalPane.collapsed && statusTerminalPane.activeTabId === statusTerminalTab?.id
  const toggleTerminalPanel = () => {
    if (isMember()) return
    if (statusTerminalPane && statusTerminalTab) {
      const otherTab = statusTerminalPane.tabIds.find(id => tabsById[id]?.type !== 'terminal')
      const returnPane = paneNodes.find(pane => pane.id !== statusTerminalPane.id && !pane.collapsed)
      if (!statusTerminalVisible && otherTab && statusTerminalPane.id === focusedPaneId) {
        // Restored Terminal tabs sharing the source editor open as a bottom panel.
        const panelShare = Math.min(50, Math.max(25, 260 / Math.max(1, getPaneHeight(statusTerminalPane.id)) * 100))
        const panelId = dockTabToPaneEdge(statusTerminalTab.id, statusTerminalPane.id, 'bottom', [100 - panelShare, panelShare])
        if (panelId) navigateToTab(statusTerminalTab.id)
      } else if (statusTerminalVisible && otherTab) {
        // A user-docked mixed pane keeps its other content visible.
        navigateToTab(otherTab)
      } else if (statusTerminalVisible && returnPane) {
        setPaneCollapsed(statusTerminalPane.id, true)
        if (focusedPaneId === statusTerminalPane.id) {
          if (returnPane.activeTabId) navigateToTab(returnPane.activeTabId)
          else focusPane(returnPane.id)
        }
      } else {
        setPaneCollapsed(statusTerminalPane.id, false)
        navigateToTab(statusTerminalTab.id)
      }
      return
    }
    // With no Node that can host a terminal the status bar shows how to get one; the click also
    // refreshes the directory, and a Node found there opens the terminal at once.
    if (noTerminalNode) {
      const sourcePaneId = focusedPaneId || undefined
      void refreshNodeDirectory().then(nodes => {
        const nodeId = nodes && defaultNodeTarget(nodes.filter(node => node.id !== 'master'), null, 'vscode-pty')
        if (nodeId) openTerminalTab({ nodeId, path: '/', sourcePaneId, preferPanel: true })
      })
      return
    }
    if (!statusTerminalTarget) return
    // The panel shows a detached terminal of the same target again before starting another.
    const detached = activeTerminals?.find((terminal) => (
      !allTabs.some((tab) => tab.type === 'terminal' && tab.terminalId === terminal.id)
      && findTerminalForTarget([terminal], statusTerminalTarget)
    ))
    openTerminalTab({ terminalId: detached?.id, nodeId: statusTerminalTarget.nodeId, path: statusTerminalTarget.cwd, sourcePaneId: focusedPaneId || undefined, preferPanel: true })
  }

  const closeWorkbenchTab = async (tabId: string, options?: { bulkClose?: boolean; skipReopen?: boolean }) => {
    const targetTab = tabsById[tabId] || null
    if (targetTab?.id === MANAGEMENT_TAB_ID && setupOobe) {
      return
    }
    // Bulk closes check the whole set before closing the first tab.
    if (!options?.bulkClose && !confirmDiscardModels([tabId])) return

    const stateBeforeClose = useWorkbenchStore.getState()
    const paneBeforeClose = findPaneContainingTab(stateBeforeClose.root, tabId)
    const wasFocusedActiveTab = paneBeforeClose?.activeTabId === tabId
      && stateBeforeClose.focusedPaneId === paneBeforeClose.id

    if (!options?.skipReopen && targetTab && paneBeforeClose) {
      recordClosedTabs(paneBeforeClose.id, [{ tab: targetTab, index: paneBeforeClose.tabIds.indexOf(tabId) }], tabId)
    }

    if (targetTab?.type === 'vscode') {
      closeCodeFrame(frameKey(targetTab))
    }

    if (currentRouteTabIdRef.current === tabId) {
      // Zustand publishes removeTab synchronously, before React's route state
      // update is committed. Mark this route as intentionally closing so the
      // route-restoration effect cannot recreate the tab in that brief render.
      closingRouteTabIdsRef.current.add(tabId)
    }

    // Closing from the tab or its menu takes focus with it; the pane's new current tab gets it.
    const closedFromTab = !!document.activeElement?.closest('[data-tab-id], [role="menu"]')
    removeTab(tabId)
    if (closedFromTab && !options?.bulkClose) requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return
      const state = useWorkbenchStore.getState()
      const pane = paneBeforeClose && findPaneNode(state.root, paneBeforeClose.id)
        || state.focusedPaneId && findPaneNode(state.root, state.focusedPaneId)
      if (pane && pane.activeTabId) document.querySelector<HTMLElement>(`[data-pane-id="${CSS.escape(pane.id)}"] [data-tab-id="${CSS.escape(pane.activeTabId)}"]`)?.focus({ preventScroll: true })
    })

    if (options?.bulkClose) {
      return
    }

    if (route.tabId === tabId || wasFocusedActiveTab) {
      const stateAfterClose = useWorkbenchStore.getState()
      const focusedPaneAfterClose = stateAfterClose.focusedPaneId
        ? findPaneNode(stateAfterClose.root, stateAfterClose.focusedPaneId)
        : null
      const nextTabId = focusedPaneAfterClose?.activeTabId
        || getPaneNodes(stateAfterClose.root)[0]?.activeTabId
        || null

      if (nextTabId) {
        navigateToTab(nextTabId)
      } else {
        pendingRouteTabIdRef.current = null
        currentRouteTabIdRef.current = null
        localStorage.removeItem(LAST_ACTIVE_TAB_STORAGE_KEY)
        setRoute({ view: 'tab', tabId: null })
        setTabHash(null)
      }
    }
  }

  // An exact miss covers both a direct URL and a saved tab after the scope changed.
  // The sidebar window alone cannot tell us whether an off-screen Session is allowed.
  useEffect(() => {
    if (!isMember() || !boundedSessions.missingExactIds.length || boundedSessions.loadState.status === 'loading') return
    const missing = new Set(boundedSessions.missingExactIds)
    for (const row of sessions) {
      missing.delete(row.id)
      for (const alias of row.aliases ?? []) missing.delete(alias)
    }
    const closed = allTabs.filter(tab => (isChatTab(tab) || tab.type === 'brief') && missing.has(tab.sessionId))
    if (!closed.length) return
    if (missing.has(loadStoredLastVisitedSession())) localStorage.removeItem(LAST_VISITED_SESSION_STORAGE_KEY)
    const current = closed.find(tab => tab.id === route.tabId) ?? closed.find(tab => tab.id === focusedActiveTabId)
    for (const tab of closed) if (tab !== current) void closeWorkbenchTab(tab.id, { bulkClose: true, skipReopen: true })
    if (current) {
      void closeWorkbenchTab(current.id, { skipReopen: true })
      const fallback = sidebarSessions[0]
      if (fallback && !currentRouteTabIdRef.current) {
        const tab = makeChatTab(fallback.id, sessionTitle(fallback.id), { preview: true })
        upsertTab(tab, { activate: true })
        navigateToTab(tab.id)
      }
    }
  }, [boundedSessions.missingExactIds, boundedSessions.loadState.status, allTabs, sessions, route.tabId, focusedActiveTabId])

  closeActiveTabRef.current = () => {
    if (focusedActiveTabId) void closeWorkbenchTab(focusedActiveTabId)
  }

  const retainedOwners = useRef(new Set<string>())
  const { confirm: confirmMove, dialog: moveDialog } = useConfirm()
  const moveWorkbenchTabToNewWindow = async (tabId: string) => {
    const targetTab = tabsById[tabId]
    if (!targetTab || targetTab.type === 'brief') return
    if (targetTab.type === 'terminal' && !targetTab.terminalId) return
    // A restored master tab waits for the capability; it moves once master is known to be offered.
    if ((targetTab.type === 'terminal' || targetTab.type === 'vscode' && !targetTab.agentFiles)
      && !targetTab.workSessionId && !nodeTargetAllowed(targetTab.type === 'terminal' ? normalizeNodeId(targetTab.nodeId) : targetTab.nodeId, masterState)) return

    if (retainedOwners.current.has(tabId) && !await confirmMove({
      title: t('management.moveWindow'), confirmLabel: t('workbench.menu.moveToWindow'), tone: 'default',
    })) return

    let url: URL
    if (targetTab.type === 'vscode') {
      url = makeVscodeWebUrl(API_BASE_PATH, window.location.origin, targetTab, { workSessionId: targetTab.workSessionId })
    } else {
      const popupTarget: FoxwarmPopupTarget = targetTab.type === 'chat'
        ? { kind: 'chat', sessionId: targetTab.sessionId, title: targetTab.title }
        : targetTab.type === 'terminal'
          ? { kind: 'terminal', terminalId: targetTab.terminalId!, ...(targetTab.nodeId ? { nodeId: targetTab.nodeId } : {}), title: targetTab.title }
          : targetTab.type === 'search'
            ? { kind: 'search', draft: {
                query: targetTab.searchQuery || '', agentName: targetTab.searchAgentName || '', sessionId: targetTab.searchSessionId || '',
              }, submit: !!targetTab.searchStarted && targetTab.searchSubmittedQuery === targetTab.searchQuery?.trim() }
            : { kind: 'manage', section: targetTab.section || 'overview' }
      url = makeFoxwarmPopupUrl(window.location.href, popupTarget)
    }

    const popup = window.open(url.toString(), '_blank', 'popup')
    if (!popup) {
      window.alert('The browser blocked the new window. Allow pop-ups and try again.')
      return
    }
    try { popup.opener = null } catch {}

    const stateBeforeMove = useWorkbenchStore.getState()
    const paneBeforeMove = findPaneContainingTab(stateBeforeMove.root, tabId)
    const wasFocusedActiveTab = paneBeforeMove?.activeTabId === tabId
      && stateBeforeMove.focusedPaneId === paneBeforeMove.id

    if (targetTab.type === 'vscode') {
      closeCodeFrame(frameKey(targetTab))
    }
    if (currentRouteTabIdRef.current === tabId) {
      closingRouteTabIdsRef.current.add(tabId)
    }
    removeTab(tabId)

    if (route.tabId === tabId || wasFocusedActiveTab) {
      const stateAfterMove = useWorkbenchStore.getState()
      const focusedPaneAfterMove = stateAfterMove.focusedPaneId
        ? findPaneNode(stateAfterMove.root, stateAfterMove.focusedPaneId)
        : null
      const nextTabId = focusedPaneAfterMove?.activeTabId
        || getPaneNodes(stateAfterMove.root)[0]?.activeTabId
        || null
      if (nextTabId) {
        navigateToTab(nextTabId)
      } else {
        pendingRouteTabIdRef.current = null
        currentRouteTabIdRef.current = null
        localStorage.removeItem(LAST_ACTIVE_TAB_STORAGE_KEY)
        setRoute({ view: 'tab', tabId: null })
        setTabHash(null)
      }
    }
  }

  const keepWorkbenchTab = (tabId: string) => {
    if (tabsById[tabId] && isPreviewChatTab(tabsById[tabId])) {
      promotePreviewTab(tabId)
    }
  }

  const promotePreviewTab = (tabId: string): string | null => {
    const targetTab = tabsById[tabId]
    if (!targetTab) return null
    if (isPreviewChatTab(targetTab)) {
      updateTab(tabId, (current) => isPreviewChatTab(current) ? { ...current, preview: false } : current)
    }
    return tabId
  }

  const closePaneTabsByPredicate = async (paneId: string, predicate: (tab: WorkbenchTab) => boolean) => {
    const pane = findPaneNode(root, paneId)
    if (!pane) return

    const tabsToClose = pane.tabIds
      .map((tabId) => tabsById[tabId])
      .filter((tab): tab is WorkbenchTab => !!tab)
      .filter(predicate)

    if (!confirmDiscardModels(tabsToClose.map(tab => tab.id))) return
    const closableTabs = tabsToClose.filter((tab) => tab.id !== MANAGEMENT_TAB_ID || !setupOobe)
    if (closableTabs.length) {
      recordClosedTabs(
        pane.id,
        closableTabs.map((tab) => ({ tab, index: pane.tabIds.indexOf(tab.id) })),
        pane.activeTabId || closableTabs[0].id,
      )
    }
    tabsToClose.forEach((tab) => {
      if (tab.id !== MANAGEMENT_TAB_ID || !setupOobe) {
        closingRouteTabIdsRef.current.add(tab.id)
      }
    })

    try {
      for (const tab of closableTabs) {
        await closeWorkbenchTab(tab.id, { bulkClose: true, skipReopen: true })
      }
    } finally {
      const stateAfterClose = useWorkbenchStore.getState()
      const focusedPaneAfterClose = stateAfterClose.focusedPaneId
        ? findPaneNode(stateAfterClose.root, stateAfterClose.focusedPaneId)
        : null
      const nextTabId = focusedPaneAfterClose?.activeTabId
        || getPaneNodes(stateAfterClose.root)[0]?.activeTabId
        || null

      if (!nextTabId) {
        pendingRouteTabIdRef.current = null
        currentRouteTabIdRef.current = null
        localStorage.removeItem(LAST_ACTIVE_TAB_STORAGE_KEY)
        setRoute({ view: 'tab', tabId: null })
        setTabHash(null)
      } else {
        navigateToTab(nextTabId)
      }
    }
  }

  // Restores the latest close operation as one batch in its pane, or in the current pane when that
  // pane is gone, and shows the tab it brings back.
  const reopenClosedTabs = () => {
    const reopened = reopenLastClosedTabs()
    if (reopened?.tabId) navigateToTab(reopened.tabId)
  }

  const handleTerminalReady = (draftTabId: string, terminal: { id: string; cwd: string; nodeId?: string }) => {
    updateTab(draftTabId, (current) => current.type === 'terminal'
      ? {
          ...current,
          createMode: undefined,
          terminalId: terminal.id,
          nodeId: terminal.nodeId || current.nodeId,
          cwd: terminal.cwd,
          title: formatTerminalTabTitle(terminal.cwd, terminal.nodeId || current.nodeId),
        }
      : current)
    // The tab keeps its ID, and opening it already focused it. Readiness (also a restored tab's
    // reconnect after a reload) leaves the focused tab and the address alone.
    void fetchActiveTerminals()
  }

  const startSidebarResize = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidth

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const nextWidth = Math.min(420, Math.max(180, startWidth + (moveEvent.clientX - startX)))
      setSidebarWidth(nextWidth)
    }

    const handleMouseUp = () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
  }

  // A shell that exits normally (`exit`, Ctrl+D) closes its tab; any other ending stays
  // visible in the tab with its exit code.
  const handleTerminalClosed = (terminalId: string, exitCode: number | null) => {
    if (exitCode === 0) closeTerminalTabsFor(terminalId)
    void fetchActiveTerminals()
  }

  const openPersistentChatTab = (sessionId: string, options?: { paneId?: string; beforeTabId?: string | null; edge?: 'left' | 'right' | 'bottom' }) => {
    const title = sessionTitle(sessionId)
    const existingTab = findPreferredChatTab(sessionId)

    let targetTabId: string | null = null

    if (existingTab) {
      if (existingTab.title !== title) {
        updateTab(existingTab.id, (current) => isChatTab(current) ? { ...current, title } : current)
      }
      targetTabId = existingTab.id
    } else {
      const previewTab = allTabs.find((tab) => isPreviewChatTab(tab) && tab.sessionId === sessionId)
      if (previewTab) {
        targetTabId = promotePreviewTab(previewTab.id)
      }

      if (!targetTabId) {
        const tab = makeChatTab(sessionId, title)
        upsertTab(tab, { activate: false })
        targetTabId = tab.id
      }
    }

    if (!targetTabId) return null

    if (options?.edge && options.paneId) {
      dockTabToPaneEdge(targetTabId, options.paneId, options.edge)
    } else if (options?.paneId) {
      moveTabToPane(targetTabId, options.paneId, { beforeTabId: options.beforeTabId || null, activate: true })
    }

    navigateToTab(targetTabId)
    return targetTabId
  }

  const handleCreateAgent = async (request: AgentCreationRequest) => {
    const sessionId = await createAgentAndRefresh(request, () => [fetchSessions(), fetchAgents()])
    if (!request.editRules) openChatTab(sessionId)
  }

  const handleCreateSession = async (agentId: string, sessionId?: string, runtime: SessionRuntimeSelection = 'foxwarm', parentSessionId?: string, cwd?: string) => {
    const res = await fetch(`${API_BASE_PATH}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(isMember() ? { agentId, parentSessionId } : buildSessionCreationBody(agentId, sessionId || '', runtime, parentSessionId, cwd)),
    })
    const data = await res.json().catch(() => ({}))
    // The Agent was frozen for a transfer after this page read it: New session then shows the freeze.
    if (res.status === 409 && data.code === 'agent_frozen') { notifyAgentsChanged(); throw new Error(t('agentCreation.frozen')) }
    if (!res.ok || !data.sessionId) throw new Error(data.error || t('agentCreation.error.createSession'))
    await fetchSessions()
    openChatTab(data.sessionId)
  }

  const handleQuickCreateSession = () => {
    void handleCreateSession(workAgents()[0] ?? 'main').catch((error) => {
      console.error('Failed to create session:', error)
      window.alert(t('workbench.createSessionFailed', { reason: error instanceof Error ? error.message : String(error) }))
    })
  }

  const handleMoveSession = async (sessionId: string, move: SessionMoveRequest, onMoved?: () => void) => {
    if (isMember()) return
    try {
      const token = getStoredAuthToken()
      const res = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/move`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(move),
      })
      if (!res.ok) {
        throw new Error(formatSessionMoveError(await readApiErrorDetails(res)))
      }
      onMoved?.()
      await fetchSessions()
    } catch (error) {
      console.error('Failed to move session:', error)
      window.alert(error instanceof Error ? error.message : String(error))
      await fetchSessions()
    }
  }

  // On a phone, Back leads to the list, and from a page opened by a notification to where that was tapped.
  const handlePhoneBack = () => {
    if (window.history.state?.[RETURN_STATE]) window.history.back()
    else handleBackToList()
  }

  const handleBackToList = () => {
    setAppHash('')
    setShowSessionList(true)
    setRoute(getHashState())
  }

  const [agentRequest, setAgentRequest] = useState<{ agent: string; tab: AgentTab; nonce: number } | null>(null)
  const openAgent = (agent: string, tab: AgentTab = 'overview') => {
    setAgentRequest(current => ({ agent, tab, nonce: (current?.nonce || 0) + 1 }))
    openManagementSection('agents')
  }
  const [automationRequest, setAutomationRequest] = useState<(Pick<AutomationTrigger, 'kind' | 'id'> & { nonce: number }) | null>(null)
  const openAutomationRef = useRef<(source: Pick<AutomationTrigger, 'kind' | 'id'>) => void>(() => {})
  openAutomationRef.current = ({ kind, id }) => {
    setAutomationRequest(current => ({ kind, id, nonce: (current?.nonce || 0) + 1 }))
    openManagementSection(kind === 'webhook' ? 'webhooks' : 'timers')
  }
  const openAutomation = useCallback((source: Pick<AutomationTrigger, 'kind' | 'id'>) => openAutomationRef.current(source), [])
  const openAgentSettings = (agent: string) => openAgent(agent, 'settings')

  const openBrief = (sessionId: string, paneId?: string) => {
    const id = `brief:${sessionId}`
    upsertTab({ id, type: 'brief', sessionId, title: t('sessionPanel.brief.tabTitle', { name: sessionTitle(sessionId) }) }, { paneId, activate: true })
    navigateToTab(id)
  }

  const openPanelFile: OpenCodeFileHandler = (_filePath, lines, target) => {
    if (target?.nodeId === AGENT_FILES_WORKSPACE) {
      const path = target.resolvedPath
      openCodeFile({ kind: 'openFile', agentFiles: true, path, ...lines }, { agentFiles: true, path: path.slice(0, path.lastIndexOf('/')) || '/' })
      return
    }
    const request = target && resolveToolCodeFileTarget(target.resolvedPath, target.nodeId, undefined, lines)
    if (request) openCodeFile(request, resolveSessionCodeTarget(request.nodeId, request.path.substring(0, request.path.lastIndexOf('/')) || '/'))
  }

  const openChatTabRef = useRef(openChatTab)
  openChatTabRef.current = openChatTab
  const docNotesHost = useMemo<DocNotesHost>(() => ({ target: null, openSession: id => { void openChatTabRef.current(id) } }), [])

  const openAppearance = () => openManagementSection('appearance')
  const openModelSettings = (modelKey?: string) => {
    if (modelKey) {
      setRefusedKeyRequest(current => ({ section: 'models', focus: { modelKey }, nonce: (current?.nonce ?? 0) + 1 }))
      return
    }
    setFocusModelsRequest(current => current + 1)
    openManagementSection('models')
  }

  useEffect(() => {
    if (!route.tabId || tabsById[route.tabId]) {
      return
    }

    if (closingRouteTabIdsRef.current.has(route.tabId)) {
      return
    }

    if (route.tabId === MANAGEMENT_TAB_ID) {
      const section = route.section || availableCenterSection(detachedSections)
      if (section) upsertTab(managementTab(section))
      else navigateToTab(detachedTabId('overview'))
      return
    }

    if (route.tabId === SEARCH_TAB_ID || route.tabId.startsWith(SEARCH_TAB_PREFIX) || route.tabId.startsWith(HISTORY_TAB_PREFIX)) {
      upsertTab({ id: route.tabId, type: 'search', title: t('historySearch.title') }, { activate: true })
      return
    }

    if (route.tabId.startsWith('brief:')) return openBrief(route.tabId.slice('brief:'.length))

    if (!route.tabId.startsWith('chat:')) {
      return
    }

    const sessionId = route.tabId.slice('chat:'.length)
    if (!sessionId) {
      return
    }

    openChatTab(sessionId)
  }, [route, tabsById, allTabs, sessions])

  useEffect(() => {
    const helper = {
      sendMessage: (message: string) => {
        const activeTab = focusedActiveTab
        const sessionId = activeTab?.type === 'chat' ? activeTab.sessionId : loadStoredLastVisitedSession()
        if (!sessionId) return
        void fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/message`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: message }),
        })
      },
      switchToSession: (sessionId: string) => {
        openChatTab(sessionId)
      },
    }

    ;(window as any).foxwarmTest = helper
  }, [focusedActiveTab, sessions])

  const openSearchTabRef = useRef(openSearchTab)
  openSearchTabRef.current = openSearchTab
  const openHistoryReference = useCallback((sessionId: string, reference: string) => openSearchTabRef.current(`sessionId=${sessionId} ${reference}`, { submit: true, reuse: true }), [])

  const renderTabContent = (tab: WorkbenchTab, onBack?: () => void, visible = true) => {
    const sourcePaneId = findPaneContainingTab(root, tab.id)?.id
    const briefActions = { onOpenMessage: openSessionAtMessage, onOpenTask: openTask, onOpenCodeFile: isMember() ? undefined : openPanelFile, onOpenCodeCommit: isMember() ? undefined : openCodeCommit }
    if (tab.type === 'brief') {
      const record = sessions.find(row => row.id === tab.sessionId || row.aliases?.includes(tab.sessionId))
      const id = record?.id || tab.sessionId
      return visible && <BriefReader key={id} id={id} title={sessionTitle(id)} stamp={record?.brief} agent={record?.agent} currentNode={record?.currentNode} cwd={record?.cwd} onSent={() => { void openChatTab(id) }} {...briefActions} />
    }

    if (tab.type === 'chat') {
      const sessionRecord = sessions.find((session) => session.id === tab.sessionId || session.aliases?.includes(tab.sessionId))
      return (
        <WorkbenchChat
          key={`chat:${tab.sessionId}`}
          sessionNames={communicationNames}
          nodeTargets={nodeLookup}
          webUiIdentityMode={!canWork(sessionRecord?.agent)}
          sessionId={tab.sessionId}
          searchShortcutActive={tab.id === focusedActiveTabId && (!isMobile || !showSessionList)}
          canonicalSessionId={sessionRecord?.id || tab.sessionId}
          sessionDisplayName={sessionRecord?.displayName}
          sessionAliases={sessionRecord?.aliases?.join('\n')}
          onBack={onBack}
          waitingSessions={isMobile ? waitingSessions : undefined}
          onOpenTerminal={isMobile && nodeTargets.some(node => node.id === sessionTargetNode(sessionRecord?.currentNode) && getNodeTargetAvailability(node, 'vscode-pty').available) ? () => openTerminalTab({ nodeId: sessionTargetNode(sessionRecord?.currentNode) ?? undefined, path: sessionRecord?.cwd || '/', sourcePaneId }) : undefined}
          onOpenCode={!isMember() && (masterOffered || sessionRecord?.currentNode && sessionRecord.currentNode !== 'master') ? () => openCode(resolveSessionCodeTarget(sessionRecord?.currentNode, sessionRecord?.cwd)) : undefined}
          onOpenCodeFile={isMember() ? undefined : (filePath, lines, target) => {
            const request = target
              ? resolveToolCodeFileTarget(target.resolvedPath, target.nodeId, undefined, lines)
              : resolveToolCodeFileTarget(filePath, sessionRecord?.currentNode, undefined, lines)
            if (!request || !nodeTargetAllowed(request.nodeId, masterState)) {
              window.alert('This path cannot be opened in Code yet.')
              return
            }
            const workspaceTarget = target
              ? resolveSessionCodeTarget(request.nodeId, request.path.substring(0, request.path.lastIndexOf('/')) || '/')
              : resolveSessionCodeTarget(sessionRecord?.currentNode, sessionRecord?.cwd)
            openCodeFile(request, workspaceTarget)
          }}
          onOpenCodeCommit={isMember() ? undefined : openCodeCommit}
          onOpenModelSettings={isMember() ? undefined : openModelSettings}
          onOpenConnections={isMember() ? undefined : () => openManagementSection('connections')}
          onOpenSession={openChatTab}
          onOpenHistoryReference={openHistoryReference}
          briefActions={canWork(sessionRecord?.agent) ? { ...briefActions, openPane: () => openBrief(sessionRecord?.id || tab.sessionId, sourcePaneId) } : undefined}
          runningChildren={boundedSessions.descendantRunning.get(sessionRecord?.id || tab.sessionId)}
          sessionPanel={isMember() ? undefined : {
            onOpenSession: isMobile ? id => openReturning(() => openChatTab(id)) : openChatTab,
            resolveSession: id => { const session = sessions.find(entry => entry.id === id || entry.aliases?.includes(id)); return session && { id: session.id, displayName: session.displayName } },
          }}
          resolveSessionName={id => { const parent = sessions.find(session => session.id === id || session.aliases?.includes(id)); return parent ? sessionDisplayTitle(parent) : undefined }}
          nodeLaunch={isMember() ? {
            resolveNode: () => undefined,
            onOpenCode: (nodeId, path) => openCode(resolveSessionCodeTarget(nodeId, path), false, tab.sessionId),
            onOpenTerminal: (nodeId, path) => placeTerminalTab(makeTerminalDraftTab(nodeId, path || '/', tab.sessionId), sourcePaneId || null),
          } : {
            resolveNode: id => nodeTargets.find(node => node.id === id) ?? missingNodeTarget(id, !nodeTargetsLoaded),
            onRefresh: () => { void refreshNodeDirectory() },
            onOpenCode: (nodeId, path) => openCode(resolveSessionCodeTarget(nodeId, path)),
            onOpenTerminal: (nodeId, path) => openTerminalTab({ nodeId, path: path || '/', sourcePaneId }),
          }}
          sendKeyMode={sendKeyMode}
          timelineView={timelineView}
          showUsageBadge={showUsageBadge}
          showInterAgentMessages={showInterAgentMessages}
          onShowInterAgentMessagesChange={setShowInterAgentMessages}
          showCommentary={showCommentary}
          onShowCommentaryChange={setShowCommentary}
          fullWidth={fullWidth}
          onFullWidthChange={setFullWidth}
          showUserMessageMetadata={showUserMessageMetadata}
          onSendKeyModeChange={setSendKeyMode}
          onTimelineViewChange={setTimelineView}
          onShowUsageBadgeChange={setShowUsageBadge}
          onShowUserMessageMetadataChange={setShowUserMessageMetadata}
        />
      )
    }

    if (tab.type === 'search') return <SearchView
      visible={visible} mobileHome={tab.id.startsWith('mobile:')} tabId={tab.id} isMobile={isMobile} timelineView={timelineView}
      showUsageBadge={showUsageBadge} showUserMessageMetadata={showUserMessageMetadata}
      agents={agents} onBack={onBack} onOpenSession={openSearchedSession} onOpenMessage={(id, seq, reference) => openSessionAtMessage(id, seq, reference, true, beginComposerFocus())} onOpenTask={openTask}
      initialDraft={{ query: tab.searchQuery || '', agentName: tab.searchAgentName || '', sessionId: tab.searchSessionId || '' }}
      submitNonce={historySubmit?.tabId === tab.id ? historySubmit.nonce : undefined}
      onDraftChange={(draft) => updateTab(tab.id, current => current.type === 'search' ? {
        ...current, searchQuery: draft.query, searchAgentName: draft.agentName, searchSessionId: draft.sessionId,
      } : current)}
      onSearchStarted={(draft) => updateTab(tab.id, current => current.type === 'search' ? {
        ...current,
        searchStarted: true,
        searchSubmittedQuery: draft.query,
      } : current)}
      onTitleChange={(title) => updateTab(tab.id, current => current.type === 'search' ? {
        ...current,
        searchTitle: title,
        title: title || t('historySearch.title'),
      } : current)}
    />

    if (tab.type === 'agents' || tab.type === 'manage') {
      return <ManagementCenter hostId={tab.id} variant={isMobile ? 'phone' : tab.type === 'agents' ? 'center' : 'detached'}
        section={tab.section || 'overview'} onSelect={openManagementSection} badges={badges} availability={availability}
        elsewhere={detachedSections} onOpenBeside={openBeside} onMoveBack={moveBack}
        onBack={() => { setHomeTab('manage'); setPhoneSection(null); handleBackToList() }} />
    }

    if (tab.type === 'vscode') {
      return <VscodeWebFrameHost frame={codeFrames.get(frameKey(tab))!} nodeId={tab.nodeId} title={codeTitle(tab)} />
    }

    // A restored tab for master connects only once master is known to be offered; otherwise it is closed.
    if (!tab.workSessionId && !nodeTargetAllowed(normalizeNodeId(tab.nodeId), masterState)) return <LazyViewFallback label={t('terminal.loading')} />

    return (
      <Suspense fallback={<LazyViewFallback label={t('terminal.loading')} />}>
        <TerminalView
          key={tab.id}
          initialCwd={tab.cwd}
          initialNodeId={normalizeNodeId(tab.nodeId)}
          initialTerminalId={tab.terminalId}
          workSessionId={tab.workSessionId}
          createMode={tab.createMode || 'reuse'}
          onBack={onBack}
          onSessionsChanged={() => { void fetchActiveTerminals() }}
          onTerminalReady={(terminal) => handleTerminalReady(tab.id, terminal)}
          onTerminalClosed={handleTerminalClosed}
          onTerminalKilled={(terminalId) => { closeTerminalTabsFor(terminalId); void fetchActiveTerminals() }}
        />
      </Suspense>
    )
  }

  const getPaneProps = (paneId: string, collapseDirection: 'row' | 'column' = 'column'): WorkbenchPaneProps | null => {
    const pane = findPaneNode(root, paneId)
    if (!pane) {
      return null
    }

    const paneTabs = pane.tabIds
      .map((tabId) => tabsById[tabId])
      .filter((tab): tab is WorkbenchTab => !!tab)
    const activeTab = pane.activeTabId ? (tabsById[pane.activeTabId] || null) : null

    const handleFocus = (targetPaneId: string) => {
      focusPane(targetPaneId)
      const active = findPaneNode(useWorkbenchStore.getState().root, targetPaneId)?.activeTabId
      if (active) {
        navigateToTab(active, { reveal: false })
      }
    }

    const handleSplit = (edge: 'right' | 'bottom') => {
      if (!pane.activeTabId) return
      const createdPaneId = splitPaneWithTab(paneId, pane.activeTabId, edge)
      if (createdPaneId) {
        navigateToTab(pane.activeTabId)
      }
    }

    const getMergeTargets = () => {
      const state = useWorkbenchStore.getState()
      return findAdjacentPanes(state.root, paneId, measurePaneRects()).map(({ paneId: targetPaneId, edge }) => {
        const shownTabId = findPaneNode(state.root, targetPaneId)?.activeTabId
        return { paneId: targetPaneId, edge, title: (shownTabId && state.tabsById[shownTabId]?.title) || '' }
      })
    }

    // Merging only rearranges tabs: no tab or resource closes, and the destination shows the tab
    // the merged pane showed. A target that no longer touches this pane, because the layout changed
    // while the menu was open, is left alone.
    const handleMergePane = (targetPaneId: string) => {
      if (!getMergeTargets().some(target => target.paneId === targetPaneId)) return
      mergePaneInto(paneId, targetPaneId)
      const nextActive = findPaneNode(useWorkbenchStore.getState().root, targetPaneId)?.activeTabId
      if (nextActive) navigateToTab(nextActive)
    }

    return {
      paneId,
      collapseDirection,
      tabs: paneTabs,
      activeTabId: pane.activeTabId,
      revealRequest: tabRevealRequest,
      collapsed: !isMobile && pane.collapsed,
      focused: focusedPaneId === paneId,
      emphasizeFocus: paneIds.length > 1,
      dragEnabled: !isMobile,
      hideTabStrip: isMobile,
      multiPane: paneIds.length > 1,
      onFocusPane: handleFocus,
      onSetCollapsed: (targetPaneId, collapsed) => {
        setPaneCollapsed(targetPaneId, collapsed)
        if (collapsed && paneTabs.every(tab => tab.type === 'terminal')) {
          const returnPane = paneNodes.find(candidate => candidate.id !== targetPaneId && !candidate.collapsed)
          if (returnPane?.activeTabId) navigateToTab(returnPane.activeTabId)
          else if (returnPane) focusPane(returnPane.id)
        }
      },
      onSelectTab: navigateToTab,
      onCloseTab: (tabId) => { void closeWorkbenchTab(tabId) },
      onKeepTab: keepWorkbenchTab,
      onMoveTabToNewWindow: moveWorkbenchTabToNewWindow,
      canMoveTabToNewWindow: (tabId) => {
        const tab = tabsById[tabId]
        return !!tab && tab.type !== 'brief' && (isMember() ? tab.type === 'vscode' : tab.type !== 'terminal' || !!tab.terminalId)
      },
      onCloseOtherTabs: (tabId) => { void closePaneTabsByPredicate(paneId, (tab) => tab.id !== tabId) },
      onCloseAllTabs: () => { void closePaneTabsByPredicate(paneId, () => true) },
      canReopenClosedTabs,
      onReopenClosedTabs: reopenClosedTabs,
      onSplitRight: () => handleSplit('right'),
      onSplitDown: () => handleSplit('bottom'),
      getMergeTargets,
      onMergePane: handleMergePane,
      contentSlot: activeTab
        ? <WorkbenchContentSlot paneId={paneId} tabType={activeTab.type} />
        : (
          <div className="flex h-full items-center justify-center bg-fw-surface-sunken text-center text-sm text-fw-text-muted dark:bg-fw-canvas-edge">
            <div className="max-w-sm space-y-3 px-6">
              <div className="text-base font-medium text-fw-text-strong">{t('workbench.empty.title')}</div>
              <div>{t('workbench.empty.body')}</div>
              {(!isMember() || agents.length > 0) && (
                <button type="button" data-empty-pane-new-session onClick={handleQuickCreateSession}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-fw-accent px-3 py-1.5 text-sm font-medium text-fw-accent-text hover:bg-fw-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring">
                  <Plus className="h-4 w-4" aria-hidden="true" /> {t('workbench.empty.newSession')}
                </button>
              )}
            </div>
          </div>
        ),
    }
  }

  const renderPane = (paneId: string, collapseDirection: 'row' | 'column' = 'column') => {
    const props = getPaneProps(paneId, collapseDirection)
    return props ? <WorkbenchPane {...props} /> : null
  }

  // One owner for the drag cursor, text selection and frames that ignore the pointer: the attribute
  // follows draggingItem, which drag end, cancel (Escape) and drops outside all clear. See
  // [data-fw-dragging] in index.css.
  const dragging = draggingItem !== null
  useLayoutEffect(() => {
    if (!dragging) return
    document.documentElement.setAttribute('data-fw-dragging', '')
    return () => document.documentElement.removeAttribute('data-fw-dragging')
  }, [dragging])

  const draggingTab = draggingItem?.type === 'tab' && draggingItem.id ? (tabsById[draggingItem.id] || null) : null
  const paneOverlayTab = draggingItem?.type === 'pane' && draggingItem.tabId ? (tabsById[draggingItem.tabId] || null) : null

  const sessionListAutoScroll = useSessionListAutoScroll(dragging)

  // dnd-kit scrolls the source back into view before either animation, which would move the list.
  const endDrag = (active: DragEndEvent['active'], performed: boolean) => {
    const data = active.data.current as { type?: string; sessionId?: string } | undefined
    const hidden = data?.type === 'session' && !isSessionRowInView(data.sessionId ?? '')
    setDropAnimation(hidden ? null : performed ? fulfilledDropAnimation : undefined)
  }

  const handleDragStart = (event: DragStartEvent) => {
    const activeId = String(event.active.id)
    const activeData = event.active.data.current as { type?: string; title?: string; sessionId?: string; paneId?: string; preview?: ReactNode } | undefined
    if (activeData?.type === 'pane' && activeData.paneId) {
      const pane = findPaneNode(root, activeData.paneId)
      const shownTabId = pane?.activeTabId && tabsById[pane.activeTabId] ? pane.activeTabId : pane?.tabIds.find((id) => tabsById[id])
      setDraggingItem({
        type: 'pane',
        id: activeData.paneId,
        title: pane?.tabIds.map((id) => tabsById[id]?.title).filter(Boolean).join(', ') || 'Empty pane',
        tabId: shownTabId,
        active: !!shownTabId && shownTabId === pane?.activeTabId,
        more: shownTabId && pane ? pane.tabIds.filter((id) => id !== shownTabId && tabsById[id]).length : 0,
      })
      return
    }
    if (activeData?.type === 'session') {
      setDraggingItem({ type: 'session', id: activeData.sessionId || activeId, title: activeData.title || activeData.sessionId || activeId, preview: activeData.preview })
      return
    }
    const tab = tabsById[activeId]
    setDraggingItem({ type: 'tab', id: activeId, title: tab?.title || activeId, active: !!activeData?.paneId && findPaneNode(root, activeData.paneId)?.activeTabId === activeId })
  }

  const handleDragEnd = (event: DragEndEvent) => {
    const activeId = String(event.active.id)
    const overId = event.over?.id ? String(event.over.id) : null
    const activeData = event.active.data.current as { type?: string; paneId?: string; sessionId?: string; sessionPinned?: boolean } | undefined
    const overData = event.over?.data.current as {
      type?: string
      paneId?: string
      edge?: 'left' | 'right' | 'top' | 'bottom'
      sessionId?: string
      parentSessionId?: string | null
      prepareOpen?: () => () => void
    } | undefined

    let performed = false

    setDraggingItem(null)

    const click = slippedClick()
    if (click) {
      setDropAnimation(null)
      click()
      return
    }

    if (overId && activeData) {
      if (activeData.type === 'pane') {
        if (activeData.paneId && overData?.type === 'pane-edge' && overData.paneId && overData.edge) {
          const state = useWorkbenchStore.getState()
          if (activeData.paneId !== overData.paneId && findPaneNode(state.root, activeData.paneId) && findPaneNode(state.root, overData.paneId)) {
            movePaneToEdge(activeData.paneId, overData.paneId, overData.edge)
            performed = true
          }
        }
      } else if (activeData.type === 'session') {
        const draggedSessionId = activeData.sessionId || activeId
        if (overData?.type === 'sidebar-session-child' && overData.sessionId) {
          if (!activeData.sessionPinned && overData.sessionId !== draggedSessionId) {
            void handleMoveSession(draggedSessionId, { parentSessionId: overData.sessionId }, overData.prepareOpen?.())
            performed = true
          }
        } else if (overData?.type === 'tab' && overData.paneId) {
          performed = !!openPersistentChatTab(draggedSessionId, { paneId: overData.paneId, beforeTabId: overId })
        } else if (overData?.type === 'tab-row' && overData.paneId) {
          performed = !!openPersistentChatTab(draggedSessionId, { paneId: overData.paneId })
        } else if (overData?.type === 'pane-center' && overData.paneId) {
          performed = !!openPersistentChatTab(draggedSessionId, { paneId: overData.paneId })
        } else if (overData?.type === 'pane-edge' && overData.paneId && overData.edge && overData.edge !== 'top') {
          performed = !!openPersistentChatTab(draggedSessionId, { paneId: overData.paneId, edge: overData.edge })
        }
      } else if (activeData.type === 'tab') {
        const state = useWorkbenchStore.getState()
        const sourcePane = findPaneContainingTab(state.root, activeId)
        if (sourcePane && state.tabsById[activeId]) {
          const applyTabDrop = (targetPaneId: string, beforeTabId?: string) => {
            const tabId = promotePreviewTab(activeId)
            if (!tabId) return false
            moveTabToPane(tabId, targetPaneId, { beforeTabId, activate: true })
            navigateToTab(tabId)
            return true
          }

          if (overData?.type === 'tab' && overData.paneId) {
            const targetPane = findPaneNode(state.root, overData.paneId)
            if (targetPane && targetPane.tabIds.includes(overId)) {
              if (sourcePane.id === targetPane.id) {
                const from = targetPane.tabIds.indexOf(activeId)
                const to = targetPane.tabIds.indexOf(overId)
                if (from >= 0 && from !== to) {
                  const tabId = promotePreviewTab(activeId)
                  if (tabId) {
                    reorderTabs(targetPane.id, tabId, overId)
                    performed = true
                  }
                }
              } else {
                performed = applyTabDrop(targetPane.id, overId)
              }
            }
          } else if (overData?.type === 'pane-center' && overData.paneId) {
            if (sourcePane.id !== overData.paneId && findPaneNode(state.root, overData.paneId)) performed = applyTabDrop(overData.paneId)
          } else if (overData?.type === 'tab-row' && overData.paneId) {
            if (sourcePane.id !== overData.paneId && findPaneNode(state.root, overData.paneId)) performed = applyTabDrop(overData.paneId)
          } else if (overData?.type === 'pane-edge' && overData.paneId && overData.edge) {
            if (overData.edge !== 'top' && findPaneNode(state.root, overData.paneId)) {
              const tabId = promotePreviewTab(activeId)
              if (tabId) {
                dockTabToPaneEdge(tabId, overData.paneId, overData.edge)
                navigateToTab(tabId)
                performed = true
              }
            }
          }
        }
      }
    }

    endDrag(event.active, performed)
  }

  const handleDragCancel = (event: DragCancelEvent) => {
    setDraggingItem(null)
    endDrag(event.active, false)
  }

  const getPaneCollapseDirection = (node: WorkbenchLayoutNode, paneId: string, parentDirection: 'row' | 'column' = 'column'): 'row' | 'column' => {
    if (node.kind === 'pane') return node.id === paneId ? parentDirection : 'column'
    for (const child of node.children) {
      if (child.kind === 'pane' && child.id === paneId) return node.direction
      if (child.kind === 'split') {
        const found = getPaneCollapseDirection(child, paneId, node.direction)
        if (findPaneNode(child, paneId)) return found
      }
    }
    return 'column'
  }

  const mobilePaneId = focusedPaneId || paneIds[0]
  // State that places the content slots; the content hosts reposition when it changes.
  const workbenchContentLayout = useMemo(() => [root, isMobile, showSessionList, mobilePaneId, sidebarWidth, sidebarCollapsed, setupOobe],
    [root, isMobile, showSessionList, mobilePaneId, sidebarWidth, sidebarCollapsed, setupOobe])
  const renderStableContent = () => <WorkbenchContentLayer>{allTabs.map(tab => {
    const pane = findPaneContainingTab(root, tab.id)
    if (!pane) return null
    const visible = (isMobile || !pane.collapsed) && pane.activeTabId === tab.id
      && (!isMobile || (!showSessionList && pane.id === mobilePaneId))
    // History already retains hidden views; Code starts lazily then keeps its frame.
    // Ordinary tabs retain their existing semantic hide/unmount policy.
    if (!visible && tab.type !== 'search' && !(tab.type === 'vscode' && codeFrames.get(frameKey(tab))?.started)) return null
    if (tab.type === 'vscode' && !codeFrames.get(frameKey(tab))?.started) return null
    const props = getPaneProps(pane.id, getPaneCollapseDirection(root, pane.id))!
    return <WorkbenchContentHost key={tab.id} {...props} tab={tab} visible={visible}
      navigationPending={pendingChatNavigation?.paneId === pane.id ? pendingChatNavigation : null}
      renderContent={() => renderTabContent(tab, isMobile ? handlePhoneBack : undefined, visible)} />
  })}</WorkbenchContentLayer>

  const renderWorkbenchSurface = (content: ReactNode) => (
    <DndContext
      sensors={dragSensors}
      accessibility={dragAccessibility}
      autoScroll={sessionListAutoScroll}
      collisionDetection={(args) => {
        const hits = pointerWithin(args)
        // A tab scrolled out of its strip still has its box there, over the next pane's strip, and
        // so has a Session row scrolled out of the list or lying under something that floats over it.
        const pointedRow = sessionRowAt(args.pointerCoordinates)
        const collisions = hits.filter(hit => {
          const data = args.droppableContainers.find(container => container.id === hit.id)?.data.current
          if (data?.type === 'sidebar-session-child') return data.sessionId === pointedRow
          return data?.type !== 'tab' || hits.some(other => other.id === `tab-row:${data.paneId}`)
        })
        if (args.active.data.current?.type === 'pane') {
          return collisions.filter((collision) => {
            const data = args.droppableContainers.find((container) => container.id === collision.id)?.data.current
            return data?.type === 'pane-edge' && data.paneId !== args.active.data.current?.paneId
          })
        }
        const priorityByType: Record<string, number> = {
          'sidebar-session-child': 1,
          tab: 0,
          'tab-row': 1,
          'pane-edge': 2,
          'pane-center': 3,
        }

        return [...collisions].sort((a, b) => {
          const aType = args.droppableContainers.find((container) => container.id === a.id)?.data.current?.type as string | undefined
          const bType = args.droppableContainers.find((container) => container.id === b.id)?.data.current?.type as string | undefined
          return (priorityByType[aType || ''] ?? 99) - (priorityByType[bType || ''] ?? 99)
        })
      }}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <DocNotesContext.Provider value={docNotesHost}>
      <WorkbenchContentProvider layout={workbenchContentLayout}>
        <SessionMessageNamesContext.Provider value={communicationNames}>
          <TaskLinkContext.Provider value={openTask}>
          <SessionMessageLinkContext.Provider value={openCopiedMessage}>
          <AutomationLinkContext.Provider value={isMember() ? null : openAutomation}>
            {moveDialog}
            {pushNotice}
            <ManagementRuntimeProvider retainedOwners={retainedOwners} tabsById={tabsById} navigate={openManagementSection} taskFocus={taskFocus} proposalFocus={proposalFocus}
              taskActions={{ sendKeyMode, waitingSessions, onOpenCodeFile: isMember() ? undefined : openPanelFile, onOpenCodeCommit: isMember() ? undefined : openCodeCommit }}
              system={{
                currentSession: currentContextSessionId, onSelectSession: openChatTab,
                onCreateAgent: handleCreateAgent, onCreateSession: handleCreateSession,
                onAgentsChanged: () => { void Promise.all([fetchAgents(), fetchSessions()]) },
                agentRequest, automationRequest, sessionsRequest: sessionsFilterRequest, usageRequest, onOpenUsage: openSystemUsage, timelineScope, setTimelineScope, activityRequest, setActivityRequest,
                nodeLaunch, nodePendingApprovals: isMobile ? undefined : nodePendingApprovals,
                onOpenAgentMemory: (workspace, filePath) => {
                  if (filePath) openCodeFile({ ...workspace, kind: 'openFile', path: filePath }, workspace)
                  else openCode(workspace)
                },
              }}
              setup={{
                onAvailability: setAvailability, onMcpFailures: setMcpFailures, onSetupChanged: () => { void fetchSetupStatus() }, onModelsSaved: handleModelsSaved,
                focusModelsRequest, onFocusModelsRequestHandled: handleFocusModelsRequestHandled,
                webUiSettings: webUiSettingsLoaded ? webUiSettings : undefined,
                onBrandingSaved: setWebUiSettings,
              }}>
              <NavigationRequests request={refusedKeyRequest} navigate={openManagementSection} />
              <WorkbenchPageCatalog availability={availability} search={!isMobile} navigate={openManagementSection}
                code={searchCodeTarget ? `${searchCodeTarget.nodeId} · ${searchCodeTarget.path}` : null}
                onOpenSearch={() => openSearchTab()} onOpenCode={() => { if (searchCodeTarget) openCode(searchCodeTarget) }}>
                {content}
                {renderStableContent()}
                {searchPalette && !isMobile && <GlobalSearchPalette
                  initialQuery={searchPalette.initialQuery}
                  currentSession={focusedChatSessionId ? { id: focusedChatSessionId, name: sessionTitle(focusedChatSessionId) } : null}
                  agents={agents}
                  onClose={() => closeGlobalSearch(true)}
                  onOpenSession={id => { closeGlobalSearch(false); openSearchedSession(id) }}
                  onOpenMessage={(id, seq, reference) => { closeGlobalSearch(false); openSessionAtMessage(id, seq, reference, false, beginComposerFocus()) }}
                  onOpenTask={id => { closeGlobalSearch(false); openTask(id) }}
                  onOpenSearchTab={(query, sessionId) => { closeGlobalSearch(false); openSearchTab(query, { submit: true, sessionId }) }}
                  onOpenedPage={() => closeGlobalSearch(false)}
                />}
              </WorkbenchPageCatalog>
            </ManagementRuntimeProvider>
          </AutomationLinkContext.Provider>
          </SessionMessageLinkContext.Provider>
          </TaskLinkContext.Provider>
        </SessionMessageNamesContext.Provider>
        <LiveCallPanel focused={isMobile && showSessionList ? null : focusedChatSessionId} open={openChatTab} title={sessionTitle} />
        {firstRunSecretNotice && (
          <div
            role="status"
            data-first-run-secret-notice
            className="fixed left-1/2 top-4 z-[70] flex max-w-lg -translate-x-1/2 items-center gap-3 rounded-xl border border-fw-warning-border bg-fw-warning-surface px-4 py-2.5 text-xs text-fw-warning shadow-lg"
          >
            <span className="min-w-0 flex-1">{firstRunSecretNotice}</span>
            <button
              type="button"
              onClick={() => setFirstRunSecretNotice(null)}
              aria-label={t('workbench.dismissNotice')} data-tooltip
              className="rounded px-1.5 py-0.5 font-medium hover:bg-fw-hover"
            >
              ×
            </button>
          </div>
        )}
        <DragOverlay
          dropAnimation={dropAnimation}
          style={draggingItem?.type === 'session' ? undefined : { width: 'max-content', height: 'auto' }}
          modifiers={draggingItem?.type === 'pane' ? [snapCenterToPointer] : undefined}
        >
          {draggingTab ? (
            <WorkbenchTabDragPreview tab={draggingTab} active={!!draggingItem?.active} />
          ) : draggingItem?.type === 'pane' ? (
            paneOverlayTab
              ? <WorkbenchTabDragPreview data-pane-drag-overlay tab={paneOverlayTab} active={!!draggingItem.active} more={draggingItem.more} />
              : <div data-pane-drag-overlay aria-hidden="true" className="pointer-events-none inline-flex max-w-[24rem] cursor-grabbing select-none items-center gap-2 rounded-lg border border-fw-border bg-fw-surface px-3 py-2 text-sm text-fw-text shadow-lg">Empty pane</div>
          ) : draggingItem?.type === 'session' ? (
            <div data-session-drag-overlay aria-hidden="true" className="pointer-events-none w-full cursor-grabbing select-none">
              {draggingItem.preview}
            </div>
          ) : null}
        </DragOverlay>
      </WorkbenchContentProvider>
      {codeViewerFile && <NodeFileViewer key={JSON.stringify(codeViewerFile)} file={codeViewerFile} onOpenCodeFile={openPanelFile} onClose={() => setCodeViewerFile(null)} />}
      </DocNotesContext.Provider>
    </DndContext>
  )

  // First run is a single step: connecting a model. Nothing else of the workbench is shown,
  // so nothing can be started before the first save creates the welcome Session.
  if (setupOobe) {
    const firstRun = (
      <Suspense fallback={<LazyViewFallback label={t('workbench.loadingManagement')} />}>
        <SetupView
          forced
          showBrand={!windowFramed}
          onSetupChanged={() => { void fetchSetupStatus() }}
          onModelsSaved={handleModelsSaved}
        />
      </Suspense>
    )
    if (windowFramed) {
      return <div data-first-run-surface data-foxwarm-popup-framed="" className="foxwarm-fixed-viewport-shell flex h-full min-h-0 flex-col overflow-hidden">
        <header className="foxwarm-popup-title-row" data-frame-row="column" data-frame-drag>
          <FoxwarmMark className="h-4 w-4 shrink-0" />
          <span className="foxwarm-popup-title">Foxwarm</span>
        </header>
        <div className="foxwarm-popup-card min-h-0 flex-1 overflow-hidden bg-fw-canvas">{firstRun}</div>
      </div>
    }
    return <div data-first-run-surface className="foxwarm-safe-area-shell foxwarm-fixed-viewport-shell h-full min-h-0 overflow-hidden bg-fw-canvas">{firstRun}</div>
  }

  if (isMobile) {
    const mobilePaneProps = mobilePaneId ? getPaneProps(mobilePaneId) : undefined
    const showHome = showSessionList || !mobilePaneProps
    return renderWorkbenchSurface(<>
      <div style={{display: showHome ? 'contents' : 'none'}}>
        <SessionList
          primaryTab={homeTab} onSelectTab={setHomeTab}
          renderPage={(page, visible) => page === 'manage'
            ? <ManagementCenter hostId="mobile:manage" variant="phone" section={phoneSection} badges={badges} availability={availability}
                visible={showHome && visible} onSelect={openManagementSection} onBack={() => setPhoneSection(null)} />
            : renderTabContent({ id: 'mobile:search', type: 'search', title: 'Search' }, undefined, showHome && visible)}
          sessions={sidebarSessions}
          agents={agents}
          currentSession={currentContextSessionId}
          currentSessionRecord={currentContextSessionRecord}
          onSelectSession={openChatTab}
          onKeepSession={openPersistentChatTab}
          onSelectProposals={isMember() ? undefined : openProposalsTab}
          openProposalCount={openProposalCount}
          codePath={codePath}
          codeNodeId={launcherCodeNodeId}
          codeNodeRequired={!masterOffered}
          codeOpenInNewWindow={codeOpenInNewWindow}
          nodeTargets={nodeTargets}
          nodeTargetsError={nodeTargetsError}
          onRefreshNodeTargets={() => { void refreshNodeDirectory() }}
          onOpenCode={(nodeId, path) => openCode({ nodeId, path: normalizeCodePath(path) || '/' })}
          onCodeNodeChange={updateCodeNodeId}
          onCodePathChange={updateCodePath}
          onCodeOpenInNewWindowChange={updateCodeOpenInNewWindow}
          onCreateTerminalTab={(options) => {
            const nodeId = options?.nodeId || defaultNodeTarget(nodeTargets, sessionTargetNode(currentContextSessionRecord?.currentNode), 'vscode-pty')
            if (nodeId) openTerminalTab({ nodeId, path: options?.path || currentContextSessionRecord?.cwd || '/' })
          }}
          terminalList={terminalListOptions}
          noTerminalNode={noTerminalNode}
          onCreateAgent={handleCreateAgent}
            onShowAgent={openAgent}
            onOpenSection={openManagementSection}
          onCreateSession={handleCreateSession}
          idleNotificationModes={idleNotificationModes}
          newResultIds={newResultIds}
          onToggleIdleNotificationMode={toggleIdleNotificationMode}
          bounded={boundedPresentation}
        />
      </div>
      {!showHome && mobilePaneProps && (
        <div className="foxwarm-safe-area-shell foxwarm-fixed-viewport-shell fixed inset-x-0 overflow-hidden bg-fw-canvas">
          <WorkbenchPane {...mobilePaneProps} />
        </div>
      )}
    </>)
  }

  return renderWorkbenchSurface(
    <div className="foxwarm-desktop-workbench-shell foxwarm-safe-area-shell foxwarm-viewport-shell relative flex overflow-hidden bg-fw-canvas">
      {!sidebarCollapsed ? (
        <div className="foxwarm-sidebar-frame relative h-full shrink-0" style={{ width: sidebarWidth }}>
          <Sidebar
            sessions={sidebarSessions}
            agents={agents}
            currentSession={currentContextSessionId}
            currentView={currentView}
            currentSessionRecord={currentContextSessionRecord}
            onSelectSession={openChatTab}
            onKeepSession={openPersistentChatTab}
            onSelectManagement={openSystemOverview}
            onOpenAgentSettings={isMember() ? undefined : openAgentSettings}
            onOpenSearch={openGlobalSearch}
            onSelectSetup={openAppearance}
            onSelectLogs={openLogsTab}
            onSelectProposals={isMember() ? undefined : openProposalsTab}
            openProposalCount={openProposalCount}
            nodesMenu={nodesMenuOptions}
            onCreateAgent={handleCreateAgent}
            onShowAgent={openAgent}
            onOpenSection={openManagementSection}
            onCreateSession={handleCreateSession}
            onToggleCollapsed={() => setSidebarCollapsed(true)}
            isPeek={false}
            idleNotificationModes={idleNotificationModes}
            newResultIds={newResultIds}
            onToggleIdleNotificationMode={toggleIdleNotificationMode}
            bounded={boundedPresentation}
            branding={webUiSettings}
          />
          <div
            className="foxwarm-sidebar-resize absolute inset-y-0 right-0 z-20 w-1.5 cursor-col-resize bg-transparent transition hover:bg-fw-accent/40"
            onMouseDown={startSidebarResize}
          />
        </div>
      ) : (
        <CollapsedSidebarContainer
          currentSession={currentContextSessionId}
          onSelectSession={openChatTab}
          onSelectManagement={openSystemOverview}
          activeView={currentView === 'management' || currentView === 'proposals' ? currentView : undefined}
          onOpenSearch={() => openGlobalSearch()}
          onSelectSetup={openAppearance}
          onSelectLogs={openLogsTab}
          setupActive={currentView === 'appearance' || currentView === 'logs'}
          onSelectProposals={isMember() ? undefined : openProposalsTab}
          openProposalCount={openProposalCount}
          onCreateSession={handleQuickCreateSession}
          onToggleCollapsed={() => setSidebarCollapsed(false)}
          newResultIds={newResultIds}
          nodesMenu={nodesMenuOptions}
        />
      )}
      <div className="foxwarm-workbench-frame flex h-full min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-hidden">
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
          <WorkbenchLayout
            node={root}
            renderPane={(paneId, collapseDirection) => renderPane(paneId, collapseDirection)}
            onLayoutResize={updateSplitSizes}
          />
        </div>
        {!isMember() && (
          <WorkbenchStatusBar tasks={counts} onOpenTask={openTask} running={busyCount} sessions={sessions} nodes={nodeTargets}
            onOpenTasks={openTasksTab} onOpenNodes={openNodesTab} onOpenOverview={openSystemOverview} onOpenSessions={openSystemSessions} onOpenUsage={openSystemUsage}
            onToggleTerminal={toggleTerminalPanel} terminalVisible={statusTerminalVisible}
            terminalNotice={!statusTerminalTab && noTerminalNode ? t('workbench.terminal.noNode') : undefined}
            currentSessionId={focusedActiveTab?.type === 'chat' ? focusedActiveTab.sessionId : undefined}
            currentSession={focusedActiveTab?.type === 'chat' ? currentContextSessionRecord : undefined}
          />
        )}
      </div>
    </div>,
  )
}

export default App
