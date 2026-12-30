import { isMember, canWork } from '../memberAccess'
import { agentDisplayNames, runtimeChoices, type AgentSummary, type RuntimeChoice, type SessionRuntimeKind } from '../agentCreation'
import { useState, useRef, useEffect, useMemo, useCallback, type ReactNode } from 'react'
import { usePrimaryPointerCoarse } from '../pointerQueries'
import { useDndContext, useDraggable, useDroppable } from '@dnd-kit/core'
import { API_BASE_PATH } from '../config'
import { SlidersHorizontal, MoreHorizontal, MoreVertical, Plus, Settings, Archive, ArchiveRestore, GitFork, Pencil, Trash2, ArrowUpFromDot, ArrowRightLeft, Search, X, CornerDownRight, Pin, PinOff, Bell, BellRing, ChevronDown, Copy, SquarePlus, Lightbulb, Snowflake } from 'lucide-react'
import { notifyAgentsChanged, useUnfreezeAgent } from '../agentTransfers'
import { requestSessionReview } from '../proposals'
import SessionRowContent from './SessionRowContent'
import MobilePageHeader from './MobilePageHeader'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import SessionListQuestionHint from './SessionListQuestionHint'
import SessionListSectionHeader, { SESSION_ROW_PADDING_PX } from './SessionListSectionHeader'
import { copyTextToClipboard } from './chatShared'
import { type SessionRuntimeState } from '../sessionRuntimeState'
import { type SessionIdleNotificationMode } from '../sessionIdleNotifications'
import { collapseSessionListExpandedBranch, getSessionListAutoExpandedPath, getSessionListChildDisclosure, getSessionListAgentTag, getSessionListDisplayId, assignSessionListGroupRoots, shouldElevateSessionToRoot, orderQuestionSessions, SESSION_LIST_GROUPING_KEY, loadStoredSessionListGrouping, type SessionListGrouping, type SessionListOrderMode } from '../sessionListPresentation'
import type { SessionCreationRequest } from './AgentCreationMenu'
import { GROUP_PAGE_STEP, type BoundedListLoadState, type BoundedSessionGroupView } from '../boundedSessionList'
import { FoxThinking } from './FoxLoaders'
import { shouldActivateSessionListDrag, shouldEnableSessionListDrag } from '../sessionListDrag'
import { useSessionListCompact } from '../sessionListDensity'
import {
  SESSION_LIST_DETAILED_FIELDS,
  SESSION_LIST_DETAILED_FIELD_LABEL_KEYS,
  useSessionListDetailedFields,
} from '../sessionListFields'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import { workbenchShortcutLabel } from '../workbenchShortcuts'
import { dispatchSessionIdleDeleted } from '../sessionIdleAttention'
import { clearPendingQueues } from '../pendingStore'
import { isGeneratedSessionName, sessionDisplayTitle } from '../sessionTitle'
import { getSessionQuestionAttention, type SessionQuestionsProjection } from '../sessionQuestions'
import { tooltip } from '../tooltip'
import RuntimeSwitchDialog from './RuntimeSwitchDialog'
import { buildRuntimeSwitchMenu, RUNTIME_SWITCH_BLOCK_KEYS, type RuntimeSwitchTarget } from '../runtimeSwitch'
import { previewArchive } from '../sessionArchive'

export interface Session {
  brief?: import('../sessionBrief').BriefStamp
  id: string
  agent?: string
  messageCount: number
  sequenceMessageCount?: number
  lastMessageTime: number
  /** Newest message time among this Session and its descendants; only the server's tree ordering uses it. */
  subtreeActivityTime?: number
  parentSessionId: string | null
  childSessions?: string[]
  childTotal?: number
  aliases?: string[]
  busy?: boolean
  busyStartedAt?: number | null
  queueLength?: number
  runtimeState?: SessionRuntimeState
  /** Background commands still tracked for this Session. */
  runningExecs?: number
  /** Plain-text first line of the latest committed model reply, from the Main catalog. */
  lastReplyExcerpt?: string | null
  lastResultAt?: number
  runtime?: SessionRuntimeKind
  /** Configured ACP runtime name of an `acp` Session. */
  runtimeName?: string
  displayName?: string
  archived?: boolean
  pinned?: boolean
  currentNode?: string | null
  cwd?: string | null
  model?: string | null
  modelKey?: string
  defaultModelKey?: string
  childModelDefault?: string | null
  effectiveChildModelKey?: string
  questions?: SessionQuestionsProjection
  tokenUsage?: {
    cachedTokens: number
    inputTokens: number
    outputTokens: number
    cost?: number
  }
}

export interface BoundedSessionListPresentationProps {
  hasMoreRoots: boolean
  childPages: Map<string, { ids: string[]; total: number; nextCursor: string | null }>
  branchLoadStates: Map<string, { status: 'loading' | 'error'; message?: string }>
  descendantBusy: Map<string, number>
  invalidationVersion: number
  onModeChange: (mode: SessionListOrderMode) => void
  onFilterChange: (query: string) => void
  onLoadMoreRoots: () => void
  onLoadMoreChildren: (parentSessionId: string) => void
  onExpandBranch: (parentSessionId: string) => void
  onExpandBranches: (parentSessionIds: string[]) => void
  onRetryBranch: (parentSessionId: string) => void
  onCollapseBranch: (parentSessionId: string) => void
  groupView?: BoundedSessionGroupView
  /** The top level's load state: without rows the list shows loading or a failure instead of its empty state. */
  loadState: BoundedListLoadState
  onRetryLoad: () => void
}

interface SessionListCoreProps {
  sessions: Session[]
  currentSession?: string
  onSelectSession: (sessionId: string) => void
  onKeepSession?: (sessionId: string) => void
  mobileHeaderActions?: ReactNode
  /** Desktop toolbar controls between the search field and the display options. */
  toolbarActions?: ReactNode
  /**
   * Global search: the toolbar shows a search field that opens it (with a first typed character)
   * instead of the filter, and the list doesn't filter in place.
   */
  onOpenSearch?: (initialQuery?: string) => void
  toolbarContainerClassName?: string
  listContainerClassName?: string
  dragEnabled?: boolean
  idleNotificationModes?: Record<string, SessionIdleNotificationMode>
  newResultIds?: ReadonlySet<string>
  onToggleIdleNotificationMode?: (sessionId: string, mode: SessionIdleNotificationMode) => void
  /** Opens the New session dialog with presets. */
  onRequestSession?: (request: SessionCreationRequest) => void
  /** Opens an Agent's settings. */
  onOpenAgentSettings?: (agent: string) => void
  /** Starts a conversation from the empty list. */
  onStartSession?: () => void
  /** Known Agents, for their display names in tags and group headers. */
  agents?: readonly AgentSummary[]
  bounded: BoundedSessionListPresentationProps
}

export interface SessionMoveRequest {
  parentSessionId: string | null
}

type SessionListViewMode = SessionListOrderMode

const SESSION_LIST_VIEW_MODE_KEY = 'foxwarm_session_list_view_mode_v1'
const MOBILE_SESSION_LIST_VIEW_MODE_KEY = 'foxwarm_session_list_mobile_view_mode_v1'
const PINNED_COLLAPSED_KEY = 'foxwarm_session_list_pinned_collapsed_v1'

interface ContextMenuState {
  sessionId: string
  /** Right-click position; the menu stays there. */
  point?: { x: number; y: number }
  /** Row or row button the menu opened from; the menu follows it. */
  anchor?: HTMLElement
  preferredPlacement?: 'point' | 'bottom-start' | 'bottom-end'
  /** Opened from the keyboard: focus moves into the menu and returns to this row when it closes. */
  returnFocus?: HTMLElement
}

const FOXWARM_TOKEN_KEY = 'foxwarm_token'
const MORE_VISIBLE_CHILDREN_STEP = 10
const MORE_VISIBLE_ROOTS_STEP = 50

const SESSION_LIST_VIEW_MODES: SessionListViewMode[] = ['time', 'flat-time']

const SESSION_LIST_GROUPING_LABELS = {
  none: 'sessionList.group.none',
  agent: 'sessionList.group.agent',
  node: 'sessionList.group.node',
} as const satisfies Record<SessionListGrouping, string>

const SESSION_LIST_VIEW_MODE_LABELS = {
  time: 'sessionList.view.tree',
  'flat-time': 'sessionList.view.flat',
} as const satisfies Record<SessionListViewMode, string>

// One muted line under each view says how it orders and nests the list.
const SESSION_LIST_VIEW_MODE_DETAILS = {
  time: 'sessionList.view.treeDetail',
  'flat-time': 'sessionList.view.flatDetail',
} as const satisfies Record<SessionListViewMode, string>

const loadStoredSessionListViewMode = (mobile: boolean): SessionListViewMode => {
  try {
    const stored = localStorage.getItem(mobile ? MOBILE_SESSION_LIST_VIEW_MODE_KEY : SESSION_LIST_VIEW_MODE_KEY)
    // The retired manual-order view is read as Time; the list stores its current mode on mount.
    if (stored === 'default') return 'time'
    if (SESSION_LIST_VIEW_MODES.includes(stored as SessionListViewMode)) return stored as SessionListViewMode
  } catch { /* Preferences are optional when browser storage is unavailable. */ }
  return mobile ? 'flat-time' : 'time'
}

const getStoredAuthToken = () => {
  return localStorage.getItem(FOXWARM_TOKEN_KEY)
}

const formatPromoteApiError = async (response: Response): Promise<string> => {
  const status = `${response.status} ${response.statusText}`.trim()
  const contentType = response.headers.get('content-type') || ''

  if (contentType.includes('application/json')) {
    try {
      const payload = await response.json() as {
        error?: string
        message?: string
        reason?: string
        code?: string
        operation?: string
        sessionBusy?: boolean
        targetParentBusy?: boolean
      }
      const mainMessage = payload.error || payload.message || payload.reason
      const codeSuffix = payload.code ? ` [${payload.code}]` : ''
      const busyNote = payload.sessionBusy
        ? `\n\n${t('sessionList.error.busyNotBlocker')}`
        : ''
      return `${mainMessage || t('common.requestFailed', { status })}${codeSuffix}${busyNote}`
    } catch (err) {
      console.warn('[PROMOTE] Failed to parse JSON error response:', err)
    }
  }

  try {
    const text = (await response.text()).trim()
    if (text) {
      return t('common.requestFailedWithText', { status, text: text.slice(0, 500) })
    }
  } catch (err) {
    console.warn('[PROMOTE] Failed to read error response text:', err)
  }

  return t('common.requestFailed', { status })
}

const formatPromoteNetworkError = (err: unknown, session?: Session): string => {
  const rawMessage = err instanceof Error ? err.message : String(err || t('sessionList.error.unknownNetwork'))
  const normalizedMessage = rawMessage || t('sessionList.error.unknownNetwork')
  const browserFetchHint = /failed to fetch|networkerror|load failed/i.test(normalizedMessage)
    ? t('sessionList.error.apiUnreachable')
    : t('sessionList.error.noDetails')
  const busyNote = session?.busy
    ? `\n\n${t('sessionList.error.busyNotBlocker')}`
    : ''

  return `${browserFetchHint}\n\n${t('sessionList.error.browser', { error: normalizedMessage })}${busyNote}`
}

const findScrollableParent = (element: HTMLElement | null): HTMLElement | null => {
  if (!element) return null

  const taggedContainer = element.closest('[data-session-list-scroll-container]') as HTMLElement | null
  if (taggedContainer) {
    return taggedContainer
  }

  let current = element.parentElement || null

  while (current) {
    const style = window.getComputedStyle(current)
    const overflowY = style.overflowY
    if (overflowY === 'auto' || overflowY === 'scroll') {
      return current
    }
    current = current.parentElement
  }

  return null
}

const isFullyVisibleInContainer = (element: HTMLElement, container: HTMLElement) => {
  const elementRect = element.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()

  return elementRect.top >= containerRect.top && elementRect.bottom <= containerRect.bottom
}

/** The list's first load: a small fox spinner that fades in only if loading takes a moment. */
export function SessionListLoading({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n()
  return compact
    ? <div role="status" data-session-list-loading title={t('sessionList.loading')} className="fw-fox-delayed-in flex h-8 w-8 shrink-0 items-center justify-center text-fw-text-muted">
        <FoxThinking size={18} /><span className="sr-only">{t('sessionList.loading')}</span>
      </div>
    : <div role="status" data-session-list-loading className="fw-fox-delayed-in flex items-center justify-center gap-2 px-2 py-6 text-sm text-fw-text-muted">
        <FoxThinking size={18} />{t('sessionList.loading')}
      </div>
}

function SidebarDropZone({
  id,
  data,
  disabled,
  className,
  children,
}: {
  id: string
  data: Record<string, unknown>
  disabled?: boolean
  className: string
  children?: (isOver: boolean) => ReactNode
}) {
  const { setNodeRef, isOver } = useDroppable({ id, data, disabled })
  return (
    <div ref={setNodeRef} className={className}>
      {children?.(isOver && !disabled)}
    </div>
  )
}

function SidebarRootDropZone({ visible, disabled }: { visible: boolean; disabled?: boolean }) {
  const { t } = useI18n()
  const { setNodeRef, isOver } = useDroppable({
    id: 'sidebar-root-drop',
    disabled: disabled || !visible,
    data: {
      type: 'sidebar-root-drop',
      parentSessionId: null,
    },
  })

  if (!visible) return null

  return (
    <div
      ref={setNodeRef}
      className={`mb-2 rounded-lg border border-dashed px-3 py-2 text-xs transition-colors ${
        isOver && !disabled
          ? 'border-fw-accent-border bg-fw-accent-surface text-fw-accent dark:border-fw-accent-border/70 dark:bg-fw-accent-surface-strong/40 dark:text-fw-accent'
          : disabled
            ? 'border-fw-border bg-fw-surface-sunken text-fw-text-muted dark:border-fw-border dark:bg-fw-canvas/50 dark:text-fw-text-muted'
            : 'border-fw-border bg-fw-surface-sunken text-fw-text-muted dark:border-fw-border dark:bg-fw-canvas/50 dark:text-fw-text-muted'
      }`}
    >
      <div className="flex items-center gap-2 font-medium">
        <CornerDownRight className="h-3.5 w-3.5 rotate-180" />
        <span>{t('sessionList.drop.root')}</span>
      </div>
      <div className="mt-0.5 text-[11px] opacity-80">{t('sessionList.drop.rootHint')}</div>
    </div>
  )
}

function SessionRowDropLayer({ session, disabled }: { session: Session; disabled?: boolean }) {
  const { t } = useI18n()
  return (
    <div className={`pointer-events-none absolute inset-0 z-10 rounded ${disabled ? 'hidden' : ''}`}>
      <SidebarDropZone
        id={`sidebar-session-child:${session.id}`}
        disabled={disabled}
        data={{
          type: 'sidebar-session-child',
          sessionId: session.id,
          parentSessionId: session.id,
          label: sessionDisplayTitle(session),
        }}
        className="pointer-events-none absolute inset-x-0 top-[28%] bottom-[28%]"
      >
        {(isOver) => isOver ? (
          <div className="absolute inset-x-1 top-1/2 flex -translate-y-1/2 items-center justify-center rounded-md border border-fw-accent-border bg-fw-accent-surface/95 px-2 py-1 text-[11px] font-medium text-fw-accent shadow-sm dark:border-fw-accent-border/60 dark:bg-fw-accent-surface-strong/95 dark:text-fw-accent">
            {t('sessionList.drop.child')}
          </div>
        ) : null}
      </SidebarDropZone>
    </div>
  )
}

function DraggableSessionRow({
  session,
  children,
  className,
  onClick,
  onDoubleClick,
  onContextMenu,
  onKeyDown,
  setRowRef,
  dragEnabled,
  preview,
  current,
  menuTarget,
}: {
  session: Session
  children: ReactNode
  className: string
  /** The Session open in the focused Chat. */
  current: boolean
  /** The row menu is open on this row. */
  menuTarget: boolean
  onClick: () => void
  onDoubleClick: () => void
  onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void
  setRowRef: (node: HTMLDivElement | null) => void
  dragEnabled: boolean
  /** What the drag overlay shows for this row. */
  preview: ReactNode
}) {
  const { t } = useI18n()
  const title = sessionDisplayTitle(session)
  const suppressClickRef = useRef(false)
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null)
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `session:${session.id}`,
    disabled: !dragEnabled,
    data: {
      type: 'session',
      sessionId: session.id,
      title,
      label: title,
      sessionPinned: !!session.pinned,
      preview,
    },
  })

  const handlePointerDownCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false
    pointerStartRef.current = dragEnabled ? { x: event.clientX, y: event.clientY } : null
  }

  const handlePointerMoveCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current
    if (!start) return
    if (Math.abs(event.clientX - start.x) > 4 || Math.abs(event.clientY - start.y) > 4) {
      suppressClickRef.current = true
    }
  }

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (isDragging || suppressClickRef.current) {
      event.preventDefault()
      event.stopPropagation()
      suppressClickRef.current = false
      return
    }
    onClick()
  }

  const dragListeners = dragEnabled
    ? {
        ...listeners,
        onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
          if (shouldActivateSessionListDrag(dragEnabled, event.pointerType)) {
            listeners?.onPointerDown?.(event)
          }
        },
      }
    : {}

  return (
    <div
      ref={(node) => {
        setNodeRef(node)
        setRowRef(node)
      }}
      data-session-id={session.id}
      data-session-current={current || undefined}
      data-session-menu-target={menuTarget || undefined}
      className={`${className} ${isDragging ? 'opacity-50' : ''}`}
      title={dragEnabled ? (session.pinned ? t('sessionList.row.dragPinned') : t('sessionList.row.drag')) : t('sessionList.row.open', { name: title })}
      onPointerDownCapture={handlePointerDownCapture}
      onPointerMoveCapture={handlePointerMoveCapture}
      onClick={handleClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      // Rows are focusable and open with Enter or Space whether or not they can be dragged.
      {...(dragEnabled ? attributes : { role: 'button', tabIndex: 0 })}
      {...dragListeners}
    >
      {children}
    </div>
  )
}

export default function SessionListCore({ sessions, currentSession, onSelectSession, onKeepSession, mobileHeaderActions, toolbarActions, onOpenSearch, toolbarContainerClassName = 'p-2 pb-1', listContainerClassName = 'p-2 pt-1', dragEnabled = true, idleNotificationModes = {}, newResultIds = new Set(), onToggleIdleNotificationMode, onRequestSession, onOpenAgentSettings, onStartSession, agents, bounded }: SessionListCoreProps) {
  const agentNames = useMemo(() => agentDisplayNames(agents), [agents])
  const agentName = (agent: string) => agentNames.get(agent) || agent
  const frozenAgents = useMemo(() => new Set((agents || []).filter(agent => agent.frozenForTransfer).map(agent => agent.id)), [agents])
  const unfreeze = useUnfreezeAgent()
  const { t, rich } = useI18n()
  // Unfreeze runs from the group menu, which has closed by the time it fails.
  const { error: unfreezeError, clearError: clearUnfreezeError } = unfreeze
  useEffect(() => {
    if (!unfreezeError) return
    window.alert(unfreezeError.message)
    clearUnfreezeError()
  }, [unfreezeError, clearUnfreezeError])
  const { active } = useDndContext()
  const [compact, toggleCompact] = useSessionListCompact()
  const [detailedFields, toggleDetailedField] = useSessionListDetailedFields()
  const [detailedNow, setDetailedNow] = useState(() => Date.now())
  const hasRunningDetailedSession = !compact && sessions.some(s => typeof s.busyStartedAt === 'number' && s.busyStartedAt > 0)
  useEffect(() => {
    if (compact) return
    setDetailedNow(Date.now())
    const timer = window.setInterval(() => setDetailedNow(Date.now()), hasRunningDetailedSession ? 1000 : 60_000)
    return () => window.clearInterval(timer)
  }, [compact, hasRunningDetailedSession])
  const primaryPointerCoarse = usePrimaryPointerCoarse()
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set())
  const [filterText, setFilterText] = useState('')
  const [mobileViewAnchor, setMobileViewAnchor] = useState<HTMLElement | null>(null)
  const mobileViewRef = useRef<HTMLButtonElement>(null)

  const [viewPreference, setViewPreference] = useState(() => {
    const mobile = window.innerWidth < 768
    return { mobile, mode: loadStoredSessionListViewMode(mobile) }
  })
  const { mode: viewMode, mobile: mobileList } = viewPreference
  // With a mouse the row's menu button covers the row's end only while it is needed.
  const overlayMenuTrigger = !mobileList && !primaryPointerCoarse

  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)')
    const update = (event: MediaQueryListEvent) => setViewPreference({ mobile: event.matches, mode: loadStoredSessionListViewMode(event.matches) })
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null)
  const [deleteIncludeDescendants, setDeleteIncludeDescendants] = useState(false)
  const [deleteSubmitting, setDeleteSubmitting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [archiveConfirm, setArchiveConfirm] = useState<{ sessionId: string; descendants: number } | null>(null)
  const [archiveIncludeDescendants, setArchiveIncludeDescendants] = useState(false)
  const [archiveSubmitting, setArchiveSubmitting] = useState(false)
  const [archiveError, setArchiveError] = useState('')
  const [renameSessionId, setRenameSessionId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renameSubmitting, setRenameSubmitting] = useState(false)
  const [switchRuntimeChoices, setSwitchRuntimeChoices] = useState<RuntimeChoice[] | null>(null)
  const [runtimeSwitchPrompt, setRuntimeSwitchPrompt] = useState<{ sessionId: string; fromLabel: string; target: RuntimeSwitchTarget } | null>(null)
  const [descendantSummaries, setDescendantSummaries] = useState<Map<string, { total: number; busy: number }>>(new Map())
  const [descendantSummaryLoading, setDescendantSummaryLoading] = useState<Set<string>>(new Set())
  const [relationRows, setRelationRows] = useState<Map<string, Session>>(new Map())
  const relationGenerationRef = useRef(0)
  const descendantSummaryGenerationRef = useRef(new Map<string, number>())
  const archiveActionRef = useRef(false)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const sessionRefs = useRef<Map<string, HTMLDivElement | null>>(new Map())
  const [pendingFocusSessionId, setPendingFocusSessionId] = useState<string | null>(null)
  const previousCurrentSessionIdRef = useRef<string | undefined>(undefined)
  const autoExpandedCurrentSessionIdRef = useRef<string | undefined>(undefined)
  const manuallyCollapsedSessionsRef = useRef<Set<string>>(new Set())
  const sessionDragEnabled = shouldEnableSessionListDrag(dragEnabled, primaryPointerCoarse)

  const activeDragData = active?.data.current as { type?: string; sessionId?: string; sessionPinned?: boolean } | undefined
  const draggingSessionId = activeDragData?.type === 'session' ? activeDragData.sessionId || null : null
  const draggingPinnedSession = activeDragData?.type === 'session' && !!activeDragData.sessionPinned

  const allowParentDrop = viewMode !== 'flat-time'

  const normalizedFilterQuery = filterText.trim().toLowerCase()
  const boundedOwnershipKey = sessions.map(session => session.id).join('\0')
  const isFiltering = normalizedFilterQuery.length > 0

  const sessionMap = useMemo(() => new Map([...relationRows.values(), ...sessions].map(session => [session.id, session])), [sessions, relationRows])

  const loadSwitchRuntimeChoices = useCallback(() => {
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/setup/status`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (!controller.signal.aborted) setSwitchRuntimeChoices(runtimeChoices(payload?.capabilities))
      })
      .catch(() => {
        if (!controller.signal.aborted) setSwitchRuntimeChoices(current => current ?? [])
      })
    return controller
  }, [])
  useEffect(() => {
    if (isMember()) return
    const controller = loadSwitchRuntimeChoices()
    return () => controller.abort()
  }, [loadSwitchRuntimeChoices])
  useEffect(() => {
    if (isMember() || !contextMenu) return
    const controller = loadSwitchRuntimeChoices()
    return () => controller.abort()
  }, [contextMenu?.sessionId, loadSwitchRuntimeChoices])

  const loadDescendantSummary = async (sessionId: string) => {
    const generation = (descendantSummaryGenerationRef.current.get(sessionId) || 0) + 1
    descendantSummaryGenerationRef.current.set(sessionId, generation)
    setDescendantSummaryLoading(current => new Set(current).add(sessionId))
    try {
      const response = await fetch(`${API_BASE_PATH}/session-list/descendants/${encodeURIComponent(sessionId)}?limit=1`)
      if (!response.ok) return
      const payload = await response.json()
      if (descendantSummaryGenerationRef.current.get(sessionId) !== generation) return
      setDescendantSummaries(current => new Map(current).set(sessionId, {
        total: Number(payload.total || 0), busy: Number(payload.busy || 0),
      }))
    } catch (error) { console.error('Failed to load descendant summary', error) }
    finally { if (descendantSummaryGenerationRef.current.get(sessionId) === generation) setDescendantSummaryLoading(current => { const next = new Set(current); next.delete(sessionId); return next }) }
  }
  const loadRelationParent = async (sessionId: string) => {
    const generation = ++relationGenerationRef.current
    const session = sessionMap.get(sessionId); if (!session?.parentSessionId || sessionMap.has(session.parentSessionId)) return
    try {
      const response = await fetch(`${API_BASE_PATH}/session-list/by-id`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [session.parentSessionId], includePaths: false }) })
      if (!response.ok) return
      const payload = await response.json(); const parent = payload.results?.[0]?.session
      if (parent && generation === relationGenerationRef.current) setRelationRows(current => new Map(current).set(parent.id, parent))
    } catch (error) { console.error('Failed to load Session relation context', error) }
  }

  const aliasMap = useMemo(() => {
    const map = new Map<string, string>()

    for (const session of sessions) {
      map.set(session.id, session.id)
      for (const alias of session.aliases || []) {
        map.set(alias, session.id)
      }
    }

    return map
  }, [sessions])

  const resolveSessionId = (sessionId: string | null | undefined) => {
    if (!sessionId) return null
    return aliasMap.get(sessionId) || null
  }

  const normalizedParentMap = useMemo(() => {
    const map = new Map<string, string | null>()

    for (const session of sessions) {
      const resolvedParentId = resolveSessionId(session.parentSessionId)
      map.set(
        session.id,
        resolvedParentId && resolvedParentId !== session.id && sessionMap.has(resolvedParentId)
          ? resolvedParentId
          : null
      )
    }

    return map
  }, [sessions, sessionMap, aliasMap])

  const visibleParentMap = useMemo(() => {
    const map = new Map<string, string | null>()
    for (const session of sessions) {
      const parentId = shouldElevateSessionToRoot(session, viewMode) ? null : normalizedParentMap.get(session.id) ?? null
      map.set(session.id, parentId)
    }
    return map
  }, [sessions, normalizedParentMap, viewMode])

  const childrenMap = useMemo(() => {
    const map = new Map<string, Session[]>()

    for (const session of sessions) {
      const parentId = visibleParentMap.get(session.id)
      if (!parentId) continue

      if (!map.has(parentId)) {
        map.set(parentId, [])
      }
      map.get(parentId)!.push(session)
    }

    return map
  }, [sessions, visibleParentMap])

  const rootSessions = useMemo(
    () => sessions.filter(session => !visibleParentMap.get(session.id)),
    [sessions, visibleParentMap]
  )

  // Agent/Node groups of the bounded desktop list. Search, the mobile list and pinned rows
  // stay ungrouped; the server assigns every group member, the list only places loaded rows.
  const groupView = bounded.groupView
  const grouping: SessionListGrouping = groupView && !isFiltering && !mobileList ? groupView.grouping : 'none'
  // Rows inside an Agent group omit the tag; the Pinned and question sections above the groups keep it.
  const showAgentTags = !isFiltering && !mobileList && viewMode !== 'flat-time'
  const groupedRoots = useMemo(
    () => grouping === 'none' || !groupView
      ? null
      : assignSessionListGroupRoots(rootSessions.filter(session => !session.pinned && !getSessionQuestionAttention(session)).map(session => session.id), groupView.pages, groupView.presentationGroups),
    [grouping, groupView, rootSessions],
  )
  // The group of every rendered row: a top-level row's group, inherited by its subtree.
  const rowGroupKeys = useMemo(() => {
    const keys = new Map<string, string>()
    if (!groupedRoots) return keys
    const pending: Array<[string, string]> = [...groupedRoots.byGroup].flatMap(([key, ids]) => ids.map(id => [id, key] as [string, string]))
    while (pending.length) {
      const [id, key] = pending.pop()!
      if (keys.has(id)) continue
      keys.set(id, key)
      for (const child of childrenMap.get(id) || []) pending.push([child.id, key])
    }
    return keys
  }, [groupedRoots, childrenMap])
  const [groupMenu, setGroupMenu] = useState<{ agent: string; x: number; y: number } | null>(null)
  const [pinnedCollapsed, setPinnedCollapsed] = useState(() => { try { return localStorage.getItem(PINNED_COLLAPSED_KEY) === '1' } catch { return false } })
  const togglePinnedCollapsed = () => setPinnedCollapsed(value => {
    try { localStorage.setItem(PINNED_COLLAPSED_KEY, value ? '0' : '1') } catch { /* Keep the in-memory choice. */ }
    return !value
  })
  const [displayAnchor, setDisplayAnchor] = useState<HTMLElement | null>(null)
  const displayButtonRef = useRef<HTMLButtonElement>(null)

  // Open questions lift a Session above Pinned; the Agent is waiting on the strongest of them.
  const questionRoots = useMemo(() => orderQuestionSessions(rootSessions), [rootSessions])
  const [listScroller, setListScroller] = useState<HTMLDivElement | null>(null)
  const [questionSection, setQuestionSection] = useState<HTMLElement | null>(null)
  const visibleRootSessions = useMemo(() => rootSessions.filter(session => !getSessionQuestionAttention(session)), [rootSessions])

  // A member hash can name a Session outside the list. Expanding a missing branch
  // would replay its window, prune the unreachable branch and immediately retry.
  const resolvedCurrentSessionId = resolveSessionId(currentSession) ?? (isMember() ? undefined : currentSession)
  // A canonical current-Session change reopens its group if the user collapsed it, as it clears
  // manual collapse along a branch path; refreshes for the same Session keep the collapse.
  const revealedGroupSessionRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!groupView || grouping === 'none' || !resolvedCurrentSessionId || revealedGroupSessionRef.current === resolvedCurrentSessionId) return
    const key = rowGroupKeys.get(resolvedCurrentSessionId)
    if (key === undefined) return
    revealedGroupSessionRef.current = resolvedCurrentSessionId
    groupView.revealGroup(key)
  }, [resolvedCurrentSessionId, rowGroupKeys, grouping, groupView?.revealGroup])

  const isDescendantOf = (candidateSessionId: string | null | undefined, ancestorSessionId: string | null | undefined): boolean => {
    if (!candidateSessionId || !ancestorSessionId || candidateSessionId === ancestorSessionId) return false

    let cursor = visibleParentMap.get(candidateSessionId) || normalizedParentMap.get(candidateSessionId) || null
    const seen = new Set<string>()
    while (cursor && !seen.has(cursor)) {
      if (cursor === ancestorSessionId) return true
      seen.add(cursor)
      cursor = visibleParentMap.get(cursor) || normalizedParentMap.get(cursor) || null
    }
    return false
  }


  useEffect(() => {
    try { localStorage.setItem(mobileList ? MOBILE_SESSION_LIST_VIEW_MODE_KEY : SESSION_LIST_VIEW_MODE_KEY, viewMode) } catch { /* Keep the in-memory choice. */ }
    bounded.onModeChange(viewMode)
  }, [viewMode, normalizedFilterQuery, mobileList])

  useEffect(() => { bounded.onFilterChange(filterText) }, [filterText, bounded.onFilterChange])
  // The mobile list stays ungrouped; the desktop list restores the stored grouping.
  useEffect(() => { groupView?.setGrouping(mobileList ? 'none' : loadStoredSessionListGrouping()) }, [mobileList, groupView?.setGrouping])
  const selectGrouping = (next: SessionListGrouping) => {
    try { localStorage.setItem(SESSION_LIST_GROUPING_KEY, next) } catch { /* Keep the in-memory choice. */ }
    groupView?.setGrouping(next)
  }
  // Presentation changes reset disclosure; selection only adds the new active path below.
  useEffect(() => { setExpandedSessions(new Set()) }, [viewMode, filterText])
  // A row menu or dialog acts on its own Session, so the current Session changing (or its alias resolving
  // once its row loads) keeps it open; a new presentation closes it.
  useEffect(() => {
    relationGenerationRef.current += 1; setContextMenu(null); setDeleteConfirm(null); setArchiveConfirm(null); setRelationRows(new Map())
    descendantSummaryGenerationRef.current.clear(); setDescendantSummaries(new Map()); setDescendantSummaryLoading(new Set())
  }, [viewMode, filterText])
  // Rows arriving or leaving elsewhere in the list keep an open menu or dialog; only its own row leaving closes it.
  useEffect(() => {
    const present = new Set(sessions.map(session => session.id))
    if (contextMenu && !present.has(contextMenu.sessionId)) setContextMenu(null)
    if (deleteConfirm && !present.has(deleteConfirm)) setDeleteConfirm(null)
    if (archiveConfirm && !present.has(archiveConfirm.sessionId)) setArchiveConfirm(null)
    if (runtimeSwitchPrompt && !present.has(runtimeSwitchPrompt.sessionId)) setRuntimeSwitchPrompt(null)
  }, [boundedOwnershipKey])
  useEffect(() => {
    const active = new Set([deleteConfirm].filter((id): id is string => !!id))
    if (!contextMenu) { relationGenerationRef.current += 1; setRelationRows(new Map()) }
    setDescendantSummaries(current => new Map([...current].filter(([id]) => active.has(id))))
    setDescendantSummaryLoading(current => new Set([...current].filter(id => active.has(id))))
    for (const id of descendantSummaryGenerationRef.current.keys()) if (!active.has(id)) descendantSummaryGenerationRef.current.delete(id)
  }, [contextMenu?.sessionId, deleteConfirm])
  useEffect(() => {
    // The open Delete dialog reloads its total. The last total stays shown, so the descendant choice survives,
    // and Delete waits for the reload; the new generation fences answers requested before the invalidation.
    if (deleteConfirm) void loadDescendantSummary(deleteConfirm)
  }, [bounded.invalidationVersion])
  useEffect(() => () => { relationGenerationRef.current += 1; descendantSummaryGenerationRef.current.clear(); sessionRefs.current.clear() }, [])

  useEffect(() => {
    if (!resolvedCurrentSessionId) {
      autoExpandedCurrentSessionIdRef.current = undefined
      return
    }

    const activePath: string[] = []
    const seen = new Set<string>()
    let currentId: string | null = resolvedCurrentSessionId

    while (currentId && !seen.has(currentId)) {
      seen.add(currentId)
      activePath.push(currentId)
      currentId = normalizedParentMap.get(currentId) || null
    }
    activePath.reverse()

    const currentSessionChanged = autoExpandedCurrentSessionIdRef.current !== resolvedCurrentSessionId
    autoExpandedCurrentSessionIdRef.current = resolvedCurrentSessionId
    if (currentSessionChanged) {
      // Navigating to another session should reveal its path, but background
      // list refreshes for the same active session must respect branches the
      // user explicitly collapsed.
      activePath.forEach(sessionId => manuallyCollapsedSessionsRef.current.delete(sessionId))
    }
    const sessionsToExpand = getSessionListAutoExpandedPath(
      activePath,
      manuallyCollapsedSessionsRef.current,
      currentSessionChanged,
    )

    setExpandedSessions(prev => {
      let changed = false
      const next = new Set(prev)

      sessionsToExpand.forEach(sessionId => {
        if (!next.has(sessionId)) {
          next.add(sessionId)
          changed = true
        }
      })

      return changed ? next : prev
    })

    if (!normalizedFilterQuery && viewMode !== 'flat-time' && sessionsToExpand.length) {
      bounded.onExpandBranches(sessionsToExpand)
    }

  }, [resolvedCurrentSessionId, normalizedParentMap, normalizedFilterQuery, viewMode])

  // An expanded branch that had no children when it was opened gets its first child later:
  // load that branch once, without reopening rows the user collapsed or retrying failures.
  useEffect(() => {
    if (normalizedFilterQuery || viewMode === 'flat-time') return
    const needsLoad: string[] = []
    for (const session of sessions) {
      if (!expandedSessions.has(session.id)) continue
      if (bounded.childPages.has(session.id) || bounded.branchLoadStates.has(session.id)) continue
      if (typeof session.childTotal === 'number' && session.childTotal > 0) needsLoad.push(session.id)
    }
    if (needsLoad.length) bounded.onExpandBranches(needsLoad)
  }, [sessions, expandedSessions, normalizedFilterQuery, viewMode, bounded.childPages, bounded.branchLoadStates, bounded.onExpandBranches])

  useEffect(() => {
    if (!resolvedCurrentSessionId) {
      previousCurrentSessionIdRef.current = undefined
      return
    }

    if (previousCurrentSessionIdRef.current === resolvedCurrentSessionId) return

    previousCurrentSessionIdRef.current = resolvedCurrentSessionId
    setPendingFocusSessionId(resolvedCurrentSessionId)
  }, [resolvedCurrentSessionId])

  useEffect(() => {
    if (!pendingFocusSessionId) return

    const target = sessionRefs.current.get(pendingFocusSessionId)
    if (!target) return

    const frame = window.requestAnimationFrame(() => {
      const scrollParent = findScrollableParent(target)

      if (!scrollParent || !isFullyVisibleInContainer(target, scrollParent)) {
        target.scrollIntoView({ block: 'nearest' })
      }

      setPendingFocusSessionId(null)
    })

    return () => window.cancelAnimationFrame(frame)
  }, [pendingFocusSessionId, expandedSessions, rootSessions.length])

  useEffect(() => {
    if (!renameSessionId) return

    const frame = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [renameSessionId])

  const toggleExpand = (sessionId: string, displayedExpanded: boolean) => {
    const wasExpanded = displayedExpanded
    const newExpanded = wasExpanded
      ? collapseSessionListExpandedBranch(expandedSessions, childrenMap, sessionId)
      : new Set(expandedSessions).add(sessionId)
    if (wasExpanded) {
      manuallyCollapsedSessionsRef.current.add(sessionId)
      bounded.onCollapseBranch(sessionId)
    } else {
      const remainsActivePathBarrier = sessionId === resolvedCurrentSessionId
        || isDescendantOf(resolvedCurrentSessionId, sessionId)
      if (!remainsActivePathBarrier) {
        manuallyCollapsedSessionsRef.current.delete(sessionId)
      }
      bounded.onExpandBranch(sessionId)
    }
    setExpandedSessions(newExpanded)
  }

  // Handle right click
  const keyboardMenuOpenedAtRef = useRef(Number.NEGATIVE_INFINITY)
  const handleContextMenu = (e: React.MouseEvent, sessionId: string) => {
    e.preventDefault()
    e.stopPropagation()
    // The ContextMenu key and Shift+F10 also dispatch `contextmenu`; the key handler already opened the menu.
    if (performance.now() - keyboardMenuOpenedAtRef.current < 1000) return
    setContextMenu({
      sessionId,
      point: { x: e.clientX, y: e.clientY },
      preferredPlacement: 'point',
    })
    void loadRelationParent(sessionId)
  }

  // Enter or Space on a focused row opens it, like a click; Shift+F10 or the ContextMenu key opens
  // its menu below the row.
  const handleRowKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, sessionId: string) => {
    if (e.target !== e.currentTarget) return
    if ((e.key === 'Enter' || e.key === ' ') && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat) {
      e.preventDefault()
      onSelectSession(sessionId)
      return
    }
    if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return
    e.preventDefault()
    e.stopPropagation()
    keyboardMenuOpenedAtRef.current = performance.now()
    const row = e.currentTarget
    setContextMenu({
      sessionId,
      anchor: row,
      preferredPlacement: 'bottom-start',
      returnFocus: row,
    })
    void loadRelationParent(sessionId)
  }

  // The row's menu button. Opened from the keyboard (a click without a pointer, detail 0), the
  // menu focuses its first item and gives focus back to the button when it closes.
  const handleMenuClick = (e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation()
    const button = e.currentTarget as HTMLElement
    const keyboard = e.detail === 0
    // Below the button, right-aligned to prevent overflow on mobile
    setContextMenu({
      sessionId,
      anchor: button,
      preferredPlacement: 'bottom-end',
      returnFocus: keyboard ? button : undefined,
    })
    void loadRelationParent(sessionId)
  }

  // API calls
  const deleteSession = async (sessionId: string, includeDescendants: boolean) => {
    if (deleteSubmitting) return
    try {
      setDeleteSubmitting(true)
      setDeleteError('')
      const token = getStoredAuthToken()
      const url = `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}`
      console.log('[DELETE] Sending request to:', url)
      console.log('[DELETE] Token:', token ? 'present' : 'missing')
      
      const response = await fetch(url, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ includeDescendants })
      })
      
      console.log('[DELETE] Response status:', response.status)
      console.log('[DELETE] Response ok:', response.ok)
      
      if (!response.ok) {
        const error = await response.json().catch(() => ({}))
        console.error('[DELETE] Error response:', error)
        setDeleteError(error.error || t('common.requestFailed', { status: response.status }))
      } else {
        console.log('[DELETE] Success')
        const result = await response.json().catch(() => ({}))
        const deleted = Array.isArray(result.deletedSessionIds) ? result.deletedSessionIds : [sessionId]
        dispatchSessionIdleDeleted(deleted)
        void clearPendingQueues(deleted).catch(() => {})
        setContextMenu(null)
        setDeleteConfirm(null)
        setDeleteIncludeDescendants(false)
      }
    } catch (err) {
      console.error('[DELETE] Exception:', err)
      setDeleteError(t('common.unreachable'))
    } finally {
      setDeleteSubmitting(false)
    }
  }

  const toggleArchive = async (sessionId: string, archived: boolean, includeDescendants: boolean = false) => {
    if (archiveActionRef.current) return
    archiveActionRef.current = true
    try {
      setArchiveSubmitting(true)
      setArchiveError('')
      const token = getStoredAuthToken()
      const url = `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/archive`
      console.log('[ARCHIVE] Sending request to:', url)
      console.log('[ARCHIVE] Token:', token ? 'present' : 'missing')
      console.log('[ARCHIVE] Body:', { archived, includeDescendants })
      
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ archived, includeDescendants })
      })
      
      console.log('[ARCHIVE] Response status:', response.status)
      console.log('[ARCHIVE] Response ok:', response.ok)
      
      if (!response.ok) {
        const error = await response.json().catch(() => ({}))
        console.error('[ARCHIVE] Error response:', error)
        const message = error.error || t('common.requestFailed', { status: response.status })
        if (archiveConfirm) setArchiveError(message)
        else alert(t('sessionList.error.archive', { error: message }))
      } else {
        console.log('[ARCHIVE] Success')
        setArchiveConfirm(null)
        setArchiveIncludeDescendants(false)
        setContextMenu(null)
      }
    } catch (err) {
      console.error('[ARCHIVE] Exception:', err)
      if (archiveConfirm) setArchiveError(t('common.unreachable'))
      else alert(t('sessionList.error.archiveUnreachable'))
    } finally {
      archiveActionRef.current = false
      setArchiveSubmitting(false)
    }
  }

  const openDeleteDialog = (sessionId: string) => {
    void loadDescendantSummary(sessionId)
    setDeleteConfirm(sessionId)
    setDeleteIncludeDescendants(false)
    setDeleteError('')
    setContextMenu(null)
  }

  // Archive from the row menu: ask once how many unarchived descendants the Session has.
  const archiveFromMenu = async (sessionId: string, isArchived: boolean) => {
    if (isArchived) { await toggleArchive(sessionId, false); return }
    if (archiveActionRef.current) return
    archiveActionRef.current = true
    try {
      let descendants: number
      try {
        descendants = await previewArchive([sessionId])
      } catch (error) {
        if (error instanceof TypeError) alert(t('sessionList.error.archiveUnreachable'))
        else alert(t('sessionList.error.archive', { error: error instanceof Error ? error.message : String(error) }))
        return
      }
      if (descendants > 0) {
        setArchiveConfirm({ sessionId, descendants })
        setArchiveIncludeDescendants(false)
        setArchiveError('')
        setContextMenu(null)
        return
      }
      archiveActionRef.current = false
      await toggleArchive(sessionId, true)
    } finally {
      archiveActionRef.current = false
    }
  }

  const togglePinned = async (sessionId: string, pinned: boolean) => {
    try {
      const token = getStoredAuthToken()
      const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/pin`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ pinned })
      })

      if (!response.ok) {
        const error = await response.json().catch(() => ({}))
        const message = error.error || t('common.unknownError')
        alert(pinned ? t('sessionList.error.pin', { error: message }) : t('sessionList.error.unpin', { error: message }))
      }
    } catch (err) {
      console.error('[PIN] Exception:', err)
      alert(pinned ? t('sessionList.error.pinUnreachable') : t('sessionList.error.unpinUnreachable'))
    }
    setContextMenu(null)
  }

  const copySessionId = async (sessionId: string) => {
    try {
      await copyTextToClipboard(sessionId)
    } catch (error) {
      console.error('Failed to copy session ID:', error)
    }
    setContextMenu(null)
  }

  const forkSession = async (sessionId: string) => {
    try {
      const token = getStoredAuthToken()
      const url = `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/fork`
      console.log('[FORK] Sending request to:', url)
      console.log('[FORK] Token:', token ? 'present' : 'missing')
      
      // The fork is named after its source, "<name> (fork)", in the user's language: its first input
      // is inherited, so it never receives an automatic title. A source still unnamed (its title is
      // the New session fallback) gives no name; automatic titling names the fork later.
      const source = sessionMap.get(sessionId)
      const named = !!source?.displayName?.trim() || !isGeneratedSessionName(sessionId)
      const displayName = named ? t('sessionList.forkName', { name: sessionDisplayTitle(source, sessionId) }) : undefined
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ displayName })
      })
      
      console.log('[FORK] Response status:', response.status)
      console.log('[FORK] Response ok:', response.ok)
      
      if (!response.ok) {
        const error = await response.json()
        console.error('[FORK] Error response:', error)
        // A fork races a freeze for transfer: explain it, and read the Agents again.
        if (error.code === 'agent_frozen') notifyAgentsChanged()
        alert(t('sessionList.error.fork', { error: error.code === 'agent_frozen' ? t('agentCreation.frozen') : error.error }))
      } else {
        const result = await response.json()
        console.log('[FORK] Success, new session:', result.newSessionId)
        onSelectSession(result.newSessionId)
      }
    } catch (err) {
      console.error('[FORK] Exception:', err)
      alert(t('sessionList.error.forkUnreachable'))
    }
    setContextMenu(null)
  }

  const promoteSession = async (sessionId: string, targetParentId?: string) => {
    const targetSession = sessionMap.get(sessionId)
    const failure = targetParentId ? t('sessionList.error.moveUp') : t('sessionList.error.promote')

    try {
      const token = getStoredAuthToken()
      const url = `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/promote`

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ targetParentId: targetParentId || null })
      })

      if (!response.ok) {
        const errorMessage = await formatPromoteApiError(response)
        alert(`${failure}\n\n${errorMessage}`)
      }
    } catch (err) {
      console.error('[PROMOTE] Exception:', err)
      alert(`${failure}\n\n${formatPromoteNetworkError(err, targetSession)}`)
    }
    setContextMenu(null)
  }

  const renameCurrentName = renameSessionId ? sessionMap.get(renameSessionId)?.displayName?.trim() || '' : ''
  const renameUnchanged = renameValue.trim() === renameCurrentName
  const openRenameDialog = (sessionId: string) => {
    const session = sessionMap.get(sessionId)
    setRenameSessionId(sessionId)
    setRenameValue(session?.displayName || '')
    setContextMenu(null)
  }

  const renameSession = async () => {
    if (!renameSessionId || renameSubmitting) return

    try {
      setRenameSubmitting(true)
      const token = getStoredAuthToken()
      const url = `${API_BASE_PATH}/sessions/${encodeURIComponent(renameSessionId)}/name`

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ name: renameValue })
      })

      if (!response.ok) {
        const error = await response.json().catch(() => ({}))
        alert(t('sessionList.error.rename', { error: error.error || t('common.unknownError') }))
        return
      }

      setRenameSessionId(null)
      setRenameValue('')
    } catch (err) {
      console.error('[RENAME] Exception:', err)
      alert(t('sessionList.error.renameUnreachable'))
    } finally {
      setRenameSubmitting(false)
    }
  }

  // Sections, not a tree level: members are level-0 rows, and the header's chevron and label
  // sit on the rows' disclosure and title columns. Pinned rows keep their own section above the
  // groups; each group lists its members in the current mode's order (an Agent group starts with
  // the Agent's main Session).
  const disclosureColumn = compact && viewMode !== 'flat-time' && !isFiltering
  // `Show N more`: the chevron sits in the disclosure column and the label on the
  // title column of the rows it continues. `contentX` is those rows' content start. `owner` names
  // the list being continued (a parent Session ID, `roots`, `pinned` or `group:<key>`), and with
  // `data-session-continuation` gives tests and tools a stable anchor independent of the copy.
  const continuationRow = (props: { onClick: () => void; label: string; contentX: number; owner: string; disabled?: boolean; attributes?: Record<string, string> }) => (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      data-session-continuation="more"
      data-session-continuation-owner={props.owner}
      {...props.attributes}
      className="flex w-full items-center gap-1.5 py-2 pr-2 text-left text-xs text-fw-text-muted hover:text-fw-text dark:hover:text-fw-text-strong"
      style={{ paddingLeft: `${props.contentX}px` }}
    >
      <span className="flex w-4 shrink-0 justify-center" aria-hidden="true">
        <ChevronDown className="h-3.5 w-3.5" />
      </span>
      {props.label}
    </button>
  )
  const renderPinnedSection = (pinnedRoots: Session[], showMore: boolean) => (
    <section aria-label={t('sessionList.section.pinned')} data-session-section="pinned" className="mb-2">
      <SessionListSectionHeader label={t('sessionList.section.pinned')} disclosureColumn={disclosureColumn} collapsed={pinnedCollapsed} onToggle={togglePinnedCollapsed} toggleLabel={pinnedCollapsed ? t('sessionList.section.expandPinned') : t('sessionList.section.collapsePinned')} count={pinnedCollapsed ? pinnedRoots.length : undefined} />
      {!pinnedCollapsed && pinnedRoots.map(session => renderSession(session))}
      {!pinnedCollapsed && showMore && bounded.hasMoreRoots && (
        continuationRow({ onClick: bounded.onLoadMoreRoots, label: t('sessionList.showMore', { count: MORE_VISIBLE_ROOTS_STEP }), contentX: SESSION_ROW_PADDING_PX, owner: 'pinned' })
      )}
    </section>
  )
  const renderQuestionSection = () => questionRoots.length > 0 && (
    // Focusable only programmatically: the scroll-back hint moves focus here.
    <section ref={setQuestionSection} tabIndex={-1} aria-label={t('sessionList.section.questions')} data-session-section="questions" className="mb-2 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
      <SessionListSectionHeader label={t('sessionList.section.questions')} disclosureColumn={disclosureColumn} />
      {questionRoots.map(session => renderSession(session))}
    </section>
  )
  const renderGroups = ({ byGroup, ungrouped }: { byGroup: Map<string, string[]>; ungrouped: string[] }) => {
    const view = groupView!
    const pinnedRoots = visibleRootSessions.filter(session => session.pinned)
    const rootFor = (id: string) => sessionMap.get(id)
    return (
      <>
        {pinnedRoots.length > 0 && renderPinnedSection(pinnedRoots, true)}
        {view.groups.map(group => {
          const members = (byGroup.get(group.key) || []).map(rootFor).filter((session): session is Session => !!session)
          const page = view.pages.get(group.key)
          // Like a branch, a group without recently active members (and not holding the current
          // Session's path) renders collapsed with its count until opened by hand.
          const disclosure = view.disclosure.get(group.key)
          const collapsed = disclosure === 'collapsed' || (disclosure !== 'expanded' && members.length === 0)
          const remaining = page ? Math.max(0, Math.min(GROUP_PAGE_STEP, page.total - page.ids.length)) : 0
          const agentGroup = view.grouping === 'agent'
          const label = !agentGroup ? group.label : canWork(group.key) ? agentName(group.key) : `${agentName(group.key)} · ${t('members.chatOnly')}`
          return (
            <section key={group.key} aria-label={label} data-session-group={group.key} data-session-group-kind={view.grouping} className="mb-1">
              <SessionListSectionHeader
                label={label}
                disclosureColumn={disclosureColumn}
                collapsed={collapsed}
                onToggle={() => collapsed ? view.expandGroup(group.key) : view.collapseGroup(group.key)}
                toggleLabel={collapsed ? t('sessionList.group.expand', { label }) : t('sessionList.group.collapse', { label })}
                title={agentGroup ? (label === group.key ? t('common.agentLabel', { agent: group.key }) : t('common.agentNamedLabel', { name: label, agent: group.key })) : group.key === label ? t('common.nodeLabel', { node: group.key }) : t('sessionList.group.nodeWithId', { label, node: group.key })}
                count={group.count}
                toggleAttributes={{ 'data-session-group-toggle': group.key }}
                labelAttributes={{ 'data-session-group-label': '' }}
                onContextMenu={agentGroup && canWork(group.key) && (onOpenAgentSettings || onRequestSession) ? event => { event.preventDefault(); setGroupMenu({ agent: group.key, x: event.clientX, y: event.clientY }) } : undefined}
                status={!agentGroup ? (
                  <span
                    role="img"
                    data-session-group-online={group.online ? 'true' : 'false'}
                    aria-label={group.online ? t('common.online') : t('common.offline')}
                    title={group.online ? t('common.online') : t('common.offline')}
                    className={`h-2 w-2 shrink-0 rounded-full ${group.online ? 'bg-fw-success' : 'bg-fw-text-muted/50'}`}
                  />
                ) : frozenAgents.has(group.key) ? (
                  <Snowflake role="img" data-session-group-frozen aria-label={t('systemAgents.row.frozenForTransfer')} className="h-3 w-3 shrink-0 text-fw-info">
                    <title>{t('systemAgents.row.frozenForTransfer')}</title>
                  </Snowflake>
                ) : undefined}
                actions={agentGroup && canWork(group.key) && onRequestSession ? (
                  <button
                    type="button"
                    onClick={() => onRequestSession({ agent: group.key })}
                    // A frozen Agent takes no new Sessions; the tooltip says why.
                    disabled={frozenAgents.has(group.key)}
                    aria-label={t('sessionList.group.newSession', { agent: label })}
                    {...tooltip({ detail: frozenAgents.has(group.key) ? t('agentCreation.frozen') : undefined })}
                    data-session-group-create={group.key}
                    className="mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-fw-text-muted opacity-0 hover:bg-fw-selected hover:text-fw-text-strong focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/40 group-hover/header:opacity-100 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-fw-text-muted"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                ) : undefined}
              />
              {!collapsed && members.map(session => renderSession(session, 0, null, false, agentGroup))}
              {!collapsed && remaining > 0 && (
                continuationRow({ onClick: () => view.loadMoreGroup(group.key), label: t('sessionList.showMore', { count: remaining }), contentX: SESSION_ROW_PADDING_PX, owner: `group:${group.key}`, attributes: { 'data-session-group-more': group.key } })
              )}
            </section>
          )
        })}
        {ungrouped.map(id => rootFor(id)).filter((session): session is Session => !!session).map(session => renderSession(session))}
      </>
    )
  }

  const renderSession = (session: Session, level: number = 0, parentSession: Session | null = null, lastInBranch = false, inAgentGroup = false) => {
    const children = childrenMap.get(session.id) || []
    const boundedChildPage = bounded.childPages.get(session.id)
    const branchLoadState = bounded.branchLoadStates.get(session.id)
    const childDisclosure = getSessionListChildDisclosure({
      boundedTotal: boundedChildPage?.total,
      itemTotal: session.childTotal,
      allowTree: !isFiltering && viewMode !== 'flat-time',
    })
    const childTotal = childDisclosure.total
    const hasChildren = childDisclosure.canExpand
    const descendantBusyCount = bounded.descendantBusy.get(session.id) ?? descendantSummaries.get(session.id)?.busy ?? 0
    // A loaded window without rows (no child was active recently) renders collapsed, so old
    // branches add no rows; expanding it by hand asks for its most recent children.
    const emptyWindow = !!boundedChildPage && !branchLoadState && children.length === 0
    const isExpanded = isFiltering || (expandedSessions.has(session.id) && !emptyWindow)
    const hiddenCount = childTotal === null ? 0 : Math.max(0, childTotal - children.length)
    const branchAwaitingLoad = !boundedChildPage && !branchLoadState
    const showBranchLoading = (branchLoadState?.status === 'loading' || branchAwaitingLoad) && children.length === 0
    const showBranchRetry = branchLoadState?.status === 'error'
    const showMoreChildren = hiddenCount > 0 && !!boundedChildPage && !showBranchLoading && !showBranchRetry
    const contentPaddingLeft = `${12 + level * 16}px`

    // Get display ID (with parent prefix removed if applicable)
    const isDirectChild = !!parentSession && resolveSessionId(session.parentSessionId) === parentSession.id
    const displayId = getSessionListDisplayId(session.id, parentSession?.id, isDirectChild)
    const title = sessionDisplayTitle(session, displayId)
    // Top-level rows and children of another Agent's Session name their Agent, except inside an Agent group.
    const agentTagId = showAgentTags && !inAgentGroup ? getSessionListAgentTag(session, title, parentSession) : null
    const agentTag = agentTagId ? { id: agentTagId, label: agentName(agentTagId) } : null
    const isCurrentSession = resolvedCurrentSessionId === session.id
    // While the row menu is open its row is outlined, so it's clear what the menu acts on.
    const isMenuTarget = contextMenu?.sessionId === session.id
    const disableSidebarDrop = !draggingSessionId
      || !sessionDragEnabled
      || isFiltering
      || !allowParentDrop
      || draggingPinnedSession
      || !!session.pinned
      || draggingSessionId === session.id
      || isDescendantOf(session.id, draggingSessionId)
      // A drop across groups would change a Session's Agent or Node.
      || !!draggingSessionId && rowGroupKeys.get(session.id) !== rowGroupKeys.get(draggingSessionId)

    const disclosureButton = hasChildren && (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          toggleExpand(session.id, isExpanded)
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className="inline-flex h-6 w-4 items-center justify-center rounded text-left text-fw-text-muted hover:text-fw-text focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/40 dark:text-fw-text-muted dark:hover:text-fw-text-strong"
        {...tooltip({ name: [
          isExpanded ? t('sessionList.children.collapse') : t('sessionList.children.expand'),
          childTotal === null ? t('sessionList.children.unknown') : t('sessionList.children.count', { count: childTotal }),
          ...(descendantBusyCount ? [t('sessionList.children.active', { count: descendantBusyCount })] : []),
        ].join(' · '), describe: true })}
        aria-label={isExpanded ? t('sessionList.children.collapse') : t('sessionList.children.expand')}
        aria-expanded={isExpanded}
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          {isExpanded ? (
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          ) : (
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          )}
        </svg>
        <span className="sr-only">{childTotal === null ? t('sessionList.children.unknown') : t('sessionList.children.count', { count: childTotal })}</span>
      </button>
    )
    // Normal rows only; Detailed rows draw their own children control (SessionRowContent).
    const disclosure = hasChildren && compact && (
      <div className="session-compact-disclosure w-4 shrink-0 flex items-center">{disclosureButton}</div>
    )
    const treeColumn = viewMode !== 'flat-time' && !isFiltering

    // Tree lines: every expanded branch has one continuous vertical line under its parent's
    // disclosure. Children join it with a short horizontal connector. The line ends at the
    // middle of the branch's last row.
    const rowGap = 2
    const lineX = (lineLevel: number) => 20 + lineLevel * 16
    const trunk = (lineLevel: number, owner: string) => (
      <span aria-hidden="true" data-session-branch-line={owner} className="pointer-events-none absolute inset-y-0 z-[1] w-px bg-fw-border-strong" style={{ left: `${lineX(lineLevel)}px` }} />
    )
    // Drawn inside a row: the last row's part of the line, and the child's connector. The
    // connector meets the title line (the row middle in Normal density) and stops short of the
    // row's content.
    const connectorY = compact ? '50%' : '15px'
    // One length for every connector: it ends where a disclosure can appear, so rows match whether or not theirs is shown.
    const connectorWidth = 6
    const rowConnector = parentSession ? (
      lastInBranch
          ? <span aria-hidden="true" data-session-branch-line={parentSession.id} data-session-branch-connector className="pointer-events-none absolute z-[1] rounded-bl border-b border-l border-fw-border-strong" style={{ left: `${lineX(level - 1)}px`, top: `-${rowGap}px`, width: `${connectorWidth}px`, height: `calc(${connectorY} + ${rowGap + 1}px)` }} />
          : <span aria-hidden="true" data-session-branch-connector className="pointer-events-none absolute z-[1] h-px bg-fw-border-strong" style={{ left: `${lineX(level - 1)}px`, top: connectorY, width: `${connectorWidth}px` }} />
    ) : null
    const auxRows = [
      showBranchLoading && 'loading',
      showBranchRetry && 'retry',
      showMoreChildren && 'more',
    ].filter(Boolean) as string[]
    // Loading, retry and continuation rows continue the line without a connector.
    const branchRow = (key: string, content: ReactNode) => (
      <div key={key} className="relative">
        {key === auxRows[auxRows.length - 1]
          ? <span aria-hidden="true" data-session-branch-line={session.id} className="pointer-events-none absolute top-0 bottom-1/2 z-[1] w-px bg-fw-border-strong" style={{ left: `${lineX(level)}px` }} />
          : trunk(level, session.id)}
        {content}
      </div>
    )
    return (
      <div
        key={session.id}
        className="relative flow-root"
      >
        {parentSession && !lastInBranch && trunk(level - 1, parentSession.id)}
        <DraggableSessionRow
          session={session}
          className={`group session-row relative flex items-center rounded cursor-pointer active:cursor-grabbing mt-0.5 ${compact ? 'session-row-compact' : ''} ${
            isCurrentSession
              ? 'bg-fw-accent-surface dark:bg-fw-accent-surface-strong/30'
              : isMenuTarget ? 'bg-fw-hover' : 'hover:bg-fw-hover dark:hover:bg-fw-hover'
          } ${isMenuTarget ? 'ring-1 ring-inset ring-fw-accent-border' : ''} ${session.archived ? 'opacity-70' : ''}`}
          current={isCurrentSession}
          menuTarget={isMenuTarget}
          onClick={() => onSelectSession(session.id)}
          onDoubleClick={() => onKeepSession?.(session.id)}
          onContextMenu={(e) => handleContextMenu(e, session.id)}
          onKeyDown={(e) => handleRowKeyDown(e, session.id)}
          setRowRef={(node) => { if (node) sessionRefs.current.set(session.id, node); else sessionRefs.current.delete(session.id) }}
          dragEnabled={sessionDragEnabled}
          preview={
            <div className={`session-row ${compact ? 'session-row-compact' : ''} pointer-events-none flex w-full items-center rounded bg-fw-surface shadow-lg ring-1 ring-fw-border`}>
              <SessionRowContent
                preview
                session={session}
                title={title}
                compact={compact}
                agentTag={agentTag}
                agentName={session.agent ? agentName(session.agent) : undefined}
                paddingLeft="12px"
                displayId={displayId}
                detailedFields={detailedFields}
                disclosureColumn={treeColumn}
                now={detailedNow}
                childTotal={hasChildren ? childTotal : null}
                isExpanded={isExpanded}
                descendantBusyCount={descendantBusyCount}
              />
            </div>
          }
        >
          <>
            {rowConnector}
              {allowParentDrop && <SessionRowDropLayer session={session} disabled={disableSidebarDrop} />}
              <SessionRowContent
                session={session}
                title={title}
                compact={compact}
                agentTag={agentTag}
                agentName={session.agent ? agentName(session.agent) : undefined}
                paddingLeft={contentPaddingLeft}
                displayId={displayId}
                leading={compact ? (hasChildren ? disclosure : treeColumn ? <span className="session-compact-disclosure w-4 shrink-0" aria-hidden="true" /> : null) : undefined}
                childTotal={hasChildren ? childTotal : null}
                isExpanded={isExpanded}
                onToggleChildren={() => toggleExpand(session.id, isExpanded)}
                disclosureColumn={treeColumn}
                detailedFields={detailedFields}
                now={detailedNow}
                newResult={newResultIds.has(session.id)}
                descendantBusyCount={descendantBusyCount}
                mobileList={mobileList}
              />
              {/* The same menu owns row actions everywhere. Touch devices and the mobile list keep the
                  ⋮ button in the row; with a mouse a ⋯ button covers the row's end while the row is
                  hovered, focused, current or its menu is open. Right-click, Shift+F10 and the
                  ContextMenu key open it too. */}
              <button
                onClick={(e) => handleMenuClick(e, session.id)}
                onPointerDown={(e) => e.stopPropagation()}
                className={`session-menu-trigger ${overlayMenuTrigger ? 'session-menu-trigger-overlay h-7 w-7 rounded-fw-sm' : 'h-10 w-8 rounded-md'} inline-flex shrink-0 items-center justify-center text-fw-text-muted hover:text-fw-text-strong hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring`}
                type="button"
                aria-label={t('sessionList.row.moreOptionsFor', { name: title })}
                aria-haspopup="menu"
                aria-expanded={isMenuTarget}
                data-tooltip={t('sessionList.row.moreOptions')}
              >
                {overlayMenuTrigger ? <MoreHorizontal className="w-4 h-4" /> : <MoreVertical className="w-4 h-4" />}
              </button>
          </>
        </DraggableSessionRow>

        {hasChildren && isExpanded && (
          <div>
            {children.map((child, index) => renderSession(child, level + 1, session, index === children.length - 1 && auxRows.length === 0, inAgentGroup))}
            {showBranchLoading && branchRow('loading', (
              <div
                data-session-branch-loading={session.id}
                aria-live="polite"
                className="p-2 text-xs text-fw-text-muted"
                style={{ paddingLeft: `${28 + (level + 1) * 16}px` }}
              >
                {t('sessionList.children.loading')}
              </div>
            ))}
            {showBranchRetry && branchRow('retry', (
              <button
                type="button"
                data-session-branch-retry={session.id}
                onClick={(event) => { event.stopPropagation(); bounded.onRetryBranch(session.id) }}
                onPointerDown={(event) => event.stopPropagation()}
                className="w-full p-2 text-left text-xs text-fw-danger hover:text-fw-danger dark:text-fw-danger dark:hover:text-fw-danger"
                style={{ paddingLeft: `${28 + (level + 1) * 16}px` }}
                {...tooltip({ detail: branchLoadState?.message || t('sessionList.children.loadFailed') })}
              >
                {branchLoadState?.status === 'error'
                  ? children.length ? t('sessionList.children.retryMore') : t('sessionList.children.retry')
                  : null}
              </button>
            ))}
            {showMoreChildren && branchRow('more', (
              continuationRow({
                onClick: () => bounded.onLoadMoreChildren(session.id),
                disabled: branchLoadState?.status === 'loading',
                label: branchLoadState?.status === 'loading' ? t('common.loading')
                  : t('sessionList.showMore', { count: Math.min(hiddenCount, MORE_VISIBLE_CHILDREN_STEP) }),
                contentX: SESSION_ROW_PADDING_PX + (level + 1) * 16,
                owner: session.id,
              })
            ))}
          </div>
        )}
      </div>
    )
  }

  const runtimeSwitchMenu = contextMenu && !isMember()
    ? buildRuntimeSwitchMenu(sessionMap.get(contextMenu.sessionId), switchRuntimeChoices)
    : null
  const contextMenuEntries: ContextMenuEntry[] = contextMenu ? (() => {
    const session = sessionMap.get(contextMenu.sessionId)
    const isArchived = session?.archived || false
    const isPinned = session?.pinned || false
    const idleNotificationMode = idleNotificationModes[contextMenu.sessionId]
    const hasParent = !!session?.parentSessionId
    const parentSession = hasParent ? sessionMap.get(session!.parentSessionId!) : undefined
    const grandparentId = parentSession?.parentSessionId || undefined

    const runtimeSwitchEntries: ContextMenuEntry[] = []
    if (runtimeSwitchMenu) {
      const blockedKey = runtimeSwitchMenu.blocked ? RUNTIME_SWITCH_BLOCK_KEYS[runtimeSwitchMenu.blocked] : null
      runtimeSwitchEntries.push({
        key: 'switch-runtime',
        icon: <ArrowRightLeft size={14} />,
        label: t('sessionList.menu.switchRuntime'),
        value: runtimeSwitchMenu.currentLabel,
        disabled: blockedKey !== null,
        disabledNote: blockedKey ? 'runtime-switch-blocked' : undefined,
        submenu: runtimeSwitchMenu.targets.map(target => ({
          key: `runtime-option-${target.value}`,
          label: target.available ? target.label : t('agentCreation.runtimeUnavailableOption', { name: target.label }),
          checked: target.current,
          selection: 'radio' as const,
          disabled: target.current || !target.available,
          onSelect: target.current || !target.available ? undefined : () => {
            setContextMenu(null)
            setRuntimeSwitchPrompt({
              sessionId: contextMenu.sessionId,
              fromLabel: runtimeSwitchMenu.currentLabel,
              target,
            })
          },
        })),
      })
      if (blockedKey) runtimeSwitchEntries.push({ key: 'runtime-switch-blocked', type: 'note' as const, label: t(blockedKey) })
    }

    // Off / next time / every time: choosing the current mode keeps it, Off turns the current one off.
    const chooseNotifyMode = (mode: SessionIdleNotificationMode | null) => {
      if (!onToggleIdleNotificationMode) return
      if (mode === null) { if (idleNotificationMode) onToggleIdleNotificationMode(contextMenu.sessionId, idleNotificationMode) }
      else if (idleNotificationMode !== mode) onToggleIdleNotificationMode(contextMenu.sessionId, mode)
    }
    const notifyModes = [
      { key: 'off', mode: null, label: t('sessionList.menu.notify.off') },
      { key: 'once', mode: 'once', label: t('sessionList.menu.notify.once') },
      { key: 'always', mode: 'always', label: t('sessionList.menu.notify.always') },
    ] as const
    const moveEntries: ContextMenuEntry[] = [
      ...(hasParent && grandparentId && !isPinned ? [{
        key: 'promote-up',
        icon: <ArrowUpFromDot size={14} />,
        label: t('sessionList.menu.moveUp'),
        onSelect: () => { void promoteSession(contextMenu.sessionId, grandparentId) },
      }] : []),
      ...(hasParent && !isPinned ? [{
        key: 'promote',
        icon: <ArrowUpFromDot size={14} />,
        label: t('sessionList.menu.promote'),
        onSelect: () => { void promoteSession(contextMenu.sessionId) },
      }] : []),
    ]

    // Groups by purpose: the row itself, new work from it, notification, its place in the tree,
    // and its lifecycle with the destructive action last.
    const items: ContextMenuEntry[] = [
      {
        key: 'pin',
        icon: isPinned ? <PinOff size={14} /> : <Pin size={14} />,
        label: isPinned ? t('sessionList.menu.unpin') : t('sessionList.menu.pin'),
        onSelect: () => { void togglePinned(contextMenu.sessionId, !isPinned) },
      },
      {
        key: 'rename',
        icon: <Pencil size={14} />,
        label: t('sessionList.menu.rename'),
        onSelect: () => openRenameDialog(contextMenu.sessionId),
      },
      {
        key: 'copy-id',
        icon: <Copy size={14} />,
        label: t('sessionList.menu.copyId'),
        onSelect: () => { void copySessionId(contextMenu.sessionId) },
      },
      ...runtimeSwitchEntries,
      { key: 'divider-work', type: 'separator' },
      {
        key: 'fork',
        icon: <GitFork size={14} />,
        label: t('sessionList.menu.fork'),
        // A fork is a new Session of the same Agent, which a frozen Agent refuses.
        disabled: frozenAgents.has(session?.agent || 'main'),
        title: frozenAgents.has(session?.agent || 'main') ? t('agentCreation.frozen') : undefined,
        onSelect: () => { void forkSession(contextMenu.sessionId) },
      },
      ...(onRequestSession ? [{
        key: 'create-child',
        icon: <SquarePlus size={14} />,
        label: t('sessionList.menu.createChild'),
        onSelect: () => {
          setContextMenu(null)
          onRequestSession({ parent: { sessionId: contextMenu.sessionId, label: sessionDisplayTitle(session, contextMenu.sessionId), agent: session?.agent, node: session?.currentNode }, agent: session?.agent })
        },
      }] : []),
      {
        key: 'review',
        icon: <Lightbulb size={14} />,
        label: t('proposals.review.sessionAction'),
        onSelect: () => {
          // The Session's review bar starts it and shows its progress.
          requestSessionReview(contextMenu.sessionId)
          onSelectSession(contextMenu.sessionId)
        },
      },
      { key: 'divider-notify', type: 'separator' },
      {
        key: 'idle-notification',
        icon: idleNotificationMode
          ? <BellRing size={14} className="text-fw-accent dark:text-fw-accent" />
          : <Bell size={14} />,
        label: t('sessionList.menu.notifyIdle'),
        value: notifyModes.find(item => item.mode === (idleNotificationMode ?? null))?.label,
        disabled: !onToggleIdleNotificationMode,
        submenu: notifyModes.map(item => ({
          key: `notify-${item.key}`,
          label: item.label,
          checked: (idleNotificationMode ?? null) === item.mode,
          selection: 'radio' as const,
          onSelect: () => chooseNotifyMode(item.mode),
        })),
      },
      ...(moveEntries.length ? [{ key: 'divider-move', type: 'separator' as const }, ...moveEntries] : []),
      { key: 'divider-lifecycle', type: 'separator' },
      {
        key: 'archive',
        icon: isArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />,
        label: isArchived ? t('sessionList.menu.unarchive') : t('sessionList.menu.archive'),
        onSelect: () => { void archiveFromMenu(contextMenu.sessionId, isArchived) },
      },
      {
        key: 'delete',
        icon: <Trash2 size={14} />,
        label: t('sessionList.menu.delete'),
        danger: true,
        onSelect: () => openDeleteDialog(contextMenu.sessionId),
      },
    ]
    if (!isMember()) return items
    return items.filter(item => item.key === 'copy-id' || item.key === 'idle-notification' ||
      canWork(session?.agent) && ['rename', 'divider-work', 'fork', 'create-child', 'divider-notify'].includes(item.key))
  })() : []

  const deleteDescendantCount = deleteConfirm ? descendantSummaries.get(deleteConfirm)?.total || 0 : 0
  const archiveDescendantCount = archiveConfirm?.descendants || 0
  const deleteDescendantSummaryLoading = !!deleteConfirm && descendantSummaryLoading.has(deleteConfirm)
  const effectiveDeleteIncludeDescendants = deleteIncludeDescendants && deleteDescendantCount > 0
  const effectiveArchiveIncludeDescendants = archiveIncludeDescendants && archiveDescendantCount > 0
  useEffect(() => {
    if (deleteConfirm && deleteDescendantCount === 0 && deleteIncludeDescendants) {
      setDeleteIncludeDescendants(false)
    }
  }, [deleteConfirm, deleteDescendantCount, deleteIncludeDescendants])
  useEffect(() => {
    if (archiveConfirm && archiveDescendantCount === 0 && archiveIncludeDescendants) {
      setArchiveIncludeDescendants(false)
    }
  }, [archiveConfirm, archiveDescendantCount, archiveIncludeDescendants])
  const customMobileHeader = mobileList && mobileHeaderActions !== undefined
  // One display menu on desktop and mobile: list mode, grouping (desktop) and row density.
  const displayEntries: ContextMenuEntry[] = [
    {key: 'head-view', type: 'header', label: t('sessionList.view.header')},
    ...SESSION_LIST_VIEW_MODES.map(mode => ({key: mode, label: t(SESSION_LIST_VIEW_MODE_LABELS[mode]), detail: t(SESSION_LIST_VIEW_MODE_DETAILS[mode]), checked: mode === viewMode, selection: 'radio' as const, onSelect: () => setViewPreference(current => ({...current, mode}))})),
    ...(groupView && !mobileList ? [
      {key: 'head-group', type: 'header' as const, label: t('sessionList.group.header')},
      ...(['none', 'agent', 'node'] as const).map(value => ({ key: `group-${value}`, label: t(SESSION_LIST_GROUPING_LABELS[value]), checked: groupView.grouping === value, selection: 'radio' as const, onSelect: () => selectGrouping(value) })),
    ] : []),
    {key: 'head-rows', type: 'header', label: t('sessionList.rows.header')},
    {key: 'density', label: t('sessionList.rows.detailed'), checked: !compact, onSelect: toggleCompact},
    {
      key: 'detailed-fields',
      label: t('sessionList.rows.fields'),
      disabled: compact,
      submenu: [
        {key: 'field-status', label: t(SESSION_LIST_DETAILED_FIELD_LABEL_KEYS.status), checked: detailedFields.status, keepOpen: true, onSelect: () => toggleDetailedField('status')},
        {key: 'field-divider', type: 'separator' as const},
        ...SESSION_LIST_DETAILED_FIELDS.map(field => ({
          key: `field-${field}`,
          label: t(SESSION_LIST_DETAILED_FIELD_LABEL_KEYS[field]),
          checked: detailedFields[field],
          keepOpen: true,
          onSelect: () => toggleDetailedField(field),
        })),
      ],
    },
  ]


  return (
    <>
      <div className={`relative flex h-full min-h-0 flex-col ${customMobileHeader ? 'mobile-page-root' : ''}`} data-session-list-density={compact ? 'normal' : 'detailed'} data-session-list-mode={viewMode} data-session-list-mobile={mobileList || undefined}>
        {customMobileHeader ? <MobilePageHeader title={t('sessionList.mobileTitle')} actions={<>
          {/* The Search page is the search: the list itself doesn't filter on mobile. */}
          {onOpenSearch && <button type="button" aria-label={t('globalSearch.field')} data-mobile-open-search onClick={() => onOpenSearch()} className="mobile-header-circle"><Search size={20} /></button>}
          <button ref={mobileViewRef} type="button" aria-label={t('sessionList.display.label')} aria-haspopup="menu" aria-expanded={!!mobileViewAnchor} onClick={() => setMobileViewAnchor(mobileViewRef.current)} className="mobile-header-circle"><SlidersHorizontal size={20} /></button>
          {mobileHeaderActions}
        </>} /> : (
        <div data-session-list-toolbar className={`shrink-0 bg-fw-surface/95 dark:bg-fw-surface/95 ${toolbarContainerClassName}`}>
          <div className="flex items-center gap-1.5">
            {onOpenSearch ? (
              <button
                type="button"
                onClick={() => onOpenSearch()}
                onKeyDown={event => {
                  // Typing on the field opens search with that character.
                  if (event.key.length !== 1 || event.key === ' ' || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  onOpenSearch(event.key)
                }}
                data-global-search-field
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-fw-border bg-fw-surface py-1 pl-2.5 pr-1.5 text-left text-sm text-fw-text-muted outline-none transition hover:border-fw-accent-border focus-visible:border-fw-accent-border focus-visible:ring-2 focus-visible:ring-fw-focus-ring/20 dark:bg-fw-canvas"
              >
                <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t('globalSearch.field')}</span>
                <kbd className="shrink-0 rounded border border-fw-border bg-fw-surface-sunken px-1 font-sans text-[11px] leading-4 text-fw-text-muted">{workbenchShortcutLabel('open-search')}</kbd>
              </button>
            ) : <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-fw-text-muted" />
              <input
                type="search"
                value={filterText}
                onChange={(e) => setFilterText(e.currentTarget.value)}
                placeholder={t('sessionList.search')}
                aria-label={t('sessionList.search')}
                className="w-full rounded-lg border border-fw-border bg-fw-surface py-1 pl-8 pr-8 text-sm text-fw-text-strong outline-none transition placeholder:text-fw-text-muted focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 dark:border-fw-border dark:bg-fw-canvas dark:text-fw-text-strong dark:placeholder:text-fw-text-muted dark:focus:border-fw-accent-border"
              />
              {filterText && (
                <button
                  type="button"
                  onClick={() => setFilterText('')}
                  className="absolute inset-y-0 right-1.5 my-auto inline-flex h-6 w-6 items-center justify-center rounded text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-muted dark:hover:bg-fw-hover dark:hover:text-fw-text-strong"
                  aria-label={t('sessionList.clearSearch')}
                  data-tooltip={t('sessionList.clearSearchTitle')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>}
            {toolbarActions}
            <button
              ref={displayButtonRef}
              type="button"
              onClick={() => setDisplayAnchor(displayButtonRef.current)}
              aria-label={t('sessionList.display.label')}
              aria-haspopup="menu"
              aria-expanded={!!displayAnchor}
              data-session-list-display-options
              data-session-list-grouping={groupView?.grouping}
              data-tooltip={t('sessionList.display.title')}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-fw-border bg-fw-surface text-fw-text-muted transition hover:border-fw-accent-border hover:text-fw-accent focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/30 dark:border-fw-border dark:bg-fw-canvas dark:text-fw-text"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          </div>
          {/* Only a child Session can move to the top level; a root Session is already there. */}
          <SidebarRootDropZone visible={sessionDragEnabled && !!draggingSessionId && allowParentDrop && !!sessionMap.get(draggingSessionId)?.parentSessionId} disabled={!sessionDragEnabled || isFiltering || draggingPinnedSession} />
        </div>

        )}
        <ContextMenu open={!!displayAnchor} entries={displayEntries} anchor={displayAnchor} preferredPlacement="bottom-end" onClose={() => { setDisplayAnchor(null); displayButtonRef.current?.focus({ preventScroll: true }) }} />
        <ContextMenu open={!!mobileViewAnchor} entries={displayEntries} anchor={mobileViewAnchor} preferredPlacement="bottom-end" title={t('sessionList.display.label')} onClose={() => {setMobileViewAnchor(null); mobileViewRef.current?.focus({preventScroll:true})}} />
        <div className="relative flex min-h-0 flex-1 flex-col">
          <SessionListQuestionHint currentSession={resolvedCurrentSessionId} scroller={listScroller} section={questionSection} count={questionRoots.length} />
          <div ref={setListScroller} className="min-h-0 flex-1 touch-pan-y overflow-y-auto" data-session-list-scroll-container>
            <div className={listContainerClassName}>
              {rootSessions.length > 0 || (groupedRoots && groupView!.groups.length > 0) ? (
                <>
                  {renderQuestionSection()}
                  {groupedRoots ? renderGroups(groupedRoots) : [
                    { label: t('sessionList.section.pinned'), pinned: true },
                    { label: t('sessionList.section.sessions'), pinned: false },
                  ].map(({ label, pinned }) => {
                    // Partition existing visible roots only: pinned descendants are already
                    // elevated by visibleParentMap, and each root retains its subtree.
                    const sectionRoots = visibleRootSessions.filter(session => !!session.pinned === pinned)
                    return sectionRoots.length > 0 ? (
                      <section key={pinned ? 'pinned' : 'sessions'} aria-label={label} data-session-section={pinned ? 'pinned' : 'sessions'} className="mb-2 last:mb-0">
                        {pinned
                          ? <SessionListSectionHeader label={label} disclosureColumn={disclosureColumn} collapsed={pinnedCollapsed} onToggle={togglePinnedCollapsed} toggleLabel={pinnedCollapsed ? t('sessionList.section.expandPinned') : t('sessionList.section.collapsePinned')} count={pinnedCollapsed ? sectionRoots.length : undefined} />
                          : <SessionListSectionHeader label={label} disclosureColumn={disclosureColumn} />}
                        {!(pinned && pinnedCollapsed) && sectionRoots.map(session => renderSession(session))}
                      </section>
                    ) : null
                  })}
                  {!groupedRoots && bounded.hasMoreRoots && (
                    continuationRow({ onClick: bounded.onLoadMoreRoots, label: t('sessionList.showMore', { count: MORE_VISIBLE_ROOTS_STEP }), contentX: SESSION_ROW_PADDING_PX, owner: 'roots' })
                  )}
                </>
              ) : bounded.loadState.status === 'loading' ? (
                <SessionListLoading />
              ) : bounded.loadState.status === 'error' ? (
                <div role="alert" data-session-list-load-error className="px-2 py-6 text-center text-sm text-fw-text-muted">
                  {isFiltering ? t('sessionList.searchFailed') : t('sessionList.loadFailed')}
                  <button type="button" data-session-list-retry onClick={bounded.onRetryLoad}
                    className="mt-2 block w-full rounded-md px-2 py-1 text-sm font-medium text-fw-accent hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
                    {t('common.retry')}
                  </button>
                </div>
              ) : (
                <div className="px-2 py-6 text-center text-sm text-fw-text-muted">
                  {isFiltering ? t('sessionList.noMatches') : t('sessionList.empty')}
                  {!isFiltering && onStartSession && (
                    <button type="button" data-session-list-start onClick={onStartSession}
                      className="mt-2 block w-full rounded-md px-2 py-1 text-sm font-medium text-fw-accent hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
                      {t('sessionList.start')}
                    </button>
                  )}
                </div>
              )}
            </div>
  </div>
        </div>
      </div>

      <ContextMenu
        open={!!groupMenu}
        entries={groupMenu ? [
          ...(onRequestSession ? [{ key: 'new-session', icon: <Plus size={14} />, label: t('sidebar.newSession'), disabled: frozenAgents.has(groupMenu.agent), onSelect: () => { onRequestSession({ agent: groupMenu.agent }) } }] : []),
          ...(onOpenAgentSettings ? [{ key: 'agent-settings', icon: <Settings size={14} />, label: t('sessionList.group.agentSettings'), onSelect: () => { onOpenAgentSettings(groupMenu.agent) } }] : []),
          // A frozen Agent: why New session is unavailable, and the way out.
          ...(frozenAgents.has(groupMenu.agent) ? [
            { key: 'frozen-separator', type: 'separator' as const },
            { key: 'frozen', type: 'note' as const, label: t('agentCreation.frozen') },
            { key: 'unfreeze', icon: <Snowflake size={14} />, label: t('agentTransfers.unfreeze'), onSelect: () => { void unfreeze.unfreeze(groupMenu.agent, agentName(groupMenu.agent)) } },
          ] : []),
        ] : []}
        point={groupMenu ? { x: groupMenu.x, y: groupMenu.y } : null}
        preferredPlacement="point"
        onClose={() => setGroupMenu(null)}
      />
      <ContextMenu
        open={!!contextMenu}
        entries={contextMenuEntries}
        title={contextMenu ? sessionDisplayTitle(sessionMap.get(contextMenu.sessionId), contextMenu.sessionId) : undefined}
        point={contextMenu?.point ?? null}
        anchor={contextMenu?.anchor ?? null}
        preferredPlacement={contextMenu?.preferredPlacement || 'point'}
        focusOnOpen={!!contextMenu?.returnFocus}
        onClose={() => {
          const row = contextMenu?.returnFocus
          setContextMenu(null)
          // Return focus unless the chosen action moved it somewhere else.
          const focused = document.activeElement
          if (row?.isConnected && (!focused || focused === document.body || focused.closest('[role="menu"]'))) row.focus({ preventScroll: true })
        }}
      />

      {runtimeSwitchPrompt && !isMember() && (
        <RuntimeSwitchDialog
          key={`${runtimeSwitchPrompt.sessionId}:${runtimeSwitchPrompt.target.value}`}
          sessionId={runtimeSwitchPrompt.sessionId}
          currentLabel={runtimeSwitchPrompt.fromLabel}
          target={runtimeSwitchPrompt.target}
          onClose={() => setRuntimeSwitchPrompt(null)}
        />
      )}

      {/* Rename Dialog: Save stays disabled until the name changes; clearing is offered only for a named Session. */}
      {renameSessionId && (
        <div className="fixed inset-0 bg-fw-overlay flex items-center justify-center z-50">
          <div className="bg-fw-surface rounded-lg p-6 max-w-md w-full mx-4">
            <h3 className="text-lg font-semibold mb-4 text-fw-text-strong">
              {t('sessionList.rename.title')}
            </h3>
            <div className="space-y-3">
              <div>
                <label className="block text-sm font-medium text-fw-text mb-2">
                  {t('sessionList.rename.label')}
                </label>
                <input
                  ref={renameInputRef}
                  type="text"
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      if (!renameUnchanged) renameSession()
                    }
                    if (e.key === 'Escape') {
                      setRenameSessionId(null)
                      setRenameValue('')
                    }
                  }}
                  placeholder={t('sessionList.rename.placeholder')}
                  className="w-full px-3 py-2 rounded border border-fw-border-strong dark:border-fw-border-strong bg-fw-surface dark:bg-fw-canvas text-fw-text-strong focus:outline-none focus:ring-2 focus:ring-fw-focus-ring"
                />
              </div>
              <p className="text-sm text-fw-text-muted">
                {rich('sessionList.rename.sessionId', { id: <span className="font-mono text-xs">{renameSessionId}</span> })}
                {renameCurrentName && <><br />{t('sessionList.rename.hint')}</>}
              </p>
            </div>
            <div className="flex justify-end gap-3 mt-6">
              <button
                onClick={() => {
                  setRenameSessionId(null)
                  setRenameValue('')
                }}
                className="px-4 py-2 text-sm rounded bg-fw-neutral-border dark:bg-fw-surface-raised text-fw-text hover:bg-fw-border-strong dark:hover:bg-fw-hover"
                disabled={renameSubmitting}
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => renameSession()}
                data-rename-submit=""
                className="px-4 py-2 text-sm rounded bg-fw-accent text-fw-accent-text hover:bg-fw-accent disabled:opacity-60"
                disabled={renameSubmitting || renameUnchanged}
              >
                {renameSubmitting ? t('sessionList.rename.saving') : (renameValue.trim() || !renameCurrentName ? t('sessionList.rename.save') : t('sessionList.rename.clear'))}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      {deleteConfirm && (
        <div className="foxwarm-session-delete-modal-backdrop fixed inset-0 bg-fw-overlay flex items-center justify-center z-50">
          <div className="foxwarm-session-delete-modal bg-fw-surface rounded-lg p-6 max-w-md w-full mx-4">
            <h3 className="foxwarm-session-delete-modal-title text-lg font-semibold mb-4 text-fw-text-strong">
              {t('sessionList.delete.title')}
            </h3>
            <p className="foxwarm-session-delete-modal-body text-fw-text-muted mb-4">
              {t('sessionList.delete.body', { name: sessionDisplayTitle(sessionMap.get(deleteConfirm), deleteConfirm) })}
            </p>
            <p className="foxwarm-session-delete-session-id -mt-2 mb-4 break-all font-mono text-xs text-fw-text-muted">{t('sessionList.sessionId', { id: deleteConfirm })}</p>
            {deleteDescendantSummaryLoading && <p className="mb-4 text-sm text-fw-text-muted">{t('sessionList.delete.loadingDescendants')}</p>}
            {deleteDescendantCount > 0 && (
              <label className="mb-4 flex cursor-pointer items-start gap-2 rounded border border-fw-border p-3 text-sm text-fw-text dark:border-fw-border dark:text-fw-text">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={deleteIncludeDescendants}
                  onChange={(event) => setDeleteIncludeDescendants(event.currentTarget.checked)}
                  disabled={deleteSubmitting}
                />
                <span>{t('sessionList.delete.descendants', { count: deleteDescendantCount })}</span>
              </label>
            )}
            {deleteError && (
              <p role="alert" className="mb-4 rounded border border-fw-danger-border bg-fw-danger-surface p-3 text-sm text-fw-danger dark:border-fw-danger-border/70 dark:bg-fw-danger-surface-strong/40 dark:text-fw-danger">
                {deleteError}
              </p>
            )}
            <div className="foxwarm-session-delete-modal-actions flex justify-end gap-3">
              <button
                onClick={() => {
                  setDeleteConfirm(null)
                  setDeleteIncludeDescendants(false)
                  setDeleteError('')
                }}
                className="foxwarm-session-delete-cancel-button px-4 py-2 text-sm rounded bg-fw-neutral-border dark:bg-fw-surface-raised text-fw-text hover:bg-fw-border-strong dark:hover:bg-fw-hover"
                disabled={deleteSubmitting}
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => deleteSession(deleteConfirm, effectiveDeleteIncludeDescendants)}
                className="foxwarm-session-delete-confirm-button px-4 py-2 text-sm rounded bg-fw-danger text-fw-text-inverse hover:bg-fw-danger disabled:opacity-60"
                disabled={deleteSubmitting || deleteDescendantSummaryLoading}
              >
                {deleteSubmitting
                  ? t('sessionList.delete.deleting')
                  : effectiveDeleteIncludeDescendants
                    ? t('sessionList.delete.confirmMany', { count: deleteDescendantCount + 1 })
                    : t('sessionList.delete.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Archive Confirmation Dialog */}
      {archiveConfirm && (
        <div data-session-archive-dialog className="fixed inset-0 z-50 flex items-center justify-center bg-fw-overlay">
          <div className="mx-4 w-full max-w-md rounded-lg bg-fw-surface p-6 dark:bg-fw-surface">
            <h3 className="mb-4 text-lg font-semibold text-fw-text-strong">{t('sessionList.archive.title')}</h3>
            <p className="mb-4 text-fw-text-muted">
              {t('sessionList.archive.body', { name: sessionDisplayTitle(sessionMap.get(archiveConfirm.sessionId), archiveConfirm.sessionId) })}
            </p>
            {archiveDescendantCount > 0 && (
              <label data-archive-descendants className="mb-4 flex cursor-pointer items-start gap-2 rounded border border-fw-border p-3 text-sm text-fw-text dark:border-fw-border dark:text-fw-text">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={effectiveArchiveIncludeDescendants}
                  onChange={(event) => setArchiveIncludeDescendants(event.currentTarget.checked)}
                  disabled={archiveSubmitting}
                />
                <span>{t('sessionList.archive.descendants', { count: archiveDescendantCount })}</span>
              </label>
            )}
            {archiveError && (
              <p role="alert" className="mb-4 rounded border border-fw-danger-border bg-fw-danger-surface p-3 text-sm text-fw-danger dark:border-fw-danger-border/70 dark:bg-fw-danger-surface-strong/40 dark:text-fw-danger">
                {archiveError}
              </p>
            )}
            <div className="flex justify-end gap-3">
              <button
                onClick={() => {
                  setArchiveConfirm(null)
                  setArchiveIncludeDescendants(false)
                  setArchiveError('')
                }}
                className="rounded bg-fw-neutral-border px-4 py-2 text-sm text-fw-text hover:bg-fw-border-strong disabled:opacity-60 dark:bg-fw-surface-raised dark:text-fw-text dark:hover:bg-fw-hover"
                disabled={archiveSubmitting}
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => toggleArchive(archiveConfirm.sessionId, true, effectiveArchiveIncludeDescendants)}
                className="rounded bg-fw-accent px-4 py-2 text-sm text-fw-accent-text hover:bg-fw-accent disabled:opacity-60"
                disabled={archiveSubmitting}
              >
                {archiveSubmitting
                  ? t('sessionList.archive.archiving')
                  : effectiveArchiveIncludeDescendants
                    ? t('sessionList.archive.confirmMany', { count: archiveDescendantCount + 1 })
                    : t('sessionList.archive.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
